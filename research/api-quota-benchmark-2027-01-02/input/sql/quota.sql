-- Disposable benchmark only. Not a production migration.
BEGIN;

CREATE SCHEMA quota_lab;
REVOKE ALL ON SCHEMA quota_lab FROM PUBLIC;

CREATE TABLE quota_lab.daily_usage (
  utc_day date NOT NULL,
  user_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('read', 'write')),
  used integer NOT NULL CHECK (used > 0),
  PRIMARY KEY (utc_day, user_id, kind)
);

CREATE FUNCTION quota_lab.consume(p_user_id uuid, p_kind text, p_limit integer)
RETURNS TABLE (allowed boolean, remaining integer, reset_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  today_utc date := (statement_timestamp() AT TIME ZONE 'UTC')::date;
  used_now integer;
BEGIN
  IF p_user_id IS NULL OR p_kind IS NULL OR p_kind NOT IN ('read', 'write')
    OR p_limit IS NULL OR p_limit < 1 THEN
    RAISE EXCEPTION 'invalid quota input' USING ERRCODE = '22023';
  END IF;

  INSERT INTO quota_lab.daily_usage AS q (utc_day, user_id, kind, used)
    VALUES (today_utc, p_user_id, p_kind, 1)
  ON CONFLICT (utc_day, user_id, kind) DO UPDATE
    SET used = q.used + 1
    WHERE q.used < p_limit
  RETURNING q.used INTO used_now;

  RETURN QUERY SELECT used_now IS NOT NULL,
    COALESCE(p_limit - used_now, 0),
    (today_utc + 1)::timestamp AT TIME ZONE 'UTC';
END;
$$;

REVOKE ALL ON FUNCTION quota_lab.consume(uuid, text, integer) FROM PUBLIC;
COMMIT;
