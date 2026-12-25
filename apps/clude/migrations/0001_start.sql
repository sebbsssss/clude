-- 0001: everything Clude stores.
--
-- Clude keeps short facts ("memories") about people. An account is somebody who signed in. Their own
-- memory is shared by the chat and all apps they connect. A developer's account also holds memories
-- about the people who use the developer's app, each under the id the developer gave them.
--
--   * Memories are returned only when the person is named. There is no way to ask for "everyone's",
--     so one end user can never see another's.
--   * They stay until somebody deletes them. Deleting removes the text and its history for good.
--
-- All of this lives in its own schema, which only the server's database user may enter. The rules
-- for memories and allowances are in the functions below, so a filter that is forgotten in the
-- program cannot break them. Runs in one transaction, started by the program (src/db.rs).

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

-- ── Accounts ────────────────────────────────────────────────────────────────────────────────────

-- The allowance is stored here, not looked up by plan name, so that a single customer can be given
-- a special deal, and so that a change of prices does not touch existing customers.
CREATE TABLE accounts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Who may sign in: the id the sign-in service has for them. Accounts that were brought over without
  -- one wait for the owner of a wallet ("wallet:…") or can only be opened with their key ("key:…").
  login_id               text NOT NULL UNIQUE,
  plan                   text NOT NULL DEFAULT 'free',
  adds_per_month         integer NOT NULL CHECK (adds_per_month >= 0),
  searches_per_month     integer NOT NULL CHECK (searches_per_month >= 0),
  max_memories           integer NOT NULL CHECK (max_memories >= 0),
  -- What the chat may cost us in a month, in millionths of a dollar.
  chat_budget            bigint NOT NULL CHECK (chat_budget >= 0),
  memories_stored        integer NOT NULL DEFAULT 0,
  -- The monthly allowance starts again on this day of each month.
  usage_anchor           timestamptz NOT NULL DEFAULT now(),
  stripe_customer_id     text UNIQUE,
  stripe_subscription_id text UNIQUE,
  subscription_status    text,
  -- Set when the customer has cancelled: the paid plan ends here.
  subscription_ends_at   timestamptz,
  -- Goes up with every change that comes from the payment provider, so that two notices arriving at
  -- the same moment cannot overwrite each other.
  billing_version        integer NOT NULL DEFAULT 0,
  -- When it was last compared with the payment provider, in case a notice got lost.
  billing_checked_at     timestamptz NOT NULL DEFAULT now(),
  -- How this person wants to be answered in the chat, in their own words.
  instructions           text NOT NULL DEFAULT '' CHECK (char_length(instructions) <= 2000),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX accounts_customers ON accounts (billing_checked_at) WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX accounts_waiting ON accounts (login_id) WHERE login_id LIKE 'wallet:%';

-- Signed-in browsers. The cookie holds a random secret, here is only its SHA-256 fingerprint.
CREATE TABLE sessions (
  token_hash   text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- What the person signed in with, only to show it to them.
  label        text NOT NULL DEFAULT '' CHECK (char_length(label) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_account ON sessions (account_id);

-- `hint` is the harmless start of the key, for lists.
CREATE TABLE api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name         text NOT NULL,
  key_hash     text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  hint         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX api_keys_account ON api_keys (account_id, created_at DESC);

CREATE TABLE usage (
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period_start  timestamptz NOT NULL,
  adds          integer NOT NULL DEFAULT 0,
  searches      integer NOT NULL DEFAULT 0,
  chat_messages integer NOT NULL DEFAULT 0,
  -- Millionths of a dollar, everything the chat used: answers, and learning from them.
  chat_cost     bigint NOT NULL DEFAULT 0,
  -- What reading conversations used outside the chat, so the real cost of each customer is known.
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period_start)
);

-- ── Memories ────────────────────────────────────────────────────────────────────────────────────

-- '' means "not given". A row with user_id = '' belongs to no single person, for example something
-- an agent knows itself. The account holder's own memory has user_id = ' me', with a space in front.
-- Ids that come in through the API never begin with a space, so no developer's user can be called
-- that and get to see it.
CREATE TABLE memories (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id    text NOT NULL DEFAULT '',
  agent_id   text NOT NULL DEFAULT '',
  app_id     text NOT NULL DEFAULT '',
  run_id     text NOT NULL DEFAULT '',
  memory     text NOT NULL CHECK (char_length(memory) BETWEEN 1 AND 8000),
  event_date date,
  metadata   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  -- Which door it came through: "chat", "api", "import", "you" or the name of a connected app.
  source     text NOT NULL DEFAULT '',
  embedding  halfvec(1024),
  -- For finding exact words. Of a long text only the start, because every search reads all of them.
  words      tsvector GENERATED ALWAYS AS (to_tsvector('simple', left(memory, 1000))) STORED,
  -- Not now(), so that what was learned from one conversation stays in its order.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id <> '' OR agent_id <> '' OR app_id <> '' OR run_id <> '')
) WITH (toast_tuple_target = 4080);
-- Numbers, text and words stay together in the row (only texts longer than a page move out), so that
-- a search does not have to collect them from a side table.
ALTER TABLE memories ALTER COLUMN embedding SET STORAGE PLAIN;
-- The same sentence is stored once per person (and agent, app, run).
CREATE UNIQUE INDEX memories_once ON memories (account_id, user_id, agent_id, app_id, run_id, md5(memory));
CREATE INDEX memories_newest ON memories (account_id, user_id, created_at DESC, id DESC);
-- Only those that were brought over from the Clude before this one, and only at first.
CREATE INDEX memories_without_vector ON memories (account_id, created_at) WHERE embedding IS NULL;
-- There is no approximate vector index on purpose: every search is limited to one person, so
-- comparing against all of that person's memories is fast and never misses one.

