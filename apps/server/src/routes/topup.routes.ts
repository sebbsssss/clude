/**
 * USDC top-up routes — Solana Pay reference-based detection + RPC fallback.
 *
 * Handles:
 *  - POST /api/chat/topup/intent  — Create Solana Pay intent with unique reference
 *  - POST /api/chat/topup/confirm — Client-submitted tx verification (reference or tx hash)
 *  - POST /webhook/helius/usdc    — Helius enhanced transaction webhook (reference-based)
 *  - GET  /api/chat/balance       — Authenticated user balance
 *  - GET  /api/chat/topup/history — Top-up transaction history
 */
import { Router, Request, Response, NextFunction } from 'express';
import { timingSafeEqual, randomBytes } from 'crypto';
import { checkRateLimit } from '@clude/shared/utils/rate-limit';
import { getDb } from '@clude/shared/core/database';
import { getConnection } from '@clude/shared/core/solana-client';
import { config } from '@clude/shared/config';
import { createChildLogger } from '@clude/shared/core/logger';
import { authenticateAgent, authenticateAgentByDid } from '@clude/brain/features/agent-tier';
import { ensureAccountOwner } from '@clude/brain/auth/account-owner';
import { resolveWalletsForDid } from '@clude/brain/auth/privy-wallet-resolver';
import { Keypair, PublicKey } from '@solana/web3.js';

const log = createChildLogger('topup');

const USDC_MINT = config.usdc.mint;
const TREASURY = config.usdc.treasuryAddress;

// Only a Solana payment carries the reference of its top-up, so only those are taken.
const SOLANA_ONLY = 'Top-ups are paid in USDC on Solana';

// ---- Types for Helius Enhanced Transaction ---- //

interface HeliusTokenTransfer {
  fromUserAccount: string;
  toUserAccount: string;
  fromTokenAccount: string;
  toTokenAccount: string;
  mint: string;
  tokenAmount: number;
  tokenStandard: string;
}

interface HeliusEnhancedTransaction {
  signature: string;
  timestamp: number;
  slot: number;
  type: string;
  fee: number;
  feePayer: string;
  tokenTransfers: HeliusTokenTransfer[];
  nativeTransfers: unknown[];
  transactionError: unknown | null;
  accountData?: Array<{ account: string; [key: string]: unknown }>;
}

// ---- Auth middleware (reuses same logic as chat-routes) ---- //

interface TopupRequest extends Request {
  ownerWallet?: string;
  /** The Privy login behind the account, if it has one. */
  did?: string;
}

async function topupAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    log.warn({ path: req.path, method: req.method }, 'topupAuth: missing or invalid Authorization header');
    res.status(401).json({ error: 'Missing Authorization: Bearer <token> header' });
    return;
  }

  const token = authHeader.slice(7);

  if (token.startsWith('clk_')) {
    const agent = await authenticateAgent(token);
    if (!agent) {
      log.warn({ path: req.path, tokenPrefix: token.slice(0, 8) }, 'topupAuth: invalid or inactive API key');
      res.status(401).json({ error: 'Invalid or inactive API key' });
      return;
    }
    try {
      (req as TopupRequest).ownerWallet = await ensureAccountOwner(agent);
      (req as TopupRequest).did = agent.privy_did ?? undefined;
    } catch {
      res.status(500).json({ error: 'Could not load this account. Try again.' });
      return;
    }
    next();
    return;
  }

  // Privy JWT path
  if (req.privyUser) {
    (req as TopupRequest).did = req.privyUser.userId;
    const wallet = req.query.wallet as string;

    // If a wallet is provided, validate its format AND verify the caller actually
    // OWNS it before scoping billing to it. SECURITY: without the ownership check,
    // an authenticated user could pass ?wallet=<victim> and read another user's
    // balance + top-up history and act on their billing. Mirrors requireOwnership.
    if (wallet) {
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) {
        res.status(400).json({ error: 'Valid Solana wallet address required as ?wallet= query param' });
        return;
      }
      try {
        const idToken = req.headers['x-privy-id-token'] as string | undefined;
        const linked = await resolveWalletsForDid(req.privyUser.userId, idToken);
        if (!linked.includes(wallet)) {
          res.status(403).json({ error: 'Wallet not linked to your account' });
          return;
        }
      } catch (err) {
        log.error({ err: (err as Error).message }, 'topup wallet ownership check failed');
        res.status(500).json({ error: 'Could not verify wallet ownership' });
        return;
      }
      (req as TopupRequest).ownerWallet = wallet;
      next();
      return;
    }

    // No wallet param — resolve via DID (email-only users)
    try {
      const agent = await authenticateAgentByDid(req.privyUser.userId);
      if (agent) {
        (req as TopupRequest).ownerWallet = agent.owner_wallet!;
        next();
        return;
      }
    } catch {}

    res.status(401).json({ error: 'No agent registered for this account' });
    return;
  }

  res.status(401).json({ error: 'Invalid authentication token' });
}

