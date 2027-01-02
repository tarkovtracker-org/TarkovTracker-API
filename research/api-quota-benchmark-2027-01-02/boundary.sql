-- Session-local time injection into disposable functions, rolled back at end.
BEGIN;
SET LOCAL TIME ZONE 'Pacific/Honolulu';
DO $$
DECLARE f regprocedure;
BEGIN
 FOREACH f IN ARRAY ARRAY['public.reserve(text,text,text,boolean,text)'::regprocedure,
   'public.lab_usage(uuid,text,text,integer,integer,integer,text)'::regprocedure,
   'quota_lab.consume(uuid,text,integer)'::regprocedure] LOOP
  EXECUTE replace(pg_get_functiondef(f),'statement_timestamp()','current_setting(''lab.clock'')::timestamptz');
 END LOOP;
END $$;
CREATE FUNCTION pg_temp.try_write(h text) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.reserve(h,'pvp','WP',true,'UtcTest/1.0')->'quota'
$$;
DO $$
DECLARE
 uid uuid:=md5('user78')::uuid;
 h text:=encode(sha256(convert_to('PVP_synthetic_78','UTF8')),'hex');
 r jsonb;
BEGIN
 PERFORM set_config('lab.clock','2031-12-31T23:59:59.990Z',true);
 INSERT INTO quota_lab.daily_usage VALUES('2031-12-31',uid,'write',99);
 BEGIN
  r:=pg_temp.try_write(h);
  IF (r->>'remaining')::int IS DISTINCT FROM 0 THEN RAISE EXCEPTION 'unexpected before abort'; END IF;
  RAISE EXCEPTION 'injected abort' USING ERRCODE='P9999';
 EXCEPTION WHEN SQLSTATE 'P9999' THEN NULL;
 END;
 IF (SELECT used FROM quota_lab.daily_usage WHERE user_id=uid) IS DISTINCT FROM 99 OR
   EXISTS(SELECT FROM api_usage_daily WHERE user_id=uid) OR
   EXISTS(SELECT FROM api_tokens WHERE user_id=uid AND usage_count>0)
 THEN RAISE EXCEPTION 'rollback failed'; END IF;
 r:=pg_temp.try_write(h);
 IF (r->>'allowed')::boolean IS DISTINCT FROM true OR (r->>'remaining')::int IS DISTINCT FROM 0 OR
   to_timestamp((r->>'resetAt')::bigint/1000) IS DISTINCT FROM '2032-01-01 00:00:00Z'::timestamptz
 THEN RAISE EXCEPTION 'last request %',r; END IF;
 r:=pg_temp.try_write(h);
 IF (r->>'allowed')::boolean IS DISTINCT FROM false THEN RAISE EXCEPTION 'denial failed'; END IF;
 PERFORM set_config('lab.clock','2032-01-01T00:00:00.001Z',true);
 r:=pg_temp.try_write(h);
 IF (r->>'remaining')::int IS DISTINCT FROM 99 OR
   to_timestamp((r->>'resetAt')::bigint/1000) IS DISTINCT FROM '2032-01-02 00:00:00Z'::timestamptz
   OR NOT EXISTS(SELECT FROM api_usage_daily WHERE user_id=uid AND day='2031-12-31' AND writes=1 AND throttled=1)
   OR NOT EXISTS(SELECT FROM api_usage_daily WHERE user_id=uid AND day='2032-01-01' AND writes=1 AND throttled=0)
   OR (SELECT sum(usage_count) FROM api_tokens WHERE user_id=uid) IS DISTINCT FROM 3::bigint
 THEN RAISE EXCEPTION 'day rollover %',r; END IF;
 INSERT INTO supporter_entitlements VALUES(uid,'timmy',NULL,'active');
 IF (pg_temp.try_write(h)->>'remaining')::int IS DISTINCT FROM 398 THEN RAISE EXCEPTION 'upgrade'; END IF;
 DELETE FROM supporter_entitlements WHERE user_id=uid;
 IF (pg_temp.try_write(h)->>'remaining')::int IS DISTINCT FROM 97 THEN RAISE EXCEPTION 'downgrade'; END IF;
 RAISE NOTICE 'PASS reservation rollback, pre/post UTC resets and usage, upgrade/downgrade';
END $$;
ROLLBACK;