-- What a memory said before each change. Goes away together with the memory.
CREATE TABLE memory_history (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  memory_id  uuid NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  old_memory text NOT NULL,
  new_memory text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_history_memory ON memory_history (memory_id, id);

-- Programs written for the Clude before this one call memories by number (src/http/cortex.rs). What was
-- brought over from there keeps its number. Everything else gets one when such a program first sees it.
CREATE TABLE memory_numbers (
  -- Higher than any number that was given out there.
  number    bigint GENERATED BY DEFAULT AS IDENTITY (START WITH 10000000) PRIMARY KEY,
  memory_id uuid NOT NULL UNIQUE REFERENCES memories(id) ON DELETE CASCADE
);

-- Whose turn it is to change one person's memories. "I moved to Lisbon" followed a second later by
-- "no, Porto" must be read in that order, also when the two reach different copies of the server.
CREATE TABLE turns (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  who        text NOT NULL,
  holder     uuid NOT NULL,
  until      timestamptz NOT NULL,
  PRIMARY KEY (account_id, who)
);

-- "Delete everything about X", remembered for a while. A conversation that was handed in before must
-- not bring any of it back when it is done being read.
CREATE TABLE wipes (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id    text NOT NULL,
  agent_id   text NOT NULL,
  app_id     text NOT NULL,
  run_id     text NOT NULL,
  at         timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX wipes_account ON wipes (account_id, at);

-- ── Chat ────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE chats (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT '' CHECK (char_length(title) <= 200),
  -- false: nothing is looked up and nothing is learned in this chat.
  uses_memory boolean NOT NULL DEFAULT true,
  model      text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chats_newest ON chats (account_id, updated_at DESC, id DESC);

CREATE TABLE messages (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id       uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  position      integer NOT NULL,
  role          text NOT NULL CHECK (role IN ('user', 'assistant')),
  content       text NOT NULL DEFAULT '',
  -- writing: the answer is on its way. stopped: by the person. cut: as long as an answer may get.
  -- declined: the model did not want to answer. failed: something broke.
  state         text NOT NULL DEFAULT 'done'
                CHECK (state IN ('done', 'writing', 'stopped', 'cut', 'declined', 'failed')),
  -- While an answer is written, its server says every second or two that it is still at it.
  alive_at      timestamptz,
  -- How many characters the person had seen when they stopped it.
  stopped_after integer,
  -- What this answer took from the memory and what was learned from the question, as it was at that moment.
  recalled      jsonb NOT NULL DEFAULT '[]',
  learned       jsonb NOT NULL DEFAULT '[]',
  model         text NOT NULL DEFAULT '',
  -- Millionths of a dollar.
  cost          bigint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chat_id, position)
);
CREATE INDEX messages_writing ON messages (chat_id) WHERE state = 'writing';

-- Attachments. The content is kept by the model provider, here is what is needed to show it again.
CREATE TABLE files (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  message_id  uuid REFERENCES messages(id) ON DELETE SET NULL,
  provider_id text NOT NULL,
  name        text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('image', 'pdf', 'text')),
  bytes       integer NOT NULL,
  -- What the model has to read, counted by the provider.
  tokens      integer NOT NULL,
  -- A small picture of it.
  preview     bytea,
  -- Its place among the files of a message.
  place       integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX files_message ON files (message_id);
CREATE INDEX files_account ON files (account_id, created_at);

-- What people have said in chats that were brought over from the Clude before this one (see
-- bring-over.sql), as long as nobody has looked for facts in it.
CREATE TABLE unread (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Empty when the chat was deleted before.
  chat_id    uuid REFERENCES chats(id) ON DELETE CASCADE,
  said_at    timestamptz NOT NULL,
  -- The answer they had got before, because "yes, the second one" means nothing without it.
  before     text NOT NULL,
  question   text NOT NULL
);
CREATE INDEX unread_account ON unread (account_id, id);
CREATE INDEX unread_chat ON unread (chat_id);

-- Work that must not get lost when a server stops: 'learn' from the question before an answer,
-- 'delete_file' at the provider, 'delete_login' at the sign-in service, 'settle' an account that was
-- brought over. `about` is the id of the answer, the file, the login or the account. Whoever takes a
-- job puts it off for a while; when they do not finish it, its time comes again.
CREATE TABLE jobs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       text NOT NULL,
  about      text NOT NULL,
  run_at     timestamptz NOT NULL DEFAULT now(),
  -- Somebody is working on it, until then at the latest.
  busy_until timestamptz,
  attempts   integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, about)
);
CREATE INDEX jobs_due ON jobs (run_at);

-- ── Connected apps (OAuth 2.1) ──────────────────────────────────────────────────────────────────

CREATE TABLE oauth_clients (
  -- Given out by us when an app makes itself known, or the https address where it describes itself.
  id            text PRIMARY KEY,
  name          text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- When the description at the address was last read.
  read_at       timestamptz,
  last_used_at  timestamptz
);

-- One row per app a person has allowed in. Deleting it cuts the app off at once.
CREATE TABLE connections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  client_id    text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  name         text NOT NULL,
  scope        text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE INDEX connections_account ON connections (account_id, created_at DESC);

CREATE TABLE oauth_codes (
  code_hash      text PRIMARY KEY,
  connection_id  uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  redirect_uri   text NOT NULL,
  code_challenge text NOT NULL,
  expires_at     timestamptz NOT NULL,
  used_at        timestamptz
);

CREATE TABLE oauth_tokens (
  token_hash    text PRIMARY KEY,
  connection_id uuid NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('access', 'refresh')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  -- A refresh token works once, see `renew_tokens`.
  used_at       timestamptz
);
CREATE INDEX oauth_tokens_connection ON oauth_tokens (connection_id);
CREATE INDEX oauth_tokens_expired ON oauth_tokens (expires_at);

CREATE FUNCTION give_tokens(p_connection uuid, p_access_hash text, p_refresh_hash text) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  INSERT INTO oauth_tokens (token_hash, connection_id, kind, expires_at)
  VALUES (p_access_hash, p_connection, 'access', now() + interval '1 hour'),
         (p_refresh_hash, p_connection, 'refresh', now() + interval '90 days')
$$;

-- Turn the code an app got from the person into its first tokens. Returns what the app may do, or
-- nothing when the code is wrong, too old, meant for another app, or asked for by somebody else
-- (p_challenge is worked out from a secret only the app itself has).
CREATE FUNCTION redeem_code(
  p_code_hash text, p_client_id text, p_redirect_uri text, p_challenge text, p_access_hash text, p_refresh_hash text
) RETURNS text
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  c record;
BEGIN
  SELECT code.used_at, con.id, con.scope INTO c
    FROM oauth_codes code JOIN connections con ON con.id = code.connection_id
   WHERE code.code_hash = p_code_hash AND code.expires_at > now() AND con.client_id = p_client_id
     AND (p_redirect_uri = '' OR code.redirect_uri = p_redirect_uri) AND code.code_challenge = p_challenge
     FOR UPDATE OF code;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Somebody has a copy of a code that was used already. Nobody keeps what it gave.
  IF c.used_at IS NOT NULL THEN
    DELETE FROM connections WHERE id = c.id;
    RETURN NULL;
  END IF;
  UPDATE oauth_codes SET used_at = now() WHERE code_hash = p_code_hash;
  PERFORM give_tokens(c.id, p_access_hash, p_refresh_hash);
  RETURN c.scope;
END
$$;

-- Turn a refresh token into new tokens. The old one is used up with that. An app that did not get our
-- answer, or that runs twice, may show it again for two minutes. Shown later, somebody has a copy of
-- it, and the connection is closed.
CREATE FUNCTION renew_tokens(p_token_hash text, p_client_id text, p_access_hash text, p_refresh_hash text) RETURNS text
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  c record;
BEGIN
  SELECT t.used_at, con.id, con.scope INTO c
    FROM oauth_tokens t JOIN connections con ON con.id = t.connection_id
   WHERE t.token_hash = p_token_hash AND t.kind = 'refresh' AND t.expires_at > now() AND con.client_id = p_client_id
     FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF c.used_at < now() - interval '2 minutes' THEN
    DELETE FROM connections WHERE id = c.id;
    RETURN NULL;
  END IF;
  UPDATE oauth_tokens SET used_at = COALESCE(used_at, now()) WHERE token_hash = p_token_hash;
  PERFORM give_tokens(c.id, p_access_hash, p_refresh_hash);
  RETURN c.scope;
