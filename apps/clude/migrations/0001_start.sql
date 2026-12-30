-- 0001: everything Clude stores.
--
-- Clude keeps short facts ("memories") about people, and next to them passages of the conversations
-- these come from. An account is somebody who signed in. Their own memory is shared by the chat and all
-- apps they connect. A developer's account also holds memories about the people who use the developer's
-- app, each under the id the developer gave them.
--
--   * Memories and passages are returned only when the person is named. There is no way to ask for
--     "everyone's", so one end user can never see another's.
--   * Memories stay until somebody deletes them. Deleting removes the text and its history for good, and
--     the passages that say the same.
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
  -- Kept by `count_passages`. There is room for as many as for memories.
  passages_stored        integer NOT NULL DEFAULT 0,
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
  -- Whether Clude may go over their notes while they are away, see `dreams`, and when it last did.
  may_dream              boolean NOT NULL DEFAULT true,
  dreamed_at             timestamptz,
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
  -- What Claude read and wrote for the adds outside the chat, and what they have cost in all, see `count_add`.
  input_tokens  bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  add_cost      bigint NOT NULL DEFAULT 0,
  -- What was lost on calls that failed on our side, see `give_back`.
  lost_cost     bigint NOT NULL DEFAULT 0,
  -- What this month has less than the plan, because it was not paid for, see `allowance`.
  unpaid_adds     integer NOT NULL DEFAULT 0,
  unpaid_searches integer NOT NULL DEFAULT 0,
  unpaid_chat     bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, period_start)
);

-- What all free accounts together have cost on one day, in millionths of a dollar, see src/free.rs.
CREATE TABLE free_days (
  day  date PRIMARY KEY,
  cost bigint NOT NULL
);

-- ── Memories ────────────────────────────────────────────────────────────────────────────────────

-- '' means "not given". A row with user_id = '' belongs to no single person, for example something
-- an agent knows itself. The account holder's own memory has user_id = ' me', with a space in front.
-- Ids that come in through the API never begin with a space, so no developer's user can be called
-- that and get to see it.
--
-- What is in the account holder's own memory but about somebody else (only programs written for the
-- Clude before this one store that, see src/http/cortex.rs) has that somebody in run_id. So it is never
-- mixed up with what is known about the account holder.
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
  -- When the person said it. That can be long before it was stored, for example when old chats are read.
  -- What was said earlier never changes what was said later, see `apply_changes`.
  said_at    timestamptz NOT NULL DEFAULT now(),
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
-- "no, Porto" must be read in that order, also when the two reach different copies of the server. So
-- everybody takes a number, and the lowest one has the turn. Whoever stands in the line gives a sign of
-- life every few seconds. When a server dies, the next one goes on soon after.
CREATE TABLE queue (
  number      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- The fingerprint of the names, because these can be long.
  who         text NOT NULL,
  alive_until timestamptz NOT NULL
);
CREATE INDEX queue_who ON queue (account_id, who, number);

-- What somebody has deleted, remembered for a few days. A conversation that was handed in before must not
-- bring any of it back when it is done being read, and that can be late when a service is down.
CREATE TABLE wipes (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id    text NOT NULL,
  agent_id   text NOT NULL,
  app_id     text NOT NULL,
  run_id     text NOT NULL,
  -- The fingerprint of the one memory that was deleted, or empty: everything under these names. 'wish':
  -- the person has asked to have something forgotten, 'passages': only these were deleted.
  memory     text NOT NULL DEFAULT '',
  -- The fingerprint of all that `delete_memory` has returned, so that exactly this can be restored.
  whole      text,
  -- For a wish: when it was said. What people say after that may be learned again.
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
  -- While an answer is written, its server says every second or two that it is still at it. Empty when
  -- the answer has ended.
  alive_at      timestamptz,
  -- How many characters the person had seen when they stopped it.
  stopped_after integer,
  -- What this answer took from the memory and what was learned from the question, as it was at that moment.
  recalled      jsonb NOT NULL DEFAULT '[]',
  learned       jsonb NOT NULL DEFAULT '[]',
  -- How learning from the question before went. later: not yet, it is tried again. full: there was no
  -- room for all of it. failed: it was given up.
  lesson        text NOT NULL DEFAULT 'done' CHECK (lesson IN ('done', 'later', 'full', 'failed')),
  -- The question holds a password or the like, or the wish to have something forgotten. Then no passages
  -- are made of it.
  private       boolean NOT NULL DEFAULT false,
  model         text NOT NULL DEFAULT '',
  -- Millionths of a dollar.
  cost          bigint NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chat_id, position)
);
CREATE INDEX messages_writing ON messages (chat_id) WHERE state = 'writing';
CREATE INDEX messages_with_notes ON messages (chat_id) WHERE recalled <> '[]' OR learned <> '[]';

-- What was said itself, word for word, in passages of about 1,200 characters (src/memory/passages.rs). A
-- memory is one short sentence. Here is the rest: what the assistant had suggested, a name mentioned in
-- passing, the exact day. Nothing that somebody asked to have forgotten, and no lines with passwords and
-- the like, as far as the model that reads the conversation notices them.
CREATE TABLE passages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- As in `memories`.
  user_id    text NOT NULL DEFAULT '',
  agent_id   text NOT NULL DEFAULT '',
  app_id     text NOT NULL DEFAULT '',
  run_id     text NOT NULL DEFAULT '',
  -- From our own chat: the answer it ends with. Goes when that goes.
  message_id uuid REFERENCES messages(id) ON DELETE CASCADE,
  passage    text NOT NULL CHECK (char_length(passage) BETWEEN 1 AND 8000),
  metadata   jsonb NOT NULL DEFAULT '{}',
  -- When it was said, the first time.
  said_at    timestamptz NOT NULL,
  -- The memories that were learned from the same conversation. When one of them is deleted, this goes too.
  taught     uuid[] NOT NULL DEFAULT '{}',
  embedding  halfvec(1024),
  words      tsvector GENERATED ALWAYS AS (to_tsvector('simple', passage)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (user_id <> '' OR agent_id <> '' OR app_id <> '' OR run_id <> '')
) WITH (toast_tuple_target = 4080);
-- Every search reads the numbers and words of all passages of a person, so these stay in the row. The
-- text, which is only needed of the few that are found, moves out when there is no room for it.
ALTER TABLE passages ALTER COLUMN embedding SET STORAGE PLAIN;
ALTER TABLE passages ALTER COLUMN words SET STORAGE MAIN;
-- Some apps hand in the whole conversation again after every message.
CREATE UNIQUE INDEX passages_once ON passages (account_id, user_id, agent_id, app_id, run_id, message_id, md5(passage)) NULLS NOT DISTINCT;
CREATE INDEX passages_person ON passages (account_id, user_id, said_at, id);
CREATE INDEX passages_oldest ON passages (account_id, said_at);
CREATE INDEX passages_message ON passages (message_id);

-- What is set aside for an answer while it is written, in millionths of a dollar. Its server keeps saying
-- what it has cost so far. When that one falls silent, the rest is given back, see `let_go`. An answer can
-- be deleted before it has ended, and is paid for all the same.
CREATE TABLE held (
  answer_id    uuid PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  period_start timestamptz NOT NULL,
  amount       bigint NOT NULL,
  cost         bigint NOT NULL DEFAULT 0,
  -- So much of the cost is in `free_days` already.
  noted        bigint NOT NULL DEFAULT 0,
  alive_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX held_account ON held (account_id);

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

-- How many files somebody has handed in on a day, also those that are gone again.
CREATE TABLE uploads (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day        date NOT NULL,
  files      integer NOT NULL,
  PRIMARY KEY (account_id, day)
);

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
  question   text NOT NULL,
  -- So often the model could not read it.
  tries      integer NOT NULL DEFAULT 0
);
CREATE INDEX unread_account ON unread (account_id, id);
CREATE INDEX unread_chat ON unread (chat_id);

-- Work that must not get lost when a server stops: 'learn' from the question before an answer,
-- keep both word for word as 'passages' after that, 'delete_file' at the provider, 'delete_login' at the
-- sign-in service, 'dream' over somebody's notes, and give memories their 'vectors' that came back or were
-- brought over without them. For accounts that were brought over also: 'read' their old chats, and 'find_old'
-- ones that belong to a login.
-- `about` is the id of the answer, the file, the login or the account. Whoever takes a job puts it off for
-- a while; when they do not finish it, its time comes again.
CREATE TABLE jobs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind       text NOT NULL,
  about      text NOT NULL,
  run_at     timestamptz NOT NULL DEFAULT now(),
  -- Somebody is working on it, until then at the latest.
  busy_until timestamptz,
  attempts   integer NOT NULL DEFAULT 0,
  -- For 'learn': when the question was asked, and which day that was where the person is.
  said_at    timestamptz,
  day        date,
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
  used_at       timestamptz,
  salt          text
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
--
-- The new tokens are made from the old one and a salt. The salt that comes back is the one of the first
-- time, so whoever shows the old one again gets the very same tokens, and not a second row of them.
CREATE FUNCTION renew_tokens(p_token_hash text, p_client_id text, p_salt text, p_access_hash text, p_refresh_hash text)
RETURNS TABLE (scope text, salt text)
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  c record;
BEGIN
  SELECT t.used_at, t.salt, con.id, con.scope INTO c
    FROM oauth_tokens t JOIN connections con ON con.id = t.connection_id
   WHERE t.token_hash = p_token_hash AND t.kind = 'refresh' AND t.expires_at > now() AND con.client_id = p_client_id
     FOR UPDATE OF t;
  IF NOT FOUND THEN RETURN; END IF;
  IF c.used_at < now() - interval '2 minutes' THEN
    DELETE FROM connections WHERE id = c.id;
    RETURN;
  END IF;
  IF c.used_at IS NULL THEN
    UPDATE oauth_tokens t SET used_at = now(), salt = p_salt WHERE t.token_hash = p_token_hash;
    PERFORM give_tokens(c.id, p_access_hash, p_refresh_hash);
  END IF;
  RETURN QUERY SELECT c.scope, coalesce(c.salt, p_salt);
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

