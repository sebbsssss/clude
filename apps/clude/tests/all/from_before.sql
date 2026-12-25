-- The tables of the Clude before this one, as far as they are read, with a few invented people.

CREATE TABLE public.agent_keys (
  id            bigserial PRIMARY KEY,
  api_key       text NOT NULL,
  agent_id      text NOT NULL,
  agent_name    text NOT NULL,
  registered_at timestamptz DEFAULT now(),
  last_used     timestamptz,
  is_active     boolean DEFAULT true,
  owner_wallet  text,
  privy_did     text,
  email         text
);
CREATE TABLE public.memories (
  id                bigserial PRIMARY KEY,
  memory_type       text NOT NULL,
  content           text NOT NULL,
  summary           text NOT NULL,
  tags              text[] DEFAULT '{}',
  emotional_valence real DEFAULT 0,
  importance        real DEFAULT 0.5,
  source            text,
  source_id         text,
  related_user      text,
  related_wallet    text,
  metadata          jsonb DEFAULT '{}',
  created_at        timestamptz DEFAULT now(),
  concepts          text[] DEFAULT '{}',
  encrypted         boolean DEFAULT false,
  owner_wallet      text,
  event_date        timestamptz,
  invalid_at        timestamptz,
  superseded_by     text
);
CREATE TABLE public.chat_conversations (
  id           uuid PRIMARY KEY,
  owner_wallet text NOT NULL,
  title        text,
  model        text NOT NULL DEFAULT 'old',
  created_at   timestamptz DEFAULT now(),
  updated_at   timestamptz DEFAULT now()
);
CREATE TABLE public.chat_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  role            text NOT NULL,
  content         text NOT NULL,
  created_at      timestamptz DEFAULT now()
);