END
$$;

-- ── Allowance ───────────────────────────────────────────────────────────────────────────────────

-- Start of the monthly period that contains p_at. An account that began on the 31st starts again on
-- the last day of shorter months, like a card subscription does.
CREATE FUNCTION period_start(p_anchor timestamptz, p_at timestamptz) RETURNS timestamptz
LANGUAGE sql IMMUTABLE AS $$
  WITH t AS (
    SELECT p_anchor AT TIME ZONE 'UTC' AS anchor,
           GREATEST(p_at, p_anchor) AT TIME ZONE 'UTC' AS moment
  ), n AS (
    SELECT anchor, moment,
           ((extract(year FROM moment) - extract(year FROM anchor)) * 12
             + extract(month FROM moment) - extract(month FROM anchor))::int AS months
    FROM t
  )
  SELECT (CASE WHEN anchor + make_interval(months => months) > moment
               THEN anchor + make_interval(months => months - 1)
               ELSE anchor + make_interval(months => months) END) AT TIME ZONE 'UTC'
  FROM n
$$;

-- The first moment after the period that contains p_at.
CREATE FUNCTION period_end(p_anchor timestamptz, p_at timestamptz) RETURNS timestamptz
LANGUAGE sql IMMUTABLE AS $$
  SELECT min(candidate) FROM (
    SELECT ((p_anchor AT TIME ZONE 'UTC') + make_interval(months => m)) AT TIME ZONE 'UTC' AS candidate
    FROM generate_series(
      GREATEST(0, ((extract(year FROM p_at AT TIME ZONE 'UTC') - extract(year FROM p_anchor AT TIME ZONE 'UTC')) * 12
        + extract(month FROM p_at AT TIME ZONE 'UTC') - extract(month FROM p_anchor AT TIME ZONE 'UTC'))::int),
      GREATEST(0, ((extract(year FROM p_at AT TIME ZONE 'UTC') - extract(year FROM p_anchor AT TIME ZONE 'UTC')) * 12
        + extract(month FROM p_at AT TIME ZONE 'UTC') - extract(month FROM p_anchor AT TIME ZONE 'UTC'))::int) + 1
    ) AS m
  ) c
  WHERE candidate > GREATEST(p_at, p_anchor)
$$;

-- For 'add' and 'search', take one from the monthly allowance. Checking and counting is one step, so
-- many calls at once can never go over it. '' only says where the account stands. `opened_at` is the
-- moment the call began, see `wipes`.
CREATE FUNCTION take(p_account uuid, p_kind text)
RETURNS TABLE (
  account_id uuid, plan text, allowed boolean, used integer, monthly_limit integer,
  memories_stored integer, max_memories integer, period_starts timestamptz, resets_at timestamptz,
  opened_at timestamptz
)
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_account accounts%ROWTYPE;
  v_start   timestamptz;
  v_limit   integer;
  v_used    integer;
  v_ok      boolean := true;
BEGIN
  SELECT a.* INTO v_account FROM accounts a WHERE a.id = p_account;
  IF NOT FOUND THEN RETURN; END IF;
  v_start := period_start(v_account.usage_anchor, now());

  IF p_kind = 'add' THEN
    v_limit := v_account.adds_per_month;
    IF v_limit > 0 THEN
      INSERT INTO usage AS u (account_id, period_start, adds) VALUES (p_account, v_start, 1)
      ON CONFLICT ON CONSTRAINT usage_pkey DO UPDATE SET adds = u.adds + 1 WHERE u.adds < v_limit
      RETURNING u.adds INTO v_used;
    END IF;
  ELSIF p_kind = 'search' THEN
    v_limit := v_account.searches_per_month;
    IF v_limit > 0 THEN
      INSERT INTO usage AS u (account_id, period_start, searches) VALUES (p_account, v_start, 1)
      ON CONFLICT ON CONSTRAINT usage_pkey DO UPDATE SET searches = u.searches + 1 WHERE u.searches < v_limit
      RETURNING u.searches INTO v_used;
    END IF;
  ELSIF p_kind <> '' THEN
    RAISE EXCEPTION 'unknown kind %', p_kind;
  END IF;

  -- Nothing written back means the allowance is used up.
  IF p_kind <> '' AND v_used IS NULL THEN
    v_ok := false;
    v_used := v_limit;
  END IF;

  RETURN QUERY SELECT v_account.id, v_account.plan, v_ok, coalesce(v_used, 0), v_limit, v_account.memories_stored,
                      v_account.max_memories, v_start, period_end(v_account.usage_anchor, now()), now();
END
$$;

-- The same for a caller who shows a key. No row back = the key does not exist or was revoked.
CREATE FUNCTION open_with_key(p_key_hash text, p_kind text)
RETURNS TABLE (
  account_id uuid, plan text, allowed boolean, used integer, monthly_limit integer,
  memories_stored integer, max_memories integer, period_starts timestamptz, resets_at timestamptz,
  opened_at timestamptz
)
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  k record;
BEGIN
  SELECT key.id, key.account_id AS account, key.last_used_at INTO k
    FROM api_keys key WHERE key.key_hash = p_key_hash AND key.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;

  -- Once a minute is enough for "last used", and keeps busy keys from rewriting the row each call.
  IF k.last_used_at IS NULL OR k.last_used_at < now() - interval '1 minute' THEN
    UPDATE api_keys SET last_used_at = now() WHERE api_keys.id = k.id;
  END IF;

  RETURN QUERY SELECT * FROM take(k.account, p_kind);
END
$$;

-- The same for a connected app. Also says which app it is.
CREATE FUNCTION open_with_token(p_token_hash text, p_kind text)
RETURNS TABLE (
  account_id uuid, plan text, allowed boolean, used integer, monthly_limit integer,
  memories_stored integer, max_memories integer, period_starts timestamptz, resets_at timestamptz,
  opened_at timestamptz, app text, scope text
)
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  c record;
BEGIN
  SELECT con.id, con.account_id AS account, con.name, con.scope, con.last_used_at INTO c
    FROM oauth_tokens t JOIN connections con ON con.id = t.connection_id
   WHERE t.token_hash = p_token_hash AND t.kind = 'access' AND t.expires_at > now();
  IF NOT FOUND THEN RETURN; END IF;

  IF c.last_used_at IS NULL OR c.last_used_at < now() - interval '1 minute' THEN
    UPDATE connections SET last_used_at = now() WHERE connections.id = c.id;
  END IF;

  RETURN QUERY SELECT t.*, c.name, c.scope FROM take(c.account, p_kind) t;
END
$$;

-- Give one back when a call failed on our side: customers pay only for calls that worked.
CREATE FUNCTION give_back(p_account uuid, p_period_start timestamptz, p_kind text) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  UPDATE usage
     SET adds     = GREATEST(0, adds     - CASE WHEN p_kind = 'add'    THEN 1 ELSE 0 END),
         searches = GREATEST(0, searches - CASE WHEN p_kind = 'search' THEN 1 ELSE 0 END)
   WHERE account_id = p_account AND period_start = p_period_start
$$;

-- ── Changing memories ───────────────────────────────────────────────────────────────────────────

