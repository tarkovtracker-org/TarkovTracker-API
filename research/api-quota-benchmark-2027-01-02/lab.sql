CREATE EXTENSION pg_stat_statements;
CREATE ROLE lab_owner;
INSERT INTO api_tokens(user_id,permissions,game_mode,token_hash)
SELECT md5('user'||(i%100))::uuid, CASE WHEN i=92 THEN '{GP}' ELSE '{GP,WP}' END::text[],
CASE WHEN i=93 THEN 'pve' ELSE (ARRAY['pvp','pve','seasonal'])[1+i%3] END,
encode(sha256(convert_to((ARRAY['PVP','PVE','SZN'])[1+i%3]||'_synthetic_'||i,'UTF8')),'hex')
FROM generate_series(0,199) i;
UPDATE api_tokens SET is_active=false WHERE user_id=md5('user90')::uuid;
UPDATE api_tokens SET expires_at=now()-interval '1 hour' WHERE user_id=md5('user91')::uuid;
INSERT INTO supporter_entitlements VALUES(md5('user94')::uuid,'chad',NULL,'active');
CREATE FUNCTION public.lab_usage(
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
    (statement_timestamp() AT TIME ZONE 'utc')::date,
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

REVOKE ALL ON FUNCTION public.lab_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lab_usage(UUID, TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT)
  TO service_role;

CREATE FUNCTION public.reserve(p_token_hash text,p_mode text,p_perm text,p_full boolean,p_agent text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a jsonb; k text; lim int; r record; u uuid; t uuid;
BEGIN
 a:=public.authenticate_api_token(p_token_hash);
 IF a IS NULL OR (a->>'is_active')::boolean IS NOT TRUE OR a->>'game_mode' IS DISTINCT FROM p_mode
 OR (a->>'expires_at')::timestamptz < statement_timestamp() OR NOT (a->'permissions' ? p_perm)
 THEN RETURN jsonb_build_object('auth',a); END IF;
 IF p_perm NOT IN ('GP','WP') OR p_perm IS NULL THEN RAISE EXCEPTION 'permission'; END IF;
 k:=CASE WHEN p_perm='GP' THEN 'read' ELSE 'write' END;
 lim:=(CASE a->>'tier' WHEN 'chad' THEN ARRAY[5000,600] WHEN 'timmy' THEN ARRAY[3000,400]
 WHEN 'free' THEN ARRAY[1000,100] ELSE ARRAY[2000,250] END)[CASE WHEN k='read' THEN 1 ELSE 2 END];
 u:=(a->>'user_id')::uuid; t:=(a->>'token_id')::uuid;
 SELECT * INTO STRICT r FROM quota_lab.consume(u,k,lim);
 IF p_full THEN
  PERFORM public.increment_token_usage(t);
  PERFORM public.lab_usage(u,t::text,a->>'tier',(r.allowed AND k='read')::int,
    (r.allowed AND k='write')::int,(NOT r.allowed)::int,p_agent);
 END IF;
 RETURN jsonb_build_object('auth',a,'quota',jsonb_build_object('allowed',r.allowed,
 'limit',lim,'remaining',r.remaining,'resetAt',(extract(epoch FROM r.reset_at)*1000)::bigint,'at',statement_timestamp()));
END $$;
REVOKE ALL ON FUNCTION public.reserve FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reserve TO service_role;