INSERT INTO public.agent_keys (api_key, agent_id, agent_name, registered_at, last_used, is_active, owner_wallet, privy_did, email)
SELECT 'clk_' || lpad(to_hex(n), 48, '0'), 'agent-' || n, name, '2026-02-01', used, active, owner, did, email
  FROM (VALUES
    (1, 'Ada''s agent', '2026-04-01'::timestamptz, true, 'ada-wallet', 'did:privy:ada1', 'ada@example.com'),
    (2, 'Bo', NULL, true, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', NULL, NULL),
    -- An id the old Clude had made up. It could be a wallet, if wallets were written with so few letters.
    (3, 'Cy', NULL, true, repeat('1a2b3c4d5e6', 4), NULL, NULL),
    (4, 'Nobody', NULL, true, NULL, NULL, NULL),
    (5, 'Switched off', NULL, false, 'gone', NULL, NULL),
    (6, 'Large', NULL, true, 'large', '', NULL),
    (7, 'Empty', NULL, true, 'empty', NULL, NULL)
  ) t(n, name, used, active, owner, did, email) ORDER BY n;

INSERT INTO public.memories (id, owner_wallet, created_at, memory_type, content, summary, source, tags, concepts, importance, metadata, related_user)
VALUES
  (101, 'ada-wallet', '2026-03-01 10:00Z', 'semantic', 'Prefers short answers', 'Short answers', 'my-agent', '{style}', '{writing}', 0.8, '{"a": 1}', 'ada'),
  -- The same about the owner, and once more.
  (102, 'ada-wallet', '2026-03-02 10:00Z', 'episodic', ' Prefers short answers ', 'Again', 'my-agent', '{}', '{}', 0.5, '{}', NULL),
  (115, 'ada-wallet', '2026-03-02 11:00Z', 'episodic', 'Prefers short answers', 'And again', 'my-agent', '{}', '{}', 0.5, '{}', NULL);
INSERT INTO public.memories (id, owner_wallet, created_at, memory_type, content, summary, source)
VALUES
  (103, 'ada-wallet', '2026-03-03 10:00Z', 'episodic', 'Has a dog', 'Dog', 'mcp:claude'),
  (104, 'ada-wallet', '2026-03-04 10:00Z', 'semantic', 'Works as a nurse', 'Nurse', NULL),
  (105, 'ada-wallet', '2026-03-05 10:00Z', 'episodic', repeat('Very long. ', 1000), 'Long', 'file-upload'),
  -- Not brought over: made by the old Clude, blank, only for their owner, outdated twice.
  (106, 'ada-wallet', '2026-03-06 10:00Z', 'semantic', 'People often talk about dogs', 'Dogs', 'hosted-dream'),
  (107, 'ada-wallet', '2026-03-06 10:00Z', 'semantic', E' \n', 'Nothing', 'my-agent'),
  (108, 'ada-wallet', '2026-03-06 10:00Z', 'semantic', 'c2VjcmV0', 'Secret', 'my-agent'),
  (109, 'ada-wallet', '2026-03-06 10:00Z', 'semantic', 'Works as a cook', 'Cook', 'my-agent'),
  (110, 'ada-wallet', '2026-03-06 10:00Z', 'semantic', 'Works as a baker', 'Baker', 'my-agent'),
  (201, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', '2026-03-01 10:00Z', 'semantic', 'Speaks Dutch', 'Dutch', 'my-agent'),
  (202, '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', '2026-03-02 10:00Z', 'semantic', 'Plays chess', 'Chess', 'my-agent'),
  (301, repeat('1a2b3c4d5e6', 4), '2026-03-01 10:00Z', 'semantic', 'Runs a bakery', 'Bakery', 'my-agent'),
  (501, 'gone', '2026-03-01 10:00Z', 'semantic', 'Is not needed', 'No', 'my-agent'),
  (502, 'somebody without a key', '2026-03-01 10:00Z', 'semantic', 'Is not needed either', 'No', 'my-agent');
UPDATE public.memories SET encrypted = true WHERE id = 108;
UPDATE public.memories SET invalid_at = '2026-03-07' WHERE id = 109;
UPDATE public.memories SET superseded_by = 'another' WHERE id = 110;
UPDATE public.memories SET event_date = '2026-02-20 12:00Z' WHERE id = 104;
-- No calendar goes that far.
UPDATE public.memories SET event_date = '12026-02-20 12:00Z' WHERE id = 103;
INSERT INTO public.memories (id, owner_wallet, memory_type, content, summary, source)
SELECT 600 + n, 'large', 'episodic', 'Note ' || n, 'Note', 'my-agent' FROM generate_series(1, 25) n;

INSERT INTO public.chat_conversations (id, owner_wallet, title, created_at, updated_at) VALUES
  ('00000000-0000-4000-8000-000000000001', 'ada-wallet', 'Where to live', '2026-02-02 08:00Z', '2026-02-02 08:05Z'),
  ('00000000-0000-4000-8000-000000000002', 'ada-wallet', NULL, '2026-02-03 08:00Z', '2026-02-03 08:05Z'),
  ('00000000-0000-4000-8000-000000000003', 'ada-wallet', 'Without a word', '2026-02-04 08:00Z', '2026-02-04 08:05Z');
INSERT INTO public.chat_messages (conversation_id, role, content, created_at) VALUES
  ('00000000-0000-4000-8000-000000000001', 'user', 'I love it', '2026-02-02 08:05Z'),
  ('00000000-0000-4000-8000-000000000001', 'user', 'I live in Berlin', '2026-02-02 08:00Z'),
  ('00000000-0000-4000-8000-000000000001', 'assistant', 'Nice! And do you like tea?', '2026-02-02 08:01Z'),
  ('00000000-0000-4000-8000-000000000002', 'user', E'I moved to\n Lisbon and I have a cat', '2026-02-03 08:00Z'),
  ('00000000-0000-4000-8000-000000000002', 'assistant', 'How lovely.', '2026-02-03 08:01Z');
-- What the old chat remembered of it. The last chat has been deleted since.
INSERT INTO public.memories (id, owner_wallet, created_at, memory_type, content, summary, source, metadata) VALUES
  (111, 'ada-wallet', '2026-02-02 08:01Z', 'episodic', E'User said: I live in Berlin\n\nAssistant replied: Nice! And do you like tea?', 'x', 'chat', '{"conversation_id": "00000000-0000-4000-8000-000000000001"}'),
  (112, 'ada-wallet', '2026-02-02 08:05Z', 'episodic', 'User said: I love it', 'x', 'chat', '{"conversation_id": "00000000-0000-4000-8000-000000000001"}'),
  (113, 'ada-wallet', '2026-02-03 08:01Z', 'episodic', E'User said: I moved to Lisbon and I have a cat\n\nAssistant replied: How lovely.', 'x', 'chat', '{"conversation_id": "00000000-0000-4000-8000-000000000002"}'),
  (114, 'ada-wallet', '2026-02-05 08:01Z', 'episodic', E'User said: I am allergic to nuts\n\nAssistant replied: Noted.', 'x', 'chat', '{"conversation_id": "00000000-0000-4000-8000-000000000009"}');