-- Take the turn for one person, for at most p_seconds. false: somebody else has it.
CREATE FUNCTION take_turn(p_account uuid, p_who text, p_holder uuid, p_seconds integer) RETURNS boolean
LANGUAGE sql SET search_path = clude AS $$
  WITH taken AS (
    INSERT INTO turns AS t (account_id, who, holder, until)
      VALUES (p_account, p_who, p_holder, now() + make_interval(secs => p_seconds))
    ON CONFLICT (account_id, who) DO UPDATE SET holder = excluded.holder, until = excluded.until
      WHERE t.until < now() OR t.holder = excluded.holder
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM taken)
$$;

-- What an add compares a new conversation with, and may change. With a person given that is everything
-- about this person, narrowed down by the other names given. Without a person every name has to match,
-- because two runs may well be two different visitors.
-- Up to p_max memories: the newest, or the ones closest to the given vectors (all their numbers in one
-- row, p_near). `more` tells the caller that there are more than p_max.
CREATE FUNCTION known(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_max integer, p_near real[]
)
RETURNS TABLE (id uuid, memory text, event_date date, more boolean)
LANGUAGE plpgsql STABLE
SET search_path = clude, public, extensions
SET plan_cache_mode = force_custom_plan -- the best plan depends on which names are given
AS $$
DECLARE
  v_any_agent boolean := p_user <> '' AND p_agent = '';
  v_any_app   boolean := p_user <> '' AND p_app = '';
  v_any_run   boolean := p_user <> '' AND p_run = '';
  v_more      boolean;
BEGIN
  SELECT count(*) > p_max INTO v_more FROM (
    SELECT 1 FROM memories m
     WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
       AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run)
     LIMIT p_max + 1
  ) t;

  IF coalesce(cardinality(p_near), 0) = 0 THEN
    RETURN QUERY
      SELECT m.id, m.memory, m.event_date, v_more FROM memories m
       WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
         AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run)
       ORDER BY m.created_at DESC, m.id DESC LIMIT p_max;
    RETURN;
  END IF;

  -- The closest to each vector, then the second closest to each, and so on until the list is full, so
  -- that one topic of the conversation cannot crowd out the others.
  RETURN QUERY
    WITH near AS MATERIALIZED (
      SELECT p_near[n * 1024 + 1 : (n + 1) * 1024]::halfvec(1024) AS v
        FROM generate_series(0, cardinality(p_near) / 1024 - 1) n
    ),
    hits AS (
      SELECT x.id, min(x.place) AS place, min(x.distance) AS distance
        FROM near CROSS JOIN LATERAL (
          SELECT c.id, c.distance, row_number() OVER (ORDER BY c.distance) AS place FROM (
            SELECT mine.id, mine.embedding <=> near.v AS distance FROM (
              SELECT m.id, m.embedding FROM memories m
               WHERE m.account_id = p_account AND m.user_id = p_user AND (v_any_agent OR m.agent_id = p_agent)
                 AND (v_any_app OR m.app_id = p_app) AND (v_any_run OR m.run_id = p_run) AND m.embedding IS NOT NULL
               ORDER BY m.created_at DESC, m.id DESC LIMIT 20000 -- as in search_memories
            ) mine
             ORDER BY mine.embedding <=> near.v LIMIT p_max
          ) c
        ) x
       GROUP BY x.id ORDER BY 2, 3 LIMIT p_max
    )
    SELECT m.id, m.memory, m.event_date, v_more FROM hits JOIN memories m ON m.id = hits.id
     ORDER BY hits.place, hits.distance;
END
$$;

-- Apply a list of changes to one person's memory, all or nothing.
--   {"op":"add",     "memory", "event_date", "metadata", "vector": which of p_vectors, from 0}
--   {"op":"replace", "id", "seen", …same}   "seen" is the text the decision was based on
--   {"op":"forget",  "id"}
-- Only what `known` shows under the same names can be replaced or forgotten. A replace whose target
-- has changed or gone since it was read is stored as a new memory instead, so nothing is ever
-- overwritten blindly. Nothing happens when everything about the person was deleted after p_since.
CREATE FUNCTION apply_changes(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_changes jsonb, p_vectors real[],
  p_source text, p_since timestamptz
)
RETURNS TABLE (event text, id uuid, memory text, previous_memory text, event_date date, previous_event_date date)
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  c        jsonb;
  v_op     text;
  v_text   text;
  v_date   date;
  v_meta   jsonb;
  v_place  integer;
  v_vector halfvec(1024);
  v_target memories%ROWTYPE;
  v_twin   uuid;
  v_new    uuid;
  v_stored integer;
  v_max    integer;
  v_delta  integer := 0;
  v_now    timestamptz;
BEGIN
  -- One writer at a time per customer: keeps the stored count exact and the checks below honest.
  SELECT a.memories_stored, a.max_memories INTO v_stored, v_max
    FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown account'; END IF;

  IF EXISTS (SELECT 1 FROM wipes w
              WHERE w.account_id = p_account AND w.at >= p_since AND w.user_id = p_user
                AND (w.agent_id = '' OR w.agent_id = p_agent) AND (w.app_id = '' OR w.app_id = p_app)
                AND (w.run_id = '' OR w.run_id = p_run)) THEN
    RETURN;
  END IF;

  FOR c IN SELECT value FROM jsonb_array_elements(p_changes) LOOP
    v_now    := clock_timestamp(); -- not now(), so that they keep their order
    v_op     := c->>'op';
    v_text   := c->>'memory';
    v_date   := (c->>'event_date')::date;
    v_meta   := coalesce(nullif(c->'metadata', 'null'::jsonb), '{}'::jsonb);
    v_place  := (c->>'vector')::integer;
    v_vector := CASE WHEN v_place IS NOT NULL THEN p_vectors[v_place * 1024 + 1 : (v_place + 1) * 1024]::halfvec(1024) END;
    v_target := NULL;

    IF v_op IN ('replace', 'forget') THEN
      SELECT m.* INTO v_target FROM memories m
       WHERE m.id = (c->>'id')::uuid AND m.account_id = p_account AND m.user_id = p_user
         AND (m.agent_id = p_agent OR (p_user <> '' AND p_agent = ''))
         AND (m.app_id = p_app OR (p_user <> '' AND p_app = ''))
         AND (m.run_id = p_run OR (p_user <> '' AND p_run = ''));
    END IF;

    IF v_op = 'forget' THEN
      IF v_target.id IS NOT NULL THEN
        DELETE FROM memories m WHERE m.id = v_target.id;
        v_delta := v_delta - 1;
        RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, NULL::date, v_target.event_date;
      END IF;
      CONTINUE;
    END IF;

    IF v_op = 'replace' AND v_target.id IS NOT NULL AND v_target.memory = c->>'seen' THEN
      -- The new sentence may already be there as its own memory: then only the outdated one goes.
      SELECT m.id INTO v_twin FROM memories m
       WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = v_target.agent_id
         AND m.app_id = v_target.app_id AND m.run_id = v_target.run_id
         AND md5(m.memory) = md5(v_text) AND m.id <> v_target.id;
      IF v_twin IS NOT NULL THEN
        DELETE FROM memories m WHERE m.id = v_target.id;
        v_delta := v_delta - 1;
        RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, NULL::date, v_target.event_date;
        CONTINUE;
      END IF;
      UPDATE memories m
         SET memory = v_text, event_date = v_date, metadata = m.metadata || v_meta, embedding = v_vector,
             updated_at = v_now
       WHERE m.id = v_target.id;
      IF v_text <> v_target.memory THEN
        INSERT INTO memory_history (memory_id, old_memory, new_memory) VALUES (v_target.id, v_target.memory, v_text);
      END IF;
      RETURN QUERY SELECT 'UPDATE'::text, v_target.id, v_text, v_target.memory, v_date, v_target.event_date;
      CONTINUE;
    END IF;

    IF v_op NOT IN ('add', 'replace') THEN RAISE EXCEPTION 'unknown op %', v_op; END IF;

    v_new := NULL;
    INSERT INTO memories AS m
        (account_id, user_id, agent_id, app_id, run_id, memory, event_date, metadata, source, embedding, created_at, updated_at)
      VALUES (p_account, p_user, p_agent, p_app, p_run, v_text, v_date, v_meta, p_source, v_vector, v_now, v_now)
      ON CONFLICT DO NOTHING RETURNING m.id INTO v_new;
    IF v_new IS NOT NULL THEN
      v_delta := v_delta + 1;
      IF v_stored + v_delta > v_max THEN
        RAISE EXCEPTION 'storage_full' USING ERRCODE = 'P0001';
      END IF;
      RETURN QUERY SELECT 'ADD'::text, v_new, v_text, NULL::text, v_date, NULL::date;
    ELSE
      RETURN QUERY SELECT 'NONE'::text, m.id, m.memory, NULL::text, m.event_date, NULL::date FROM memories m
        WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = p_agent AND m.app_id = p_app
          AND m.run_id = p_run AND md5(m.memory) = md5(v_text);
    END IF;
  END LOOP;

  IF v_delta <> 0 THEN
    UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored + v_delta), updated_at = now()
     WHERE a.id = p_account;
  END IF;
