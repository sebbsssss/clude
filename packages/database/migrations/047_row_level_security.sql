-- 047_row_level_security.sql
-- Close every table to Supabase's public keys.
--
-- Supabase gives the public roles (anon, authenticated) full rights on each new table and relies on
-- row level security to keep them out, so every table needs it switched on.
--
-- The server keeps working: it uses the service key, and that role bypasses row level security.
-- There are no policies on purpose: nothing in Clude talks to the database with a public key.
--
-- Safe to run again. It takes a very short exclusive lock per table; if a table stays busy for five
-- seconds, everything rolls back and it can simply be run again.
-- To undo for one table: ALTER TABLE <table> DISABLE ROW LEVEL SECURITY;

BEGIN;

SET LOCAL lock_timeout = '5s';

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
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e') -- belongs to an extension
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

COMMIT;
