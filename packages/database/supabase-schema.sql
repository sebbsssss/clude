-- Run this in the Supabase SQL Editor to create all required tables

CREATE TABLE IF NOT EXISTS wallet_links (
  id BIGSERIAL PRIMARY KEY,
  x_handle TEXT UNIQUE NOT NULL,
  x_user_id TEXT UNIQUE NOT NULL,
  wallet_address TEXT NOT NULL,
  verified_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS processed_mentions (
  tweet_id TEXT PRIMARY KEY,
  feature TEXT NOT NULL,
  response_tweet_id TEXT,
  conversation_id TEXT,
  author_id TEXT,
  processed_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_processed_conv ON processed_mentions(conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_processed_conv_author ON processed_mentions(conversation_id, author_id) WHERE conversation_id IS NOT NULL;

-- Migration for existing deployments:
-- ALTER TABLE processed_mentions ADD COLUMN IF NOT EXISTS conversation_id TEXT;
-- ALTER TABLE processed_mentions ADD COLUMN IF NOT EXISTS author_id TEXT;
-- CREATE INDEX IF NOT EXISTS idx_processed_conv ON processed_mentions(conversation_id) WHERE conversation_id IS NOT NULL;
-- CREATE INDEX IF NOT EXISTS idx_processed_conv_author ON processed_mentions(conversation_id, author_id) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS opinion_commits (
  id BIGSERIAL PRIMARY KEY,
  tweet_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  answer_hash TEXT NOT NULL,
  solana_signature TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER DEFAULT 0,
  window_start TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS price_snapshots (
  id BIGSERIAL PRIMARY KEY,
  price_usd DOUBLE PRECISION NOT NULL,
  volume_24h DOUBLE PRECISION,
  market_cap DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_price_snapshots_recorded ON price_snapshots(recorded_at);

-- ============================================================
-- MEMORY SYSTEM: The Cortex
-- Episodic, Semantic, Procedural, and Self-Model memory
-- with hybrid vector + keyword retrieval
-- ============================================================

-- Enable trigram similarity for fuzzy text search
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Enable pgvector for semantic similarity search
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS memories (
  id BIGSERIAL PRIMARY KEY,
  memory_type TEXT NOT NULL CHECK (memory_type IN ('episodic', 'semantic', 'procedural', 'self_model', 'introspective')),
  content TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags TEXT[] DEFAULT '{}',
  concepts TEXT[] DEFAULT '{}',           -- structured concept ontology labels
  emotional_valence REAL DEFAULT 0,       -- -1 (negative) to 1 (positive)
  importance REAL DEFAULT 0.5,            -- 0 to 1
  access_count INTEGER DEFAULT 0,
  source TEXT,                            -- trigger: mention, market, consolidation, reflection, emergence
  source_id TEXT,                         -- tweet ID, event ID, etc.
  related_user TEXT,                      -- X user ID if relevant
  related_wallet TEXT,                    -- wallet address if relevant
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_accessed TIMESTAMPTZ DEFAULT NOW(),
  decay_factor REAL DEFAULT 1.0,          -- type-specific decay (episodic=0.93, semantic=0.98, procedural=0.97, self_model=0.99)
  evidence_ids BIGINT[] DEFAULT '{}',    -- IDs of memories that support this one (Park et al. 2023)
  solana_signature TEXT,                  -- Solana tx signature if committed on-chain
  embedding vector(1024),                 -- vector embedding for semantic similarity search
  embedding_vertex vector(1024),          -- shadow Vertex (gemini-embedding-001, MRL-1024) space for the GCP cutover (migration 040; dormant until EMBEDDING_ACTIVE=vertex)
  hash_id TEXT,                           -- collision-resistant hash ID (Beads-inspired)
  compacted BOOLEAN DEFAULT FALSE,        -- whether this memory has been compacted
  compacted_into TEXT,                    -- hash_id of the memory this was compacted into
  encrypted BOOLEAN DEFAULT FALSE,        -- whether content is client-side encrypted
  encryption_pubkey TEXT,                 -- Solana pubkey that encrypted this memory
  provider_delegated BOOLEAN DEFAULT TRUE, -- envelope: provider may read while delegated; revoke flips to FALSE (encryption §7)
  summary_ciphertext TEXT,                 -- secretbox(summary) — populated on revoke (§9)
  embedding_ciphertext TEXT,               -- secretbox(embedding) — populated on revoke (§9)
  owner_wallet TEXT,                      -- Solana pubkey of the memory owner
  event_date TIMESTAMPTZ DEFAULT NULL,    -- explicit event date extracted from content (temporal indexing)
  event_date_precision TEXT DEFAULT NULL CHECK (event_date_precision IN ('day', 'week', 'month', 'year')),
  ts_summary tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', COALESCE(summary, '')), 'A')
  ) STORED,                               -- summary-only lexemes; content lexemes live in content_tokens (encryption §9)
  content_tokens tsvector,                -- content lexemes, app-maintained via set_memory_content_tokens; cleared on revoke
  -- Memory 3.0 Phase 1 (migration 044): bi-temporal validity + provenance (all nullable, inert until MEMORY_RECONCILE)
  valid_from TIMESTAMPTZ,                  -- fact lifetime start (defaults to created_at at reconcile time)
  invalid_at TIMESTAMPTZ,                  -- NULL = currently valid; set = superseded/retired (never DELETE)
  superseded_by TEXT,                     -- hash_id of the memory that replaced this one
  fact_key TEXT,                          -- (entity, attribute) reconciliation key
  extractor_version TEXT,                 -- provenance: which extractor produced this
  extraction_confidence REAL,             -- 0..1 extractor confidence
  source_turn_ref JSONB,                  -- pointer back to the source conversation turn
  hash_id_v2 TEXT                         -- 16-byte server-minted id (dual identity; legacy hash_id untouched)
);
-- Phase 1 hot-path indexes: recall filters to currently-valid rows; reconciliation groups by fact_key.
CREATE INDEX IF NOT EXISTS idx_memories_valid ON memories(id) WHERE invalid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memories_fact_key ON memories(fact_key) WHERE fact_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_hash_id_v2 ON memories(hash_id_v2) WHERE hash_id_v2 IS NOT NULL;

-- Memory 3.0 Phase 1 (migration 044): the C2 durable write outbox — replaces the
-- fire-and-forget embed/link/extract triad (errors were silently swallowed).
CREATE TABLE IF NOT EXISTS memory_write_jobs (
  id BIGSERIAL PRIMARY KEY,
  memory_id BIGINT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL CHECK (job_type IN ('embed', 'link', 'extract', 'reconcile', 'backfill_v2')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_write_jobs_claim ON memory_write_jobs(status, next_retry_at)
  WHERE status IN ('pending', 'failed');
CREATE INDEX IF NOT EXISTS idx_write_jobs_memory ON memory_write_jobs(memory_id);

-- Memory fragments: granular vector decomposition for precision retrieval
-- Each memory is split into semantic fragments (summary, content chunks, tag context)
-- so vector search matches against precise sub-memory content rather than the whole blob.
CREATE TABLE IF NOT EXISTS memory_fragments (
  id BIGSERIAL PRIMARY KEY,
  memory_id BIGINT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  fragment_type TEXT NOT NULL,            -- 'summary', 'content_chunk', 'tag_context'
  content TEXT NOT NULL,
  embedding vector(1024),
  embedding_vertex vector(1024),          -- shadow Vertex space for the GCP cutover (migration 040)
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- ENCRYPTION (PMP memory encryption-at-rest — see migration 021,
-- docs/pmp/memory-encryption-design.md §9). Owner-held envelope encryption.
-- ============================================================

-- Owner public-key registry. No private keys, ever.
CREATE TABLE IF NOT EXISTS encryption_keys (
  owner_wallet  TEXT PRIMARY KEY,
  x25519_pubkey TEXT NOT NULL,
  verifier_ct   TEXT NOT NULL,                 -- secretbox("clude-key-verifier-v1") under derived key (H2)
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Per-memory wrapped DEKs. Wrap = sealed box; wrap_pubkey is the ephemeral sender pubkey.
CREATE TABLE IF NOT EXISTS memory_dek_wraps (
  memory_id     BIGINT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  recipient     TEXT   NOT NULL,                 -- 'owner' | 'provider' | 'title_holder'
  wrapped_dek   TEXT   NOT NULL,                 -- base64(nonce || box(DEK))
  wrap_pubkey   TEXT   NOT NULL,                 -- base64 ephemeral sender X25519 pubkey
  holder_wallet TEXT,                            -- (034) names the title_holder; NULL for owner/provider
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT memory_dek_wraps_recipient_chk CHECK (recipient IN ('owner', 'provider', 'title_holder')),
  CONSTRAINT memory_dek_wraps_holder_chk CHECK ((recipient = 'title_holder') = (holder_wallet IS NOT NULL))
);
-- (036) holder-aware uniqueness: one owner + one provider per memory (NULLS NOT DISTINCT), and one
-- title_holder per (memory, holder) so a title sale's seller + buyer wraps coexist (RT7 additive).
CREATE UNIQUE INDEX IF NOT EXISTS uq_dek_wraps_identity
  ON memory_dek_wraps (memory_id, recipient, holder_wallet) NULLS NOT DISTINCT;
CREATE INDEX IF NOT EXISTS idx_dek_wraps_memory ON memory_dek_wraps(memory_id);

-- Dream logs: consolidation, reflection, emergence sessions
CREATE TABLE IF NOT EXISTS dream_logs (
  id BIGSERIAL PRIMARY KEY,
  session_type TEXT NOT NULL CHECK (session_type IN ('consolidation', 'reflection', 'emergence', 'compaction', 'decay', 'contradiction_resolution')),
  input_memory_ids BIGINT[] DEFAULT '{}',
  output TEXT NOT NULL,
  new_memories_created BIGINT[] DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for memory retrieval
CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type);
CREATE INDEX IF NOT EXISTS idx_memories_tags ON memories USING GIN(tags);
CREATE INDEX IF NOT EXISTS idx_memories_concepts ON memories USING GIN(concepts);
CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance DESC);
CREATE INDEX IF NOT EXISTS idx_memories_user ON memories(related_user);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_decay ON memories(decay_factor);
CREATE INDEX IF NOT EXISTS idx_memories_summary_trgm ON memories USING GIN(summary gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_memories_evidence ON memories USING GIN(evidence_ids);
CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(owner_wallet);
CREATE INDEX IF NOT EXISTS idx_memories_event_date ON memories(event_date) WHERE event_date IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_ts_summary ON memories USING GIN (ts_summary);
CREATE INDEX IF NOT EXISTS idx_memories_content_tokens ON memories USING GIN (content_tokens);
CREATE INDEX IF NOT EXISTS idx_memories_delegated ON memories(provider_delegated) WHERE encrypted = TRUE;

-- Vector similarity indexes (HNSW for fast approximate nearest neighbor)
CREATE INDEX IF NOT EXISTS idx_memories_embedding ON memories USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_fragments_embedding ON memory_fragments USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS idx_fragments_memory_id ON memory_fragments(memory_id);

-- Shadow Vertex-space HNSW indexes (GCP migration 040) — same params as the Voyage indexes
-- (006_hnsw_index.sql: m=16, ef_construction=128, ef_search=100). On a large existing table,
-- build these CONCURRENTLY out-of-band after the backfill instead (see migration 040 header).
CREATE INDEX IF NOT EXISTS memories_embedding_vertex_hnsw_idx ON memories USING hnsw (embedding_vertex vector_cosine_ops) WITH (m = 16, ef_construction = 128);
CREATE INDEX IF NOT EXISTS memory_fragments_embedding_vertex_hnsw_idx ON memory_fragments USING hnsw (embedding_vertex vector_cosine_ops) WITH (m = 16, ef_construction = 128);
ALTER INDEX memories_embedding_vertex_hnsw_idx SET (ef_search = 100);
ALTER INDEX memory_fragments_embedding_vertex_hnsw_idx SET (ef_search = 100);

CREATE INDEX IF NOT EXISTS idx_dream_logs_type ON dream_logs(session_type);
CREATE INDEX IF NOT EXISTS idx_dream_logs_created ON dream_logs(created_at DESC);

-- ============================================================
-- VECTOR SEARCH FUNCTIONS
-- Used by the hybrid retrieval system in memory.ts
-- ============================================================

-- Semantic search across memory-level embeddings with metadata filtering
CREATE OR REPLACE FUNCTION match_memories(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 10,
  filter_types text[] DEFAULT NULL,
  filter_user text DEFAULT NULL,
  min_decay float DEFAULT 0.1,
  filter_owner text DEFAULT NULL,
  filter_tags text[] DEFAULT NULL
)
RETURNS TABLE (id bigint, similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, (1 - (m.embedding <=> query_embedding))::float AS similarity
  FROM memories m
  WHERE m.embedding IS NOT NULL
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (filter_user IS NULL OR m.related_user = filter_user)
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
    AND (filter_tags IS NULL OR m.tags && filter_tags)
    AND (1 - (m.embedding <=> query_embedding)) > match_threshold
  ORDER BY m.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;

-- Temporal-aware semantic search with date range filtering (Exp 9)
-- Uses COALESCE(event_date, created_at) so memories with explicit event dates
-- are preferred, but all memories fall back to creation time.
CREATE OR REPLACE FUNCTION match_memories_temporal(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 20,
  start_date timestamptz DEFAULT NULL,
  end_date timestamptz DEFAULT NULL,
  filter_types text[] DEFAULT NULL,
  filter_user text DEFAULT NULL,
  min_decay float DEFAULT 0.1,
  filter_owner text DEFAULT NULL,
  filter_tags text[] DEFAULT NULL
)
RETURNS TABLE (id bigint, similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, (1 - (m.embedding <=> query_embedding))::float AS similarity
  FROM memories m
  WHERE m.embedding IS NOT NULL
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (filter_user IS NULL OR m.related_user = filter_user)
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
    AND (filter_tags IS NULL OR m.tags && filter_tags)
    AND (1 - (m.embedding <=> query_embedding)) > match_threshold
    AND (start_date IS NULL OR COALESCE(m.event_date, m.created_at) >= start_date)
    AND (end_date IS NULL OR COALESCE(m.event_date, m.created_at) <= end_date)
  ORDER BY m.embedding <=> query_embedding
  LIMIT match_count;
END;
$$;

-- BM25-ranked full-text search using tsvector/tsquery (Exp 8)
-- Replaces ilike-based keyword search with stemming and TF-IDF ranking.
-- Populate content_tokens from a transient plaintext arg (PostgREST can't express to_tsvector inline).
-- setweight 'B' mirrors the old combined ts_summary weighting (summary 'A' > content 'B').
CREATE OR REPLACE FUNCTION set_memory_content_tokens(p_memory_id bigint, p_text text)
RETURNS void LANGUAGE sql AS $$
  UPDATE memories
  SET content_tokens = CASE
        WHEN p_text IS NULL OR p_text = '' THEN NULL
        ELSE setweight(to_tsvector('english', p_text), 'B')
      END
  WHERE id = p_memory_id;
$$;

-- Atomic revoke: clear plaintext + drop the provider wrap in one transaction (encryption §7).
CREATE OR REPLACE FUNCTION revoke_memory(p_memory_id bigint, p_summary_ct text, p_embedding_ct text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memories SET
    summary = '',
    summary_ciphertext = p_summary_ct,
    embedding = NULL,
    embedding_ciphertext = NULLIF(p_embedding_ct, ''),
    content_tokens = NULL,
    provider_delegated = false
  WHERE id = p_memory_id;
  DELETE FROM memory_dek_wraps WHERE memory_id = p_memory_id AND recipient = 'provider';
  -- Fragment parity (migration 043): fragments hold plaintext + live embeddings,
  -- which kept revoked memories findable through the fragment lane.
  DELETE FROM memory_fragments WHERE memory_id = p_memory_id;
END;
$$;

-- Atomic re-delegate (encryption §7) — inverse of revoke_memory. Restores plaintext
-- summary/embedding, rebuilds content_tokens via the canonical builder, clears ciphertext
-- cols, sets provider_delegated=true, (re-)inserts the provider wrap. Caller passes decrypted
-- plaintext (it holds the validated DEK); plaintext is transient, not stored beyond columns.
CREATE OR REPLACE FUNCTION redelegate_memory(
  p_memory_id   bigint,
  p_summary     text,
  p_embedding   text,
  p_content     text,
  p_wrapped_dek text,
  p_wrap_pubkey text
)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE memories SET
    summary = p_summary,
    summary_ciphertext = NULL,
    embedding = NULLIF(p_embedding, '')::vector,
    embedding_ciphertext = NULL,
    provider_delegated = true
  WHERE id = p_memory_id;
  PERFORM set_memory_content_tokens(p_memory_id, p_content);
  INSERT INTO memory_dek_wraps (memory_id, recipient, wrapped_dek, wrap_pubkey)
  VALUES (p_memory_id, 'provider', p_wrapped_dek, p_wrap_pubkey)
  ON CONFLICT (memory_id, recipient) DO UPDATE
    SET wrapped_dek = EXCLUDED.wrapped_dek, wrap_pubkey = EXCLUDED.wrap_pubkey;
END;
$$;

CREATE OR REPLACE FUNCTION bm25_search_memories(
  search_query text,
  match_count int DEFAULT 20,
  min_decay float DEFAULT 0.1,
  filter_owner text DEFAULT NULL,
  filter_types text[] DEFAULT NULL,
  filter_tags text[] DEFAULT NULL
)
RETURNS TABLE (id bigint, rank float)
LANGUAGE plpgsql AS $$
DECLARE
  tsquery_val tsquery;
BEGIN
  tsquery_val := plainto_tsquery('english', search_query);
  IF tsquery_val IS NULL OR tsquery_val = ''::tsquery THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT m.id,
    (ts_rank_cd(COALESCE(m.ts_summary, ''::tsvector), tsquery_val, 32)
     + ts_rank_cd(COALESCE(m.content_tokens, ''::tsvector), tsquery_val, 32))::float AS rank
  FROM memories m
  WHERE (m.ts_summary @@ tsquery_val OR m.content_tokens @@ tsquery_val)
    AND m.decay_factor >= min_decay
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (filter_tags IS NULL OR m.tags && filter_tags)
  ORDER BY rank DESC
  LIMIT match_count;
END;
$$;

-- ============================================================
-- MEMORY ASSOCIATION GRAPH
-- Bidirectional, typed, weighted links between memories.
-- Enables multi-hop retrieval, conflict detection, and
-- associative reasoning (A-Mem / MAGMA / SYNAPSE inspired).
-- ============================================================

CREATE TABLE IF NOT EXISTS memory_links (
  id BIGSERIAL PRIMARY KEY,
  source_id BIGINT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  target_id BIGINT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  link_type TEXT NOT NULL CHECK (link_type IN (
    'supports',        -- evidence-backed
    'contradicts',     -- conflicting information
    'elaborates',      -- adds detail to existing memory
    'causes',          -- causal chain
    'follows',         -- temporal sequence
    'relates',         -- general semantic association
    'resolves',        -- contradiction resolution outcome
    'supersedes',      -- decisive replacement: new fact overrides an older one (Memory 3.0 C1, migration 044)
    'happens_before',  -- temporal ordering
    'happens_after',   -- temporal ordering
    'concurrent_with'  -- temporal co-occurrence
  )),
  strength REAL DEFAULT 0.5,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(source_id, target_id, link_type)
);

CREATE INDEX IF NOT EXISTS idx_links_source ON memory_links(source_id);
CREATE INDEX IF NOT EXISTS idx_links_target ON memory_links(target_id);
CREATE INDEX IF NOT EXISTS idx_links_type ON memory_links(link_type);
CREATE INDEX IF NOT EXISTS idx_links_strength ON memory_links(strength DESC);

-- 1-hop traversal: get all memories linked to a set of IDs (both directions)
CREATE OR REPLACE FUNCTION get_linked_memories(
  seed_ids BIGINT[],
  min_strength FLOAT DEFAULT 0.1,
  max_results INT DEFAULT 20,
  filter_owner TEXT DEFAULT NULL
)
RETURNS TABLE (
  memory_id BIGINT,
  linked_from BIGINT,
  link_type TEXT,
  strength FLOAT
)
LANGUAGE sql AS $$
  SELECT DISTINCT ON (ml.target_id, ml.link_type)
    ml.target_id AS memory_id,
    ml.source_id AS linked_from,
    ml.link_type,
    ml.strength::float
  FROM memory_links ml
  JOIN memories m ON m.id = ml.target_id
  WHERE ml.source_id = ANY(seed_ids)
    AND ml.target_id != ALL(seed_ids)
    AND ml.strength >= min_strength
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
  UNION
  SELECT DISTINCT ON (ml.source_id, ml.link_type)
    ml.source_id AS memory_id,
    ml.target_id AS linked_from,
    ml.link_type,
    ml.strength::float
  FROM memory_links ml
  JOIN memories m ON m.id = ml.source_id
  WHERE ml.target_id = ANY(seed_ids)
    AND ml.source_id != ALL(seed_ids)
    AND ml.strength >= min_strength
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
  ORDER BY strength DESC
  LIMIT max_results;
$$;

-- 2-hop traversal: from seeds, get connected memories up to depth 2
CREATE OR REPLACE FUNCTION get_memory_graph(
  seed_ids BIGINT[],
  min_strength FLOAT DEFAULT 0.2,
  max_results INT DEFAULT 30
)
RETURNS TABLE (
  memory_id BIGINT,
  hop INT,
  link_type TEXT,
  strength FLOAT
)
LANGUAGE plpgsql AS $$
DECLARE
  hop1_ids BIGINT[];
BEGIN
  RETURN QUERY
  SELECT g.memory_id, 1 AS hop, g.link_type, g.strength
  FROM get_linked_memories(seed_ids, min_strength, max_results) g;

  SELECT ARRAY_AGG(DISTINCT g.memory_id)
  INTO hop1_ids
  FROM get_linked_memories(seed_ids, min_strength, max_results) g;

  IF hop1_ids IS NOT NULL AND array_length(hop1_ids, 1) > 0 THEN
    RETURN QUERY
    SELECT g2.memory_id, 2 AS hop, g2.link_type, g2.strength * 0.5 AS strength
    FROM get_linked_memories(hop1_ids, min_strength, max_results / 2) g2
    WHERE g2.memory_id != ALL(seed_ids)
      AND g2.memory_id != ALL(hop1_ids);
  END IF;
END;
$$;

-- Hebbian reinforcement: boost link strength for co-retrieved memories
CREATE OR REPLACE FUNCTION boost_link_strength(
  memory_ids BIGINT[],
  boost_amount FLOAT DEFAULT 0.05
)
RETURNS INTEGER
LANGUAGE plpgsql AS $$
DECLARE affected INTEGER;
BEGIN
  UPDATE memory_links
  SET strength = LEAST(1.0, strength + boost_amount)
  WHERE source_id = ANY(memory_ids)
    AND target_id = ANY(memory_ids);
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;

-- Find unresolved contradiction pairs (no 'resolves' link spanning both memories)
CREATE OR REPLACE FUNCTION get_unresolved_contradictions(
  max_pairs INT DEFAULT 3,
  filter_owner TEXT DEFAULT NULL
)
RETURNS TABLE (
  link_id BIGINT,
  source_id BIGINT,
  target_id BIGINT,
  strength FLOAT
)
LANGUAGE sql AS $$
  SELECT
    ml.id AS link_id,
    ml.source_id,
    ml.target_id,
    ml.strength::float
  FROM memory_links ml
  JOIN memories ms ON ms.id = ml.source_id AND ms.decay_factor > 0.1
  JOIN memories mt ON mt.id = ml.target_id AND mt.decay_factor > 0.1
  WHERE ml.link_type = 'contradicts'
    AND (filter_owner IS NULL OR ms.owner_wallet = filter_owner)
    AND (filter_owner IS NULL OR mt.owner_wallet = filter_owner)
    AND NOT EXISTS (
      SELECT 1 FROM memory_links r1
      JOIN memory_links r2 ON r1.source_id = r2.source_id
      WHERE r1.link_type = 'resolves'
        AND r2.link_type = 'resolves'
        AND r1.target_id = ml.source_id
        AND r2.target_id = ml.target_id
    )
  ORDER BY ml.strength DESC, ml.created_at DESC
  LIMIT max_pairs;
$$;

-- Fragment-level semantic search with deduplication to parent memory.
-- Returns the highest similarity fragment per memory, enabling precision
-- matching against individual facts/sentences rather than whole memories.
CREATE OR REPLACE FUNCTION match_memory_fragments(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 10,
  filter_owner text DEFAULT NULL,
  min_decay float DEFAULT 0.0,
  filter_types text[] DEFAULT NULL
)
RETURNS TABLE (memory_id bigint, max_similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT f.memory_id, MAX((1 - (f.embedding <=> query_embedding))::float) AS max_similarity
  FROM memory_fragments f
  JOIN memories m ON m.id = f.memory_id
  WHERE f.embedding IS NOT NULL
    AND (1 - (f.embedding <=> query_embedding)) > match_threshold
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
  GROUP BY f.memory_id
  ORDER BY max_similarity DESC
  LIMIT match_count;
END;
$$;

-- ============================================================
-- SHADOW VERTEX RECALL FUNCTIONS (GCP migration 040)
-- BYTE-IDENTICAL to match_memories / match_memories_temporal / match_memory_fragments
-- above (keep the pairs in sync), except each reads the shadow embedding_vertex column.
-- Dormant until EMBEDDING_ACTIVE=vertex routes recall here via vectorRpcName().
-- ============================================================

CREATE OR REPLACE FUNCTION match_memories_vertex(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 10,
  filter_types text[] DEFAULT NULL,
  filter_user text DEFAULT NULL,
  min_decay float DEFAULT 0.1,
  filter_owner text DEFAULT NULL,
  filter_tags text[] DEFAULT NULL
)
RETURNS TABLE (id bigint, similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, (1 - (m.embedding_vertex <=> query_embedding))::float AS similarity
  FROM memories m
  WHERE m.embedding_vertex IS NOT NULL
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (filter_user IS NULL OR m.related_user = filter_user)
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
    AND (filter_tags IS NULL OR m.tags && filter_tags)
    AND (1 - (m.embedding_vertex <=> query_embedding)) > match_threshold
  ORDER BY m.embedding_vertex <=> query_embedding
  LIMIT match_count;
END;
$$;

CREATE OR REPLACE FUNCTION match_memories_temporal_vertex(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 20,
  start_date timestamptz DEFAULT NULL,
  end_date timestamptz DEFAULT NULL,
  filter_types text[] DEFAULT NULL,
  filter_user text DEFAULT NULL,
  min_decay float DEFAULT 0.1,
  filter_owner text DEFAULT NULL,
  filter_tags text[] DEFAULT NULL
)
RETURNS TABLE (id bigint, similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, (1 - (m.embedding_vertex <=> query_embedding))::float AS similarity
  FROM memories m
  WHERE m.embedding_vertex IS NOT NULL
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (filter_user IS NULL OR m.related_user = filter_user)
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
    AND (filter_tags IS NULL OR m.tags && filter_tags)
    AND (1 - (m.embedding_vertex <=> query_embedding)) > match_threshold
    AND (start_date IS NULL OR COALESCE(m.event_date, m.created_at) >= start_date)
    AND (end_date IS NULL OR COALESCE(m.event_date, m.created_at) <= end_date)
  ORDER BY m.embedding_vertex <=> query_embedding
  LIMIT match_count;
END;
$$;

CREATE OR REPLACE FUNCTION match_memory_fragments_vertex(
  query_embedding vector(1024),
  match_threshold float DEFAULT 0.3,
  match_count int DEFAULT 10,
  filter_owner text DEFAULT NULL,
  min_decay float DEFAULT 0.0,
  filter_types text[] DEFAULT NULL
)
RETURNS TABLE (memory_id bigint, max_similarity float)
LANGUAGE plpgsql AS $$
BEGIN
  RETURN QUERY
  SELECT f.memory_id, MAX((1 - (f.embedding_vertex <=> query_embedding))::float) AS max_similarity
  FROM memory_fragments f
  JOIN memories m ON m.id = f.memory_id
  WHERE f.embedding_vertex IS NOT NULL
    AND (1 - (f.embedding_vertex <=> query_embedding)) > match_threshold
    AND m.decay_factor >= min_decay
    AND (filter_types IS NULL OR m.memory_type = ANY(filter_types))
    AND (
      filter_owner IS NULL
      OR (filter_owner = '__BOT_OWN__' AND m.owner_wallet IS NULL)
      OR m.owner_wallet = filter_owner
    )
  GROUP BY f.memory_id
  ORDER BY max_similarity DESC
  LIMIT match_count;
END;
$$;

-- ============================================================
-- AGENT DASHBOARD: Orchestration & Monitoring
-- Multi-agent registry, task management, activity audit log
-- ============================================================

-- Agent registry
CREATE TABLE IF NOT EXISTS dashboard_agents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  type TEXT DEFAULT 'claude_code' CHECK (type IN ('claude_code', 'script', 'webhook', 'clude_bot', 'content', 'research', 'dev', 'testing', 'design_audit', 'customer_journey')),
  status TEXT DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'paused', 'error')),
  description TEXT,
  config JSONB DEFAULT '{}',
  heartbeat_url TEXT,
  heartbeat_interval_ms INTEGER DEFAULT 300000,
  last_heartbeat_at TIMESTAMPTZ,
  budget_monthly_usd NUMERIC(10,2) DEFAULT 0,
  budget_used_usd NUMERIC(10,2) DEFAULT 0,
  budget_reset_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dashboard_agents_status ON dashboard_agents(status);
CREATE INDEX IF NOT EXISTS idx_dashboard_agents_type ON dashboard_agents(type);

-- Task/ticket system
CREATE TABLE IF NOT EXISTS dashboard_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES dashboard_agents(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'completed', 'failed', 'cancelled')),
  priority TEXT DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'critical')),
  parent_task_id UUID REFERENCES dashboard_tasks(id) ON DELETE SET NULL,
  metadata JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_dashboard_tasks_agent ON dashboard_tasks(agent_id);
CREATE INDEX IF NOT EXISTS idx_dashboard_tasks_status ON dashboard_tasks(status);
CREATE INDEX IF NOT EXISTS idx_dashboard_tasks_priority ON dashboard_tasks(priority);

-- Immutable activity/audit log
CREATE TABLE IF NOT EXISTS dashboard_activity (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID REFERENCES dashboard_agents(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  details JSONB DEFAULT '{}',
  cost_usd NUMERIC(10,4) DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dashboard_activity_agent ON dashboard_activity(agent_id);
CREATE INDEX IF NOT EXISTS idx_dashboard_activity_action ON dashboard_activity(action);
CREATE INDEX IF NOT EXISTS idx_dashboard_activity_created ON dashboard_activity(created_at DESC);

-- ============================================================
-- Chat Billing: balances, top-ups, per-message usage
-- ============================================================

CREATE TABLE IF NOT EXISTS chat_balances (
  wallet_address TEXT PRIMARY KEY,
  balance_usdc NUMERIC(20,8) NOT NULL DEFAULT 0,
  total_deposited NUMERIC(20,8) NOT NULL DEFAULT 0,
  total_spent NUMERIC(20,8) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_topups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address TEXT NOT NULL,
  amount_usdc NUMERIC(20,8) NOT NULL,
  chain TEXT NOT NULL DEFAULT 'solana',
  tx_hash TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'failed')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  reference TEXT
);

CREATE INDEX IF NOT EXISTS idx_chat_topups_wallet ON chat_topups(wallet_address, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_topups_tx ON chat_topups(tx_hash);
CREATE INDEX IF NOT EXISTS idx_chat_topups_reference ON chat_topups(reference);

CREATE TABLE IF NOT EXISTS chat_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_address TEXT NOT NULL,
  conversation_id UUID REFERENCES chat_conversations(id) ON DELETE SET NULL,
  message_id UUID,
  model TEXT NOT NULL,
  tokens_prompt INTEGER,
  tokens_completion INTEGER,
  cost_usdc NUMERIC(20,8) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_usage_wallet ON chat_usage(wallet_address, created_at DESC);

-- ─────────── Wiki pack installations (PR #138) ───────────
-- Tracks which wiki packs (Workspace, Compliance, Sales, future third-party
-- packs) each wallet has installed. Drives the topic rail in /wiki and the
-- auto-categorisation rules applied to incoming memories.

CREATE TABLE IF NOT EXISTS wiki_pack_installations (
  id BIGSERIAL PRIMARY KEY,
  owner_wallet TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  installed_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (owner_wallet, pack_id)
);

CREATE INDEX IF NOT EXISTS idx_wiki_pack_installations_owner
  ON wiki_pack_installations(owner_wallet);

-- ─────────── PMP tokenisation (migration 019) ───────────
-- Tokenisation columns on memories so each memory can carry a content hash
-- + compressed-NFT address on Solana. Content-bundle Pack registry and
-- Merkle-tree-aware join table for selective disclosure.
-- See packages/database/migrations/019_pmp_tokenisation.sql for full notes.

ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS content_hash TEXT,
  ADD COLUMN IF NOT EXISTS cnft_address TEXT,
  ADD COLUMN IF NOT EXISTS cnft_tree TEXT,
  ADD COLUMN IF NOT EXISTS cnft_leaf_index BIGINT,
  ADD COLUMN IF NOT EXISTS cnft_tx_sig TEXT,
  ADD COLUMN IF NOT EXISTS tokenization_status TEXT
    CHECK (tokenization_status IN ('pending', 'minted', 'skipped', 'failed')),
  ADD COLUMN IF NOT EXISTS tokenized_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_memories_content_hash
  ON memories(content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_cnft_address
  ON memories(cnft_address) WHERE cnft_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memories_tok_status
  ON memories(tokenization_status)
  WHERE tokenization_status IN ('pending', 'failed');

CREATE TABLE IF NOT EXISTS cnft_trees (
  tree_address TEXT PRIMARY KEY,
  capacity INTEGER NOT NULL,
  current_leaves INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cnft_trees_active
  ON cnft_trees(is_active) WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS memory_packs (
  pack_id TEXT PRIMARY KEY,
  manifest_id TEXT,
  author_wallet TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  version TEXT NOT NULL,
  memory_count INTEGER NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  merkle_root TEXT,
  pack_token_address TEXT,
  pack_token_tx_sig TEXT,
  pack_schema_version SMALLINT DEFAULT 1,
  gate_uri TEXT,
  tokenized_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_memory_packs_author
  ON memory_packs(author_wallet);
CREATE INDEX IF NOT EXISTS idx_memory_packs_published
  ON memory_packs(published_at) WHERE published_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memory_packs_token
  ON memory_packs(pack_token_address) WHERE pack_token_address IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_pack_contents (
  pack_id TEXT NOT NULL REFERENCES memory_packs(pack_id) ON DELETE CASCADE,
  memory_id BIGINT NOT NULL REFERENCES memories(id) ON DELETE RESTRICT,
  leaf_index INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  PRIMARY KEY (pack_id, memory_id),
  UNIQUE (pack_id, leaf_index)
);

CREATE INDEX IF NOT EXISTS idx_memory_pack_contents_memory
  ON memory_pack_contents(memory_id);

-- ─────────── PMP batch tokenisation (migration 020) ───────────
-- The backfill commits memories in batches: one Merkle root on-chain for
-- many memories. This table records each batch so a memory's inclusion
-- proof can be regenerated (memories.cnft_tree holds the batch merkle_root).

CREATE TABLE IF NOT EXISTS memory_batches (
  batch_id          TEXT PRIMARY KEY,
  merkle_root       TEXT NOT NULL,
  memory_count      INTEGER NOT NULL,
  leaves            JSONB NOT NULL,
  commitment_asset  TEXT,
  commitment_tx_sig TEXT,
  chain             TEXT NOT NULL DEFAULT 'solana',
  created_at        TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_batches_root
  ON memory_batches(merkle_root);

-- Keep this last: closes every table above to Supabase's public keys (see migrations/047). Clude uses
-- the service key, which is not affected.
DO $$
DECLARE
  t regclass;
BEGIN
  FOR t IN
    SELECT c.oid::regclass
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p')
      AND NOT c.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
