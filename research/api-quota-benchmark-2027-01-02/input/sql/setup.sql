CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE TABLE public.api_tokens (token_id uuid default gen_random_uuid(), user_id uuid, permissions text[], game_mode text, is_active boolean default true, usage_count int, last_used_at timestamptz, created_at timestamptz, expires_at timestamptz, note text, token_hash text primary key);
CREATE TABLE public.supporter_entitlements(user_id uuid primary key, tier text, expires_at timestamptz, status text);
GRANT SELECT ON public.supporter_entitlements, public.api_tokens TO service_role;
INSERT INTO public.api_tokens(user_id,permissions,game_mode,token_hash) VALUES ('00000000-0000-0000-0000-000000000001','{GP,WP}','pvp','fixture');
CREATE TABLE IF NOT EXISTS public.api_usage_daily (
  user_id UUID NOT NULL,
  token_id TEXT NOT NULL,
  day DATE NOT NULL,
  tier TEXT NOT NULL DEFAULT 'free',
  reads INTEGER NOT NULL DEFAULT 0,
  writes INTEGER NOT NULL DEFAULT 0,
  throttled INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, token_id, day)
);

CREATE INDEX IF NOT EXISTS idx_api_usage_daily_day ON public.api_usage_daily(day);

ALTER TABLE public.api_usage_daily ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.api_usage_daily FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.api_usage_daily TO service_role;

COMMENT ON TABLE public.api_usage_daily IS
  'Per user/token daily API gateway usage counters for quota observability.';

CREATE OR REPLACE FUNCTION public.record_api_usage(
  p_user_id UUID,
  p_token_id TEXT,
  p_tier TEXT,
  p_reads INTEGER,
  p_writes INTEGER,
  p_throttled INTEGER
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_user_id IS NULL OR p_token_id IS NULL OR btrim(p_token_id) = '' THEN
    RAISE EXCEPTION 'p_user_id and p_token_id are required';
  END IF;

  INSERT INTO public.api_usage_daily (user_id, token_id, day, tier, reads, writes, throttled)
  VALUES (
    p_user_id,
    p_token_id,
    (NOW() AT TIME ZONE 'utc')::date,
    COALESCE(NULLIF(btrim(p_tier), ''), 'free'),
    GREATEST(COALESCE(p_reads, 0), 0),
    GREATEST(COALESCE(p_writes, 0), 0),
    GREATEST(COALESCE(p_throttled, 0), 0)
  )
  ON CONFLICT (user_id, token_id, day) DO UPDATE SET
    tier = EXCLUDED.tier,
    reads = public.api_usage_daily.reads + EXCLUDED.reads,
    writes = public.api_usage_daily.writes + EXCLUDED.writes,
    throttled = public.api_usage_daily.throttled + EXCLUDED.throttled,
    updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.record_api_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_api_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER)
  TO service_role;