END
$$;

-- Change one memory by hand. NULL leaves a field as it is. false = there is no such memory.
-- p_mine: only look among the account holder's own memories, or only among all the others. So the calls
-- a developer's server makes never touch what the developer has told Clude about themselves.
CREATE FUNCTION update_memory(
  p_account uuid, p_mine boolean, p_id uuid, p_memory text, p_embedding real[], p_metadata jsonb
) RETURNS boolean
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  v_old text;
BEGIN
  SELECT m.memory INTO v_old FROM memories m
   WHERE m.id = p_id AND m.account_id = p_account AND (m.user_id = ' me') = p_mine FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE memories m
     SET memory     = coalesce(p_memory, m.memory),
         embedding  = CASE WHEN p_memory IS NULL OR p_memory = m.memory THEN m.embedding ELSE p_embedding::halfvec(1024) END,
         metadata   = coalesce(p_metadata, m.metadata),
         updated_at = now()
   WHERE m.id = p_id;
  IF p_memory IS NOT NULL AND p_memory <> v_old THEN
    INSERT INTO memory_history (memory_id, old_memory, new_memory) VALUES (p_id, v_old, p_memory);
  END IF;
  RETURN true;
END
$$;

-- Delete one memory. Returns how many went.
CREATE FUNCTION delete_memory(p_account uuid, p_mine boolean, p_id uuid) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_gone integer;
BEGIN
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  DELETE FROM memories m WHERE m.id = p_id AND m.account_id = p_account AND (m.user_id = ' me') = p_mine;
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  IF v_gone > 0 THEN
    UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored - v_gone), updated_at = now() WHERE a.id = p_account;
  END IF;
  RETURN v_gone;
END
$$;

-- Delete everything that matches the names given. As everywhere else, leaving out the person means
-- "memories that belong to no single person", never "everyone".
CREATE FUNCTION wipe(p_account uuid, p_user text, p_agent text, p_app text, p_run text) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_gone integer;
BEGIN
  IF p_user = '' AND p_agent = '' AND p_app = '' AND p_run = '' THEN
    RAISE EXCEPTION 'nothing named to delete';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  DELETE FROM wipes w WHERE w.account_id = p_account AND w.at < now() - interval '1 day';
  INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id) VALUES (p_account, p_user, p_agent, p_app, p_run);
  DELETE FROM memories m
   WHERE m.account_id = p_account AND m.user_id = p_user
     AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
     AND (p_run = '' OR m.run_id = p_run);
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  IF v_gone > 0 THEN
    UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored - v_gone), updated_at = now() WHERE a.id = p_account;
  END IF;
  IF p_user = ' me' AND p_agent = '' AND p_app = '' AND p_run = '' THEN
    DELETE FROM unread u WHERE u.account_id = p_account;
  END IF;
  RETURN v_gone;
END
$$;

-- `p_vectors` holds the numbers of all of them in one row, in the order of `p_memories`.
CREATE FUNCTION set_vectors(p_memories uuid[], p_vectors real[]) RETURNS void
LANGUAGE sql SET search_path = clude, public, extensions AS $$
  UPDATE memories m SET embedding = p_vectors[(t.place - 1) * 1024 + 1 : t.place * 1024]::halfvec(1024)
    FROM unnest(p_memories) WITH ORDINALITY AS t(id, place)
   WHERE m.id = t.id AND m.embedding IS NULL
$$;

CREATE FUNCTION numbers_of(p_memories uuid[]) RETURNS TABLE (memory_id uuid, number bigint)
LANGUAGE sql SET search_path = clude AS $$
  INSERT INTO memory_numbers (memory_id) SELECT m.id FROM memories m WHERE m.id = ANY (p_memories) ON CONFLICT DO NOTHING;
  SELECT n.memory_id, n.number FROM memory_numbers n WHERE n.memory_id = ANY (p_memories)
$$;

-- ── Finding memories ────────────────────────────────────────────────────────────────────────────

-- What a program has written under "importance", see src/http/cortex.rs.
CREATE FUNCTION importance_of(p_value jsonb) RETURNS float8
LANGUAGE sql IMMUTABLE AS $$ SELECT CASE WHEN jsonb_typeof(p_value) = 'number' THEN p_value::float8 ELSE 0.5 END $$;

-- Whether a memory with this metadata is wanted. NULL: that does not matter.
--   p_metadata    it contains this
--   p_types, p_tags, p_importance   only for programs that were written for the Clude before this one:
--                 of one of these types, with at least one of these tags, at least this important
CREATE FUNCTION wanted(
  p_has jsonb, p_metadata jsonb, p_types text[], p_tags text[], p_importance float8
) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT (p_metadata IS NULL OR p_has @> p_metadata)
     AND (p_types IS NULL OR coalesce(p_has->>'type', 'semantic') = ANY (p_types))
     AND (p_tags IS NULL OR coalesce(p_has->'tags' ?| p_tags, false))
     AND (p_importance IS NULL OR clude.importance_of(p_has->'importance') >= p_importance)
$$;

