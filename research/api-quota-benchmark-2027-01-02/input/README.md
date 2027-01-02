# API #96 synthetic evidence

See [results.json](results.json) for revisions, fixture semantics and timing definitions. Every upstream operation used a local fixture. These results cannot establish production latency or dollars saved.

## Repeating the gateway probes

Use disposable checkouts of the three API revisions. Use Node 24.21.0 and pnpm 11.14.0. Run pnpm install --frozen-lockfile and node scripts/prepare-contracts.mjs in each checkout. Set CLOUDFLARE_CF_FETCH_ENABLED=false and WRANGLER_SEND_METRICS=false. Use the committed configuration without local secrets. Copy the .mjs fixtures to the disposable checkout root. Run node probe.mjs and node socket.mjs. The latter disconnects a loopback socket while the synthetic write is held open. The request in probe.mjs uses the Wrangler test harness. The fixed-size mock IP groups keep warmups below the abuse threshold.

Run node boundary.mjs on main and the revised revision only. It uses the wrapper from API #99. Run pnpm exec tsx scripts/cost-replay.ts /tmp/new-replay-output.json 1 with a new output file on each revision to reproduce the broader workload.

Copy utc.test.ts into src/__tests__ and run pnpm exec vitest run src/__tests__/utc.test.ts for the simulated midnight case. Expect an assertion failure only on the original draft.

## Disposable SQL

The SQL directory contains synthetic stand-in token and entitlement tables, the Tracker usage and token functions, and the disposable reservation lab from #89. Run from the extracted archive with the indicated local image. The container uses an isolated temporary PostgreSQL cluster.

```sh
docker run --rm --network none --user postgres --entrypoint bash -v "$PWD/sql:/lab:ro" supabase/postgres:17.11.0.006 /lab/bench.sh
```

The local lab only checks the provided functions with fixture tables. No production grants, data or deployments were queried.