-- Aggregate usage per user/token in SQL so the admin endpoint never truncates
-- raw rows before ranking. Tier is taken from the newest day per token. The
-- window is UTC-day bucketed (day >= p_since), not a rolling 24 hours.
CREATE OR REPLACE FUNCTION public.get_api_usage_summary(
  p_since DATE,
  p_limit INTEGER DEFAULT 20
)
RETURNS TABLE (
  user_id UUID,
  token_id TEXT,
  tier TEXT,
  reads BIGINT,
  writes BIGINT,
  throttled BIGINT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.user_id,
    u.token_id,
    (ARRAY_AGG(u.tier ORDER BY u.day DESC))[1] AS tier,
    COALESCE(SUM(u.reads), 0)::BIGINT AS reads,
    COALESCE(SUM(u.writes), 0)::BIGINT AS writes,
    COALESCE(SUM(u.throttled), 0)::BIGINT AS throttled
  FROM public.api_usage_daily u
  WHERE u.day >= p_since
  GROUP BY u.user_id, u.token_id
  ORDER BY COALESCE(SUM(u.reads), 0) + COALESCE(SUM(u.writes), 0) DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
$$;

REVOKE ALL ON FUNCTION public.get_api_usage_summary(DATE, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_api_usage_summary(DATE, INTEGER)
  TO service_role;
ALTER TABLE public.api_usage_daily
  ADD COLUMN IF NOT EXISTS user_agent TEXT;

DROP FUNCTION public.record_api_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER);

CREATE FUNCTION public.record_api_usage(
  p_user_id UUID,
  p_token_id TEXT,
  p_tier TEXT,
  p_reads INTEGER,
  p_writes INTEGER,
  p_throttled INTEGER,
  p_user_agent TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_agent TEXT := NULL;
BEGIN
  IF p_user_id IS NULL OR p_token_id IS NULL OR btrim(p_token_id) = '' THEN
    RAISE EXCEPTION 'p_user_id and p_token_id are required';
  END IF;

  IF p_user_agent IS NOT NULL AND btrim(p_user_agent) <> '' THEN
    v_user_agent := substr(btrim(p_user_agent), 1, 200);
  END IF;

  INSERT INTO public.api_usage_daily (
    user_id,
    token_id,
    day,
    tier,
    reads,
    writes,
    throttled,
    user_agent
  )
  VALUES (
    p_user_id,
    p_token_id,
    (NOW() AT TIME ZONE 'utc')::date,
    COALESCE(NULLIF(btrim(p_tier), ''), 'free'),
    GREATEST(COALESCE(p_reads, 0), 0),
    GREATEST(COALESCE(p_writes, 0), 0),
    GREATEST(COALESCE(p_throttled, 0), 0),
    v_user_agent
  )
  ON CONFLICT (user_id, token_id, day) DO UPDATE SET
    tier = EXCLUDED.tier,
    reads = public.api_usage_daily.reads + EXCLUDED.reads,
    writes = public.api_usage_daily.writes + EXCLUDED.writes,
    throttled = public.api_usage_daily.throttled + EXCLUDED.throttled,
    user_agent = COALESCE(EXCLUDED.user_agent, public.api_usage_daily.user_agent),
    updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.record_api_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_api_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT)
  TO service_role;

DROP FUNCTION public.get_api_usage_summary(DATE, INTEGER);

CREATE FUNCTION public.get_api_usage_summary(
  p_since DATE,
  p_limit INTEGER DEFAULT 20
)
RETURNS TABLE (
  user_id UUID,
  token_id TEXT,
  tier TEXT,
  reads BIGINT,
  writes BIGINT,
  throttled BIGINT,
  user_agent TEXT
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    u.user_id,
    u.token_id,
    (ARRAY_AGG(u.tier ORDER BY u.day DESC))[1] AS tier,
    COALESCE(SUM(u.reads), 0)::BIGINT AS reads,
    COALESCE(SUM(u.writes), 0)::BIGINT AS writes,
    COALESCE(SUM(u.throttled), 0)::BIGINT AS throttled,
    (
      ARRAY_AGG(u.user_agent ORDER BY u.day DESC, u.updated_at DESC)
        FILTER (WHERE u.user_agent IS NOT NULL)
    )[1] AS user_agent
  FROM public.api_usage_daily u
  WHERE u.day >= p_since
  GROUP BY u.user_id, u.token_id
  ORDER BY COALESCE(SUM(u.reads), 0) + COALESCE(SUM(u.writes), 0) DESC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
$$;

REVOKE ALL ON FUNCTION public.get_api_usage_summary(DATE, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_api_usage_summary(DATE, INTEGER)
  TO service_role;
-- One indexed lookup per request. The gateway still checks mode, revocation,
-- expiry and permissions before charging quota. Never return the token hash.
CREATE FUNCTION public.authenticate_api_token(p_token_hash text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'token_id', t.token_id, 'user_id', t.user_id, 'permissions', t.permissions,
    'game_mode', t.game_mode, 'is_active', coalesce(t.is_active, false),
    'usage_count', coalesce(t.usage_count, 0), 'last_used_at', t.last_used_at,
    'created_at', t.created_at, 'expires_at', t.expires_at, 'note', t.note,
    'tier', coalesce((
      SELECT lower(e.tier)
      FROM public.supporter_entitlements e
      WHERE e.user_id = t.user_id
        AND lower(e.tier) IN ('supporter', 'scav', 'timmy', 'chad')
        AND (e.expires_at IS NULL OR isfinite(e.expires_at))
        AND ((e.status = 'active' AND e.expires_at IS NULL)
          OR (e.status IN ('active', 'past_due') AND e.expires_at > now()))
    ), 'free')
  )
  FROM public.api_tokens t
  WHERE t.token_hash = p_token_hash;
$$;

REVOKE EXECUTE ON FUNCTION public.authenticate_api_token(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authenticate_api_token(text) TO service_role;
-- Same token and tier result as authenticate_api_token, plus the account's usage for the current
-- UTC day. record_api_gateway_accounting already keeps those counters for every request, so the
-- gateway can check its daily quota without a separate Durable Object call or another RPC.
-- Usage is summed over every token of the account, including deleted ones, because quotas belong
-- to the account and rotating a token must not reset them.
-- MATERIALIZED keeps the token lookup to one evaluation.
CREATE FUNCTION public.authenticate_api_token_v2(p_token_hash text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  WITH auth AS MATERIALIZED (
    SELECT public.authenticate_api_token(p_token_hash) AS result,
      (now() AT TIME ZONE 'utc')::date AS today
  )
  SELECT auth.result || jsonb_build_object(
    'usage_day', auth.today, 'daily_reads', used.reads, 'daily_writes', used.writes
  )
  FROM auth
  CROSS JOIN LATERAL (
    SELECT coalesce(sum(u.reads), 0) AS reads, coalesce(sum(u.writes), 0) AS writes
    FROM public.api_usage_daily u
    WHERE u.user_id = (auth.result->>'user_id')::uuid AND u.day = auth.today
  ) used;
$$;

REVOKE EXECUTE ON FUNCTION public.authenticate_api_token_v2(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.authenticate_api_token_v2(text) TO service_role;
NOTIFY pgrst, 'reload schema';
INSERT INTO public.api_usage_daily (user_id, token_id, day, reads, writes) SELECT ('00000000-0000-0000-0000-' || lpad(i::text,12,'0'))::uuid, 'token-' || j, current_date - k, 1, 2 FROM generate_series(1,500) i CROSS JOIN generate_series(1,4) j CROSS JOIN generate_series(0,89) k;
ANALYZE;
SET ROLE service_role;
SELECT public.authenticate_api_token_v2('fixture'), public.authenticate_api_token_v2('unknown') IS NULL, has_function_privilege('anon','public.authenticate_api_token_v2(text)','EXECUTE');
SELECT octet_length(public.authenticate_api_token('fixture')::text),octet_length(public.authenticate_api_token_v2('fixture')::text);
RESET ROLE;
