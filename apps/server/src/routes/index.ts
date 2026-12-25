import express, { Request, Response } from 'express';
import { config } from '@clude/shared/config';
import { requirePrivyAuth } from '@clude/brain/auth/privy-auth';
import { verifyRoutes } from '@clude/brain/verify-app/routes';
import { agentRoutes } from './agent.routes.js';
import { cortexRoutes } from './cortex.routes.js';
import { mcpRoutes } from './mcp.routes.js';
import { oauthRoutes } from './oauth.routes.js';
import { graphRoutes } from './graph.routes.js';
import { campaignRoutes } from './campaign.routes.js';
import { chatRoutes } from './chat.routes.js';
import { uploadRoutes } from './upload.routes.js';
import { exploreRoutes } from './explore.routes.js';
import { lotrRoutes } from './lotr.routes.js';
import { ansemRoutes } from './ansem.routes.js';
import { topupWebhookRoutes, topupApiRoutes } from './topup.routes.js';
import { dashboardRoutes } from './dashboard.routes.js';
import { compoundRoutes } from './compound.routes.js';
import { memoryRoutes } from './memory.routes.js';
import { memoryPacksRoutes } from './memory-packs.routes.js';
import { wikiPacksRoutes } from './wiki-packs.routes.js';
import { pmpRoutes } from './pmp.routes.js';
import { encryptionRoutes } from './encryption.routes.js';
import { pmpPacksRoutes } from './pmp-packs.routes.js';
import { pmpArtifactsRoutes } from './pmp-artifacts.routes.js';
import { packTitleRoutes } from './pack-title.routes.js';
import { pmpDevicesRoutes } from './pmp-devices.routes.js';
import { pmpAdminRoutes } from './pmp-admin.routes.js';
import { complianceRoutes } from './compliance.routes.js';
import { packMarketplaceRoutes } from './pack-marketplace.routes.js';
import { packMarketplacePaymentsRoutes } from './marketplace-payments.routes.js';
import { demoRoutes } from './demo.routes.js';
import { showcaseRoutes } from './showcase.routes.js';
import { walletAuthRoutes } from './wallet-auth.routes.js';
import { accountRoutes } from './account.routes.js';
import { proofRoutes } from './proof.routes.js';
import { createChildLogger } from '@clude/shared/core/logger';
import rateLimit from 'express-rate-limit';

const log = createChildLogger('api');

const apiLimiter = rateLimit({
  windowMs: 60_000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many API requests' },
});

/**
 * Chat and its billing share /api/chat. Billing goes first: each of its routes checks the key itself,
 * and the chat router checks the key of every path that reaches it. The other way round, a balance or
 * top-up request looks the same key up twice.
 */
export function mountChatRoutes(app: express.Application): void {
  // Chat billing: balance, top-up intent, confirmation, status and history
  app.use('/api/chat', topupApiRoutes());

  // Chat API (memory-augmented chat with OpenRouter inference)
  app.use('/api/chat', chatRoutes());
}