-- The memories that best answer p_query. The score runs from 0 to 1: closeness in meaning, lifted
-- when the memory contains the question's own rare words (names, order numbers), which vectors are
-- bad at. Words this person's memories do not know at all are left out of the word score.
-- Measured with 10,000 memories of one person: about 25 ms.
CREATE FUNCTION search_memories(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_query text, p_embedding real[],
  p_metadata jsonb, p_types text[], p_tags text[], p_importance float8, p_limit integer, p_min_score float8
)
RETURNS TABLE (
  id uuid, memory text, user_id text, agent_id text, app_id text, run_id text, event_date date,
  metadata jsonb, source text, created_at timestamptz, updated_at timestamptz, score float8
)
LANGUAGE plpgsql STABLE
SET search_path = clude, public, extensions
SET plan_cache_mode = force_custom_plan
SET jit = off -- compiling the query takes longer than running it
AS $$
#variable_conflict use_column
DECLARE
  v_meaning halfvec(1024) := p_embedding::halfvec(1024);
  v_words   text[]  := tsvector_to_array(to_tsvector('simple', left(p_query, 1000)));
  -- any of the words instead of all of them
  v_any     tsquery := replace(plainto_tsquery('simple', left(p_query, 1000))::text, ' & ', ' | ')::tsquery;
BEGIN
  RETURN QUERY
  WITH mine AS MATERIALIZED (
    SELECT m.id, GREATEST(0, coalesce(1 - (m.embedding <=> v_meaning), 0))::float8 AS closeness,
           -- which of the question's words are in it: mark them, keep only the marked ones
           CASE WHEN m.words @@ v_any
                THEN tsvector_to_array(ts_filter(setweight(m.words, 'A', v_words), '{a}')) END AS found
      FROM memories m
     WHERE m.account_id = p_account AND m.user_id = p_user
       AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
       AND (p_run = '' OR m.run_id = p_run) AND wanted(m.metadata, p_metadata, p_types, p_tags, p_importance)
     -- Hardly anybody has this many. The limit keeps one search from holding up the database.
     ORDER BY m.created_at DESC, m.id DESC LIMIT 20000
  ), mixes AS MATERIALIZED ( -- the same words are often found together: count each mix once
    SELECT mine.found, count(*) AS n FROM mine WHERE mine.found IS NOT NULL GROUP BY mine.found
  ), rare AS MATERIALIZED (
    SELECT w.word, ln(1 + ((SELECT count(*) FROM mine) - sum(x.n) + 0.5) / (sum(x.n) + 0.5))::float8 AS weight
      FROM mixes x, unnest(x.found) AS w(word) GROUP BY w.word
  ), wording AS MATERIALIZED (
    SELECT x.found, sum(rare.weight) / (SELECT sum(rare.weight) FROM rare) AS share
      FROM mixes x, unnest(x.found) AS w(word) JOIN rare ON rare.word = w.word GROUP BY x.found
  ), best AS MATERIALIZED (
    SELECT mine.id, mine.closeness + (1 - mine.closeness) * 0.25 * coalesce(wording.share, 0) AS score
      FROM mine LEFT JOIN wording ON wording.found = mine.found
     ORDER BY 2 DESC LIMIT p_limit + 20
  )
  SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.source,
         m.created_at, m.updated_at, b.score
    FROM best b JOIN memories m ON m.id = b.id
   WHERE b.score > 0 AND b.score >= p_min_score
   ORDER BY b.score DESC, m.updated_at DESC, m.id
   LIMIT p_limit;
END
$$;

-- One page of memories, newest first. p_before + p_before_id continue after the last one seen.
CREATE FUNCTION list_memories(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text,
  p_metadata jsonb, p_types text[], p_tags text[], p_importance float8, p_since timestamptz,
  p_limit integer, p_before timestamptz, p_before_id uuid
)
RETURNS TABLE (
  id uuid, memory text, user_id text, agent_id text, app_id text, run_id text, event_date date,
  metadata jsonb, source text, created_at timestamptz, updated_at timestamptz
)
LANGUAGE plpgsql STABLE
SET search_path = clude
SET plan_cache_mode = force_custom_plan -- the best plan depends on which names are given
AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.source,
         m.created_at, m.updated_at
    FROM memories m
   WHERE m.account_id = p_account AND m.user_id = p_user
     AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
     AND (p_run = '' OR m.run_id = p_run) AND wanted(m.metadata, p_metadata, p_types, p_tags, p_importance)
     AND (p_since IS NULL OR m.created_at >= p_since)
     AND (p_before IS NULL OR (m.created_at, m.id) < (p_before, p_before_id))
   ORDER BY m.created_at DESC, m.id DESC
   LIMIT p_limit;
END
$$;

-- ── Writing answers in the chat ─────────────────────────────────────────────────────────────────

-- Take files out of our books and have them deleted at the provider.
CREATE FUNCTION drop_files(p_files uuid[]) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  WITH gone AS (DELETE FROM files WHERE id = ANY (p_files) RETURNING provider_id)
  INSERT INTO jobs (kind, about) SELECT 'delete_file', provider_id FROM gone ON CONFLICT DO NOTHING
$$;

-- The attachments of a message, as the program wants to have them.
CREATE FUNCTION files_of(p_message uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = clude AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', f.id, 'provider_id', f.provider_id, 'name', f.name, 'kind', f.kind, 'tokens', f.tokens,
           'preview', f.preview IS NOT NULL
         ) ORDER BY f.place, f.id), '[]')
    FROM files f WHERE f.message_id = p_message
$$;

-- Whether somebody is still writing this answer. When its server is gone, nobody tells us.
CREATE FUNCTION being_written(m messages) RETURNS boolean
LANGUAGE sql STABLE AS $$ SELECT m.state = 'writing' AND m.alive_at > now() - interval '1 minute' $$;

-- Roughly how many tokens a text has. Counted in bytes, that holds for all alphabets.
CREATE FUNCTION tokens_of(p_text text) RETURNS integer
LANGUAGE sql IMMUTABLE AS $$ SELECT octet_length(p_text) / 3 + 4 $$;