-- What an account may use in this month: what its plan has, as far as it was paid for.
-- Whoever changes to a bigger plan in the middle of a month pays the difference for the rest of the month, and
-- gets the same part of what the plan has more. Otherwise a single day of it would buy a whole month.
-- When the payment for a new month fails, there is as much as in the free plan until it is paid.
-- Both are written down by src/billing/mod.rs.
CREATE FUNCTION allowance(p_account uuid, p_period_start timestamptz)
RETURNS TABLE (adds integer, searches integer, chat bigint)
LANGUAGE sql STABLE SET search_path = clude AS $$
  SELECT GREATEST(0, a.adds_per_month - coalesce(u.unpaid_adds, 0)),
         GREATEST(0, a.searches_per_month - coalesce(u.unpaid_searches, 0)),
         GREATEST(0, a.chat_budget - coalesce(u.unpaid_chat, 0))
    FROM accounts a LEFT JOIN usage u ON u.account_id = a.id AND u.period_start = p_period_start
   WHERE a.id = p_account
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
    SELECT l.adds INTO v_limit FROM allowance(p_account, v_start) l;
    IF v_limit > 0 THEN
      INSERT INTO usage AS u (account_id, period_start, adds) VALUES (p_account, v_start, 1)
      ON CONFLICT ON CONSTRAINT usage_pkey DO UPDATE SET adds = u.adds + 1 WHERE u.adds < v_limit
      RETURNING u.adds INTO v_used;
    END IF;
  ELSIF p_kind = 'search' THEN
    SELECT l.searches INTO v_limit FROM allowance(p_account, v_start) l;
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

-- Something for this account has cost us so much. Always the last step, because all free accounts write to
-- the same row, and whoever holds it holds up the others.
CREATE FUNCTION note_cost(p_account uuid, p_cost bigint) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  INSERT INTO free_days AS d (day, cost)
    SELECT (now() AT TIME ZONE 'utc')::date, p_cost FROM accounts WHERE id = p_account AND plan = 'free' AND p_cost > 0
  ON CONFLICT (day) DO UPDATE SET cost = d.cost + excluded.cost
$$;

-- Give one back when a call failed on our side: customers pay only for calls that worked. What it has cost
-- all the same is our loss, but not without end. A program can send a text again and again that is too much
-- for the model, and would cost more than it pays. So in one month we lose no more than one add in twenty may
-- cost. false when that is reached: then the call counts like any other.
CREATE FUNCTION give_back(p_account uuid, p_period_start timestamptz, p_kind text, p_cost bigint, p_per_add bigint) RETURNS boolean
LANGUAGE plpgsql SET search_path = clude AS $$
BEGIN
  UPDATE usage u
     SET adds      = GREATEST(0, u.adds     - CASE WHEN p_kind = 'add'    THEN 1 ELSE 0 END),
         searches  = GREATEST(0, u.searches - CASE WHEN p_kind = 'search' THEN 1 ELSE 0 END),
         lost_cost = u.lost_cost + p_cost
   WHERE u.account_id = p_account AND u.period_start = p_period_start
     AND (p_cost = 0 OR u.lost_cost + p_cost <= (SELECT l.adds * p_per_add / 20 FROM allowance(p_account, p_period_start) l));
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM note_cost(p_account, p_cost);
  RETURN true;
END
$$;

-- What an add has really cost. Over the month one pays for p_per_add, which is enough for conversations of
-- common length. Whoever only sends long ones uses up more than one add with each, so nobody can cost more
-- than their plan is made for. Returns how many are used now.
CREATE FUNCTION count_add(
  p_account uuid, p_period_start timestamptz, p_input bigint, p_output bigint, p_cost bigint, p_per_add bigint
) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_adds integer;
BEGIN
  INSERT INTO usage AS u (account_id, period_start, input_tokens, output_tokens, add_cost)
    VALUES (p_account, p_period_start, p_input, p_output, p_cost)
  ON CONFLICT ON CONSTRAINT usage_pkey DO UPDATE
    SET input_tokens = u.input_tokens + p_input, output_tokens = u.output_tokens + p_output, add_cost = u.add_cost + p_cost,
        adds = GREATEST(u.adds, LEAST((u.add_cost + p_cost) / p_per_add, (SELECT l.adds FROM allowance(p_account, p_period_start) l)))
  RETURNING u.adds INTO v_adds;
  PERFORM note_cost(p_account, p_cost);
  RETURN v_adds;
END
$$;

-- The same for a search that has cost more than the p_per_search it pays for, because the question was long. It
-- counts as several. Most are short, and nobody has to wait for this.
CREATE FUNCTION count_search(p_account uuid, p_period_start timestamptz, p_cost bigint, p_per_search bigint) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_searches integer;
BEGIN
  UPDATE usage u
     SET searches = GREATEST(u.searches, LEAST(u.searches + (p_cost - 1) / p_per_search,
                                               (SELECT l.searches FROM allowance(p_account, p_period_start) l)))
   WHERE u.account_id = p_account AND u.period_start = p_period_start RETURNING u.searches INTO v_searches;
  PERFORM note_cost(p_account, p_cost);
  RETURN coalesce(v_searches, 0);
END
$$;

-- ── Changing memories ───────────────────────────────────────────────────────────────────────────

-- Take a number in the line for one person. `first`: it is our turn already. Nothing comes back when
-- p_most are standing there.
CREATE FUNCTION get_in_line(p_account uuid, p_who text, p_most integer) RETURNS TABLE (number bigint, first boolean)
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_before integer;
  v_number bigint;
BEGIN
  -- One at a time, so that whoever comes later also gets the higher number.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account || ' ' || p_who, 0));
  DELETE FROM queue q WHERE q.account_id = p_account AND q.who = p_who AND q.alive_until < clock_timestamp();
  SELECT count(*) INTO v_before FROM queue q WHERE q.account_id = p_account AND q.who = p_who;
  IF v_before >= p_most THEN RETURN; END IF;
  INSERT INTO queue AS q (account_id, who, alive_until) VALUES (p_account, p_who, clock_timestamp() + interval '12 seconds')
    RETURNING q.number INTO v_number;
  RETURN QUERY SELECT v_number, v_before = 0;
END
$$;

-- A sign of life from somebody in the line. Returns whether it is their turn, or nothing when they were
-- taken for dead.
CREATE FUNCTION still_in_line(p_number bigint) RETURNS boolean
LANGUAGE sql SET search_path = clude AS $$
  UPDATE queue SET alive_until = now() + interval '12 seconds'
   WHERE number = p_number AND alive_until BETWEEN now() AND now() + interval '9 seconds';
  SELECT NOT EXISTS (SELECT 1 FROM queue o WHERE o.account_id = q.account_id AND o.who = q.who AND o.number < q.number AND o.alive_until > now())
    FROM queue q WHERE q.number = p_number AND q.alive_until > now()
$$;

-- What an add compares a new conversation with, and may change. With a person given that is everything
-- about this person, narrowed down by the other names given. Without a person every name has to match,
-- because two runs may well be two different visitors. The same holds for the account holder's own
-- memory, where a run is somebody else.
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
  v_any_agent boolean := p_user NOT IN ('', ' me') AND p_agent = '';
  v_any_app   boolean := p_user NOT IN ('', ' me') AND p_app = '';
  v_any_run   boolean := p_user NOT IN ('', ' me') AND p_run = '';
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

-- The labels of a memory whose text was stored once more. Lists like tags are put together, everything
-- else is as in the newer ones.
CREATE FUNCTION merged(p_old jsonb, p_new jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_new <@ p_old OR octet_length(it::text) > 16384 THEN p_old ELSE it END FROM (
    SELECT p_old || coalesce(jsonb_object_agg(n.key, CASE
             WHEN jsonb_typeof(n.value) = 'array' AND jsonb_typeof(p_old->n.key) = 'array'
             THEN (p_old->n.key) || (SELECT coalesce(jsonb_agg(e), '[]') FROM jsonb_array_elements(n.value) e WHERE NOT (p_old->n.key) @> e)
             ELSE n.value END), '{}') AS it
      FROM jsonb_each(p_new) n
  ) t
$$;

-- What it takes to bring a memory back as it was, with its number and the last twenty things it said before.
-- To be asked before the memory is deleted. Its vector can be made anew, or it is taken along.
CREATE FUNCTION was(m memories, p_with_vector boolean) RETURNS text
LANGUAGE sql STABLE SET search_path = clude, public, extensions AS $$
  SELECT ((to_jsonb(m) - '{account_id,words}'::text[] - CASE WHEN p_with_vector THEN '' ELSE 'embedding' END)
          || jsonb_build_object('number', (SELECT n.number FROM memory_numbers n WHERE n.memory_id = m.id), 'before', (
               SELECT coalesce(jsonb_agg(jsonb_build_array(h.old_memory, h.new_memory, h.changed_at) ORDER BY h.id), '[]')
                 FROM (SELECT * FROM memory_history WHERE memory_id = m.id ORDER BY id DESC LIMIT 20) h)))::text
$$;

-- What people have said in old chats must not bring back what they delete now, or want forgotten. So of what
-- nobody has read yet, and was said up to p_until, everything goes that has a word in common with it. Words
-- do not count that stand in very many notes. Where that leaves nothing to compare, and in languages that
-- are written without spaces, all of it goes.
CREATE FUNCTION drop_unread(p_account uuid, p_text text, p_until timestamptz) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  WITH told AS (
    SELECT ARRAY(SELECT unnest(tsvector_to_array(to_tsvector('english', p_text)))
                 EXCEPT SELECT unnest('{also,feel,get,go,know,like,live,love,name,need,person,plan,prefer,think,use,user,want,work,would}'::text[])) AS words
  )
  DELETE FROM unread u USING told
   WHERE u.account_id = p_account AND u.said_at <= p_until
     AND (told.words = '{}' OR p_text ~ '[\u0E00-\u1DFF\u3040-\uFAFF]'
          OR told.words && tsvector_to_array(to_tsvector('english', u.question)))
$$;

-- An answer in the chat keeps the notes it is based on, and what was learned from its question. A note
-- that is deleted goes from there, too. p_memories null: all of them.
CREATE FUNCTION forget_in_chats(p_account uuid, p_memories uuid[]) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  UPDATE messages m SET
         recalled = (SELECT coalesce(jsonb_agg(e ORDER BY n), '[]') FROM jsonb_array_elements(m.recalled) WITH ORDINALITY t(e, n)
                      WHERE NOT coalesce((e->>'id')::uuid = ANY (p_memories), true)),
         learned  = (SELECT coalesce(jsonb_agg(e ORDER BY n), '[]') FROM jsonb_array_elements(m.learned) WITH ORDINALITY t(e, n)
                      WHERE NOT coalesce((e->>'id')::uuid = ANY (p_memories), true))
    FROM chats c
   WHERE c.account_id = p_account AND m.chat_id = c.id AND (m.recalled <> '[]' OR m.learned <> '[]')
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(m.recalled || m.learned) e
                  WHERE coalesce((e->>'id')::uuid = ANY (p_memories), true))