// ---- Webhook signature verification ---- //

function verifyWebhookSignature(authHeader: string | undefined): boolean {
  const secret = config.helius.webhookSecret;
  if (!secret) {
    log.warn('HELIUS_WEBHOOK_SECRET not configured — rejecting all webhooks');
    return false;
  }
  if (!authHeader) return false;

  try {
    const expected = Buffer.from(secret, 'utf8');
    const received = Buffer.from(authHeader, 'utf8');
    if (expected.length !== received.length) return false;
    return timingSafeEqual(expected, received);
  } catch {
    return false;
  }
}

// ---- Core: credit balance from a verified USDC transfer ---- //

/**
 * Credit a user's balance from a confirmed USDC transfer.
 * Idempotent: duplicate tx_hash is rejected (UNIQUE constraint on chat_topups.tx_hash).
 * Returns { credited: true, amount } on success, { credited: false, reason } on skip/error.
 */
async function creditBalance(
  senderWallet: string,
  amountUsdc: number,
  txHash: string,
  chain: string = 'solana',
): Promise<{ credited: boolean; amount?: number; reason?: string }> {
  const db = getDb();

  if (amountUsdc <= 0) {
    return { credited: false, reason: 'Zero or negative amount' };
  }

  // Insert topup record (tx_hash UNIQUE prevents duplicates)
  const { error: topupError } = await db
    .from('chat_topups')
    .insert({
      wallet_address: senderWallet,
      amount_usdc: amountUsdc,
      chain,
      tx_hash: txHash,
      status: 'confirmed',
      confirmed_at: new Date().toISOString(),
    });

  if (topupError) {
    if (topupError.code === '23505') {
      // Unique violation — already processed
      log.info({ txHash }, 'Duplicate tx_hash — already credited');
      return { credited: false, reason: 'Transaction already processed' };
    }
    log.error({ err: topupError, txHash }, 'Failed to insert chat_topups');
    return { credited: false, reason: 'Database error' };
  }

  // Upsert balance
  const { data: existing } = await db
    .from('chat_balances')
    .select('balance_usdc, total_deposited')
    .eq('wallet_address', senderWallet)
    .single();

  if (existing) {
    const { error: updateErr } = await db
      .from('chat_balances')
      .update({
        balance_usdc: Number(existing.balance_usdc) + amountUsdc,
        total_deposited: Number(existing.total_deposited) + amountUsdc,
        updated_at: new Date().toISOString(),
      })
      .eq('wallet_address', senderWallet);

    if (updateErr) {
      log.error({ err: updateErr, senderWallet }, 'Failed to update chat_balances');
      return { credited: false, reason: 'Balance update failed' };
    }
  } else {
    const { error: insertErr } = await db
      .from('chat_balances')
      .insert({
        wallet_address: senderWallet,
        balance_usdc: amountUsdc,
        total_deposited: amountUsdc,
        total_spent: 0,
        updated_at: new Date().toISOString(),
      });

    if (insertErr) {
      log.error({ err: insertErr, senderWallet }, 'Failed to insert chat_balances');
      return { credited: false, reason: 'Balance insert failed' };
    }
  }

  log.info({ senderWallet, amountUsdc, txHash }, 'Balance credited');
  return { credited: true, amount: amountUsdc };
}

