-- Run on a fresh disposable database after quota.sql.
SET TIME ZONE 'Pacific/Honolulu';

DO $$
DECLARE
  account_id constant uuid := '00000000-0000-0000-0000-000000000001';
  other_id constant uuid := '00000000-0000-0000-0000-000000000002';
  today_utc constant date := (statement_timestamp() AT TIME ZONE 'UTC')::date;
  result record;
BEGIN
  INSERT INTO quota_lab.daily_usage VALUES (today_utc - 1, account_id, 'read', 200);
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'read', 2);
  IF result.allowed IS DISTINCT FROM true OR result.remaining IS DISTINCT FROM 1
    OR result.reset_at IS DISTINCT FROM ((today_utc + 1)::timestamp AT TIME ZONE 'UTC') THEN
    RAISE EXCEPTION 'first read or UTC reset wrong: %', result;
  END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'read', 2);
  IF result.allowed IS DISTINCT FROM true OR result.remaining IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'last permitted read wrong: %', result;
  END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'read', 2);
  IF result.allowed IS DISTINCT FROM false OR result.remaining IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'quota denial wrong: %', result;
  END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'read', 1);
  IF result.allowed IS DISTINCT FROM false THEN RAISE EXCEPTION 'downgrade admitted'; END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'read', 3);
  IF result.allowed IS DISTINCT FROM true OR result.remaining IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION 'upgrade did not admit exactly one request';
  END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(account_id, 'write', 2);
  IF result.allowed IS DISTINCT FROM true OR result.remaining IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'read and write counters not isolated';
  END IF;
  SELECT * INTO STRICT result FROM quota_lab.consume(other_id, 'read', 2);
  IF result.allowed IS DISTINCT FROM true OR result.remaining IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'account counters not isolated';
  END IF;
  BEGIN
    PERFORM quota_lab.consume(account_id, 'unknown', 3);
    RAISE EXCEPTION 'invalid input accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE n.nspname = 'quota_lab' AND p.proname = 'consume'
      AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'public execution granted';
  END IF;
END;
$$;