$$;

-- Apply a list of changes to one person's memory, all or nothing.
--   {"op": "add",     "memory", "event_date", "metadata", "vector": which of p_vectors, from 0}
--   {"op": "replace", "id", "seen", …same}   "seen" is the text the decision was based on
--   {"op": "forget",  "id", "seen"}          the person wants it forgotten
--   {"op": "undo",    "id", "seen", …same}   take back an add, or a replace: then with the text from before
--   {"op": "unsay",   "id", "seen", …same}   the same, but it may be learned again, see `take_back`
-- Only what `known` shows under the same names can be replaced or forgotten. A replace whose target
-- has changed or gone since it was read is stored as a new memory instead, so nothing is ever
-- overwritten blindly. And nothing that was said after p_said is changed at all: a lesson can be late,
-- because old chats are read or a service did not answer the first time.
-- And what somebody has deleted since p_since, when the lesson began, does not come back, neither as it
-- was nor inside a sentence that was to take its place. Without these two it is about something that is
-- said and done right now.
-- p_turn is the number in the line, for whoever has to stand there. A server can be put to sleep in the
-- middle of its work, and when it wakes up it is somebody else's turn: then nothing is written.
--
-- What is returned says what has become of each change: ADD, UPDATE, DELETE (with `was` for
-- `restore_memory`), NONE (it was there already) or FULL (there is no room for it).
CREATE FUNCTION apply_changes(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_changes jsonb, p_vectors real[],
  p_source text, p_since timestamptz, p_said timestamptz, p_turn bigint
)
RETURNS TABLE (event text, id uuid, memory text, previous_memory text, event_date date, previous_event_date date, was text)
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  c        jsonb;
  v_exact  boolean := p_user IN ('', ' me'); -- as in `known`
  v_op     text;
  v_text   text;
  v_date   date;
  v_meta   jsonb;
  v_place  integer;
  v_vector halfvec(1024);
  v_target memories%ROWTYPE;
  v_twin   uuid;
  v_was    text;
  v_new    uuid;
  v_stored integer;
  v_max    integer;
  v_delta  integer := 0;
  v_gone   uuid[] := '{}';
  v_news   boolean := false;
  v_now    timestamptz;
BEGIN
  p_since := coalesce(p_since, now());
  p_said := coalesce(p_said, now());
  -- One writer at a time per customer: keeps the stored count exact and the checks below honest.
  SELECT a.memories_stored, a.max_memories INTO v_stored, v_max
    FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown account'; END IF;
  IF p_turn IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.number = p_turn AND q.alive_until > clock_timestamp()) THEN
    RAISE EXCEPTION 'too_late';
  END IF;

  IF EXISTS (SELECT 1 FROM wipes w
              WHERE w.account_id = p_account AND w.at >= p_since AND w.user_id = p_user AND w.memory = ''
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
    IF v_op NOT IN ('add', 'replace', 'forget', 'undo', 'unsay') THEN RAISE EXCEPTION 'unknown op %', v_op; END IF;

    IF v_op <> 'add' THEN
      SELECT m.* INTO v_target FROM memories m
       WHERE m.id = (c->>'id')::uuid AND m.account_id = p_account AND m.user_id = p_user
         AND (m.agent_id = p_agent OR (NOT v_exact AND p_agent = ''))
         AND (m.app_id = p_app OR (NOT v_exact AND p_app = ''))
         AND (m.run_id = p_run OR (NOT v_exact AND p_run = ''));
      CONTINUE WHEN v_target.said_at > p_said OR (v_op <> 'replace' AND v_target.memory IS DISTINCT FROM c->>'seen');
    END IF;

    IF v_op = 'forget' OR (v_op IN ('undo', 'unsay') AND v_text IS NULL) THEN
      v_was := was(v_target, false);
      DELETE FROM memories m WHERE m.id = v_target.id;
      v_delta := v_delta - 1;
      v_gone := v_gone || v_target.id;
      RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, NULL::date, v_target.event_date, v_was;
      CONTINUE WHEN v_op = 'unsay';
      PERFORM forget_said(v_target);
      INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id, memory, at)
        VALUES (p_account, v_target.user_id, v_target.agent_id, v_target.app_id, v_target.run_id, md5(v_target.memory),
                CASE WHEN v_op = 'forget' THEN p_since ELSE v_now END);
      IF p_user = ' me' THEN PERFORM drop_unread(p_account, v_target.memory, p_said); END IF;
      CONTINUE;
    END IF;

    CONTINUE WHEN EXISTS (
      SELECT 1 FROM wipes w
       WHERE w.account_id = p_account AND w.at >= p_since AND w.user_id = p_user
         AND ((w.memory = md5(v_text) AND (p_agent = '' OR w.agent_id = p_agent) AND (p_app = '' OR w.app_id = p_app)
               AND (p_run = '' OR w.run_id = p_run))
              OR (v_op = 'replace' AND v_target.id IS NULL AND w.memory IN ('', md5(c->>'seen')))));

    IF v_op <> 'add' AND v_target.memory = c->>'seen' THEN
      -- The new sentence may already be there as its own memory: then only the outdated one goes.
      UPDATE memories m SET said_at = GREATEST(m.said_at, p_said)
       WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = v_target.agent_id
         AND m.app_id = v_target.app_id AND m.run_id = v_target.run_id
         AND md5(m.memory) = md5(v_text) AND m.id <> v_target.id
       RETURNING m.id INTO v_twin;
      IF v_twin IS NOT NULL THEN
        v_was := was(v_target, false);
        DELETE FROM memories m WHERE m.id = v_target.id;
        UPDATE passages p SET taught = array_replace(p.taught, v_target.id, v_twin)
         WHERE p.account_id = p_account AND p.user_id = p_user AND p.taught @> ARRAY[v_target.id];
        v_delta := v_delta - 1;
        v_gone := v_gone || v_target.id;
        RETURN QUERY SELECT 'DELETE'::text, v_target.id, NULL::text, v_target.memory, NULL::date, v_target.event_date, v_was;
        CONTINUE;
      END IF;
      UPDATE memories m
         SET memory = v_text, event_date = v_date, metadata = m.metadata || v_meta, embedding = v_vector,
             said_at = p_said, updated_at = v_now
       WHERE m.id = v_target.id;
      IF v_text <> v_target.memory THEN
        INSERT INTO memory_history (memory_id, old_memory, new_memory) VALUES (v_target.id, v_target.memory, v_text);
      END IF;
      v_news := true;
      RETURN QUERY SELECT 'UPDATE'::text, v_target.id, v_text, v_target.memory, v_date, v_target.event_date, NULL::text;
      CONTINUE;
    END IF;

    -- The same sentence once more. It may come with labels or a day it did not have yet.
    RETURN QUERY UPDATE memories m
         SET metadata = merged(m.metadata, v_meta), event_date = coalesce(m.event_date, v_date), said_at = GREATEST(m.said_at, p_said)
       WHERE m.account_id = p_account AND m.user_id = p_user AND m.agent_id = p_agent AND m.app_id = p_app
         AND m.run_id = p_run AND md5(m.memory) = md5(v_text)
       RETURNING 'NONE'::text, m.id, m.memory, NULL::text, m.event_date, NULL::date, NULL::text;
    CONTINUE WHEN FOUND;

    IF v_stored + v_delta >= v_max THEN
      RETURN QUERY SELECT 'FULL'::text, NULL::uuid, v_text, NULL::text, v_date, NULL::date, NULL::text;
      CONTINUE;
    END IF;
    INSERT INTO memories AS m
        (account_id, user_id, agent_id, app_id, run_id, memory, event_date, metadata, source, said_at, embedding, created_at, updated_at)
      VALUES (p_account, p_user, p_agent, p_app, p_run, v_text, v_date, v_meta, p_source, p_said, v_vector, v_now, v_now)
      RETURNING m.id INTO v_new;
    v_delta := v_delta + 1;
    v_news := true;
    RETURN QUERY SELECT 'ADD'::text, v_new, v_text, NULL::text, v_date, NULL::date, NULL::text;
  END LOOP;

  IF v_delta <> 0 THEN
    UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored + v_delta), updated_at = now()
     WHERE a.id = p_account;
  END IF;
  IF p_user = ' me' AND v_gone <> '{}' THEN
    PERFORM forget_in_chats(p_account, v_gone);
  END IF;
  IF p_user = ' me' AND v_news THEN
    -- Clude dreams over it when they have been quiet for some hours, after a day in any case, and not twice
    -- in one night.
    INSERT INTO jobs AS j (kind, about, run_at)
      SELECT 'dream', p_account::text, GREATEST(now() + interval '6 hours', a.dreamed_at + interval '20 hours')
        FROM accounts a WHERE a.id = p_account AND a.may_dream
      ON CONFLICT (kind, about) DO UPDATE SET run_at = LEAST(excluded.run_at, j.created_at + interval '1 day');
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
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE; -- as everybody who writes, see `apply_changes`
  SELECT m.memory INTO v_old FROM memories m WHERE m.id = p_id AND m.account_id = p_account AND (m.user_id = ' me') = p_mine;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE memories m
     SET memory     = coalesce(p_memory, m.memory),
         embedding  = CASE WHEN p_memory IS NULL OR p_memory = m.memory THEN m.embedding ELSE p_embedding::halfvec(1024) END,
         metadata   = coalesce(p_metadata, m.metadata),
         said_at    = CASE WHEN p_memory IS NULL THEN m.said_at ELSE now() END,
         updated_at = now()
   WHERE m.id = p_id;
  IF p_memory IS NOT NULL AND p_memory <> v_old THEN
    INSERT INTO memory_history (memory_id, old_memory, new_memory) VALUES (p_id, v_old, p_memory);
  END IF;
  RETURN true;