-- Somebody has sent a message. In one step: see that they may, put down the question and an empty
-- answer, set aside what the answer will roughly cost, and hand out all it takes to write it.
--
--   p_chat null       a new chat, which looks into the memory or does not. With the title p_title, or
--                     when that is empty with the name of the first file
--   p_again           do not ask anew, but answer this question again. All that came after it is
--                     dropped. With p_question it is put differently this time.
--   p_input, p_output what a token costs, in millionths of a dollar
--   p_share           which part of the monthly budget this model may use up
--   p_history         how many tokens of the chat to send along
--
-- Returns {"problem": …} when it cannot be done: gone, writing, busy, files, budget.
CREATE FUNCTION begin_answer(
  p_account uuid, p_chat uuid, p_uses_memory boolean, p_title text, p_model text, p_question text, p_files uuid[],
  p_again uuid, p_input float8, p_output float8, p_share float8, p_history integer
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  a          accounts%ROWTYPE;
  c          chats%ROWTYPE;
  q          messages%ROWTYPE;
  v_start    timestamptz;
  v_used     bigint;
  v_reserved bigint;
  v_edited   boolean := false;
  v_overdue  boolean := false;
  v_learned  jsonb := '[]';
  v_history  jsonb := '[]';
  v_earlier  boolean := false;
  v_tokens   bigint := 0;
  v_new      bigint;
  v_answer   uuid;
  v_learns   boolean;
BEGIN
  -- One at a time per account, so that nothing below can be overtaken.
  SELECT * INTO a FROM accounts WHERE id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN '{"problem": "gone"}'; END IF;

  IF p_chat IS NOT NULL THEN
    SELECT * INTO c FROM chats WHERE id = p_chat AND account_id = p_account;
    IF NOT FOUND THEN RETURN '{"problem": "gone"}'; END IF;
    IF EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND being_written(m)) THEN
      RETURN '{"problem": "writing"}';
    END IF;
  END IF;
  IF (SELECT count(*) FROM messages m JOIN chats ON chats.id = m.chat_id
       WHERE being_written(m) AND chats.account_id = p_account) >= 3 THEN
    RETURN '{"problem": "busy"}';
  END IF;

  IF p_again IS NOT NULL THEN
    SELECT * INTO q FROM messages WHERE id = p_again AND chat_id = c.id AND role = 'user';
    IF NOT FOUND THEN RETURN '{"problem": "gone"}'; END IF;
    -- What the old answer's question teaches is still being learned. In a moment it can be taken back.
    IF EXISTS (SELECT 1 FROM jobs j JOIN messages m ON m.id::text = j.about
                WHERE j.kind = 'learn' AND j.busy_until > now() AND m.chat_id = c.id AND m.position > q.position) THEN
      RETURN '{"problem": "writing"}';
    END IF;
    v_edited := p_question IS NOT NULL AND p_question <> q.content;
    SELECT learned INTO v_learned FROM messages WHERE chat_id = c.id AND position = q.position + 1 AND role = 'assistant';
    v_learned := coalesce(v_learned, '[]');
    q.content := coalesce(p_question, q.content);
  ELSE
    q.id := gen_random_uuid();
    q.content := p_question;
    q.created_at := now();
    SELECT coalesce(max(position), 0) + 1 INTO q.position FROM messages WHERE chat_id = c.id;
    IF (SELECT count(*) FROM files WHERE id = ANY (p_files) AND account_id = p_account AND message_id IS NULL)
       <> cardinality(p_files) THEN
      RETURN '{"problem": "files"}';
    END IF;
  END IF;

  -- What was said before. When a chat gets too long, its beginning is left out, a good piece at a time:
  -- what stays begins at the same place for many messages, so the provider can take it from its cache.
  -- Of the attachments only the newest are read again with every message, `with_files` says which.
  IF p_chat IS NOT NULL THEN
    WITH before AS (
      SELECT m.*, tokens_of(m.content) AS size, sum(tokens_of(m.content)) OVER (ORDER BY m.position) AS upto,
             -- A question the model did not want to answer would only make it decline again.
             lead(m.state) OVER (ORDER BY m.position) AS next_state
        FROM messages m WHERE m.chat_id = c.id AND m.position < q.position
    ), cut AS (
      SELECT ceil(GREATEST(0, coalesce(max(upto), 0) - p_history) / (p_history * 0.4)) * (p_history * 0.4) AS at FROM before
    ), kept AS (
      SELECT before.*, (SELECT coalesce(sum(f.tokens), 0) FROM files f WHERE f.message_id = before.id) AS heavy FROM before, cut
       WHERE before.upto - before.size >= cut.at AND before.state <> 'declined'
         AND NOT (before.role = 'user' AND before.next_state IS NOT DISTINCT FROM 'declined')
    ), told AS (
      SELECT kept.*, sum(heavy) OVER (ORDER BY position DESC) <= 150000 AS with_files FROM kept
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('role', role, 'content', content, 'files', files_of(told.id), 'with_files', with_files)
                              ORDER BY position), '[]'),
           (SELECT at > 0 FROM cut),
           coalesce(sum(size + CASE WHEN with_files THEN heavy ELSE 0 END), 0)
      INTO v_history, v_earlier, v_tokens
      FROM told;
  END IF;

  -- Most of what was said before comes from the cache, for a small part of the price. 2,000 are our own
  -- rules and what is taken from the memory, 800 an answer of common length.
  v_new := tokens_of(q.content) + 2000 + (
    SELECT coalesce(sum(tokens), 0) FROM files
     WHERE CASE WHEN p_again IS NULL THEN id = ANY (p_files) ELSE message_id = q.id END);
  v_reserved := ceil(p_input * (v_tokens * 0.3 + v_new) + p_output * 800);
  v_start := period_start(a.usage_anchor, now());
  SELECT coalesce((SELECT chat_cost FROM usage WHERE account_id = p_account AND period_start = v_start), 0) INTO v_used;
  IF v_used + v_reserved > a.chat_budget * p_share THEN
    RETURN jsonb_build_object('problem', 'budget', 'used', v_used, 'budget', a.chat_budget,
                              'resets_at', period_end(a.usage_anchor, now()));
  END IF;

  -- From here on it is certain. Nothing has been changed before.
  UPDATE messages SET state = 'failed' WHERE chat_id = c.id AND state = 'writing';
  INSERT INTO usage AS u (account_id, period_start, chat_messages, chat_cost) VALUES (p_account, v_start, 1, v_reserved)
  ON CONFLICT ON CONSTRAINT usage_pkey
  DO UPDATE SET chat_messages = u.chat_messages + 1, chat_cost = u.chat_cost + v_reserved;

  IF p_chat IS NULL THEN
    INSERT INTO chats (account_id, title, uses_memory, model)
      VALUES (p_account, coalesce(nullif(p_title, ''), (SELECT f.name FROM files f WHERE f.id = p_files[1]), ''), p_uses_memory, p_model)
      RETURNING * INTO c;
  ELSE
    UPDATE chats SET updated_at = now(), model = p_model WHERE id = c.id;
  END IF;
  IF p_again IS NULL THEN
    INSERT INTO messages (id, chat_id, position, role, content) VALUES (q.id, c.id, q.position, 'user', q.content);
    UPDATE files SET message_id = q.id, place = array_position(p_files, id) WHERE id = ANY (p_files);
  ELSE
    PERFORM drop_files(ARRAY(
      SELECT f.id FROM files f JOIN messages m ON m.id = f.message_id WHERE m.chat_id = c.id AND m.position > q.position));
    -- Nobody got to learning from it the first time.
    DELETE FROM jobs j USING messages m WHERE j.kind = 'learn' AND m.id::text = j.about AND m.chat_id = c.id AND m.position = q.position + 1;
    v_overdue := FOUND;
    DELETE FROM messages WHERE chat_id = c.id AND position > q.position;
    UPDATE messages SET content = q.content WHERE id = q.id;
  END IF;
  INSERT INTO messages (chat_id, position, role, state, alive_at, model, learned)
    VALUES (c.id, q.position + 1, 'assistant', 'writing', now(), p_model, CASE WHEN v_edited THEN '[]' ELSE v_learned END)
    RETURNING id INTO v_answer;

  -- The same question again teaches nothing new. Normally this is done while the answer is written, and
  -- the job is for the case that the server stops before that.
  v_learns := c.uses_memory AND q.content <> '' AND (p_again IS NULL OR v_edited OR v_overdue);
  IF v_learns THEN
    INSERT INTO jobs (kind, about, run_at, busy_until)
      VALUES ('learn', v_answer::text, now() + interval '5 minutes', now() + interval '1 minute');
  END IF;

  RETURN jsonb_build_object(
    'account', p_account, 'chat', c.id, 'new', p_chat IS NULL, 'title', c.title, 'uses_memory', c.uses_memory,
    'question', q.id, 'text', q.content, 'asked_at', q.created_at, 'files', files_of(q.id), 'answer', v_answer,
    'history', v_history, 'earlier', v_earlier, 'instructions', a.instructions,
    'learns', v_learns, 'learned', CASE WHEN v_edited THEN '[]' ELSE v_learned END,
    'taken_back', CASE WHEN v_edited THEN v_learned ELSE '[]' END,
    'reserved', v_reserved, 'left', GREATEST(0, floor(a.chat_budget * p_share)::bigint - v_used - v_reserved),
    'period', v_start, 'opened_at', now());