export function mountApiRoutes(app: express.Application): void {
  // Solana RPC proxy — keeps the Helius API key server-side
  app.post('/api/solana-rpc', requirePrivyAuth, async (req: Request, res: Response) => {
    const rpcUrl = config.solana.rpcUrl;
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      });
      const data = await response.json();
      res.status(response.status).json(data);
    } catch (err) {
      log.error({ err }, 'Solana RPC proxy error');
      res.status(502).json({ error: 'RPC proxy error' });
    }
  });

  // Memory: stats, list, brain, consciousness, trace, explain, verify, owner, journal, docs-views
  app.use('/api', memoryRoutes());

  // PMP — Portable Memory Protocol v0.1
  // Public spec-conformant endpoints: DISCOVER, RETRIEVE, VERIFY, CONTRIBUTE.
  // Mounted at root so URLs match the spec exactly (e.g. /v1/memories).
  app.use(pmpRoutes());

  // PMP encryption control plane — owner-scoped revoke (encryption §7)
  app.use(encryptionRoutes());

  // PMP Pack endpoints (spec-reserved for v0.2, implementation shipping early)
  // POST /v1/packs, GET /v1/packs/:id, /preview, /verify — marketplace surface.
  app.use(pmpPacksRoutes());

  // PMP artifacts — the SERVER side of the desktop .pmp integration (Part C).
  // POST /v1/pmp/export, GET /v1/pmp/artifacts(/:id), POST /v1/pmp/verify (public), /import.
  app.use(pmpArtifactsRoutes());

  // Pack title NFT metadata + image — PUBLIC, unauthenticated (wallets/explorers fetch it).
  // GET /api/pack-title/:packId.{json,png,svg}. Gated on a minted pack_titles row (privacy).
  app.use(packTitleRoutes());

  // PMP desktop device pairing — the secure server contract the desktop (Tauri) app links to
  // (Part C, Task 3). Anti-phishing pairing handshake + device-signed memory pull.
  // POST /v1/pmp/devices/pair/{init,claim,complete}, GET /v1/pmp/devices, POST /:id/revoke,
  // POST /v1/pmp/desktop/memories (device-signed, owner-scoped, ±120s).
  app.use(pmpDevicesRoutes());

  // PMP admin — backfill control (X-Admin-Token gated, disabled unless
  // PMP_ADMIN_TOKEN is set). POST/GET /v1/admin/backfill, /backfill/stop.
  app.use(pmpAdminRoutes());

  // Memory Pack Marketplace (Slice 1 Part A) — compliance gate + copy-license listings.
  // /v1/legal/*, /v1/packs/:id/{attest,scan,compliance}, /v1/listings/*
  app.use(complianceRoutes());
  app.use(packMarketplaceRoutes());

  // Memory Pack Marketplace (Slice 1 Part B) — payments + orders + refund + payout account.
  // /v1/market/orders, /v1/market/orders/:id, /v1/market/orders/:id/refund, /v1/market/payout-account.
  // (The Stripe webhook /webhook/stripe/marketplace is mounted in app.ts BEFORE express.json so
  //  the raw signed body survives — it cannot live here behind the JSON parser.)
  app.use(packMarketplacePaymentsRoutes());

  // Memory packs: export, import, smart-export
  app.use('/api/memory-packs', memoryPacksRoutes());

  // Wiki packs: install/uninstall topic-taxonomy packs (Workspace, Compliance, …)
  app.use('/api/wiki-packs', wikiPacksRoutes());

  // Demo: trigger, poll, stats, store, recall
  app.use('/api/demo', demoRoutes());

  // Public hackathon showcase endpoints (SSE + ingest). No auth, fixed
  // owner_wallet isolation inside the handler.
  app.use('/api/showcase', showcaseRoutes());

  // Aliases: /api/memory/* → /api/demo/*
  const reRoute = (target: string) => (req: Request, res: Response) => {
    req.url = target;
    req.originalUrl = target;
    app(req, res);
  };
  app.post('/api/memory/store', reRoute('/api/demo/store'));
  app.post('/api/memory/recall', reRoute('/api/demo/recall'));
  app.get('/api/memory/stats', reRoute('/api/demo/stats'));

  // Agent API (authenticated endpoints for other AI agents)
  app.use('/api/agent', agentRoutes());

  // Hosted Cortex API (memory-as-a-service for SDK users)
  app.use('/api/cortex', cortexRoutes());

  // Remote MCP connector (Streamable HTTP transport for Claude Desktop / claude.ai)
  app.use('/api/mcp', mcpRoutes());

  // OAuth 2.1 authorization server backing the MCP connector's "Connect" flow
  // (DCR + PKCE authorization-code + refresh; Privy-login consent at /chat/authorize).
  app.use('/api/oauth', oauthRoutes());

  // Knowledge Graph API (entity-centric memory visualization)
  app.use('/api/graph', graphRoutes());

  // Agent Dashboard (orchestration & monitoring)
  app.use('/api/dashboard', dashboardRoutes());

  // File Upload → Scene Extraction → Memory pipeline (owner-gated)
  app.use('/api/upload', uploadRoutes());

  // Explore Agent (memory graph chat)
  app.use('/api/explore', exploreRoutes());

  // LOTR Guest Brain (campaign — temporary, no auth required)
  app.use('/api/lotr', lotrRoutes());
  app.use('/api/ansem', ansemRoutes());

  // Chat API and chat billing
  mountChatRoutes(app);

  // Wallet auth (direct Phantom signature verification for mobile)
  app.use('/api/wallet-auth', walletAuthRoutes());

  // Account: in-app deletion (App Store guideline 5.1.1(v))
  app.use('/api/account', accountRoutes());

  // Proof: public value-proof metrics (tokens-saved counter; later: grounding demo)
  app.use('/api/proof', proofRoutes());

  // Helius webhook (USDC payment detection — outside /api to avoid API rate limiter)
  app.use('/webhook', topupWebhookRoutes());

  // Campaign: 10 Days of Growing a Blockchain Brain
  app.use('/api/campaign', apiLimiter, campaignRoutes());

  // Compound: Prediction Market Intelligence (disabled by default)
  if (process.env.COMPOUND_ENABLED === 'true') {
    app.use('/api/compound', compoundRoutes());
  }

  // Verify routes
  app.use('/api', verifyRoutes());
}