END
$$;

-- Delete one memory by hand. Returns what it takes to restore it, or nothing when there is no such memory.
CREATE FUNCTION delete_memory(p_account uuid, p_mine boolean, p_id uuid) RETURNS text
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_gone memories%ROWTYPE;
  v_was  text;
BEGIN
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  SELECT m.* INTO v_gone FROM memories m WHERE m.id = p_id AND m.account_id = p_account AND (m.user_id = ' me') = p_mine;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_was := was(v_gone, true); -- so that nobody has to be asked for the vector
  DELETE FROM memories m WHERE m.id = p_id;
  PERFORM forget_said(v_gone);
  UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored - 1), updated_at = now() WHERE a.id = p_account;
  INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id, memory, whole)
    VALUES (p_account, v_gone.user_id, v_gone.agent_id, v_gone.app_id, v_gone.run_id, md5(v_gone.memory), md5(v_was));
  IF p_mine THEN
    PERFORM forget_in_chats(p_account, ARRAY[p_id]);
    PERFORM drop_unread(p_account, v_gone.memory, now());
  END IF;
  RETURN v_was;
END
$$;

-- Bring back a memory that was deleted by mistake, as it was. That also works when there is no room any
-- more, but not without end. Returns its id. The passages that went with it are gone.
-- p_by_hand: p_was comes from somebody's browser. So it has to be exactly what `delete_memory` returned
-- a while ago, otherwise nothing happens and nothing is returned.
-- p_said: who brings it back says so then, and nothing that was said before may delete it again.
CREATE FUNCTION restore_memory(p_account uuid, p_was text, p_vector real[], p_said timestamptz, p_by_hand boolean) RETURNS uuid
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  v_account accounts%ROWTYPE;
  v_was     memories%ROWTYPE;
  v_there   uuid;
BEGIN
  SELECT a.* INTO v_account FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF p_by_hand THEN
    DELETE FROM wipes w WHERE w.account_id = p_account AND w.whole = md5(p_was);
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  v_was := jsonb_populate_record(NULL::memories, p_was::jsonb);
  SELECT m.id INTO v_there FROM memories m
   WHERE m.account_id = p_account AND m.user_id = v_was.user_id AND m.agent_id = v_was.agent_id AND m.app_id = v_was.app_id
     AND m.run_id = v_was.run_id AND md5(m.memory) = md5(v_was.memory);
  IF FOUND THEN RETURN v_there; END IF;
  IF v_account.memories_stored >= v_account.max_memories + 100 THEN RAISE EXCEPTION 'storage_full'; END IF;
  IF EXISTS (SELECT 1 FROM memories m WHERE m.id = v_was.id) THEN v_was.id := gen_random_uuid(); END IF;
  INSERT INTO memories
      (id, account_id, user_id, agent_id, app_id, run_id, memory, event_date, metadata, source, said_at, embedding, created_at, updated_at)
    VALUES (v_was.id, p_account, v_was.user_id, v_was.agent_id, v_was.app_id, v_was.run_id, v_was.memory, v_was.event_date, v_was.metadata,
            v_was.source, coalesce(p_said, v_was.said_at), coalesce(p_vector::halfvec(1024), v_was.embedding), v_was.created_at, v_was.updated_at);
  INSERT INTO memory_numbers (number, memory_id) SELECT n, v_was.id FROM (SELECT (p_was::jsonb->>'number')::bigint AS n) t WHERE n IS NOT NULL
    ON CONFLICT DO NOTHING;
  INSERT INTO memory_history (memory_id, old_memory, new_memory, changed_at)
    SELECT v_was.id, h.e->>0, h.e->>1, (h.e->>2)::timestamptz
      FROM jsonb_array_elements(p_was::jsonb->'before') WITH ORDINALITY AS h(e, n) ORDER BY h.n;
  UPDATE accounts a SET memories_stored = a.memories_stored + 1, updated_at = now() WHERE a.id = p_account;
  RETURN v_was.id;
END
$$;

-- Somebody puts a question to the chat differently. So what it had taught (`messages.learned`) does not hold
-- any more, the last thing first, because a later one can build on an earlier one. Unlike what somebody
-- deletes, it may be learned again: most of the question often stays as it was. p_said: when it was asked.
-- What was said after that stays. Returns whether there are memories now that wait for their vectors.
CREATE FUNCTION take_back(p_account uuid, p_learned jsonb, p_said timestamptz) RETURNS boolean
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  l      jsonb;
  v_wait boolean := false;
BEGIN
  FOR l IN SELECT e FROM jsonb_array_elements(p_learned) WITH ORDINALITY AS t(e, n)
            WHERE e->'undone' IS DISTINCT FROM 'true' ORDER BY n DESC LOOP
    IF l->>'event' = 'DELETE' THEN
      BEGIN
        CONTINUE WHEN restore_memory(p_account, l->>'was', NULL, NULL, false) IS NULL;
      EXCEPTION WHEN raise_exception THEN CONTINUE; -- there is no room for it
      END;
    ELSE
      PERFORM apply_changes(p_account, ' me', '', '', '', jsonb_build_array(jsonb_build_object(
        'op', 'unsay', 'id', l->'id', 'seen', l->'memory', 'memory', CASE WHEN l->>'event' = 'UPDATE' THEN l->'previous_memory' END,
        'event_date', l->'previous_event_date')), '{}', 'you', NULL, p_said, NULL);
    END IF;
    v_wait := v_wait OR l->>'event' <> 'ADD';
  END LOOP;
  IF v_wait THEN
    -- The server that asks does this at once. The job is for the case that it cannot.
    INSERT INTO jobs (kind, about, run_at) VALUES ('vectors', p_account::text, now() + interval '1 minute') ON CONFLICT DO NOTHING;
  END IF;
  RETURN v_wait;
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
  INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id) VALUES (p_account, p_user, p_agent, p_app, p_run);
  DELETE FROM memories m
   WHERE m.account_id = p_account AND m.user_id = p_user
     AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
     AND (p_run = '' OR m.run_id = p_run);
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  IF v_gone > 0 THEN
    UPDATE accounts a SET memories_stored = GREATEST(0, a.memories_stored - v_gone), updated_at = now() WHERE a.id = p_account;
  END IF;
  DELETE FROM passages p
   WHERE p.account_id = p_account AND p.user_id = p_user
     AND (p_agent = '' OR p.agent_id = p_agent) AND (p_app = '' OR p.app_id = p_app)
     AND (p_run = '' OR p.run_id = p_run);
  IF p_user = ' me' AND p_agent = '' AND p_app = '' AND p_run = '' THEN
    PERFORM forget_in_chats(p_account, NULL);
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

-- ── Dreams ──────────────────────────────────────────────────────────────────────────────────────

-- What Clude notices while somebody is away: a sentence that follows from a few of their notes together. It
-- is a guess, so it stays apart from what is known: it does not count as a note, nothing is learned from it,
-- and it never changes one. See src/memory/dreams.rs.
CREATE TABLE dreams (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Nothing when the person has deleted it, or when newer ones have taken its place. What it rested on is
  -- still known then, so that it does not come back.
  dream      text CHECK (char_length(dream) BETWEEN 1 AND 400),
  -- The notes it was made from. Whoever wrote it has seen no others.
  rests_on   uuid[] NOT NULL CHECK (cardinality(rests_on) BETWEEN 2 AND 5),
  -- After this day it is of no use any more.
  until      date NOT NULL,
  -- Not now(), so that those of one night stay in their order.
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX dreams_account ON dreams (account_id, created_at DESC);

-- A dream only holds as long as every note it rests on is there and says the same. This hangs on the notes
-- themselves, so that no way of changing or deleting one can forget about it.
CREATE FUNCTION wake_up() RETURNS trigger
LANGUAGE plpgsql SET search_path = clude AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM dreams d WHERE d.account_id = OLD.account_id AND OLD.id = ANY (d.rests_on);
  ELSE
    DELETE FROM dreams d USING (SELECT DISTINCT account_id FROM gone) a WHERE d.account_id = a.account_id
      AND EXISTS (SELECT 1 FROM unnest(d.rests_on) note WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = note));
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER memories_changed AFTER UPDATE OF memory, event_date ON memories FOR EACH ROW
  WHEN (OLD.memory <> NEW.memory OR OLD.event_date IS DISTINCT FROM NEW.event_date) EXECUTE FUNCTION wake_up();
CREATE TRIGGER memories_went AFTER DELETE ON memories REFERENCING OLD TABLE AS gone
  FOR EACH STATEMENT EXECUTE FUNCTION wake_up();

