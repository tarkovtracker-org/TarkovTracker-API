CREATE SCHEMA private; GRANT USAGE ON SCHEMA private TO service_role; CREATE UNIQUE INDEX ON api_tokens(token_id);
CREATE OR REPLACE FUNCTION public.increment_token_usage(p_token_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.api_tokens
  SET
    usage_count = COALESCE(usage_count, 0) + 1,
    last_used_at = NOW()
  WHERE token_id = p_token_id;
END;
$$;
-- Grant execute permission to service role
GRANT EXECUTE ON FUNCTION public.increment_token_usage(UUID) TO service_role;
CREATE TABLE private.api_request_activity (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  -- Preserve the account's evidence after a token is revoked (the token row is deleted).
  token_id UUID NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  endpoint TEXT NOT NULL CHECK (endpoint IN (
    'GET /token', 'GET /progress', 'GET /team/progress', 'POST /progress/tasks',
    'POST /progress/level/{level}', 'POST /progress/task/{id}',
    'POST /progress/task/objective/{id}'
  )),
  client TEXT CHECK (client ~ '^[a-z][a-z0-9.-]{0,47}$'),
  status INTEGER NOT NULL CHECK (status BETWEEN 100 AND 599),
  kind TEXT NOT NULL CHECK (kind IN ('read', 'write')),
  outcome TEXT NOT NULL CHECK (outcome IN ('counted', 'throttled', 'unavailable')),
  quota_limit INTEGER,
  quota_remaining INTEGER,
  quota_reset_at TIMESTAMPTZ
);

CREATE INDEX api_request_activity_owner_time_idx
  ON private.api_request_activity (user_id, occurred_at DESC, id DESC);
CREATE INDEX api_request_activity_token_time_idx
  ON private.api_request_activity (user_id, token_id, occurred_at DESC, id DESC);
CREATE INDEX api_request_activity_retention_idx
  ON private.api_request_activity (occurred_at);

ALTER TABLE private.api_request_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.api_request_activity FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON private.api_request_activity TO authenticated;
GRANT INSERT ON private.api_request_activity TO service_role;
CREATE FUNCTION public.record_api_request_activity(
  p_user_id UUID, p_token_id UUID, p_occurred_at TIMESTAMPTZ, p_endpoint TEXT,
  p_client TEXT, p_status INTEGER, p_kind TEXT, p_outcome TEXT,
  p_limit INTEGER, p_remaining INTEGER, p_reset_at_ms BIGINT
)
RETURNS VOID
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$
  INSERT INTO private.api_request_activity (
    user_id, token_id, occurred_at, endpoint, client, status, kind, outcome,
    quota_limit, quota_remaining, quota_reset_at
  )
  SELECT p_user_id, p_token_id, p_occurred_at, p_endpoint, p_client, p_status, p_kind, p_outcome,
    p_limit, p_remaining, to_timestamp(p_reset_at_ms / 1000.0)
  WHERE p_occurred_at BETWEEN now() - INTERVAL '720 hours' AND now() + INTERVAL '1 minute'
    AND EXISTS (
      SELECT 1 FROM public.api_tokens
      WHERE token_id = p_token_id AND user_id = p_user_id
    );
$$;

REVOKE ALL ON FUNCTION public.record_api_request_activity(
  UUID, UUID, TIMESTAMPTZ, TEXT, TEXT, INTEGER, TEXT, TEXT, INTEGER, INTEGER, BIGINT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_api_request_activity(
  UUID, UUID, TIMESTAMPTZ, TEXT, TEXT, INTEGER, TEXT, TEXT, INTEGER, INTEGER, BIGINT
) TO service_role;
BEGIN;

-- One transaction and one PostgREST request. Keep the legacy functions as the
-- single implementation of normalization, upserts and activity admission.
CREATE FUNCTION public.record_api_gateway_accounting(
  p_user_id uuid, p_token_id uuid,
  p_tier text DEFAULT NULL, p_reads integer DEFAULT NULL, p_writes integer DEFAULT NULL,
  p_throttled integer DEFAULT NULL, p_user_agent text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL, p_endpoint text DEFAULT NULL,
  p_client text DEFAULT NULL, p_status integer DEFAULT NULL, p_kind text DEFAULT NULL,
  p_outcome text DEFAULT NULL, p_limit integer DEFAULT NULL, p_remaining integer DEFAULT NULL,
  p_reset_at_ms bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  PERFORM public.increment_token_usage(p_token_id);
  IF p_reads IS NOT NULL OR p_writes IS NOT NULL OR p_throttled IS NOT NULL THEN
    PERFORM public.record_api_usage(
      p_user_id, p_token_id::text, p_tier, p_reads, p_writes, p_throttled, p_user_agent
    );
  END IF;
  IF p_occurred_at IS NOT NULL THEN
    PERFORM public.record_api_request_activity(
      p_user_id, p_token_id, p_occurred_at, p_endpoint, p_client, p_status,
      p_kind, p_outcome, p_limit, p_remaining, p_reset_at_ms
    );
  END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_api_gateway_accounting(
  uuid, uuid, text, integer, integer, integer, text, timestamptz, text, text,
  integer, text, text, integer, integer, bigint
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_api_gateway_accounting(
  uuid, uuid, text, integer, integer, integer, text, timestamptz, text, text,
  integer, text, text, integer, integer, bigint
) TO service_role;

COMMIT;
