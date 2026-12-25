-- Brings people over from the Clude before this one: their account, their key, their memories and
-- their chats. Run by hand, once, after the old server has been stopped and `clude migrate` has run.
--
--   1. Run this file. It only creates a table and the functions below.
--   2. SELECT * FROM clude.bring_over(50);    -- the next 50 people. Repeat until `people` is 0
--   3. DROP FUNCTION clude.bring_over(integer, integer), clude.bring_over_one(bigint, text);
--
-- The old tables (in the schema public) are only read, never changed. Every account is brought over
-- completely or not at all, and only once: the table `old_accounts` keeps the list. So it does not
-- matter when step 2 is broken off.
--
-- Whoever has signed in before finds everything after signing in as always. Accounts that only know a
-- wallet are handed over when somebody signs in with that wallet for the first time. All others can be
-- opened with their key, as before. Every key keeps working.
--
-- What is not brought over:
--   * What the old Clude had made out of other memories by itself. The originals are there, and this
--     Clude finds connections when it searches.
--   * Memories that are marked as outdated, and those that only their owner can read.
--   * Attachments of chats, and accounts with more than 20,000 memories (see `too_large`). Such an
--     account can be brought over by naming a higher number as the second argument.
--
-- Afterwards the server does the rest by itself, see `settle` in src/chat/mod.rs: memories get their
-- vectors, and the old chats are looked through for facts.