-- The notes to dream over: the newest, and of the older ones some by chance, so that over time every note
-- meets many others. Only what is about the account holder. Nothing when it is not worth it: they do not
-- want it, less than p_news notes are new or changed since the last time, or nobody was in the app for a
-- month, and so nobody would see it.
CREATE FUNCTION dream_over(p_account uuid, p_news integer, p_most integer)
RETURNS TABLE (id uuid, memory text, event_date date, said_at timestamptz)
LANGUAGE sql VOLATILE SET search_path = clude AS $$
  WITH mine AS MATERIALIZED (
    SELECT m.*, row_number() OVER (ORDER BY m.updated_at DESC, m.id) AS place FROM (
      SELECT o.id, o.memory, o.event_date, o.said_at, o.updated_at FROM memories o
       WHERE o.account_id = p_account AND o.user_id = ' me' AND o.run_id = ''
       ORDER BY o.created_at DESC, o.id DESC LIMIT 20000 -- as in search_memories
    ) m
     WHERE char_length(m.memory) <= 500 -- what is longer was stored word for word, and is no single fact
  )
  SELECT m.id, m.memory, m.event_date, m.said_at FROM mine m
   WHERE EXISTS (
     SELECT 1 FROM accounts a
      WHERE a.id = p_account AND a.may_dream
        AND (SELECT count(*) FROM mine n WHERE n.updated_at > coalesce(a.dreamed_at, '-infinity')) >= p_news
        AND (EXISTS (SELECT 1 FROM sessions s WHERE s.account_id = a.id AND s.expires_at > now())
             OR EXISTS (SELECT 1 FROM chats c WHERE c.account_id = a.id AND c.updated_at > now() - interval '30 days')))
   ORDER BY m.place > p_most / 2, CASE WHEN m.place > p_most / 2 THEN random() ELSE m.place END LIMIT p_most
$$;

-- Keep what was dreamed: [{"dream", "until", "rests_on": [{"id", "memory": as it was read}]}], the most useful
-- first. One is dropped when a note it rests on has changed or gone since then, or when two of them already
-- stand behind another dream, also behind one the person has deleted. p_at: when the notes were read. p_most:
-- so many stay, the newest. Returns how many are new.
CREATE FUNCTION keep_dreams(p_account uuid, p_at timestamptz, p_dreams jsonb, p_most integer) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  d       jsonb;
  v_notes uuid[];
  v_kept  integer := 0;
BEGIN
  -- As everybody who writes, see `apply_changes`. So no note can go between the look at it and the writing.
  UPDATE accounts a SET dreamed_at = p_at WHERE a.id = p_account AND a.may_dream;
  IF NOT FOUND THEN RETURN 0; END IF;
  FOR d IN SELECT e FROM jsonb_array_elements(p_dreams) WITH ORDINALITY t(e, n) ORDER BY n DESC LOOP
    SELECT array_agg(m.id ORDER BY t.n) INTO v_notes
      FROM jsonb_array_elements(d->'rests_on') WITH ORDINALITY t(e, n)
      JOIN memories m ON m.id = (t.e->>'id')::uuid AND m.account_id = p_account AND m.user_id = ' me' AND m.memory = t.e->>'memory';
    CONTINUE WHEN coalesce(cardinality(v_notes), 0) < jsonb_array_length(d->'rests_on')
      OR EXISTS (SELECT 1 FROM dreams o WHERE o.account_id = p_account
                    AND (SELECT count(*) FROM unnest(o.rests_on) note WHERE note = ANY (v_notes)) > 1);
    INSERT INTO dreams (account_id, dream, rests_on, until) VALUES (p_account, d->>'dream', v_notes, (d->>'until')::date);
    v_kept := v_kept + 1;
  END LOOP;
  UPDATE dreams o SET dream = NULL WHERE o.id IN (
    SELECT i.id FROM dreams i WHERE i.account_id = p_account AND i.dream IS NOT NULL ORDER BY i.created_at DESC, i.id OFFSET p_most);
  RETURN v_kept;
END
$$;

-- The switch in the settings. When it goes off, so does all that was dreamed.
CREATE FUNCTION let_dream(p_account uuid, p_on boolean) RETURNS void
LANGUAGE plpgsql SET search_path = clude AS $$
BEGIN
  UPDATE accounts a SET may_dream = p_on, updated_at = now() WHERE a.id = p_account;
  IF NOT p_on THEN DELETE FROM dreams d WHERE d.account_id = p_account; END IF;
END
$$;

-- ── Passages ────────────────────────────────────────────────────────────────────────────────────

-- How many there are is counted here and not by those who write, because passages can also go along with
-- something else that is deleted.
CREATE FUNCTION count_passages() RETURNS trigger
LANGUAGE plpgsql SET search_path = clude AS $$
BEGIN
  UPDATE accounts a SET passages_stored = GREATEST(0, a.passages_stored + CASE TG_OP WHEN 'INSERT' THEN n.many ELSE -n.many END)
    FROM (SELECT account_id, count(*)::integer AS many FROM changed GROUP BY account_id) n WHERE a.id = n.account_id;
  RETURN NULL;
END
$$;
CREATE TRIGGER passages_came AFTER INSERT ON passages REFERENCING NEW TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION count_passages();
CREATE TRIGGER passages_went AFTER DELETE ON passages REFERENCING OLD TABLE AS changed
  FOR EACH STATEMENT EXECUTE FUNCTION count_passages();

-- Keep what was said itself, after everything was learned from it. `p_vectors` holds the numbers of all
-- passages in one row, in their order, or nothing. `p_outgrown` are shorter forms of these: the question,
-- handed in before there was an answer. `p_taught` are the memories that were learned from it. p_since and
-- p_turn: as in `apply_changes`. When there is no room any more, the oldest passages of the account go.
-- Returns how many of these are kept now.
CREATE FUNCTION keep_passages(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_message uuid, p_passages text[], p_vectors real[],
  p_outgrown text[], p_metadata jsonb, p_taught uuid[], p_since timestamptz, p_said timestamptz, p_turn bigint
) RETURNS integer
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  v_max  integer;
  v_kept integer;
BEGIN
  SELECT a.max_memories INTO v_max FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown account'; END IF;
  IF p_turn IS NOT NULL AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.number = p_turn AND q.alive_until > clock_timestamp()) THEN
    RAISE EXCEPTION 'too_late';
  END IF;
  IF p_message IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = p_message) THEN RETURN 0; END IF;
  -- Whatever was deleted since may stand in here as well, in other words.
  IF EXISTS (SELECT 1 FROM wipes w
              WHERE w.account_id = p_account AND w.at >= p_since AND w.user_id = p_user
                AND (p_user = ' me' OR ((w.agent_id = '' OR w.agent_id = p_agent) AND (w.app_id = '' OR w.app_id = p_app)
                                        AND (w.run_id = '' OR w.run_id = p_run)))) THEN
    RETURN 0;
  END IF;

  DELETE FROM passages p
   WHERE p.account_id = p_account AND p.user_id = p_user AND p.agent_id = p_agent AND p.app_id = p_app AND p.run_id = p_run
     AND p.message_id IS NULL AND md5(p.passage) IN (SELECT md5(o) FROM unnest(p_outgrown) o);

  INSERT INTO passages AS p (account_id, user_id, agent_id, app_id, run_id, message_id, passage, metadata, said_at, taught, embedding)
    SELECT p_account, p_user, p_agent, p_app, p_run, p_message, t.passage, p_metadata, p_said, p_taught,
           CASE WHEN cardinality(p_vectors) > 0 THEN p_vectors[(min(t.place) - 1) * 1024 + 1 : min(t.place) * 1024]::halfvec(1024) END
      FROM unnest(p_passages) WITH ORDINALITY AS t(passage, place) GROUP BY t.passage
  ON CONFLICT (account_id, user_id, agent_id, app_id, run_id, message_id, md5(passage)) DO UPDATE
    SET said_at = LEAST(p.said_at, excluded.said_at), metadata = merged(p.metadata, excluded.metadata),
        taught = p.taught || (SELECT coalesce(array_agg(e), '{}') FROM unnest(excluded.taught) e WHERE e <> ALL (p.taught));
  GET DIAGNOSTICS v_kept = ROW_COUNT;

  DELETE FROM passages p
   WHERE p.id IN (SELECT o.id FROM passages o WHERE o.account_id = p_account ORDER BY o.said_at, o.id
                   LIMIT GREATEST(0, (SELECT a.passages_stored FROM accounts a WHERE a.id = p_account) - v_max));
  RETURN v_kept;
END
$$;

-- How well a person's passages fit a question, the best first. As in `search_memories`, with one
-- difference: passages are long, and hardly any of them has most of the question's words. So the one that
-- has the most counts as having all. Without a vector only the words count, as they are. `p_without`: not
-- what these answers of our own chat are about.
CREATE FUNCTION near_passages(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_metadata jsonb, p_without uuid[],
  p_query text, p_meaning halfvec, p_limit integer, p_min_score float8
)
RETURNS TABLE (id uuid, score float8)
LANGUAGE plpgsql STABLE
SET search_path = clude, public, extensions
SET plan_cache_mode = force_custom_plan
SET jit = off
AS $$
#variable_conflict use_column
DECLARE
  v_words text[]  := tsvector_to_array(to_tsvector('simple', left(p_query, 1000)));
  v_any   tsquery := replace(plainto_tsquery('simple', left(p_query, 1000))::text, ' & ', ' | ')::tsquery;
BEGIN
  RETURN QUERY
  WITH mine AS MATERIALIZED (
    SELECT p.id, GREATEST(0, coalesce(1 - (p.embedding <=> p_meaning), 0))::float8 AS closeness,
           CASE WHEN p.words @@ v_any
                THEN tsvector_to_array(ts_filter(setweight(p.words, 'A', v_words), '{a}')) END AS found
      FROM passages p
     WHERE p.account_id = p_account AND p.user_id = p_user
       AND (p_agent = '' OR p.agent_id = p_agent) AND (p_app = '' OR p.app_id = p_app) AND (p_run = '' OR p.run_id = p_run)
       AND (p_metadata IS NULL OR p.metadata @> p_metadata) AND (p.message_id IS NULL OR p.message_id <> ALL (p_without))
     ORDER BY p.said_at DESC, p.id DESC LIMIT 20000
  ), mixes AS MATERIALIZED (
    SELECT mine.found, count(*) AS n FROM mine WHERE mine.found IS NOT NULL GROUP BY mine.found
  ), rare AS MATERIALIZED (
    SELECT w.word, ln(1 + ((SELECT count(*) FROM mine) - sum(x.n) + 0.5) / (sum(x.n) + 0.5))::float8 AS weight
      FROM mixes x, unnest(x.found) AS w(word) GROUP BY w.word
  ), wording AS MATERIALIZED (
    SELECT x.found, sum(rare.weight) AS weight
      FROM mixes x, unnest(x.found) AS w(word) JOIN rare ON rare.word = w.word GROUP BY x.found
  ), whole AS MATERIALIZED (
    SELECT CASE WHEN p_meaning IS NULL THEN (SELECT sum(rare.weight) FROM rare) ELSE max(wording.weight) END AS weight FROM wording
  ), mixed AS (
    SELECT mine.id, mine.closeness + (1 - mine.closeness) * CASE WHEN p_meaning IS NULL THEN 1 ELSE 0.25 END
                      * coalesce(wording.weight / (SELECT whole.weight FROM whole), 0) AS score
      FROM mine LEFT JOIN wording ON wording.found = mine.found
  )
  SELECT m.id, m.score FROM mixed m WHERE m.score > 0 AND m.score >= p_min_score ORDER BY m.score DESC, m.id LIMIT p_limit;