/**
 * Credit balance only (no topup record insert). Used when the intent record
 * already exists and has been updated with the tx_hash separately.
 */
async function creditBalanceOnly(
  wallet: string,
  amountUsdc: number,
): Promise<{ credited: boolean; reason?: string; newBalance?: number }> {
  const db = getDb();

  if (amountUsdc <= 0) {
    return { credited: false, reason: 'Zero or negative amount' };
  }

  const { data: existing } = await db
    .from('chat_balances')
    .select('balance_usdc, total_deposited')
    .eq('wallet_address', wallet)
    .single();

  if (existing) {
    const newBalance = Number(existing.balance_usdc) + amountUsdc;
    const { error: updateErr } = await db
      .from('chat_balances')
      .update({
        balance_usdc: newBalance,
        total_deposited: Number(existing.total_deposited) + amountUsdc,
        updated_at: new Date().toISOString(),
      })
      .eq('wallet_address', wallet);

    if (updateErr) {
      log.error({ err: updateErr, wallet }, 'Failed to update chat_balances');
      return { credited: false, reason: 'Balance update failed' };
    }
    return { credited: true, newBalance };
  } else {
    const { error: insertErr } = await db
      .from('chat_balances')
      .insert({
        wallet_address: wallet,
        balance_usdc: amountUsdc,
        total_deposited: amountUsdc,
        total_spent: 0,
        updated_at: new Date().toISOString(),
      });

    if (insertErr) {
      log.error({ err: insertErr, wallet }, 'Failed to insert chat_balances');
      return { credited: false, reason: 'Balance insert failed' };
    }
    return { credited: true, newBalance: amountUsdc };
  }
}

// ---- Verify a tx hash via Solana RPC ---- //

/** Sleep helper for retry backoff */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

type PaymentCheck =
  | { valid: true; sender: string; amount: number; accounts: string[] }
  | { valid: false; reason: string };

/**
 * Parse a confirmed transaction and verify it contains a USDC transfer to
 * the treasury. Used internally after the tx has been fetched.
 */
function extractUsdcTransfer(tx: any): PaymentCheck {
  if (tx.meta?.err) {
    const errDetail = JSON.stringify(tx.meta.err);
    log.warn({ txErr: tx.meta.err, logMessages: tx.meta.logMessages?.slice(-4) }, 'Transaction failed on-chain');
    return { valid: false, reason: `Transaction failed on-chain: ${errDetail}` };
  }

  const preBalances = tx.meta?.preTokenBalances || [];
  const postBalances = tx.meta?.postTokenBalances || [];

  const treasuryPost = postBalances.find(
    (b: any) => b.owner === TREASURY && b.mint === USDC_MINT,
  );
  const treasuryPre = preBalances.find(
    (b: any) => b.owner === TREASURY && b.mint === USDC_MINT,
  );

  if (!treasuryPost) {
    return { valid: false, reason: 'No USDC transfer to treasury address found' };
  }

  const postAmount = Number(treasuryPost.uiTokenAmount?.uiAmount || 0);
  const preAmount = treasuryPre ? Number(treasuryPre.uiTokenAmount?.uiAmount || 0) : 0;
  const transferred = postAmount - preAmount;

  if (transferred <= 0) {
    return { valid: false, reason: 'No positive USDC inflow to treasury' };
  }

  const accounts: string[] = tx.transaction.message.accountKeys.map((k: any) => String(k.pubkey));
  if (accounts.length === 0) {
    return { valid: false, reason: 'Could not determine sender' };
  }

  return { valid: true, sender: accounts[0], amount: transferred, accounts };
}

