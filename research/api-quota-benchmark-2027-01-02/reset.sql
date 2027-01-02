TRUNCATE quota_lab.daily_usage,private.api_request_activity;
DELETE FROM api_usage_daily WHERE token_id NOT LIKE 'token-%';
UPDATE api_tokens SET usage_count=0,last_used_at=null;
VACUUM ANALYZE api_tokens;
VACUUM ANALYZE api_usage_daily;
CHECKPOINT;
SELECT pg_stat_statements_reset();
