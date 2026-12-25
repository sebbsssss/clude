// Finds Solana wallets in this browser, by the Wallet Standard: wallets and pages call out to each other.

import { signal } from '@preact/signals';

interface Account {
  address: string;
  chains: readonly string[];
}
export interface Wallet {
  name: string;
  icon: string;
  accounts: readonly Account[];
  chains: readonly string[];
  features: Record<string, unknown>;
}
interface Connect {
  connect(): Promise<{ accounts: readonly Account[] }>;
}
interface SignMessage {
  signMessage(input: { account: Account; message: Uint8Array }): Promise<readonly { signature: Uint8Array }[]>;
}

export const wallets = signal<Wallet[]>([]);

const usable = (it: Wallet) =>
  'standard:connect' in it.features && 'solana:signMessage' in it.features && it.chains.some((chain) => chain.startsWith('solana:'));

function register(...found: Wallet[]): () => void {
  const fresh = found.filter((it) => usable(it) && !wallets.value.some((known) => known.name === it.name));
  if (fresh.length) wallets.value = [...wallets.value, ...fresh];
  return () => (wallets.value = wallets.value.filter((it) => !found.includes(it)));
}

let called = false;
export function lookForWallets(): void {
  if (called) return;
  called = true;
  const api = Object.freeze({ register });
  addEventListener('wallet-standard:register-wallet', (event) => (event as CustomEvent<(on: typeof api) => void>).detail(api));
  dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
}

/** Asks the wallet for its address and for a way to sign. The person agrees in the wallet's own window. */
export async function open(wallet: Wallet) {
  const { accounts } = await (wallet.features['standard:connect'] as Connect).connect();
  const account = accounts.find((it) => it.chains.some((chain) => chain.startsWith('solana:'))) ?? accounts[0];
  if (!account) return null;
  const sign = async (message: Uint8Array) => {
    const [signed] = await (wallet.features['solana:signMessage'] as SignMessage).signMessage({ account, message });
    return signed!.signature;
  };
  return { address: account.address, sign };
}

/** An icon comes from the wallet itself. Only pictures that are part of it, nothing from elsewhere. */
export const iconOf = (wallet: Wallet): string | undefined => (/^data:image\/(svg\+xml|png|webp|gif|jpeg)[;,]/.test(wallet.icon) ? wallet.icon : undefined);