/**
 * A payment belongs to the caller when it carries the reference of their top-up or was sent from one
 * of their wallets. Answers the request itself when it does not.
 */
async function ensureOwnPayment(
  req: Request,
  res: Response,
  payment: { sender: string; accounts: string[] },
  reference: string | null,
): Promise<boolean> {
  const { ownerWallet, did } = req as TopupRequest;
  if (reference && payment.accounts.includes(reference)) return true;
  if (payment.sender === ownerWallet) return true;
  try {
    if (did && (await resolveWalletsForDid(did)).includes(payment.sender)) return true;
  } catch (err) {
    log.error({ err: (err as Error).message }, 'topup payment ownership check failed');
    res.status(500).json({ error: 'Could not check who sent this payment. Try again.' });
    return false;
  }
  log.warn({ reference }, 'Refused a payment that was sent by somebody else');
  res.status(403).json({ error: 'This payment was not sent from your account. If it was yours, contact support with the transaction number.' });
  return false;
}

/**
 * Fetch a parsed transaction from Solana RPC and verify it contains a USDC
 * transfer to the treasury address. Retries up to 3 times with backoff to
 * handle the common race where the client calls confirm immediately after
 * signAndSendTransaction but the tx hasn't been confirmed on-chain yet.
 */
async function verifyTransactionViaRPC(txHash: string): Promise<PaymentCheck> {
  const RETRY_DELAYS = [0, 3000, 6000, 10000, 15000, 20000, 25000]; // immediate → ~79s total window
  const connection = getConnection();

  for (let attempt = 0; attempt < RETRY_DELAYS.length; attempt++) {
    if (RETRY_DELAYS[attempt] > 0) {
      log.info({ txHash, attempt, delayMs: RETRY_DELAYS[attempt] }, 'Retrying tx verification');
      await sleep(RETRY_DELAYS[attempt]);
    }

    try {
      const tx = await connection.getParsedTransaction(txHash, {
        maxSupportedTransactionVersion: 0,
        commitment: 'confirmed',
      });

      if (!tx) {
        // Tx not confirmed yet — retry if we have attempts left
        if (attempt < RETRY_DELAYS.length - 1) continue;
        return { valid: false, reason: 'Transaction not found after retries — may still be confirming. Try again in a few seconds.' };
      }

      return extractUsdcTransfer(tx);
    } catch (err) {
      // RPC error — retry if we have attempts left
      if (attempt < RETRY_DELAYS.length - 1) {
        log.warn({ err, txHash, attempt }, 'RPC error during verification, retrying');
        continue;
      }
      log.error({ err, txHash }, 'RPC verification failed after retries');
      return { valid: false, reason: 'RPC error — try again later' };
    }
  }

  return { valid: false, reason: 'Verification exhausted retries' };
}

/**
 * Mark a pending top-up as paid. 'taken' means another request already did, or the transaction was
 * used before: the caller must not add credit then.
 */
async function claimIntent(intentId: string, txHash: string): Promise<'claimed' | 'taken' | 'error'> {
  const { data, error } = await getDb()
    .from('chat_topups')
    .update({ tx_hash: txHash, status: 'confirmed', confirmed_at: new Date().toISOString() })
    .eq('id', intentId)
    .eq('status', 'pending')
    .select('id');
  if (error?.code === '23505') return 'taken';
  if (error) {
    log.error({ err: error, intentId }, 'Failed to confirm top-up');
    return 'error';
  }
  return data?.length ? 'claimed' : 'taken';
}

// ---- Routes ---- //