END
$$;

CREATE FUNCTION search_passages(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_metadata jsonb, p_without uuid[],
  p_query text, p_embedding real[], p_limit integer, p_min_score float8
)
RETURNS TABLE (
  id uuid, passage text, user_id text, agent_id text, app_id text, run_id text, metadata jsonb, message_id uuid,
  said_at timestamptz, created_at timestamptz, score float8
)
LANGUAGE sql STABLE SET search_path = clude, public, extensions AS $$
  SELECT p.id, p.passage, p.user_id, p.agent_id, p.app_id, p.run_id, p.metadata, p.message_id, p.said_at, p.created_at, n.score
    FROM near_passages(p_account, p_user, p_agent, p_app, p_run, p_metadata, p_without, p_query, p_embedding::halfvec(1024),
                       p_limit, p_min_score) n
    JOIN passages p ON p.id = n.id
   ORDER BY n.score DESC, p.said_at DESC, p.id
$$;

-- A page of passages, what was said last first.
CREATE FUNCTION list_passages(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_limit integer, p_before timestamptz, p_before_id uuid
)
RETURNS TABLE (
  id uuid, passage text, user_id text, agent_id text, app_id text, run_id text, metadata jsonb, message_id uuid,
  said_at timestamptz, created_at timestamptz
)
LANGUAGE sql STABLE SET search_path = clude SET plan_cache_mode = force_custom_plan AS $$
  SELECT p.id, p.passage, p.user_id, p.agent_id, p.app_id, p.run_id, p.metadata, p.message_id, p.said_at, p.created_at
    FROM passages p
   WHERE p.account_id = p_account AND p.user_id = p_user
     AND (p_agent = '' OR p.agent_id = p_agent) AND (p_app = '' OR p.app_id = p_app) AND (p_run = '' OR p.run_id = p_run)
     AND (p_before IS NULL OR (p.said_at, p.id) < (p_before, p_before_id))
   ORDER BY p.said_at DESC, p.id DESC LIMIT p_limit
$$;

-- Whose passages somebody means who wants something forgotten under these names: of a person all that the
-- names leave open, as with `wipe`. In the account holder's own memory all of them. And where nobody is
-- named only exactly these, because others may stand behind them.
CREATE FUNCTION meant(p passages, p_account uuid, p_user text, p_agent text, p_app text, p_run text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p.account_id = p_account AND p.user_id = p_user
     AND (p_user = ' me' OR ((p.agent_id = p_agent OR (p_user <> '' AND p_agent = ''))
                             AND (p.app_id = p_app OR (p_user <> '' AND p_app = ''))
                             AND (p.run_id = p_run OR (p_user <> '' AND p_run = ''))))
$$;

-- When a memory goes, everything goes that was said in the conversations it was learned from, and all else
-- that comes close to it. Tried with 2,839 memories of LongMemEval: from this score on, that finds 99.8%
-- of the places a memory was learned from, and one in a hundred other passages goes with them.
CREATE FUNCTION forget_said(m memories) RETURNS void
LANGUAGE sql SET search_path = clude, public, extensions AS $$
  DELETE FROM passages p
   WHERE p.account_id = m.account_id AND p.user_id = m.user_id AND meant(p, m.account_id, m.user_id, m.agent_id, m.app_id, m.run_id)
     AND (p.taught @> ARRAY[m.id]
          OR p.id IN (SELECT n.id FROM near_passages(m.account_id, m.user_id, '', '', '', NULL, '{}', m.memory, m.embedding, 20000, 0.5) n))
$$;

-- Somebody has asked to have something forgotten. `p_topics` says in a few words what that is, `p_vectors`
-- holds their numbers as those of questions, p_since is as in `apply_changes`. What is still being read and
-- was said before is not kept either, see `keep_passages`. From this score on, 150 such wishes found every
-- place they were about.
CREATE FUNCTION forget_topics(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_topics text[], p_vectors real[], p_since timestamptz
) RETURNS integer
LANGUAGE plpgsql SET search_path = clude, public, extensions AS $$
DECLARE
  v_gone integer;
BEGIN
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id, memory, at)
    VALUES (p_account, p_user, p_agent, p_app, p_run, 'wish', p_since);
  IF p_user = ' me' THEN
    PERFORM drop_unread(p_account, CASE WHEN topic <> 'everything' THEN topic ELSE '' END, p_since) FROM unnest(p_topics) AS topic;
  END IF;
  DELETE FROM passages p
   WHERE p.account_id = p_account AND p.user_id = p_user AND meant(p, p_account, p_user, p_agent, p_app, p_run)
     AND ('everything' = ANY (p_topics) OR p.id IN (
       SELECT n.id FROM unnest(p_topics) WITH ORDINALITY AS t(topic, place),
              near_passages(p_account, p_user, '', '', '', NULL, '{}', t.topic,
                CASE WHEN cardinality(p_vectors) > 0 THEN p_vectors[(t.place - 1) * 1024 + 1 : t.place * 1024]::halfvec(1024) END,
                20000, 0.35) n));
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  RETURN v_gone;
END
$$;

-- Delete one passage, or with p_id null all that match the names, as in `wipe`. Never one from the account
-- holder's own memory. Returns how many went.
CREATE FUNCTION delete_passages(p_account uuid, p_id uuid, p_user text, p_agent text, p_app text, p_run text) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_gone integer;
BEGIN
  IF p_id IS NULL AND p_user = '' AND p_agent = '' AND p_app = '' AND p_run = '' THEN
    RAISE EXCEPTION 'nothing named to delete';
  END IF;
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
  IF p_id IS NULL THEN
    INSERT INTO wipes (account_id, user_id, agent_id, app_id, run_id, memory) VALUES (p_account, p_user, p_agent, p_app, p_run, 'passages');
    DELETE FROM passages p
     WHERE p.account_id = p_account AND p.user_id = p_user AND p.user_id <> ' me'
       AND (p_agent = '' OR p.agent_id = p_agent) AND (p_app = '' OR p.app_id = p_app)
       AND (p_run = '' OR p.run_id = p_run);
  ELSE
    DELETE FROM passages p WHERE p.id = p_id AND p.account_id = p_account AND p.user_id <> ' me';
  END IF;
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  RETURN v_gone;
END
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

