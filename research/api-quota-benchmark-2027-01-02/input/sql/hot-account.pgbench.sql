-- Count outcomes transactionally so an over-admit cannot hide behind a capped row.
BEGIN;
INSERT INTO quota_lab.bench_outcomes (allowed)
SELECT allowed FROM quota_lab.consume('00000000-0000-0000-0000-000000000003', 'read', 1000);
COMMIT;
