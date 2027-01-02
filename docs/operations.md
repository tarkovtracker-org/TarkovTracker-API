# Operations

Worker `api-gateway`, Durable Object class `ApiGatewayRateLimiter` (migration `v1`), and the
`API_ABUSE_LIMITER` rate-limit binding. Production changes, secret changes and deployments need
explicit authorization.

## Deployment source

The approved source cutover completed on 2026-10-12. Cloudflare Workers Builds connects the existing
`api-gateway` Worker to `tarkovtracker-org/TarkovTracker-API/main`, root `/`, with an empty build
command and deploy command `pnpm run deploy`. That command prepares workspace contracts before
Wrangler bundles the Worker. A plain `npx wrangler deploy` omits that preparation. The Tracker
build trigger is disconnected; only this repository deploys the Worker. Build caching remains
enabled, preview builds remain disabled, and the existing build-token identifier is reused.

Watch paths are `src/**`, `progress-contracts/**`, `scripts/prepare-contracts.mjs`, `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `worker-configuration.d.ts`,
`wrangler.toml`, `.nvmrc` and `.npmrc`, with no exclusions. Keep these aligned with deployment
inputs without restoring a second source trigger. GitHub Actions validates; it does not deploy.

Cutover candidate `655b825ddfc863a2bc56f88eea97a5bbb15744ce` (source-only tag `v0.1.2`) built as
`4ffaa165-f64f-4eb0-b21f-b2821e30f97a` and became active version
`2043aeb0-6daa-47f2-af25-26a267ddbceb` at 100%. The contracts archive remains `v0.1.0`.
Worker/class/migration identity, DO namespace `832c68d546974f9884747962b5efe97d`, abuse namespace
`1001`, route `api.tarkovtracker.org/*`, secrets and the Pages cross-script binding were preserved.
Tracker [cleanup PR #1183](https://github.com/tarkovtracker-org/TarkovTracker/pull/1183) removes the
duplicate gateway; consumer parity and Supabase assertions remain there. That cleanup is pending
until its PR merges.

## Configuration

| Name                        | Kind                        | Purpose                                                       |
| --------------------------- | --------------------------- | ------------------------------------------------------------- |
| `SUPABASE_URL`              | secret                      | Supabase project URL                                          |
| `SUPABASE_SERVICE_ROLE_KEY` | secret                      | Service-role access to the objects in `supabase-surface.json` |
| `MAP_AVAILABILITY_SERVICE_TOKEN` | secret                 | Matches Tracker’s `NUXT_MAP_AVAILABILITY_SERVICE_TOKEN`      |
| `IP_HASH_SECRET`            | secret                      | HMAC key for `ip_hash` in abuse-gate logs                     |
| `PROGRESS_CPU_ATTRIBUTION_SECRET` | secret, optional     | At least 32 characters; turns on [CPU attribution](#progress-cpu-attribution-preview-candidate) |
| `ALLOWED_ORIGIN`            | `[vars]` in `wrangler.toml` | CORS allow-list                                               |
| `API_HOST`                  | `[vars]` in `wrangler.toml` | Host treated as the API host                                  |

Secrets live only in the Worker's secret store; `.env.example` lists names for local typing.
Never commit values.

`SUPABASE_URL` must use HTTPS and contain no URL credentials. The gateway preserves its path
prefix, discards query strings and fragments from the configured URL, and never follows upstream
redirects. Required Supabase requests, including token authentication, have a 10-second deadline.
Optional accounting and legacy tier requests retain their 3-second deadlines, and
alias-manifest reads retain 5 seconds.
The Tracker quest availability lookup has a 2-second deadline, including the response body.

## Before merging a deploying change

- **Secrets.** If the change relies on a secret (for example `IP_HASH_SECRET` for non-null
  `ip_hash`), confirm it is provisioned first:

  ```bash
  pnpm exec wrangler secret list --config wrangler.toml
  ```

- **Schema order.** Migrations, Edge Functions and Workers deploy independently, in no guaranteed
  order. A Supabase object the Worker starts using must already be live: land it in TarkovTracker
  in an earlier release, then update `supabase-surface.json` and TarkovTracker's
  `api_gateway_surface.test.sql` together.
- **Routes.** `scripts/deployment-routes.test.ts` requires the single `api.tarkovtracker.org/*`
  binding. A deploy applies `wrangler.toml` routes, so never restore the retired apex/www bindings.

## After deploying

1. Confirm the Workers Builds run succeeded for the expected commit
   (`pnpm exec wrangler deployments list --config wrangler.toml`). `/health` reports a fixed
   version and does not identify the build.
2. Smoke test `https://api.tarkovtracker.org/health` (200), an authenticated `GET /progress`
   with a test token, and a normal `https://tarkovtracker.org` page (Pages shares the DO).
3. Watch Workers Logs for `gateway_accounting_failed` and `gateway_accounting_unavailable` (those
   requests are missing from the daily quota), `daily_quota_unavailable`, `abuse_gate_unavailable`
   and 5xx spikes.

## Progress CPU attribution (preview candidate)

The account Workers CPU counter includes Workers and Pages Functions. Use one completed UTC day at
a time. Keep billed-meter usage, observed runtime CPU and sampled caller CPU separate. The shared
allowance means a caller's CPU contribution is not that caller's invoice charge.

1. Record the account's Workers Standard CPU usage for that exact day if Cloudflare provides it.
   If Billing only shows a broader interval, leave the daily account value unavailable; do not
   divide a monthly total across days. Keep Durable Object billing on its own meter.
2. In Workers Observability, select the same UTC day and sum `$workers.cpuTimeMs` grouped by
   `$workers.scriptName` for stateless invocation logs. For Pages, only use a source that provides
   **total CPU** for the project and the same day. Request counts and CPU percentiles are not CPU
   totals. Query Builder can weight aggregates using the ingestion sample interval. Treat a
   weighted sum as an estimate, not measured observed CPU or a complete service total.
3. For caller detail, restrict the Worker to `api-gateway`. Query invocation events with CPU for
   GET requests to the two progress routes; normalize known API prefixes to the canonical route.
   Separately find structured events named `progress_cpu_attribution_v1`. Join with the
   Cloudflare-generated `$metadata.requestId`, not a client-provided header, within the same
   script and window. Project the minimum fields for the report; never export raw invocation
   headers or URLs. The platform's built-in logs can contain IPs even when the custom event does
   not. Paginate event results to exhaustion; missing pages or result limits mean incomplete
   coverage, not zero usage.

See [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
and [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/).
Workers Logs rounds invocation CPU down to whole milliseconds, so even unsampled logs need not
match Cloudflare Billing. Never use an apparent reconciliation to claim exact per-caller costs.

### Open the local operator report

For an identifier-free input and a repeatable local workload, see
[Cost attribution and local replay](cost-attribution.md).

From the API checkout, generate the synthetic example first:

```sh
node scripts/cpu-attribution-report.mjs scripts/fixtures/cpu-attribution.example.json > ~/cpu-report.html
```

Open the HTML locally; keep the output outside the checkout. To use real data, copy the example's JSON shape into a private file outside
the checkout and replace its contents with the projected values for one UTC day (`start` and
`end` are consecutive UTC midnights, start inclusive). Use `accountCpuMs: null` when unavailable.
Provide one `services` row per Worker or Pages project with a measured total. Mark it `complete`
only if it is unsampled, untruncated, and on the same production scope and meter; otherwise use
`sampled` or `unknown`. Include all observed invocations on the two GET routes, not just ones
with a matching event. In `invocations` project only `requestId`, canonical `route`, and
`cpuMs`. In `callerEvents` include the same request ID and the custom event's `route`, `caller`,
`status`, and `quota` (omit the event name). Never include other log fields. Use `invocations: null`
when route observations are unavailable. Use an empty invocation array only after verifying the
query covered both routes and returned no matching invocations. Use `callerEvents: null` when
caller-event logs are unavailable; the report still shows observed route totals without attributing
them to callers. Use `callerEvents: []` only when the query ran and returned no matching caller
events. The report does not query Cloudflare or extrapolate samples.

The top section answers which services are visible against the account meter. The route and caller
sections show **observed** CPU, matched coverage, and 304s to help distinguish repeated unchanged
polling from expensive responses. A 304 confirms the conditional request matched; it does not mean
it was CPU-free or abusive. Rows without a caller match stay unattributed.

### What the caller label protects

The `key_…` label protects the **exported report only**. It does not anonymize Workers Logs: anyone
with Workers Logs access can re-identify it. Over-quota (`daily_quota_429`) and quota-unavailable
(`daily_quota_unavailable`) requests log the raw `user_id` and `token_id` in the same invocation
as the attribution event, and the label is stable for a token until the secret rotates, so one such
request identifies every event carrying that label. Treat these logs as personal data: restrict
Workers Logs access accordingly and never copy raw identifiers into a report.

### Preview validation and rollout gate

Caller events are off by default. They need a dedicated, randomly generated high-entropy
`PROGRESS_CPU_ATTRIBUTION_SECRET` (at least 32 characters; shorter values leave events off); do not
reuse the IP hashing key. The gateway emits at most one event per request on the two read paths, on
a random 10% application sample of requests that reached the daily quota decision. Cloudflare can
sample or drop events as well. Missing rows are not proof of anonymous traffic: they can be
unsampled, pre-authentication rejections, ingestion misses, or requests that did not finish. A
`key_…` label is an HMAC pseudonym for a credential, not a person, app identity, or proof of abuse.
Do not join across secret rotations.

**Setting this secret on `api-gateway` is production enablement.** `api-gateway` is the only
deployed Worker, `wrangler.toml` disables `workers_dev` and `preview_urls`, and `wrangler secret
put` deploys immediately. Never set it there to "try" the feature. Validate on a separately named,
temporary Worker instead. The commands below are a runbook for an authorized operator.

#### Preview Worker

Prerequisites: a **non-production** Supabase project that already has every object in
`supabase-surface.json`, and synthetic API tokens created there for synthetic users. Never copy
production tokens, data or keys into it.

From the checkout of the candidate commit, save this as `wrangler.preview.toml` in the repository
root (do not commit it). Replace `<subdomain>` with the account's `workers.dev` subdomain. It has
its own name, its own Durable Object namespace (no `script_name`), its own abuse-gate
`namespace_id` (bindings sharing an id share counters across Workers, so confirm no other Worker
uses it) and no `routes`. Keep the remaining settings aligned with `wrangler.toml`.

```toml
name = "api-gateway-attribution-preview"
main = "src/index.ts"
compatibility_date = "2026-08-25"
workers_dev = true
preview_urls = false

[placement]
mode = "smart"

[observability]
enabled = true

[durable_objects]
bindings = [
  { name = "API_GATEWAY_LIMITER", class_name = "ApiGatewayRateLimiter" },
]

[[ratelimits]]
name = "API_ABUSE_LIMITER"
namespace_id = "9083"

  [ratelimits.simple]
  limit = 300
  period = 60

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ApiGatewayRateLimiter"]

[vars]
ALLOWED_ORIGIN = "http://localhost:3000"
API_HOST = "api-gateway-attribution-preview.<subdomain>.workers.dev"
TASK_ID_ALIASES_ENABLED = "true"
PROGRESS_READ_REVISION_ENABLED = "true"
DAILY_READ_LEASE_MODE = "off"
```

Deploy, then set the secrets. Every command names the preview config; check the Worker name in
Wrangler's output before entering a value. Each `secret put` prompts for the value.

```bash
node scripts/prepare-contracts.mjs
pnpm exec wrangler deploy --config wrangler.preview.toml
pnpm exec wrangler secret put SUPABASE_URL --config wrangler.preview.toml
pnpm exec wrangler secret put SUPABASE_SERVICE_ROLE_KEY --config wrangler.preview.toml
```

Take the telemetry-off measurements now, then turn telemetry on:

```bash
openssl rand -hex 32 # use as the value below
pnpm exec wrangler secret put PROGRESS_CPU_ATTRIBUTION_SECRET --config wrangler.preview.toml
```

Using only the synthetic tokens against the preview host, verify both routes, including an
unchanged conditional read (304), and confirm a rejected credential produces no caller event.
Check that custom and invocation records share the platform request ID. The custom event should
contain the `key_…` caller pseudonym, but no token, secret, raw credential or account ID, or IP
address. Compare CPU per request, p95 latency, error rates, and log volume with telemetry off and on;
retain the existing auth, quota, ETag, and private cache behavior.

Tear down when finished, including after a failed validation:

```bash
pnpm exec wrangler delete --config wrangler.preview.toml
rm wrangler.preview.toml
```

Confirm in the dashboard that neither the preview Worker nor its Durable Object namespace remains,
then revoke the synthetic tokens in the non-production project.

#### Production

Production enablement is a separate, explicitly authorized decision. No changes to traffic limits
are needed. To turn attribution off again:

```bash
pnpm exec wrangler secret delete PROGRESS_CPU_ATTRIBUTION_SECRET --config wrangler.toml
```

Keep projected input and reports within operator-only storage, out of Git, and delete raw inputs
once the daily aggregate is validated. Use short retention for pseudonymous reports. Set alerts
against the account-level CPU projection only when its coverage is verified; until then treat
service and caller charts as diagnostic rather than a billing ledger.

## Rollback

Before an approved rollback, disable/disconnect the API build trigger and cancel unfinished builds
so another build cannot overwrite recovery. Restore an explicitly verified retained Worker version
at 100%, preserving the existing Worker, secrets, DO namespace/state and database. For this cutover,
the retained pre-migration version is `e470b448-d198-4138-9da4-054fb937e0ed`, built from Tracker
commit `92fc39f79f724f4cff93b076d8b4debe57c70108`. Use `pnpm exec wrangler rollback <VERSION_ID> --config wrangler.toml`
from the API checkout, then verify the active deployment and read-only production behavior.
Do not delete/recreate the Worker or DO, reset state, or create/copy secrets.

Fix/revert the offending API repository change through review, validate it, and re-enable only one
source trigger after recovery is verified. Do not synchronize a deleted Tracker gateway or point
legacy build settings at post-cleanup Tracker `main`. If a source-connection rollback is necessary,
the old settings and retained Tracker commit containing `workers/api-gateway` are available for
an explicitly approved temporary rollback ref/build; target that retained commit rather than the
moving branch. Consumer contracts/pins and DB/Pages ownership remain independent of Worker rollback.

The retained pre-cutover source settings were Tracker repository `1098874862` under
`tarkovtracker-org`, root `workers/api-gateway`, empty build command, deploy command
`npx wrangler deploy`, build caching enabled, previews disabled, no path exclusions or build
environment variables, and the existing build-token identifier. Its watch paths were
`workers/api-gateway/**`, `shared/**`, `app/utils/**`, `app/features/resources/resourceData.ts`,
`app/locales/en.json`, `package.json`, `tsconfig.json`, `nuxt.config.ts`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `patches/**` and `.nvmrc`. The old connection watched `main`; after cleanup,
an approved source rollback must use a temporary ref retaining commit `92fc39f79f724f4cff93b076d8b4debe57c70108`
instead. Reuse an existing authorized build token without exposing its value or expanding grants.

## Incident triage

1. Workers Builds and Worker logs: failed build, missing secret, exceptions.
2. Supabase health: PostgREST errors for the objects in `supabase-surface.json`.
3. Limiter health: rising `*_unavailable` events mean requests are being served fail-open.
4. Abuse: group `abuse_gate_429` by `ip_hash` ([rate-limiting.md](./rate-limiting.md#observability)).

## Limiter storage

Daily API counters and Pages counters use [expiry alarms](rate-limiting.md#retention).
Keep the shared namespace and migration intact. Check storage trends alongside traffic and
alarm errors. A listed object ID alone does not establish that expired data remains.

The [one-time sweep](https://github.com/tarkovtracker-org/TarkovTracker-API/actions/runs/48943174984)
stopped on 2026-12-12 before reaching the end of the inventory. The checkpoint recorded
1,625 verified batches, 150,220 listed objects, 143,744 processed objects and 119,990 confirmed
deletions. No apply was pending. Five earlier attempts without receipts are excluded from the
deletion count. Leave untouched legacy records in place. Do not replay historical deletes.
See [#16](https://github.com/tarkovtracker-org/TarkovTracker-API/issues/16) for the disposition.

## Token authentication rollout

Deploy TarkovTracker's migration and verify its pgTAP surface assertions **before** merging the
Worker change. Confirm PostgREST exposes `authenticate_api_token(p_token_hash text) returns jsonb`
to `service_role` only, returns `null` for no match, and preserves inactive and expired rows.
Verify the effective tier, quota headers and immediate revocation in PvP, PvE and Seasonal.
Only HTTP 400/404 with `PGRST202` permits the legacy two-read path; it is not a deployment plan.
Other RPC failures and malformed results fail authentication with 500. Monitor auth errors and
latency without recording bearer tokens, hashes, keys or response bodies.

`authenticate_api_token_v2(p_token_hash text) returns jsonb` adds the account's usage in the current
UTC day and moves the daily quota from the Durable Object to `api_usage_daily`. Follow the same order:
Tracker migration `20261228060000_authenticate_api_token_v2.sql` first, then the approved Worker.
Verify that `X-RateLimit-Remaining` falls between two reads a few seconds apart, and that the
Durable Object requests of `api-gateway` drop to the Pages limiter's traffic. Roll back the Worker
first and keep the v1 RPC. The Durable Object counters do not include usage admitted through v2, so
on the day of a rollback an account can use up to one more daily quota.

## Conditional solo progress rollout

The production Worker enables `PROGRESS_READ_REVISION_ENABLED` after verifying TarkovTracker's
`read_api_progress` RPC and revision trigger. Before the gateway accounting cutover, verify
Tracker migration `20261220020000_gateway_accounting.sql` exposes `record_api_gateway_accounting`
to the service role in PostgREST. Deploy SQL, then the approved Worker. Roll back the Worker
first; keep the legacy accounting RPCs.
Before deploying preference-aware reads, verify the same migration exposes `read_api_progress_v2`
to the service role, and that production Pages answers authenticated release probes with
build-scoped `v2:<build SHA>:<encoded catalog identity>` releases (Tracker #1890). Older Pages
releases stay compatible with full evaluations, but probe reuse stays disabled.
Deploy SQL, then Pages, then the approved Worker. Roll back the Worker first; keep the v1 RPC.
Compare warm conditional reads and full reads by
mode and payload size, and monitor latency and errors. Set the flag back to `false` to restore
the previous read path.

## Team progress rollout

**Merge gate:** TarkovTracker migration `20261221210000` and the matching `api_gateway_surface`
pgTAP assertion must land first. Verify the service-role-only `read_api_team_progress(uuid, text)`
RPC in the target database before deploying the Worker. Confirm that membership, active season,
progress, edition and fallback name changes invalidate its revision. Check PvP, PvE and Seasonal
team and solo reads, including a conditional poll after a member leaves. Only a missing signature
(HTTP 400/404 with `PGRST202`) enables the legacy path during schema propagation; this is not a
substitute for the migration. `PROGRESS_READ_REVISION_ENABLED` controls personal reads only.

## Task identity rollout (#1302)

The production Worker configuration sets `TASK_ID_ALIASES_ENABLED` to `true`. A deployment
with this flag enabled requires Tracker's service-role-only `get_progress_task_id_aliases()` RPC,
its progress-table triggers, the immutable `v0.2.0` progress contracts, and the compatible Tracker
consumers. Check the live RPC and its permissions before enabling the flag in another environment.

Start with an empty ledger and smoke-test authenticated progress reads on the active Worker. In a
coordinated cutover, deploy the forward SQL manifest migration, publish the matching overlay and
catalog definitions, and refresh metadata caches. Worker isolates cache the manifest for ten
minutes, so wait that long after the migration. Verify the exact ledger in all three modes,
then check a retired-ID write and a fresh canonical read. Keep every activated alias permanently.
If recovery is needed, disable new writes and restore a compatible consumer. The rollout requires
no bulk rewrite. See [Tracker #1302](https://github.com/tarkovtracker-org/TarkovTracker/issues/1302)
for the coordinated release checklist.

## Tracker quest availability

Set `MAP_AVAILABILITY_SERVICE_TOKEN` on the API Worker to the same dedicated secret as
`NUXT_MAP_AVAILABILITY_SERVICE_TOKEN` on the Tracker server. Deploy the Tracker endpoint first.
Verify that ordinary `GET /progress` returns `meta.taskAvailability: "tracker"` before deploying
the Tarkov.dev consumer. If the credential is absent or the projection service is unavailable,
saved progress remains readable and `meta.taskAvailability` returns `unavailable`.
