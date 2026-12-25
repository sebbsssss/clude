import type { Memory } from './memory';

/**
 * The columns of `memories` that recall asks for: every stored field of `Memory`, plus
 * provider_delegated for the revoke filter. A new field of `Memory` does not compile until it is
 * listed here. The embedding and the search index stay in the database; together they are most of a row.
 *
 * The SDK runs recall on the customer's own database, and one unknown column fails the whole query.
 * So list only columns that the boot DDL creates (packages/shared/src/core/database.ts).
 */
const COLUMNS: Record<Exclude<keyof Memory, 'link_path'> | 'provider_delegated', true> = {
  id: true,
  hash_id: true,
  memory_type: true,
  content: true,
  summary: true,
  tags: true,
  concepts: true,
  emotional_valence: true,
  importance: true,
  access_count: true,
  source: true,
  source_id: true,
  related_user: true,
  related_wallet: true,
  metadata: true,
  created_at: true,
  last_accessed: true,
  decay_factor: true,
  evidence_ids: true,
  solana_signature: true,
  compacted: true,
  compacted_into: true,
  encrypted: true,
  encryption_pubkey: true,
  owner_wallet: true,
  provider_delegated: true,
};

export const RECALL_COLUMNS: string = Object.keys(COLUMNS).join(', ');

/** The on-chain proof of a memory. The boot DDL does not create these, so only the PMP route asks for them. */
const ATTESTATION_COLUMNS = 'content_hash, cnft_address, cnft_tree, cnft_leaf_index, cnft_tx_sig, tokenization_status';

export function recallColumns(includeAttestation = false): string {
  return includeAttestation ? `${RECALL_COLUMNS}, ${ATTESTATION_COLUMNS}` : RECALL_COLUMNS;
}
