-- 050: Clude Memory API
--
-- The paid API other companies build on. A customer (account) stores short facts about the people
-- who use the customer's own app. These tables are separate from `memories` on purpose:
--
--   * A person's facts are returned only when that person is named. There is no way to ask for
--     "everyone's" facts, so one end user can never see another's.
--   * Facts stay until someone deletes them. Deleting removes the text and its history for good.
--   * Nothing here is ever written to a blockchain.
--
-- Every read and write goes through the functions below, so a forgotten filter in application code
-- cannot break these rules. Only the service role may call them. Safe to run more than once.

CREATE EXTENSION IF NOT EXISTS vector;

-- ── Tables ──────────────────────────────────────────────────────────────────────────────────────

-- One row per customer. The allowance is stored here, not looked up by plan name, so a single
-- customer can be given a special deal and price changes do not touch existing customers.
CREATE TABLE IF NOT EXISTS platform_accounts (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  login_id               TEXT NOT NULL UNIQUE,
  plan                   TEXT NOT NULL DEFAULT 'free',
  adds_per_month         INTEGER NOT NULL CHECK (adds_per_month >= 0),
  searches_per_month     INTEGER NOT NULL CHECK (searches_per_month >= 0),
  max_memories           INTEGER NOT NULL CHECK (max_memories >= 0),
  memories_stored        INTEGER NOT NULL DEFAULT 0,
  -- The monthly allowance starts again on this day of each month.
  usage_anchor           TIMESTAMPTZ NOT NULL DEFAULT now(),
  stripe_customer_id     TEXT UNIQUE,
  stripe_subscription_id TEXT UNIQUE,
  subscription_status    TEXT,
  -- Set when the customer has cancelled: the paid plan ends here.
  subscription_ends_at   TIMESTAMPTZ,
  -- Goes up with every change that comes from the payment provider, so that two notices arriving at
  -- the same moment cannot overwrite each other.
  billing_version        INTEGER NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keys are kept only as a SHA-256 fingerprint. `hint` is the harmless start of the key, for lists.
CREATE TABLE IF NOT EXISTS platform_api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   UUID NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  hint         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS platform_api_keys_account ON platform_api_keys (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_usage (
  account_id    UUID NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
  period_start  TIMESTAMPTZ NOT NULL,
  adds          INTEGER NOT NULL DEFAULT 0,
  searches      INTEGER NOT NULL DEFAULT 0,
  -- What the fact step used, so the real cost of each customer is known.
  input_tokens  BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period_start)
);

-- '' means "not given". A row with user_id = '' belongs to no single person, for example something
-- an agent knows itself.
CREATE TABLE IF NOT EXISTS platform_memories (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL DEFAULT '',
  agent_id   TEXT NOT NULL DEFAULT '',
  app_id     TEXT NOT NULL DEFAULT '',
  run_id     TEXT NOT NULL DEFAULT '',
  memory     TEXT NOT NULL CHECK (char_length(memory) BETWEEN 1 AND 8000),
  event_date DATE,
  metadata   JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  embedding  vector(1024),
  -- For finding exact words. Of a long text only the start, because every search reads all of them.
  words      TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', left(memory, 1000))) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_id <> '' OR agent_id <> '' OR app_id <> '' OR run_id <> '')
);
-- The same sentence is stored once per person (and agent, app, run).
CREATE UNIQUE INDEX IF NOT EXISTS platform_memories_once
  ON platform_memories (account_id, user_id, agent_id, app_id, run_id, md5(memory));
CREATE INDEX IF NOT EXISTS platform_memories_newest
  ON platform_memories (account_id, user_id, created_at DESC, id DESC);
-- There is no approximate vector index on purpose: every search is limited to one person, so
-- comparing against all of that person's facts is fast and never misses one.

-- What a memory said before each change. Goes away together with the memory.
CREATE TABLE IF NOT EXISTS platform_memory_history (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  memory_id  UUID NOT NULL REFERENCES platform_memories(id) ON DELETE CASCADE,
  old_memory TEXT NOT NULL,
  new_memory TEXT NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS platform_memory_history_memory ON platform_memory_history (memory_id, id);

-- ── Allowance ───────────────────────────────────────────────────────────────────────────────────

-- Start of the monthly period that contains p_at. An account that began on the 31st starts again on
-- the last day of shorter months, like a card subscription does.
CREATE OR REPLACE FUNCTION platform_period_start(p_anchor TIMESTAMPTZ, p_at TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions
AS $$
  WITH t AS (
    SELECT p_anchor AT TIME ZONE 'UTC' AS anchor,
           GREATEST(p_at, p_anchor) AT TIME ZONE 'UTC' AS moment
  ), n AS (
    SELECT anchor, moment,
           ((EXTRACT(YEAR FROM moment) - EXTRACT(YEAR FROM anchor)) * 12
             + EXTRACT(MONTH FROM moment) - EXTRACT(MONTH FROM anchor))::int AS months
    FROM t
  )
  SELECT (CASE WHEN anchor + make_interval(months => months) > moment
               THEN anchor + make_interval(months => months - 1)
               ELSE anchor + make_interval(months => months) END) AT TIME ZONE 'UTC'
  FROM n
$$;

-- The first moment after the period that contains p_at.
CREATE OR REPLACE FUNCTION platform_period_end(p_anchor TIMESTAMPTZ, p_at TIMESTAMPTZ)
RETURNS TIMESTAMPTZ
LANGUAGE sql IMMUTABLE
SET search_path = public, extensions
AS $$
  SELECT MIN(candidate) FROM (
    SELECT ((p_anchor AT TIME ZONE 'UTC') + make_interval(months => m)) AT TIME ZONE 'UTC' AS candidate
    FROM generate_series(
      GREATEST(0, ((EXTRACT(YEAR FROM p_at AT TIME ZONE 'UTC') - EXTRACT(YEAR FROM p_anchor AT TIME ZONE 'UTC')) * 12
        + EXTRACT(MONTH FROM p_at AT TIME ZONE 'UTC') - EXTRACT(MONTH FROM p_anchor AT TIME ZONE 'UTC'))::int),
      GREATEST(0, ((EXTRACT(YEAR FROM p_at AT TIME ZONE 'UTC') - EXTRACT(YEAR FROM p_anchor AT TIME ZONE 'UTC')) * 12
        + EXTRACT(MONTH FROM p_at AT TIME ZONE 'UTC') - EXTRACT(MONTH FROM p_anchor AT TIME ZONE 'UTC'))::int) + 1
    ) AS m
  ) c
  WHERE candidate > GREATEST(p_at, p_anchor)
$$;

-- Where an account stands this month.
CREATE OR REPLACE FUNCTION platform_standing(p_account UUID)
RETURNS TABLE (
  plan TEXT, adds_used INTEGER, adds_per_month INTEGER, searches_used INTEGER, searches_per_month INTEGER,
  memories_stored INTEGER, max_memories INTEGER, period_start TIMESTAMPTZ, resets_at TIMESTAMPTZ
)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  SELECT a.plan, COALESCE(u.adds, 0), a.adds_per_month, COALESCE(u.searches, 0), a.searches_per_month,
         a.memories_stored, a.max_memories,
         platform_period_start(a.usage_anchor, now()), platform_period_end(a.usage_anchor, now())
  FROM platform_accounts a
  LEFT JOIN platform_usage u
    ON u.account_id = a.id AND u.period_start = platform_period_start(a.usage_anchor, now())
  WHERE a.id = p_account
$$;

-- For 'add' and 'search', take one from the monthly allowance. Checking and counting is one step, so
-- many calls at once can never go over it. Without a kind it only says where the account stands.
CREATE OR REPLACE FUNCTION platform_take(p_account UUID, p_kind TEXT DEFAULT NULL)
RETURNS TABLE (
  account_id UUID, plan TEXT, allowed BOOLEAN, used INTEGER, monthly_limit INTEGER,
  memories_stored INTEGER, max_memories INTEGER, period_start TIMESTAMPTZ, resets_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
DECLARE
  v_account platform_accounts%ROWTYPE;
  v_start   TIMESTAMPTZ;
  v_limit   INTEGER;
  v_used    INTEGER;
  v_ok      BOOLEAN := TRUE;
BEGIN
  SELECT a.* INTO v_account FROM platform_accounts a WHERE a.id = p_account;
  IF NOT FOUND THEN RETURN; END IF;
  v_start := platform_period_start(v_account.usage_anchor, now());

  IF p_kind = 'add' THEN
    v_limit := v_account.adds_per_month;
    IF v_limit > 0 THEN
      INSERT INTO platform_usage AS u (account_id, period_start, adds) VALUES (p_account, v_start, 1)
      ON CONFLICT ON CONSTRAINT platform_usage_pkey DO UPDATE SET adds = u.adds + 1 WHERE u.adds < v_limit
      RETURNING u.adds INTO v_used;
    END IF;
  ELSIF p_kind = 'search' THEN
    v_limit := v_account.searches_per_month;
    IF v_limit > 0 THEN
      INSERT INTO platform_usage AS u (account_id, period_start, searches) VALUES (p_account, v_start, 1)
      ON CONFLICT ON CONSTRAINT platform_usage_pkey DO UPDATE SET searches = u.searches + 1 WHERE u.searches < v_limit
      RETURNING u.searches INTO v_used;
    END IF;
  ELSIF p_kind IS NOT NULL THEN
    RAISE EXCEPTION 'unknown kind %', p_kind;
  END IF;

  -- Nothing written back means the allowance is used up.
  IF p_kind IS NOT NULL AND v_used IS NULL THEN
    v_ok := FALSE;
    v_used := v_limit;
  END IF;

  RETURN QUERY SELECT v_account.id, v_account.plan, v_ok, COALESCE(v_used, 0), v_limit, v_account.memories_stored,
                      v_account.max_memories, v_start, platform_period_end(v_account.usage_anchor, now());
END
$$;

-- The same for a caller who shows a key. No row back = the key does not exist or was revoked.
CREATE OR REPLACE FUNCTION platform_open(p_key_hash TEXT, p_kind TEXT DEFAULT NULL)
RETURNS TABLE (
  account_id UUID, plan TEXT, allowed BOOLEAN, used INTEGER, monthly_limit INTEGER,
  memories_stored INTEGER, max_memories INTEGER, period_start TIMESTAMPTZ, resets_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
DECLARE
  k RECORD;
BEGIN
  SELECT key.id, key.account_id AS account, key.last_used_at INTO k
    FROM platform_api_keys key WHERE key.key_hash = p_key_hash AND key.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;

  -- Once a minute is enough for "last used", and keeps busy keys from rewriting the row each call.
  IF k.last_used_at IS NULL OR k.last_used_at < now() - INTERVAL '1 minute' THEN
    UPDATE platform_api_keys SET last_used_at = now() WHERE platform_api_keys.id = k.id;
  END IF;

  RETURN QUERY SELECT * FROM platform_take(k.account, p_kind);
END
$$;

-- Give one back when a call failed on our side: customers pay only for calls that worked.
CREATE OR REPLACE FUNCTION platform_give_back(p_account UUID, p_period_start TIMESTAMPTZ, p_kind TEXT)
RETURNS VOID
LANGUAGE sql
SET search_path = public, extensions
AS $$
  UPDATE platform_usage
     SET adds     = GREATEST(0, adds     - CASE WHEN p_kind = 'add'    THEN 1 ELSE 0 END),
         searches = GREATEST(0, searches - CASE WHEN p_kind = 'search' THEN 1 ELSE 0 END)
   WHERE account_id = p_account AND period_start = p_period_start
$$;

CREATE OR REPLACE FUNCTION platform_count_tokens(p_account UUID, p_period_start TIMESTAMPTZ, p_input BIGINT, p_output BIGINT)
RETURNS VOID
LANGUAGE sql
SET search_path = public, extensions
AS $$
  UPDATE platform_usage SET input_tokens = input_tokens + p_input, output_tokens = output_tokens + p_output
   WHERE account_id = p_account AND period_start = p_period_start
$$;

-- ── Writing ─────────────────────────────────────────────────────────────────────────────────────

-- What an add compares a new conversation with, and may change. With a person given that is everything
-- about this person, narrowed down by the other names given. Without a person every name has to match,
-- because two runs may well be two different visitors.
-- Up to p_max facts: the newest, or the ones closest to the given vectors (p_near: a JSON list of
-- vectors). `more` tells the caller that there are more than p_max.
CREATE OR REPLACE FUNCTION platform_known(
  p_account UUID, p_user TEXT, p_agent TEXT, p_app TEXT, p_run TEXT, p_max INTEGER, p_near JSONB DEFAULT NULL
)
RETURNS TABLE (id UUID, memory TEXT, event_date DATE, more BOOLEAN)
LANGUAGE plpgsql STABLE
SET search_path = public, extensions
SET plan_cache_mode = force_custom_plan -- the best plan depends on which names are given
AS $$
DECLARE
  v_any_agent BOOLEAN := p_user <> '' AND p_agent = '';
  v_any_app   BOOLEAN := p_user <> '' AND p_app = '';
  v_any_run   BOOLEAN := p_user <> '' AND p_run = '';
  v_more      BOOLEAN;
BEGIN
  SELECT count(*) > p_max INTO v_more FROM (
    SELECT 1 FROM platform_memories m
     WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
       AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run)
     LIMIT p_max + 1
  ) t;

  IF p_near IS NULL OR jsonb_array_length(p_near) = 0 THEN
    RETURN QUERY
      SELECT m.id, m.memory, m.event_date, v_more FROM platform_memories m
       WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
         AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run)
       ORDER BY m.created_at DESC, m.id DESC LIMIT p_max;
    RETURN;
  END IF;

  -- The closest to each vector, then the second closest to each, and so on until the list is full, so
  -- that one topic of the conversation cannot crowd out the others.
  RETURN QUERY
    -- MATERIALIZED: read each vector once, not again for every memory it is compared with.
    WITH near AS MATERIALIZED (SELECT value::text::vector(1024) AS v FROM jsonb_array_elements(p_near)),
    hits AS (
      SELECT x.id, MIN(x.place) AS place, MIN(x.distance) AS distance
        FROM near CROSS JOIN LATERAL (
          SELECT c.id, c.distance, row_number() OVER (ORDER BY c.distance) AS place FROM (
            SELECT mine.id, mine.embedding <=> near.v AS distance FROM (
              SELECT m.id, m.embedding FROM platform_memories m
               WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
                 AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run) AND m.embedding IS NOT NULL
               ORDER BY m.created_at DESC, m.id DESC LIMIT 20000 -- as in platform_search
            ) mine
             ORDER BY mine.embedding <=> near.v LIMIT p_max
          ) c
        ) x
       GROUP BY x.id ORDER BY 2, 3 LIMIT p_max
    )
    SELECT m.id, m.memory, m.event_date, v_more FROM hits JOIN platform_memories m ON m.id = hits.id
     ORDER BY hits.place, hits.distance;
END
$$;

-- Apply a list of changes to one person's memory, all or nothing.
--   {"op":"add",     "memory", "event_date", "metadata", "embedding"}
--   {"op":"replace", "id", "seen", …same}   "seen" is the text the decision was based on
--   {"op":"forget",  "id"}
-- Only what platform_known shows under the same names can be replaced or forgotten. A replace whose
-- target has changed or gone since it was read is stored as a new memory instead, so nothing is ever
-- overwritten blindly.
CREATE OR REPLACE FUNCTION platform_apply(
  p_account UUID, p_user TEXT, p_agent TEXT, p_app TEXT, p_run TEXT, p_changes JSONB
)
RETURNS TABLE (event TEXT, id UUID, memory TEXT, previous_memory TEXT, event_date DATE)
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
DECLARE
  c        JSONB;
  v_op     TEXT;
  v_text   TEXT;
  v_date   DATE;
  v_meta   JSONB;
  v_vector vector(1024);
  v_target platform_memories%ROWTYPE;
  v_twin   UUID;
  v_new    UUID;
  v_stored INTEGER;
  v_max    INTEGER;
  v_delta  INTEGER := 0;
BEGIN
  -- One writer at a time per customer: keeps the stored count exact and the checks below honest.
  SELECT a.memories_stored, a.max_memories INTO v_stored, v_max
    FROM platform_accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown account'; END IF;

  FOR c IN SELECT value FROM jsonb_array_elements(p_changes) LOOP
    v_op     := c->>'op';
    v_text   := c->>'memory';
    v_date   := (c->>'event_date')::date;
    v_meta   := COALESCE(NULLIF(c->'metadata', 'null'::jsonb), '{}'::jsonb);
    v_vector := CASE WHEN jsonb_typeof(c->'embedding') = 'array' THEN (c->'embedding')::text::vector(1024) END;
    v_target := NULL;

    IF v_op IN ('replace', 'forget') THEN
      SELECT m.* INTO v_target FROM platform_memories m
       WHERE m.id = (c->>'id')::uuid AND m.account_id = p_account AND m.user_id = p_user
         AND (m.agent_id = p_agent OR (p_user <> '' AND p_agent = ''))
         AND (m.app_id = p_app OR (p_user <> '' AND p_app = ''))
         AND (m.run_id = p_run OR (p_user <> '' AND p_run = ''));
    END IF;

    IF v_op = 'forget' THEN
      IF v_target.id IS NOT NULL THEN
        DELETE FROM platform_memories m WHERE m.id = v_target.id;
        v_delta := v_delta - 1;
        RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, v_target.event_date;
      END IF;
      CONTINUE;
    END IF;

    IF v_op = 'replace' AND v_target.id IS NOT NULL AND v_target.memory = c->>'seen' THEN
      -- The new sentence may already be there as its own memory: then only the outdated one goes.
      SELECT m.id INTO v_twin FROM platform_memories m
       WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = v_target.agent_id
         AND m.app_id = v_target.app_id AND m.run_id = v_target.run_id
         AND md5(m.memory) = md5(v_text) AND m.id <> v_target.id;
      IF v_twin IS NOT NULL THEN
        DELETE FROM platform_memories m WHERE m.id = v_target.id;
        v_delta := v_delta - 1;
        RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, v_target.event_date;
        CONTINUE;
      END IF;
      UPDATE platform_memories m
         SET memory = v_text, event_date = v_date, metadata = m.metadata || v_meta, embedding = v_vector,
             updated_at = now()
       WHERE m.id = v_target.id;
      IF v_text <> v_target.memory THEN
        INSERT INTO platform_memory_history (memory_id, old_memory, new_memory)
          VALUES (v_target.id, v_target.memory, v_text);
      END IF;
      RETURN QUERY SELECT 'UPDATE'::text, v_target.id, v_text, v_target.memory, v_date;
      CONTINUE;
    END IF;

    IF v_op NOT IN ('add', 'replace') THEN RAISE EXCEPTION 'unknown op %', v_op; END IF;

    v_new := NULL;
    INSERT INTO platform_memories AS m
        (account_id, user_id, agent_id, app_id, run_id, memory, event_date, metadata, embedding)
      VALUES (p_account, p_user, p_agent, p_app, p_run, v_text, v_date, v_meta, v_vector)
      ON CONFLICT DO NOTHING RETURNING m.id INTO v_new;
    IF v_new IS NOT NULL THEN
      v_delta := v_delta + 1;
      IF v_stored + v_delta > v_max THEN
        RAISE EXCEPTION 'storage_full' USING ERRCODE = 'P0001';
      END IF;
      RETURN QUERY SELECT 'ADD'::text, v_new, v_text, NULL::text, v_date;
    ELSE
      RETURN QUERY SELECT 'NONE'::text, m.id, m.memory, NULL::text, m.event_date FROM platform_memories m
        WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = p_agent AND m.app_id = p_app
          AND m.run_id = p_run AND md5(m.memory) = md5(v_text);
    END IF;
  END LOOP;

  IF v_delta <> 0 THEN
    UPDATE platform_accounts a SET memories_stored = GREATEST(0, a.memories_stored + v_delta), updated_at = now()
     WHERE a.id = p_account;
  END IF;
END
$$;

-- Change one memory by hand. NULL leaves a field as it is.
CREATE OR REPLACE FUNCTION platform_update(
  p_account UUID, p_id UUID, p_memory TEXT, p_embedding vector(1024), p_metadata JSONB
)
RETURNS SETOF platform_memories
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
DECLARE
  v_old platform_memories%ROWTYPE;
BEGIN
  SELECT m.* INTO v_old FROM platform_memories m WHERE m.id = p_id AND m.account_id = p_account FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE platform_memories m
     SET memory     = COALESCE(p_memory, m.memory),
         embedding  = CASE WHEN p_memory IS NULL OR p_memory = m.memory THEN m.embedding ELSE p_embedding END,
         metadata   = COALESCE(p_metadata, m.metadata),
         updated_at = now()
   WHERE m.id = p_id;
  IF p_memory IS NOT NULL AND p_memory <> v_old.memory THEN
    INSERT INTO platform_memory_history (memory_id, old_memory, new_memory) VALUES (p_id, v_old.memory, p_memory);
  END IF;
  RETURN QUERY SELECT m.* FROM platform_memories m WHERE m.id = p_id;
END
$$;

-- Delete one memory (p_id), or everything that matches the names given. As everywhere else, leaving
-- out the person means "memories that belong to no single person", never "everyone".
CREATE OR REPLACE FUNCTION platform_delete(
  p_account UUID, p_id UUID DEFAULT NULL,
  p_user TEXT DEFAULT '', p_agent TEXT DEFAULT '', p_app TEXT DEFAULT '', p_run TEXT DEFAULT ''
)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, extensions
AS $$
DECLARE
  v_gone INTEGER;
BEGIN
  IF p_id IS NULL AND p_user = '' AND p_agent = '' AND p_app = '' AND p_run = '' THEN
    RAISE EXCEPTION 'nothing named to delete';
  END IF;
  PERFORM 1 FROM platform_accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF p_id IS NOT NULL THEN
    DELETE FROM platform_memories m WHERE m.id = p_id AND m.account_id = p_account;
  ELSE
    DELETE FROM platform_memories m
     WHERE m.account_id = p_account AND m.user_id = p_user
       AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
       AND (p_run = '' OR m.run_id = p_run);
  END IF;
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  IF v_gone > 0 THEN
    UPDATE platform_accounts a SET memories_stored = GREATEST(0, a.memories_stored - v_gone), updated_at = now()
     WHERE a.id = p_account;
  END IF;
  RETURN v_gone;
END
$$;

-- ── Reading ─────────────────────────────────────────────────────────────────────────────────────

-- The memories that best answer p_query. The score runs from 0 to 1: closeness in meaning, lifted
-- when the memory contains the question's own rare words (names, order numbers), which vectors are
-- bad at. Words this person's memories do not know at all are left out of the word score.
CREATE OR REPLACE FUNCTION platform_search(
  p_account UUID, p_user TEXT, p_agent TEXT, p_app TEXT, p_run TEXT,
  p_query TEXT, p_embedding vector(1024), p_metadata JSONB, p_limit INTEGER, p_min_score FLOAT8
)
RETURNS TABLE (
  id UUID, memory TEXT, score FLOAT8, user_id TEXT, agent_id TEXT, app_id TEXT, run_id TEXT,
  event_date DATE, metadata JSONB, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  WITH mine AS MATERIALIZED (
    SELECT m.id, m.words,
           GREATEST(0, COALESCE(1 - (m.embedding <=> p_embedding), 0))::float8 AS closeness
      FROM platform_memories m
     WHERE m.account_id = p_account AND m.user_id = p_user
       AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
       AND (p_run = '' OR m.run_id = p_run)
       AND (p_metadata IS NULL OR m.metadata @> p_metadata)
     -- Nobody has this many facts. The limit keeps one search from holding up the database.
     ORDER BY m.created_at DESC, m.id DESC LIMIT 20000
  ), hits AS (
    SELECT mine.id, w.lexeme
      FROM mine CROSS JOIN LATERAL unnest(mine.words) w
     WHERE w.lexeme IN (SELECT q.lexeme FROM unnest(to_tsvector('simple', left(p_query, 1000))) q)
  ), rare AS (
    SELECT h.lexeme, ln(1 + ((SELECT count(*) FROM mine) - count(*) + 0.5) / (count(*) + 0.5))::float8 AS weight
      FROM hits h GROUP BY h.lexeme
  ), wording AS (
    SELECT h.id, SUM(r.weight) / (SELECT SUM(weight) FROM rare) AS share
      FROM hits h JOIN rare r USING (lexeme) GROUP BY h.id
  ), scored AS (
    SELECT mine.id, mine.closeness + (1 - mine.closeness) * 0.25 * COALESCE(wording.share, 0) AS score
      FROM mine LEFT JOIN wording USING (id)
  )
  SELECT m.id, m.memory, s.score, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata,
         m.created_at, m.updated_at
    FROM scored s JOIN platform_memories m ON m.id = s.id
   WHERE s.score > 0 AND s.score >= p_min_score
   ORDER BY s.score DESC, m.updated_at DESC, m.id
   LIMIT p_limit
$$;

-- One page of memories, newest first. p_before + p_before_id continue after the last one seen.
CREATE OR REPLACE FUNCTION platform_list(
  p_account UUID, p_user TEXT, p_agent TEXT, p_app TEXT, p_run TEXT, p_metadata JSONB, p_limit INTEGER,
  p_before TIMESTAMPTZ DEFAULT NULL, p_before_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID, memory TEXT, user_id TEXT, agent_id TEXT, app_id TEXT, run_id TEXT,
  event_date DATE, metadata JSONB, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.created_at, m.updated_at
    FROM platform_memories m
   WHERE m.account_id = p_account AND m.user_id = p_user
     AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
     AND (p_run = '' OR m.run_id = p_run)
     AND (p_metadata IS NULL OR m.metadata @> p_metadata)
     AND (p_before IS NULL OR (m.created_at, m.id) < (p_before, p_before_id))
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT p_limit
$$;

CREATE OR REPLACE FUNCTION platform_get(p_account UUID, p_id UUID)
RETURNS TABLE (
  id UUID, memory TEXT, user_id TEXT, agent_id TEXT, app_id TEXT, run_id TEXT,
  event_date DATE, metadata JSONB, created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ
)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.created_at, m.updated_at
    FROM platform_memories m WHERE m.account_id = p_account AND m.id = p_id
$$;

CREATE OR REPLACE FUNCTION platform_history(p_account UUID, p_id UUID)
RETURNS TABLE (old_memory TEXT, new_memory TEXT, changed_at TIMESTAMPTZ)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  SELECT h.old_memory, h.new_memory, h.changed_at
    FROM platform_memory_history h JOIN platform_memories m ON m.id = h.memory_id
   WHERE m.account_id = p_account AND m.id = p_id
   ORDER BY h.id
$$;

-- The people a customer has memories for, in name order, with how many each.
CREATE OR REPLACE FUNCTION platform_people(p_account UUID, p_after TEXT, p_limit INTEGER)
RETURNS TABLE (user_id TEXT, memories BIGINT, last_added_at TIMESTAMPTZ)
LANGUAGE sql STABLE
SET search_path = public, extensions
AS $$
  SELECT m.user_id, count(*), max(m.created_at) FROM platform_memories m
   WHERE m.account_id = p_account AND m.user_id <> '' AND m.user_id > p_after
   GROUP BY m.user_id ORDER BY m.user_id LIMIT p_limit
$$;

-- ── Who may touch this ──────────────────────────────────────────────────────────────────────────

ALTER TABLE platform_accounts       ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_api_keys       ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_usage          ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_memories       ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_memory_history ENABLE ROW LEVEL SECURITY;

-- Only the server's role. The browser roles exist on Supabase but not on a plain Postgres.
DO $$
DECLARE
  f    REGPROCEDURE;
  t    TEXT;
  who  TEXT;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'platform\_%' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    FOREACH who IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = who) THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', f, who);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['platform_accounts', 'platform_api_keys', 'platform_usage', 'platform_memories', 'platform_memory_history'] LOOP
    FOREACH who IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = who) THEN
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM %I', t, who);
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    END IF;
  END LOOP;
END
$$;

-- PostgREST keeps a list of tables and functions: tell it to read it again.
NOTIFY pgrst, 'reload schema';
