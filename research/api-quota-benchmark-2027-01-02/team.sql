-- Include the TP permission in an additional contract probe after timed runs.
DO $$
BEGIN
 EXECUTE replace(replace(pg_get_functiondef('public.reserve(text,text,text,boolean,text)'::regprocedure),
  '(''GP'',''WP'')','(''GP'',''TP'',''WP'')'),'p_perm=''GP''','p_perm in (''GP'',''TP'')');
END $$;
UPDATE api_tokens SET permissions='{GP,TP,WP}' WHERE user_id=md5('user57')::uuid;
