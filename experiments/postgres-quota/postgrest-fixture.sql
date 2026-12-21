-- Disposable PostgREST adapter only; production migration and grants need a separate review.
BEGIN;
CREATE ROLE anon NOLOGIN;
CREATE ROLE service_role NOLOGIN;
CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD 'quota-lab-only';
GRANT anon, service_role TO authenticator;
GRANT USAGE ON SCHEMA public TO anon, service_role;
CREATE FUNCTION public.consume_api_daily_quota(p_user_id uuid, p_kind text, p_limit integer)
RETURNS TABLE (allowed boolean, remaining integer, reset_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT * FROM quota_lab.consume(p_user_id, p_kind, p_limit);
$$;
REVOKE ALL ON FUNCTION public.consume_api_daily_quota(uuid, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_api_daily_quota(uuid, text, integer) TO service_role;
INSERT INTO quota_lab.daily_usage (utc_day, user_id, kind, used)
VALUES ((statement_timestamp() AT TIME ZONE 'UTC')::date,
  '00000000-0000-0000-0000-000000000089', 'read', 998);
COMMIT;
