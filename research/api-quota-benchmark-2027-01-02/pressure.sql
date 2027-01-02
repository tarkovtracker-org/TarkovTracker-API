-- Simulate extra SQL work holding locks. One pause per writing RPC.
CREATE FUNCTION public.lab_pause() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('request.headers',true)::jsonb->>'x-lab-pressure'='on' THEN
   PERFORM pg_sleep(0.005);
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER activity_pause AFTER INSERT ON private.api_request_activity
 FOR EACH STATEMENT EXECUTE FUNCTION public.lab_pause();
DO $$
BEGIN
 EXECUTE replace(pg_get_functiondef('public.reserve(text,text,text,boolean,text)'::regprocedure),
  'RETURN jsonb_build_object(''auth'',a,''quota''',
  'IF current_setting(''request.headers'',true)::jsonb->>''x-lab-pressure''=''on'' THEN PERFORM pg_sleep(0.005); END IF;
   RETURN jsonb_build_object(''auth'',a,''quota''');
END $$;
