# PostgreSQL quota experiment (not deployed)

This isolated experiment compares the daily quota semantics with a portable PostgreSQL counter. Nothing in this directory is loaded by the Worker, deployed as a migration, or connected to a live database. The production Durable Object remains authoritative.

## Run locally

From this directory on Linux with PostgreSQL server and client tools installed, run `bash run-local.sh` (set `PG_BINDIR` if needed). It creates a temporary Unix-socket-only cluster, runs fixtures, and removes it on exit. Alternatively, run it inside the PostgreSQL 16 Docker image as the postgres user, with this directory mounted read-only.

With Docker, Bash, Python 3 and curl available, `bash run-postgrest.sh` starts disposable PostgreSQL 16 and PostgREST 16.5 containers. PostgREST binds only to loopback on a randomly chosen port; nothing uses a real token or project. The harness checks anonymous denial, exactly two permitted service-role calls, and then a denial, including UTC reset metadata. Both containers and the isolated network are removed on exit.

## What this proves

- Atomic daily read and write counters by account, independent of database session timezone.
- Concurrent attempts serialize only for the same account, kind, and UTC day.
- Denials do not increment the counter; same-day limit upgrades and downgrades work immediately.
- The public RPC wrapper is a transport adapter; the SQL logic uses stock PostgreSQL. A direct SQL caller can reuse it after a self-hosted migration.
- Synthetic socket benchmarking measures PostgreSQL transaction cost on this machine, not Worker-to-Supabase latency, regional latency, database capacity, or savings. The hot-account case deliberately adds a write to record every test outcome and does not model production requests.

## What must happen before migration

1. Add the real reviewed migration to TarkovTracker (schema owner), and keep the gateway transport behind an off-by-default setting. Preserve authentication, quota headers/outage behavior, and existing denial handling. An ambiguous RPC failure must not retry or consume on a second backend.
2. Compare both backends in disposable staging using identical synthetic workloads (hot and distributed accounts; reads/writes; access denied, warm conditional responses, and quota exhaustion). Measure end-to-end p50/p95/p99, failures, DB CPU/locks/WAL and growth, using current traffic as a floor and peak headroom. Shadow would add writes and no savings; do not enable it by default.
3. Move Pages separately. Its shared limiter covers rolling short and hourly protections, which must not silently change to per-location approximation. Preserve fail-closed endpoints and privacy-safe identifiers.
4. Plan UTC-boundary switchover for the API and safe rolling-window migration for Pages. Do not split authoritative calls for one key across stores. Keep the old binding until the rollback window passes; coordinate rollback at a fresh window or reconcile state before switching. Add bounded cleanup for expired DB rows as part of the migration; do not change existing user quotas or production billing controls.

### Local baseline (Dec 21, 2026)

| Database | Distributed p95 (16,000 requests) | One-account p95 (3,200 requests, outcome write included) |
| --- | ---: | ---: |
| Stock PostgreSQL 16.15 | 1.065 ms | 36.535 ms |
| Supabase PostgreSQL image 17.11 | 1.435 ms | 36.407 ms |

Both runs completed with zero transaction failures. The hot-account case admitted exactly 1,000 and denied 2,200 on both engines. Local PostgREST 16.5 verified the anonymous/service-role boundary. These are local transaction timings, **not** a reason to switch production.

For acceptance on a non-production Worker and database, compare over the same request shape, rate, payloads, regions and connection state. Require identical decisions and quota headers, no failure-rate regression, no sustained lock queue, and enough actual database capacity without a compute upgrade. Agree an end-to-end p95 budget with maintainers before testing. Check current Pages request volume and burst shapes separately: moving a shared IP limiter from the edge must not turn junk traffic into a database load problem.