export function topupWebhookRoutes(): Router {
  const router = Router();

  /**
   * POST /webhook/helius/usdc
   * Helius enhanced transaction webhook — detects USDC transfers to treasury.
   */
  router.post('/helius/usdc', async (req: Request, res: Response) => {
    // Verify webhook signature
    const authHeader = req.headers['authorization'] as string | undefined;
    if (!verifyWebhookSignature(authHeader)) {
      log.warn('Helius webhook: invalid or missing signature');
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const transactions: HeliusEnhancedTransaction[] = req.body;
    if (!Array.isArray(transactions)) {
      res.status(400).json({ error: 'Expected array of transactions' });
      return;
    }

    let credited = 0;
    let skipped = 0;

    for (const tx of transactions) {
      // Skip failed transactions
      if (tx.transactionError) {
        skipped++;
        continue;
      }

      // Find USDC transfers to our treasury
      const usdcTransfers = (tx.tokenTransfers || []).filter(
        t => t.mint === USDC_MINT && t.toUserAccount === TREASURY && t.tokenAmount > 0,
      );

      if (usdcTransfers.length === 0) {
        skipped++;
        continue;
      }

      for (const transfer of usdcTransfers) {
        // Try reference-based matching first: look for a pending intent whose
        // reference key appears in this transaction's account list.
        const accountKeys = (tx.accountData || []).map(a => a.account);
        let matchedIntent = false;

        if (accountKeys.length > 0) {
          const db = getDb();
          const { data: pendingIntents } = await db
            .from('chat_topups')
            .select('id, wallet_address, reference')
            .eq('status', 'pending')
            .not('reference', 'is', null);

          if (pendingIntents && pendingIntents.length > 0) {
            const accountSet = new Set(accountKeys);
            const matched = pendingIntents.find(i => accountSet.has(i.reference));
            if (matched) {
              matchedIntent = true;
              const claim = await claimIntent(matched.id, tx.signature);
              if (claim === 'error') {
                res.status(500).json({ error: 'Database error' }); // Helius sends it again
                return;
              }
              if (claim === 'claimed' && (await creditBalanceOnly(matched.wallet_address, transfer.tokenAmount)).credited) {
                credited++;
                log.info({ reference: matched.reference, sig: tx.signature }, 'Reference-matched payment credited');
              } else {
                skipped++;
              }
            }
          }
        }

        // Fallback: fee-payer based crediting (legacy path)
        if (!matchedIntent) {
          const result = await creditBalance(
            transfer.fromUserAccount,
            transfer.tokenAmount,
            tx.signature,
          );
          if (result.credited) {
            credited++;
          } else {
            skipped++;
            log.debug({ reason: result.reason, sig: tx.signature }, 'Helius transfer skipped');
          }
        }
      }
    }

    log.info({ total: transactions.length, credited, skipped }, 'Helius webhook processed');
    res.json({ ok: true, credited, skipped });
  });

  return router;
}

export function topupApiRoutes(): Router {
  const router = Router();

  /**
   * POST /api/chat/topup/intent
   * Create a Solana Pay top-up intent with a unique reference key.
   * Returns a solana: URI for QR codes / deep-links.
   */
  router.post('/topup/intent', topupAuth, async (req: Request, res: Response) => {
    const wallet = (req as TopupRequest).ownerWallet!;

    // Guard: Solana Pay requires a real Solana address (email-only users have synthetic hex wallets)
    const SOLANA_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
    if (!SOLANA_ADDR_RE.test(wallet)) {
      res.status(400).json({ error: 'Connect a Solana wallet to use top-up' });
      return;
    }

    const { amount_usdc, chain } = req.body;

    if (!amount_usdc || typeof amount_usdc !== 'number' || amount_usdc < 1) {
      res.status(400).json({ error: 'amount_usdc required (minimum 1)' });
      return;
    }
    if (chain && chain !== 'solana') {
      res.status(400).json({ error: SOLANA_ONLY });
      return;
    }

    // Rate limit: 30 intents per wallet per 24h
    const allowed = await checkRateLimit('chat:topup-intent:' + wallet, 30, 1440);
    if (!allowed) {
      res.status(429).json({ error: 'Too many top-up requests. Try again tomorrow.' });
      return;
    }

    // Generate a unique reference keypair — the public key is used as an on-chain
    // reference that Solana Pay appends to the transaction for reliable detection.
    const referenceKeypair = Keypair.generate();
    const reference = referenceKeypair.publicKey.toBase58();

    const db = getDb();
    const { data: intent, error } = await db
      .from('chat_topups')
      .insert({
        wallet_address: wallet,
        amount_usdc: amount_usdc,
        chain: 'solana',
        status: 'pending',
        reference,
      })
      .select('id, wallet_address, amount_usdc, chain, reference')
      .single();

    if (error) {
      log.error({ err: error, wallet }, 'Failed to create topup intent');
      res.status(500).json({ error: 'Failed to create top-up intent' });
      return;
    }

    // Build Solana Pay transfer URL
    // Format: solana:<recipient>?amount=<amount>&spl-token=<mint>&reference=<ref>&memo=<wallet>
    const solanaPayUrl = `solana:${TREASURY}?amount=${amount_usdc}&spl-token=${USDC_MINT}&reference=${reference}&memo=${wallet}`;

    // Fetch a recent blockhash server-side so the browser doesn't need a
    // working Solana RPC. Browsers usually can't reach the public mainnet
    // endpoint (CORS/403); this lets the wallet flow build the tx using a
    // blockhash we trust. Best-effort — if it fails, the client falls back
    // to its own RPC (and may surface the existing error).
    let recentBlockhash: string | undefined;
    try {
      const conn = getConnection();
      const { blockhash } = await conn.getLatestBlockhash('confirmed');
      recentBlockhash = blockhash;
    } catch (err) {
      log.warn({ err }, 'getLatestBlockhash failed — client will need to fetch its own');
    }

    log.info({ wallet, amount_usdc, reference, intentId: intent.id }, 'Top-up intent created');

    res.json({
      id: intent.id,
      wallet_address: intent.wallet_address,
      amount_usdc: Number(intent.amount_usdc),
      chain: intent.chain,
      dest_address: TREASURY,
      reference,
      solana_pay_url: solanaPayUrl,
      recent_blockhash: recentBlockhash,
    });
  });

  /**
   * POST /api/chat/topup/confirm
   * Client submits a tx hash for verification. If intent_id is provided,
   * uses reference-based matching via getSignaturesForAddress. Falls back
   * to direct RPC parsed transaction verification.
   */
  router.post('/topup/confirm', topupAuth, async (req: Request, res: Response) => {
    const { tx_hash, intent_id } = req.body;
    const wallet = (req as TopupRequest).ownerWallet!;

    log.info({ wallet, intentId: intent_id, txHashLen: tx_hash?.length, txHashType: typeof tx_hash, txHashHead: typeof tx_hash === 'string' ? tx_hash.slice(0, 8) : undefined }, 'Confirm request received');

    if (!tx_hash || typeof tx_hash !== 'string') {
      log.warn({ wallet, txHashType: typeof tx_hash, txHashValue: tx_hash }, 'Rejected: tx_hash missing or not a string');
      res.status(400).json({ error: 'tx_hash required' });
      return;
    }

    // Solana signatures are 64 bytes → 86-88 base58 chars typically, but accept wider range
    if (!/^[1-9A-HJ-NP-Za-km-z]{43,90}$/.test(tx_hash)) {
      log.warn({ wallet, txHashLen: tx_hash.length, txHashHead: tx_hash.slice(0, 8), txHashTail: tx_hash.slice(-4) }, 'Rejected tx_hash: invalid format');
      res.status(400).json({ error: tx_hash.startsWith('0x') ? SOLANA_ONLY : 'Invalid transaction hash format' });
      return;
    }

    // Rate limit: 20 confirm attempts per wallet per 24h
    const allowed = await checkRateLimit('chat:topup:' + wallet, 20, 1440);
    if (!allowed) {
      res.status(429).json({ error: 'Too many top-up requests. Try again tomorrow.' });
      return;
    }

    const db = getDb();

    // If intent_id is provided, look up the intent and verify via reference
    if (intent_id) {
      const { data: intent } = await db
        .from('chat_topups')
        .select('id, status, amount_usdc, reference, wallet_address, chain')
        .eq('id', intent_id)
        .single();

      if (!intent || intent.wallet_address !== wallet) {
        res.status(404).json({ error: 'Intent not found' });
        return;
      }

      if (intent.status === 'confirmed') {
        res.json({ status: 'already_confirmed', amount_usdc: Number(intent.amount_usdc) });
        return;
      }

      const verification = await verifyTransactionViaRPC(tx_hash);
      if (!verification.valid) {
        res.status(400).json({ error: verification.reason });
        return;
      }
      if (!(await ensureOwnPayment(req, res, verification, intent.reference))) return;
      const verifiedAmount = verification.amount;

      const claim = await claimIntent(intent.id, tx_hash);
      if (claim === 'error') {
        res.status(500).json({ error: 'Failed to confirm intent' });
        return;
      }
      if (claim === 'taken') {
        res.status(409).json({ error: 'This payment has already been credited' });
        return;
      }

      // Credit the balance using the intent's wallet and verified amount
      const senderWallet = intent.wallet_address;

      const balanceResult = await creditBalanceOnly(senderWallet, verifiedAmount);
      if (!balanceResult.credited) {
        res.status(500).json({ error: balanceResult.reason || 'Failed to credit balance' });
        return;
      }

      log.info({ wallet: senderWallet, amount: verifiedAmount, intentId: intent_id }, 'Intent confirmed and balance credited');
      res.json({
        status: 'confirmed',
        amount_usdc: verifiedAmount,
        sender: verification.sender,
        credited_to: senderWallet,
        balance_usdc: balanceResult.newBalance,
      });
      return;
    }

    // Legacy path: no intent_id, verify by tx_hash directly
    // Check if already processed
    const { data: existing } = await db
      .from('chat_topups')
      .select('id, status, amount_usdc')
      .eq('tx_hash', tx_hash)
      .single();

    if (existing) {
      if (existing.status === 'confirmed') {
        res.json({ status: 'already_confirmed', amount_usdc: Number(existing.amount_usdc) });
        return;
      }
    }

    // Verify via RPC
    const verification = await verifyTransactionViaRPC(tx_hash);

    if (!verification.valid) {
      res.status(400).json({ error: verification.reason });
      return;
    }

    if (!(await ensureOwnPayment(req, res, verification, null))) return;

    const senderWallet = verification.sender;
    const amount = verification.amount;

    const result = await creditBalance(senderWallet, amount, tx_hash);

    if (result.credited) {
      res.json({
        status: 'confirmed',
        amount_usdc: amount,
        sender: senderWallet,
        credited_to: senderWallet,
      });
    } else {
      // Already processed or error
      res.json({ status: result.reason === 'Transaction already processed' ? 'already_confirmed' : 'error', reason: result.reason });
    }
  });

  /**
   * GET /api/chat/balance
   * Returns the authenticated user's USDC balance.
   */
  router.get('/balance', topupAuth, async (req: Request, res: Response) => {
    const wallet = (req as TopupRequest).ownerWallet!;
    const db = getDb();

    const { data } = await db
      .from('chat_balances')
      .select('balance_usdc, total_deposited, total_spent, updated_at')
      .eq('wallet_address', wallet)
      .single();

    const promoExpiry = config.features.freePromoExpiry;
    const promoActive = config.features.freePromoEnabled &&
      (!promoExpiry || new Date() < new Date(promoExpiry));
    const promoCredit = config.features.freePromoCreditUsdc;

    res.json({
      wallet,
      balance_usdc: data ? Number(data.balance_usdc) : 0,
      total_deposited: data ? Number(data.total_deposited) : 0,
      total_spent: data ? Number(data.total_spent) : 0,
      updated_at: data?.updated_at || null,
      ...(promoActive && {
        promo: true,
        promoLabel: 'Free - Limited Time',
        promo_credit_usdc: promoCredit,
      }),
    });
  });

  /**
   * GET /api/chat/topup/status/:intentId
   * Check whether a Solana Pay QR payment has landed on-chain by polling
   * getSignaturesForAddress on the intent's reference key. This is the
   * fallback that makes QR payments work even without the Helius webhook.
   *
   * If a matching on-chain tx is found, the intent is auto-confirmed and
   * balance is credited (idempotent — already-confirmed intents return early).
   */
  router.get('/topup/status/:intentId', topupAuth, async (req: Request, res: Response) => {
    const { intentId } = req.params;
    const wallet = (req as TopupRequest).ownerWallet!;
    const db = getDb();

    const { data: intent } = await db
      .from('chat_topups')
      .select('id, status, amount_usdc, reference, wallet_address, tx_hash')
      .eq('id', intentId)
      .single();

    // Only the owner can check their intent
    if (!intent || intent.wallet_address !== wallet) {
      res.status(404).json({ error: 'Intent not found' });
      return;
    }

    // Already confirmed — return immediately
    if (intent.status === 'confirmed') {
      res.json({ status: 'confirmed', amount_usdc: Number(intent.amount_usdc), tx_hash: intent.tx_hash });
      return;
    }

    // No reference key → can't do on-chain detection
    if (!intent.reference) {
      res.json({ status: 'pending', amount_usdc: Number(intent.amount_usdc) });
      return;
    }

    // Poll on-chain: look for transactions involving the reference public key
    try {
      const connection = getConnection();
      const referencePubkey = new PublicKey(intent.reference);
      const signatures = await connection.getSignaturesForAddress(referencePubkey, { limit: 1 }, 'confirmed');

      if (!signatures || signatures.length === 0) {
        res.json({ status: 'pending', amount_usdc: Number(intent.amount_usdc) });
        return;
      }

      const sig = signatures[0];
      if (sig.err) {
        res.json({ status: 'failed', reason: 'Transaction failed on-chain' });
        return;
      }

      // Found a confirmed tx with this reference — verify it's a USDC transfer to treasury
      const verification = await verifyTransactionViaRPC(sig.signature);
      if (!verification.valid) {
        res.json({ status: 'pending', reason: verification.reason });
        return;
      }

      const claim = await claimIntent(intent.id, sig.signature);
      if (claim === 'error') {
        res.status(500).json({ error: 'Failed to confirm payment' });
        return;
      }
      if (claim === 'taken') {
        // The webhook or a parallel check credited it first
        res.json({ status: 'confirmed', amount_usdc: verification.amount, tx_hash: sig.signature });
        return;
      }

      const balResult = await creditBalanceOnly(intent.wallet_address, verification.amount);
      log.info({ wallet: intent.wallet_address, amount: verification.amount, intentId, sig: sig.signature }, 'QR payment detected via reference polling');

      res.json({
        status: 'confirmed',
        amount_usdc: verification.amount,
        tx_hash: sig.signature,
        balance_usdc: balResult.newBalance,
      });
    } catch (err) {
      log.error({ err, intentId }, 'Reference-based status check failed');
      res.json({ status: 'pending', amount_usdc: Number(intent.amount_usdc) });
    }
  });

  /**
   * GET /api/chat/topup/history
   * Returns the authenticated user's top-up transactions.
   */
  router.get('/topup/history', topupAuth, async (req: Request, res: Response) => {
    const wallet = (req as TopupRequest).ownerWallet!;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 50);
    const db = getDb();

    const { data, error } = await db
      .from('chat_topups')
      .select('id, amount_usdc, chain, tx_hash, status, created_at, confirmed_at')
      .eq('wallet_address', wallet)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      log.error({ err: error, wallet }, 'Failed to fetch topup history');
      res.status(500).json({ error: 'Failed to fetch topup history' });
      return;
    }

    res.json({
      topups: (data || []).map(t => ({
        ...t,
        amount_usdc: Number(t.amount_usdc),
      })),
      count: data?.length || 0,
    });
  });

  return router;
}
