\set account random(1, 10000)
SELECT * FROM quota_lab.consume(md5((:account)::text)::uuid, 'read', 1000000);