END
$$;

-- Keep what is written so far, and hear whether the person has stopped it. Nothing comes back when the
-- chat was deleted in the meantime.
CREATE FUNCTION save_answer(p_answer uuid, p_content text) RETURNS text
LANGUAGE sql SET search_path = clude AS $$
  UPDATE messages SET alive_at = now(),
         content = CASE WHEN state = 'stopped' THEN left(p_content, stopped_after) ELSE p_content END
   WHERE id = p_answer AND state IN ('writing', 'stopped') RETURNING state
$$;

-- What the chat has cost. p_reserved is what was set aside for it before.
CREATE FUNCTION charge_chat(p_account uuid, p_period timestamptz, p_answer uuid, p_cost bigint, p_reserved bigint) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  UPDATE messages SET cost = cost + p_cost WHERE id = p_answer;
  UPDATE usage SET chat_cost = GREATEST(0, chat_cost + p_cost - p_reserved)
   WHERE account_id = p_account AND period_start = p_period
$$;

-- The answer is written, one way or the other. Returns how it ended.
CREATE FUNCTION finish_answer(
  p_account uuid, p_period timestamptz, p_answer uuid, p_state text, p_content text, p_model text, p_recalled jsonb,
  p_cost bigint, p_reserved bigint
) RETURNS text
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_state text;
BEGIN
  -- Asked again because our first reply got lost.
  SELECT state INTO v_state FROM messages WHERE id = p_answer AND state NOT IN ('writing', 'stopped');
  IF FOUND THEN RETURN v_state; END IF;
  v_state := save_answer(p_answer, p_content);
  UPDATE messages SET state = CASE WHEN v_state = 'stopped' THEN 'stopped' ELSE p_state END, model = p_model, recalled = p_recalled
   WHERE id = p_answer AND v_state IS NOT NULL RETURNING state INTO v_state;
  PERFORM charge_chat(p_account, p_period, p_answer, p_cost, p_reserved);
  RETURN v_state;
END
$$;

-- The person does not want to read on.
CREATE FUNCTION stop_answer(p_account uuid, p_chat uuid, p_answer uuid, p_seen integer) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  UPDATE messages m SET state = 'stopped', stopped_after = p_seen, content = left(m.content, p_seen)
    FROM chats c WHERE c.id = p_chat AND c.account_id = p_account AND m.chat_id = c.id AND m.id = p_answer AND m.state = 'writing'
$$;

-- Delete one chat, or all with p_chat null. Returns how many went.
CREATE FUNCTION delete_chats(p_account uuid, p_chat uuid) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_gone integer;
BEGIN
  PERFORM drop_files(ARRAY(
    SELECT f.id FROM files f JOIN messages m ON m.id = f.message_id JOIN chats c ON c.id = m.chat_id
     WHERE c.account_id = p_account AND (p_chat IS NULL OR c.id = p_chat)));
  DELETE FROM chats c WHERE c.account_id = p_account AND (p_chat IS NULL OR c.id = p_chat);
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  DELETE FROM unread u WHERE p_chat IS NULL AND u.account_id = p_account;
  RETURN v_gone;
END
$$;

-- Delete an account with all that is in it, and with p_login also the login itself.
CREATE FUNCTION delete_account(p_account uuid, p_login boolean) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  SELECT drop_files(ARRAY(SELECT id FROM files WHERE account_id = p_account));
  INSERT INTO jobs (kind, about) SELECT 'delete_login', login_id FROM accounts WHERE id = p_account AND p_login
      ON CONFLICT DO NOTHING;
  DELETE FROM accounts WHERE id = p_account;
$$;

-- The next job whose time has come. Unless it is deleted before, it comes again: first in ten minutes,
-- then after ever longer pauses, at most a day.
CREATE FUNCTION take_job() RETURNS TABLE (id bigint, kind text, about text, attempts integer)
LANGUAGE sql SET search_path = clude AS $$
  UPDATE jobs j SET run_at = now() + LEAST(interval '10 minutes' * power(2, LEAST(j.attempts, 10)), interval '1 day'),
         busy_until = now() + interval '1 minute', attempts = j.attempts + 1
   WHERE j.id = (SELECT due.id FROM jobs due WHERE due.run_at <= now() ORDER BY due.run_at LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING j.id, j.kind, j.about, j.attempts
$$;

-- Remove what nobody needs any more. Called every few minutes.
CREATE FUNCTION clean() RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  DELETE FROM sessions WHERE expires_at < now();
  DELETE FROM oauth_codes WHERE expires_at < now();
  DELETE FROM oauth_tokens WHERE expires_at < now();
  DELETE FROM connections c WHERE created_at < now() - interval '1 day'
    AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.connection_id = c.id)
    AND NOT EXISTS (SELECT 1 FROM oauth_codes o WHERE o.connection_id = c.id);
  -- Apps that introduced themselves and then never got to see anybody.
  DELETE FROM oauth_clients o WHERE created_at < now() - interval '90 days'
    AND NOT EXISTS (SELECT 1 FROM connections c WHERE c.client_id = o.id);
  DELETE FROM turns WHERE until < now() - interval '1 hour';
  DELETE FROM wipes WHERE at < now() - interval '1 day';
  -- Attached, but the message was never sent.
  SELECT drop_files(ARRAY(SELECT id FROM files WHERE message_id IS NULL AND created_at < now() - interval '1 day'));
  -- The server that wrote these is gone.
  UPDATE messages m SET state = 'failed' WHERE m.state = 'writing' AND NOT being_written(m);
$$;

-- ── Who may touch this ──────────────────────────────────────────────────────────────────────────

-- Only the user that owns the schema, which is the one the server signs in with. Every new schema is
-- closed to others already; this also holds where somebody has changed the defaults.
REVOKE ALL ON SCHEMA clude FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA clude FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA clude FROM PUBLIC;