-- The memories that best answer p_query. p_about_me: as in `list_memories`. The score runs from 0 to 1: closeness in meaning, lifted
-- when the memory contains the question's own rare words (names, order numbers), which vectors are
-- bad at. Words this person's memories do not know at all are left out of the word score.
-- Measured with 10,000 memories of one person: about 25 ms.
CREATE FUNCTION search_memories(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text, p_query text, p_embedding real[],
  p_metadata jsonb, p_types text[], p_tags text[], p_importance float8, p_about_me boolean, p_limit integer, p_min_score float8
)
RETURNS TABLE (
  id uuid, memory text, user_id text, agent_id text, app_id text, run_id text, event_date date,
  metadata jsonb, source text, created_at timestamptz, updated_at timestamptz, said_at timestamptz, score float8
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
       AND (p_run = '' OR m.run_id = p_run) AND (NOT p_about_me OR m.run_id = '')
       AND wanted(m.metadata, p_metadata, p_types, p_tags, p_importance)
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
         m.created_at, m.updated_at, m.said_at, b.score
    FROM best b JOIN memories m ON m.id = b.id
   WHERE b.score > 0 AND b.score >= p_min_score
   ORDER BY b.score DESC, m.updated_at DESC, m.id
   LIMIT p_limit;
END
$$;

-- One page of memories, newest first. p_before + p_before_id continue after the last one seen.
-- p_about_me: in the account holder's own memory, only what is about the account holder.
CREATE FUNCTION list_memories(
  p_account uuid, p_user text, p_agent text, p_app text, p_run text,
  p_metadata jsonb, p_types text[], p_tags text[], p_importance float8, p_about_me boolean, p_since timestamptz,
  p_limit integer, p_before timestamptz, p_before_id uuid
)
RETURNS TABLE (
  id uuid, memory text, user_id text, agent_id text, app_id text, run_id text, event_date date,
  metadata jsonb, source text, created_at timestamptz, updated_at timestamptz, said_at timestamptz
)
LANGUAGE plpgsql STABLE
SET search_path = clude
SET plan_cache_mode = force_custom_plan -- the best plan depends on which names are given
AS $$
BEGIN
  RETURN QUERY
  SELECT m.id, m.memory, m.user_id, m.agent_id, m.app_id, m.run_id, m.event_date, m.metadata, m.source,
         m.created_at, m.updated_at, m.said_at
    FROM memories m
   WHERE m.account_id = p_account AND m.user_id = p_user
     AND (p_agent = '' OR m.agent_id = p_agent) AND (p_app = '' OR m.app_id = p_app)
     AND (p_run = '' OR m.run_id = p_run) AND (NOT p_about_me OR m.run_id = '')
     AND wanted(m.metadata, p_metadata, p_types, p_tags, p_importance)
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

-- Counts a file before it is handed on. Nothing comes back when it is one too many for today. The count
-- never goes down, otherwise somebody could have us send files for ever, and delete them again.
CREATE FUNCTION count_file(p_account uuid, p_most integer) RETURNS boolean
LANGUAGE sql SET search_path = clude AS $$
  INSERT INTO uploads AS u (account_id, day, files) VALUES (p_account, (now() AT TIME ZONE 'UTC')::date, 1)
  ON CONFLICT (account_id, day) DO UPDATE SET files = u.files + 1 WHERE u.files < p_most
  RETURNING true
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
LANGUAGE sql STABLE AS $$ SELECT m.state = 'writing' AND m.alive_at > now() - interval '15 seconds' $$;

-- Give back what was set aside for answers whose server has fallen silent, apart from what they have cost
-- until then. p_account null: for everybody.
CREATE FUNCTION let_go(p_account uuid) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  WITH silent AS (
    UPDATE held h SET amount = h.cost FROM held before
     WHERE before.answer_id = h.answer_id AND (p_account IS NULL OR h.account_id = p_account)
       AND h.alive_at < now() - interval '15 seconds' AND h.amount <> h.cost
    RETURNING h.account_id, h.period_start, before.amount - h.cost AS rest
  )
  UPDATE usage u SET chat_cost = GREATEST(0, u.chat_cost - s.rest)
    FROM (SELECT account_id, period_start, sum(rest)::bigint AS rest FROM silent GROUP BY account_id, period_start) s
   WHERE u.account_id = s.account_id AND u.period_start = s.period_start
$$;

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
--   p_day             which day it is where the person is
--   p_free            whether free accounts may go on today
--
-- Returns {"problem": …} when it cannot be done: gone, writing, busy, files, budget, free.
CREATE FUNCTION begin_answer(
  p_account uuid, p_chat uuid, p_uses_memory boolean, p_title text, p_model text, p_question text, p_files uuid[],
  p_again uuid, p_input float8, p_output float8, p_share float8, p_history integer, p_day date, p_free boolean
) RETURNS jsonb
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  a          accounts%ROWTYPE;
  c          chats%ROWTYPE;
  q          messages%ROWTYPE;
  v_start    timestamptz;
  v_budget   bigint;
  v_used     bigint;
  v_asking   bigint;
  v_reserved bigint;
  v_said     timestamptz := now();
  v_day      date := p_day;
  v_edited   boolean := false;
  v_first    text;
  v_asked    timestamptz;
  v_private  boolean;
  v_mended   boolean := false;
  v_overdue  boolean := false;
  v_learned  jsonb := '[]';
  v_lesson   text := 'done';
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
  PERFORM let_go(p_account);

  IF p_chat IS NOT NULL THEN
    SELECT * INTO c FROM chats WHERE id = p_chat AND account_id = p_account;
    IF NOT FOUND THEN RETURN '{"problem": "gone"}'; END IF;
    IF EXISTS (SELECT 1 FROM messages m WHERE m.chat_id = c.id AND being_written(m)) THEN
      RETURN '{"problem": "writing"}';
    END IF;
  END IF;
  IF (SELECT count(*) FROM held WHERE account_id = p_account AND alive_at > now() - interval '15 seconds') >= 3 THEN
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
    v_first := q.content;
    SELECT learned, lesson, private, created_at INTO v_learned, v_lesson, v_private, v_asked FROM messages
     WHERE chat_id = c.id AND position = q.position + 1 AND role = 'assistant';
    v_learned := coalesce(v_learned, '[]');
    v_lesson := coalesce(v_lesson, 'done');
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
    SELECT coalesce(jsonb_agg(jsonb_build_object('id', told.id, 'role', role, 'content', content, 'files', files_of(told.id),
                                                 'with_files', with_files) ORDER BY position), '[]'),
           (SELECT at > 0 FROM cut),
           coalesce(sum(size + CASE WHEN with_files THEN heavy ELSE 0 END), 0)
      INTO v_history, v_earlier, v_tokens
      FROM told;
  END IF;

  -- Most of what was said before comes from the cache, for a small part of the price. Unless that is
  -- empty: it is kept for five minutes, and every model has its own. Then it has to be filled again.
  -- 2,000 are our own rules, 1,000 what is taken from the memory, 800 an answer of common length.
  v_new := tokens_of(q.content) + CASE WHEN c.uses_memory THEN 3000 ELSE 2000 END + (
    SELECT coalesce(sum(tokens), 0) FROM files
     WHERE CASE WHEN p_again IS NULL THEN id = ANY (p_files) ELSE message_id = q.id END);
  v_asking := ceil(p_input * (v_new + v_tokens * CASE WHEN c.updated_at > now() - interval '5 minutes' AND c.model = p_model
                                                     THEN 0.3 ELSE 1.25 END));
  v_reserved := v_asking + ceil(p_output * 800);
  v_start := period_start(a.usage_anchor, now());
  SELECT l.chat INTO v_budget FROM allowance(p_account, v_start) l;
  SELECT coalesce((SELECT chat_cost FROM usage WHERE account_id = p_account AND period_start = v_start), 0) INTO v_used;
  IF v_used + v_reserved > v_budget * p_share THEN
    RETURN jsonb_build_object('problem', 'budget', 'used', v_used, 'budget', v_budget,
                              'resets_at', period_end(a.usage_anchor, now()));
  END IF;
  IF a.plan = 'free' AND NOT p_free THEN RETURN '{"problem": "free"}'; END IF;

  -- From here on it is certain. Nothing has been changed before.
  INSERT INTO usage AS u (account_id, period_start, chat_messages, chat_cost) VALUES (p_account, v_start, 1, v_reserved)
  ON CONFLICT ON CONSTRAINT usage_pkey
  DO UPDATE SET chat_messages = u.chat_messages + 1, chat_cost = u.chat_cost + v_reserved;
  UPDATE messages SET state = 'failed' WHERE chat_id = c.id AND state = 'writing';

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
    -- Nobody got to learning from it the first time. When it is the same question, it still was said then.
    DELETE FROM jobs j USING messages m WHERE j.kind = 'learn' AND m.id::text = j.about AND m.chat_id = c.id AND m.position = q.position + 1
      RETURNING CASE WHEN v_edited THEN v_said ELSE j.said_at END, CASE WHEN v_edited THEN v_day ELSE j.day END INTO v_said, v_day;
    v_overdue := FOUND;
    IF NOT v_overdue THEN v_said := now(); v_day := p_day; END IF;
    DELETE FROM jobs j USING messages m WHERE j.kind = 'passages' AND m.id::text = j.about AND m.chat_id = c.id AND m.position > q.position;
    DELETE FROM messages WHERE chat_id = c.id AND position > q.position;
    UPDATE messages SET content = q.content WHERE id = q.id;
    IF v_edited THEN
      v_mended := take_back(p_account, v_learned, v_asked);
      -- An old chat, and nobody has looked for facts in the first wording yet.
      DELETE FROM unread u WHERE u.account_id = p_account AND u.chat_id = c.id
         AND regexp_replace(u.question, '\s+', '', 'g') = regexp_replace(v_first, '\s+', '', 'g');
    END IF;
  END IF;

  -- The same question again teaches nothing new. Normally this is done while the answer is written, and
  -- the job is for the case that the server stops before that.
  v_learns := c.uses_memory AND q.content <> '' AND (p_again IS NULL OR v_edited OR v_overdue);
  v_lesson := CASE WHEN v_learns THEN 'later' WHEN v_edited THEN 'done' ELSE v_lesson END;
  INSERT INTO messages (chat_id, position, role, state, alive_at, model, learned, lesson, private)
    VALUES (c.id, q.position + 1, 'assistant', 'writing', now(), p_model, CASE WHEN v_edited THEN '[]' ELSE v_learned END, v_lesson,
            coalesce(v_private AND NOT v_edited, false))
    RETURNING id INTO v_answer;
  INSERT INTO held (answer_id, account_id, period_start, amount) VALUES (v_answer, p_account, v_start, v_reserved);
  IF v_learns THEN
    INSERT INTO jobs (kind, about, run_at, busy_until, said_at, day)
      VALUES ('learn', v_answer::text, now() + interval '5 minutes', now() + interval '1 minute', v_said, v_day);
  END IF;
  IF c.uses_memory AND q.content <> '' THEN
    INSERT INTO jobs (kind, about, run_at) VALUES ('passages', v_answer::text, now() + interval '10 minutes');
  END IF;

  RETURN jsonb_build_object(
    'account', p_account, 'chat', c.id, 'new', p_chat IS NULL, 'title', c.title, 'uses_memory', c.uses_memory,
    'question', q.id, 'text', q.content, 'files', files_of(q.id), 'answer', v_answer,
    'history', v_history, 'earlier', v_earlier, 'instructions', a.instructions,
    'learns', v_learns, 'learned', CASE WHEN v_edited THEN '[]' ELSE v_learned END, 'lesson', v_lesson,
    'mended', v_mended,
    'said_at', v_said, 'day', v_day,
    -- At most three answers are written at the same time, see above. Together they cannot use more than there is.
    'asking', v_asking, 'left', GREATEST(0, floor(v_budget * p_share)::bigint - v_used - v_reserved) / 3,
    'period', v_start);
END
$$;

-- Keep what is written so far and what it has cost, and hear whether the person has stopped it. Nothing
-- comes back when the chat was deleted in the meantime. An answer that was given up because its server had
-- fallen silent goes on.
CREATE FUNCTION save_answer(p_answer uuid, p_content text, p_cost bigint) RETURNS text
LANGUAGE sql SET search_path = clude AS $$
  UPDATE held SET alive_at = now(), cost = GREATEST(cost, p_cost) WHERE answer_id = p_answer;
  UPDATE messages SET alive_at = now(),
         state = CASE WHEN state = 'stopped' THEN 'stopped' ELSE 'writing' END,
         content = CASE WHEN state = 'stopped' THEN left(p_content, stopped_after) ELSE p_content END
   WHERE id = p_answer AND alive_at IS NOT NULL RETURNING state
$$;

-- What the chat has cost apart from the answer itself.
CREATE FUNCTION charge_chat(p_account uuid, p_period timestamptz, p_answer uuid, p_cost bigint) RETURNS void
LANGUAGE sql SET search_path = clude AS $$
  INSERT INTO usage AS u (account_id, period_start, chat_cost) SELECT a.id, p_period, p_cost FROM accounts a WHERE a.id = p_account
  ON CONFLICT ON CONSTRAINT usage_pkey DO UPDATE SET chat_cost = u.chat_cost + p_cost;
  UPDATE messages SET cost = cost + p_cost WHERE id = p_answer;
  SELECT note_cost(p_account, p_cost)
$$;

-- Without the notes that were deleted in the meantime. That one was forgotten is no such note.
CREATE FUNCTION still_there(p_notes jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = clude AS $$
  SELECT coalesce(jsonb_agg(e ORDER BY n), '[]') FROM jsonb_array_elements(p_notes) WITH ORDINALITY t(e, n)
   WHERE e->>'event' = 'DELETE' OR EXISTS (SELECT 1 FROM memories m WHERE m.id = (e->>'id')::uuid)
$$;

-- The answer is written, one way or the other. Returns how it ended.
CREATE FUNCTION finish_answer(
  p_account uuid, p_period timestamptz, p_answer uuid, p_state text, p_content text, p_model text, p_recalled jsonb, p_cost bigint
) RETURNS text
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_held  bigint;
  v_noted bigint;
  v_state text;
BEGIN
  -- So that nobody deletes a note between the look at it and the writing.
  PERFORM 1 FROM accounts WHERE id = p_account FOR SHARE;
  DELETE FROM held WHERE answer_id = p_answer RETURNING amount, noted INTO v_held, v_noted;
  -- Asked again because our first reply got lost.
  IF NOT FOUND THEN RETURN (SELECT state FROM messages WHERE id = p_answer); END IF;
  UPDATE usage SET chat_cost = GREATEST(0, chat_cost + p_cost - v_held) WHERE account_id = p_account AND period_start = p_period;
  UPDATE messages
     SET state = CASE WHEN state = 'stopped' THEN 'stopped' ELSE p_state END,
         content = CASE WHEN state = 'stopped' THEN left(p_content, stopped_after) ELSE p_content END,
         alive_at = NULL, model = p_model, recalled = still_there(p_recalled), cost = cost + p_cost
   WHERE id = p_answer RETURNING state INTO v_state;
  PERFORM note_cost(p_account, p_cost - v_noted);
  RETURN v_state;
END
$$;

-- What was learned from a question, which is added to what is there, how the lesson has ended, and whether
-- it was about something private, see `messages`. Unless it is tried again later, that was it. Returns all
-- that was learned from it, or nothing when the chat is gone.
CREATE FUNCTION note_lesson(p_account uuid, p_answer uuid, p_learned jsonb, p_lesson text, p_private boolean) RETURNS jsonb
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_learned jsonb;
BEGIN
  PERFORM 1 FROM accounts WHERE id = p_account FOR SHARE;
  UPDATE messages SET learned = learned || still_there(p_learned), lesson = p_lesson, private = private OR p_private
   WHERE id = p_answer RETURNING learned INTO v_learned;
  IF FOUND AND p_lesson = 'later' THEN
    UPDATE jobs SET busy_until = NULL WHERE kind = 'learn' AND about = p_answer::text;
  ELSE
    DELETE FROM jobs WHERE kind = 'learn' AND about = p_answer::text;
  END IF;
  RETURN v_learned;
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
  -- Passages go with them, which are counted there.
  PERFORM 1 FROM accounts a WHERE a.id = p_account FOR NO KEY UPDATE;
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
  DELETE FROM jobs WHERE kind = 'find_old' AND about = (SELECT login_id FROM accounts WHERE id = p_account);
  DELETE FROM accounts WHERE id = p_account;
$$;

-- Accounts that were brought over and only know the wallet of their owner, whose login is known now. When
-- there is no account with that login yet, the largest of them becomes it. All that is in the others moves
-- there. What they have used this month is forgotten. Returns how many there were. All these accounts come
-- from bring-over.sql, and so does the table old_accounts.
CREATE FUNCTION hand_over(p_login text, p_waiting text[]) RETURNS integer
LANGUAGE plpgsql SET search_path = clude AS $$
DECLARE
  v_old   uuid;
  v_home  uuid;
  v_moved integer;
  v_many  integer := 0;
BEGIN
  -- Whoever comes at the same moment waits here, and then finds nothing left to do.
  FOR v_old IN SELECT id FROM accounts WHERE login_id = ANY (p_waiting) ORDER BY memories_stored DESC, id FOR UPDATE LOOP
    v_many := v_many + 1;
    SELECT id INTO v_home FROM accounts WHERE login_id = p_login FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      UPDATE accounts SET login_id = p_login, updated_at = now() WHERE id = v_old;
      CONTINUE;
    END IF;
    UPDATE memories m SET account_id = v_home
     WHERE m.account_id = v_old AND NOT EXISTS ( -- the same text about the same person
       SELECT 1 FROM memories o WHERE o.account_id = v_home AND o.user_id = m.user_id AND o.agent_id = m.agent_id AND o.app_id = m.app_id
          AND o.run_id = m.run_id AND md5(o.memory) = md5(m.memory));
    GET DIAGNOSTICS v_moved = ROW_COUNT;
    UPDATE accounts SET memories_stored = memories_stored + v_moved, max_memories = max_memories + v_moved, updated_at = now()
     WHERE id = v_home;
    UPDATE passages p SET account_id = v_home
     WHERE p.account_id = v_old AND NOT EXISTS (
       SELECT 1 FROM passages o WHERE o.account_id = v_home AND o.user_id = p.user_id AND o.agent_id = p.agent_id AND o.app_id = p.app_id
          AND o.run_id = p.run_id AND o.message_id IS NOT DISTINCT FROM p.message_id AND md5(o.passage) = md5(p.passage));
    GET DIAGNOSTICS v_moved = ROW_COUNT;
    UPDATE accounts SET passages_stored = passages_stored + v_moved WHERE id = v_home;
    UPDATE chats SET account_id = v_home WHERE account_id = v_old;
    UPDATE files SET account_id = v_home WHERE account_id = v_old;
    UPDATE unread SET account_id = v_home WHERE account_id = v_old;
    UPDATE api_keys SET account_id = v_home WHERE account_id = v_old;
    UPDATE old_accounts SET account_id = v_home WHERE account_id = v_old;
    INSERT INTO jobs (kind, about) SELECT kind, v_home::text FROM jobs WHERE kind IN ('vectors', 'read') AND about = v_old::text
        ON CONFLICT DO NOTHING;
    DELETE FROM jobs WHERE kind IN ('vectors', 'read') AND about = v_old::text;
    DELETE FROM accounts WHERE id = v_old;
  END LOOP;
  RETURN v_many;
END
$$;

-- Whether a job can be done now. Old chats are not read before the memories that came along with them can be
-- found, otherwise the same facts would be stored twice. Unless those do not get their vectors for long.
CREATE FUNCTION is_due(j jobs) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT j.run_at <= now() AND NOT (j.kind = 'read' AND EXISTS (
    SELECT 1 FROM clude.jobs v WHERE v.kind = 'vectors' AND v.about = j.about AND v.attempts < 5))
$$;

-- The next job whose time has come. Unless it is deleted before, it comes again: first in ten minutes,
-- then after ever longer pauses, at most a day. Dreams wait until nothing else is left to do, and what
-- accounts have brought along until nobody has to dream any more.
CREATE FUNCTION take_job() RETURNS TABLE (id bigint, kind text, about text, attempts integer)
LANGUAGE sql SET search_path = clude AS $$
  UPDATE jobs j SET run_at = now() + LEAST(interval '10 minutes' * power(2, LEAST(j.attempts, 10)), interval '1 day'),
         busy_until = now() + interval '1 minute', attempts = j.attempts + 1
   WHERE j.id = (SELECT due.id FROM jobs due WHERE is_due(due)
                  ORDER BY CASE due.kind WHEN 'dream' THEN 1 WHEN 'vectors' THEN 2 WHEN 'read' THEN 3 ELSE 0 END, due.run_at
                  LIMIT 1 FOR UPDATE OF due SKIP LOCKED)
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
  DELETE FROM queue WHERE alive_until < now() - interval '1 hour';
  DELETE FROM wipes WHERE at < now() - interval '3 days';
  -- A day later, because somewhere it is still that day.
  DELETE FROM dreams WHERE until < (now() AT TIME ZONE 'utc')::date - 1;
  -- Attached, but the message was never sent.
  SELECT drop_files(ARRAY(SELECT id FROM files WHERE message_id IS NULL AND created_at < now() - interval '1 day'));
  DELETE FROM uploads WHERE day < now() - interval '2 days';
  DELETE FROM free_days WHERE day < now() - interval '1 year';
  -- The server that wrote these is gone. Should it come back all the same, it can still go on.
  SELECT let_go(NULL);
  UPDATE messages m SET state = 'failed' WHERE m.state = 'writing' AND NOT being_written(m);
  WITH silent AS (
    UPDATE held h SET noted = h.cost FROM held before
     WHERE before.answer_id = h.answer_id AND h.alive_at < now() - interval '15 seconds' AND h.noted < h.cost
    RETURNING h.account_id, h.cost - before.noted AS cost
  )
  SELECT note_cost(account_id, sum(cost)::bigint) FROM silent GROUP BY account_id;
  DELETE FROM held WHERE alive_at < now() - interval '1 day';
$$;

-- ── Who may touch this ──────────────────────────────────────────────────────────────────────────

-- Only the user that owns the schema, which is the one the server signs in with. Every new schema is
-- closed to others already; this also holds where somebody has changed the defaults.
REVOKE ALL ON SCHEMA clude FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA clude FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA clude FROM PUBLIC;