CREATE TABLE IF NOT EXISTS clude.old_accounts (
  -- The number in public.agent_keys.
  old_id     bigint PRIMARY KEY,
  -- Empty when it has been deleted here since.
  account_id uuid REFERENCES clude.accounts(id) ON DELETE SET NULL,
  at         timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION clude.bring_over_one(p_old bigint, p_login text)
RETURNS TABLE (memories bigint, left_out bigint, doubles bigint, chats bigint, messages bigint, unread bigint)
LANGUAGE plpgsql SET search_path = clude AS $$
#variable_conflict use_column
DECLARE
  c_answer   CONSTANT text := E'\n\nAssistant replied: ';
  k          public.agent_keys%ROWTYPE;
  v_account  uuid;
  v_all      bigint;
  v_kept     bigint;
  v_tried    bigint;
  v_chats    bigint;
  v_messages bigint;
  v_unread   bigint;
BEGIN
  SELECT * INTO STRICT k FROM public.agent_keys WHERE id = p_old;

  -- A free account, see plans.json. Its first month begins now.
  INSERT INTO accounts (login_id, adds_per_month, searches_per_month, max_memories, chat_budget, created_at)
    VALUES (p_login, 2000, 10000, 10000, 500000, coalesce(k.registered_at, now())) ON CONFLICT (login_id) DO NOTHING;
  SELECT id INTO STRICT v_account FROM accounts WHERE login_id = p_login FOR NO KEY UPDATE;
  INSERT INTO old_accounts (old_id, account_id) VALUES (p_old, v_account);

  INSERT INTO api_keys (account_id, name, key_hash, hint, created_at, last_used_at)
    VALUES (v_account, coalesce(nullif(btrim(left(btrim(k.agent_name), 60)), ''), 'My key'),
            encode(sha256(convert_to(k.api_key, 'UTF8')), 'hex'), left(k.api_key, 8) || '…',
            coalesce(k.registered_at, now()), k.last_used)
    ON CONFLICT (key_hash) DO NOTHING;

  -- ── Memories ──
  SELECT count(*) INTO v_all FROM public.memories WHERE owner_wallet = k.owner_wallet;

  WITH old AS MATERIALIZED (
    SELECT m.id, gen_random_uuid() AS new_id, left(btrim(m.content, E' \n\r\t'), 8000) AS text,
           (m.event_date AT TIME ZONE 'UTC')::date AS event_date, coalesce(m.created_at, now()) AS at,
           -- What programs written for the old Clude want to have back, see src/http/cortex.rs.
           jsonb_strip_nulls(jsonb_build_object(
             'type', m.memory_type,
             'summary', nullif(left(m.summary, 500), ''),
             'tags', CASE WHEN cardinality(m.tags) > 0 THEN to_jsonb(m.tags) END,
             'concepts', CASE WHEN cardinality(m.concepts) > 0 THEN to_jsonb(m.concepts) END,
             'importance', round(m.importance::numeric, 3),
             'emotional_valence', nullif(round(m.emotional_valence::numeric, 3), 0),
             'source', nullif(m.source, ''),
             'source_id', nullif(m.source_id, ''),
             'related_user', nullif(m.related_user, ''),
             'related_wallet', nullif(m.related_wallet, ''),
             'metadata', CASE WHEN length(m.metadata::text) <= 4096 THEN nullif(m.metadata, '{}') END)) AS metadata
      FROM public.memories m
     WHERE m.owner_wallet = k.owner_wallet AND btrim(m.content, E' \n\r\t') <> ''
       AND NOT coalesce(m.encrypted, false) AND m.invalid_at IS NULL AND m.superseded_by IS NULL
       AND coalesce(m.source, '') NOT IN ('hosted-dream', 'consolidation', 'reflection', 'emergence', 'compaction',
                                          'contradiction_resolution', 'active_reflection')
       AND NOT (m.source = 'chat' AND m.content LIKE 'User said: %')
  ), kept AS (
    INSERT INTO memories (id, account_id, user_id, memory, event_date, metadata, source, created_at, updated_at)
    SELECT old.new_id, v_account, ' me', old.text, old.event_date, old.metadata, 'import', old.at, old.at FROM old ORDER BY old.at, old.id
    ON CONFLICT DO NOTHING -- the same text twice
    RETURNING id
  ), numbered AS (
    INSERT INTO memory_numbers (number, memory_id) SELECT old.id, old.new_id FROM old JOIN kept ON kept.id = old.new_id
  )
  SELECT (SELECT count(*) FROM kept), (SELECT count(*) FROM old) INTO v_kept, v_tried;
  UPDATE accounts SET memories_stored = memories_stored + v_kept WHERE id = v_account;

  -- ── Chats ──
  INSERT INTO chats (id, account_id, title, created_at, updated_at)
  SELECT c.id, v_account,
         -- Without a title, the beginning of the first question.
         left(btrim(regexp_replace(coalesce(nullif(btrim(c.title), ''), (
           SELECT left(m.content, 60) FROM public.chat_messages m WHERE m.conversation_id = c.id AND m.role = 'user'
            ORDER BY m.created_at, m.id LIMIT 1), ''), '\s+', ' ', 'g')), 200),
         coalesce(c.created_at, now()), coalesce(c.updated_at, c.created_at, now())
    FROM public.chat_conversations c
   WHERE c.owner_wallet = k.owner_wallet AND EXISTS (SELECT 1 FROM public.chat_messages m WHERE m.conversation_id = c.id)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_chats = ROW_COUNT;

  INSERT INTO messages (id, chat_id, position, role, content, created_at)
  SELECT m.id, c.id, row_number() OVER (PARTITION BY c.id ORDER BY m.created_at, m.id), m.role, m.content, coalesce(m.created_at, c.created_at)
    FROM public.chat_conversations o
    JOIN chats c ON c.id = o.id AND c.account_id = v_account
    JOIN public.chat_messages m ON m.conversation_id = o.id
   WHERE o.owner_wallet = k.owner_wallet AND m.role IN ('user', 'assistant');
  GET DIAGNOSTICS v_messages = ROW_COUNT;

  -- The old chat remembered whole questions with their answers, as "User said: … Assistant replied: …".
  -- Here the questions are looked through for facts instead.
  INSERT INTO unread (account_id, chat_id, said_at, before, question)
  SELECT v_account, c.id, t.at, coalesce(lag(t.answer) OVER (PARTITION BY t.chat ORDER BY t.at, t.id), ''), t.question
    FROM (
      SELECT m.id, coalesce(m.created_at, now()) AS at, coalesce(m.metadata->>'conversation_id', m.id::text) AS chat,
             btrim(substr(m.content, 12, p.cut - 12), E' \n\r\t') AS question, substr(m.content, p.cut + length(c_answer)) AS answer
        FROM public.memories m, LATERAL (SELECT strpos(m.content || c_answer, c_answer) AS cut) p
       WHERE m.owner_wallet = k.owner_wallet AND m.source = 'chat' AND m.content LIKE 'User said: %' AND NOT coalesce(m.encrypted, false)
    ) t
    LEFT JOIN chats c ON c.id::text = t.chat AND c.account_id = v_account
   WHERE t.question <> ''
   ORDER BY t.at, t.id;
  GET DIAGNOSTICS v_unread = ROW_COUNT;

  IF v_kept + v_unread > 0 THEN
    INSERT INTO jobs (kind, about) VALUES ('settle', v_account::text) ON CONFLICT DO NOTHING;
  END IF;
  RETURN QUERY SELECT v_kept, v_all - v_tried - v_unread, v_tried - v_kept, v_chats, v_messages, v_unread;
END
$$;

-- The next `p_many` people. Only totals come back.
CREATE OR REPLACE FUNCTION clude.bring_over(p_many integer, p_largest integer DEFAULT 20000)
RETURNS TABLE (
  people bigint,
  memories numeric,
  -- Made by the old Clude itself, outdated, empty or only readable for their owner.
  left_out numeric,
  -- The same text a second time.
  doubles numeric,
  chats numeric,
  messages numeric,
  -- Questions from the old chat that will be looked through for facts.
  unread numeric,
  -- Accounts that wait for a higher p_largest.
  too_large bigint
)
LANGUAGE sql SET search_path = clude AS $$
  WITH waiting AS MATERIALIZED (
    SELECT k.id,
           CASE WHEN k.privy_did <> '' THEN k.privy_did
                -- 44 characters that are only digits and a to f are not a wallet but an id the old Clude had made up.
                WHEN k.owner_wallet ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$' AND k.owner_wallet !~ '^[0-9a-f]{44}$'
                THEN 'wallet:' || k.owner_wallet
                ELSE 'key:' || k.id END AS login,
           (SELECT count(*) FROM (SELECT 1 FROM public.memories m WHERE m.owner_wallet = k.owner_wallet LIMIT p_largest + 1) t)
             > p_largest AS large
      FROM public.agent_keys k
     WHERE k.is_active AND NOT EXISTS (SELECT 1 FROM old_accounts o WHERE o.old_id = k.id)
  ), next AS MATERIALIZED (
    SELECT * FROM waiting WHERE NOT large ORDER BY id LIMIT p_many
  )
  SELECT count(*), coalesce(sum(o.memories), 0), coalesce(sum(o.left_out), 0), coalesce(sum(o.doubles), 0), coalesce(sum(o.chats), 0),
         coalesce(sum(o.messages), 0), coalesce(sum(o.unread), 0), (SELECT count(*) FROM waiting WHERE large)
    FROM next, LATERAL bring_over_one(next.id, next.login) o
$$;

REVOKE ALL ON FUNCTION clude.bring_over(integer, integer), clude.bring_over_one(bigint, text) FROM PUBLIC;
