# Cost attribution and local replay

Start with [the CPU report](operations.md#open-the-local-operator-report) from API
[#83](https://github.com/tarkovtracker-org/TarkovTracker-API/pull/83). Its aggregate route
section can use just UTC-window, route and counter data. Leave both per-invocation arrays
null for routine cost or abuse triage. The local HTML report and replay make zero production
requests.

## Production sources and blind spots

Use the same completed UTC day, production versions and metric scope for each source. Record
the query window, product, coverage, observed sample size and any query weights with the
export. Compare rates only within comparable traffic and acquisition methods.

| Surface | Read-only query | Interpretation and gap |
| --- | --- | --- |
| Cloudflare Workers Billing | Account → Billing → Usage. Capture Workers Standard requests and CPU ms for the exact window if offered. Record the plan, included allocation and invoice period separately. | Account meters include other workloads. Billing Read was unavailable on the connector. Retain null for a missing daily total. |
| API Worker | Use GraphQL `workersInvocationsAdaptive` filtered to `api-gateway` for aggregate requests and runtime errors. Use Workers Observability calculations for route HTTP statuses, invocation CPU, and counts with CPU. | Both sources returned aggregates. Observability applied query sampling even with full-rate logging configured. Response statuses exclude invocations that fail before response and may miss assets or cache responses delivered outside the Worker. |
| Pages | Open production Pages → Functions → Metrics for requests, outcomes, CPU percentiles and duration. Use same-window total CPU only if the service is identifiable in the source and coverage is known. Compare with zone HTTP analytics for aggregate egress and cache status using the Pages host and fixed route groups. | Pages attribution and egress for the window remain unverified. Percentiles cannot recover a sum. Asset cache traffic and Functions invocations have different denominators. |
| Shared Durable Object | In Durable Objects → namespace Metrics select `ApiGatewayRateLimiter`. In GraphQL, use `durableObjectsInvocationsAdaptiveGroups` for requests, response bytes and wall time, `durableObjectsPeriodicGroups` for activity, and `durableObjectsStorageGroups` for storage. Inspect the schema and available dimensions for alarm invocations and row reads/writes for the same namespace and time window. Check DO billing for requests, GB-s, SQLite rows and stored GB-month. | Requests, response bytes and wall time were available for the shared namespace. The storage dataset returned no stored-bytes row for the checked day. SQLite rows, alarms and GB-s remain unverified. The namespace is shared with Pages, and a namespace total cannot assign traffic to its caller. Wall time and CPU are distinct from billed GB-s. |
| Supabase | In project Reports → API Gateway, use PostgREST aggregates by allowlisted RPC/REST endpoint, status and response bytes where available. Use organization Usage and the project's Network Traffic report for uncached and cached egress and service totals. In an authorized SQL console, aggregate `api_request_activity` for the window by endpoint, status and quota outcome, excluding any identifiers from the projection. | There was no authorized Supabase connector available here. Activity records cover authenticated requests with best-effort accounting, so they cannot count pre-auth failures, prove cache hits, or identify every upstream call. PostgREST requests indicate workload. Supabase compute and metered transfer are separate. |

See [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Query Builder REST](https://developers.cloudflare.com/workers/observability/query-builder/),
[Pages Functions metrics](https://developers.cloudflare.com/pages/functions/metrics/),
[DO metrics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/),
[Supabase reports](https://supabase.com/docs/guides/observability/reports),
[Supabase egress](https://supabase.com/docs/guides/platform/manage-your-usage/egress).
For a database operator who already has cross-account read access, this aggregates the last
complete UTC day using the existing Tracker activity schema. The ordinary account history
policy scopes results to a single user.

```sql
SELECT endpoint, status, outcome, count(*) AS requests
FROM private.api_request_activity
WHERE occurred_at >= date_trunc('day', now(), 'UTC') - interval '24 hours'
  AND occurred_at < date_trunc('day', now(), 'UTC')
GROUP BY endpoint, status, outcome
ORDER BY endpoint, status, outcome;
```

### Aggregate route query

1. In Workers Query Builder, use Calculations with the production script filter
   `$workers.scriptName = api-gateway` and `$workers.event.request.method = GET`.
   Select invocation records. Use two separate filters on `$workers.event.request.url`
   with the following anchored allowlist pattern for each route. Change `progress` to
   `team/+progress` for the team route. Never group by URL, query string or request identifiers.

   ```text
   ^https://api\.tarkovtracker\.org/+(?:(?:api/+v2|api|v2)/+)?progress/*(?:[?].*)?$
   ```

2. Calculate invocation count, count with `$workers.cpuTimeMs` present, and sum of
   `$workers.cpuTimeMs`. Keep recorded CPU zero in the sample. Count 304, 429, and
   500–599 using `$workers.event.response.status` with the same route and window filters.
   Query runtime failures separately. If using the REST endpoint, use
   `POST /accounts/{account_id}/workers/observability/telemetry/query` with
   `view: calculations`, `dry: true`, `ignoreSeries: true`, Unix ms bounds, and explicit filters.
3. Use observed counts and sums from the same coverage in `routeAggregates` in the
   [example input](../scripts/fixtures/cpu-attribution.example.json). Keep `requests`
   and `cpuSamples` distinct. Omit a route when its request count could not be measured.
   Use null for any unavailable auxiliary counter. Supply `edgeCacheHits` or
   `responseBytes` only from the same request scope, and retain the byte definition with
   the source query. Check header/cache metric coverage before entering zero. A 304 is a
   validator match. It can still incur authentication, quota, upstream reads and accounting.
4. Check the calculation's sample interval. If it applied weighting, retain the estimates
   separately with the interval. Do not enter weighted values as observed counts, mix
   weighted numerators with observed denominators, or assume full coverage from a configured
   head sampling rate. For observed totals, try disjoint shorter intervals and add them only
   after verifying unit weighting, consistent filters and coverage across the full day.
   A ratio of two compatible weighted values estimates route CPU per
   1,000 CPU-bearing invocations. Use the matching gateway total in the same query mode
   for rough prioritization. Whole-ms floor and ingestion gaps still apply.

On the checked production version, the #83 optional secret binding was absent and an
aggregate event-name query returned no events. The Worker had invocation logs enabled and
configured at full head sampling. The route queries returned adaptive results for both
progress GET routes. The larger aggregate CPU contributor in the observed window was
`/progress`; `/team/progress` had a slightly higher estimated CPU per CPU-bearing
invocation. This establishes a starting point for measurement. Attribution-event coverage
in production, actual-region overhead, Pages CPU and per-route upstream billing remain open.

### Abuse triage

Start with route/time buckets of aggregate 401, 429, 5xx and runtime failures. Query
the fixed `abuse_gate_429`, `abuse_gate_unavailable`, `daily_quota_429` and
`daily_quota_unavailable` event types as counts only. Separate status, runtime outcome and
quota outcome. The existing limiter is per location. NAT, VPNs, shared accounts and retries
can concentrate legitimate traffic. Neither a high CPU rate nor a 304 is evidence of abuse.

The optional #83 event samples quota-evaluated, authenticated GETs for the two routes at 10%.
Its denominator is eligible requests, including quota outcomes, with source sampling,
unmatched IDs and token-permission failures tracked separately. Before enabling it, use the
isolated preview in [Operations](operations.md#progress-cpu-attribution-preview-candidate)
to verify per-route and status coverage, event and invocation loss under load, logging units
and CPU overhead. The label is linkable to existing quota logs by invocation. Restrict
raw log access and use short retention for projections.

If aggregate triage is insufficient, seek separate owner review for an abuse-only incident
study. Scope IP and account labels separately with keyed, domain-separated HMACs; rotate
keys on a fixed short window and discard expired keys. Cap retained data to coarse time,
route, outcome and bounded label counts. Grant incident responders access only, expire data
with the incident, and never export raw identifiers or use this data for unrelated tracking or
automated enforcement. No new identity collection is needed for the aggregate workflow.

## Repeat the synthetic gateway workload

```sh
pnpm install --frozen-lockfile
node scripts/prepare-contracts.mjs
pnpm exec tsx scripts/cost-replay.ts /tmp/tarkov-api-cost-replay.json 3
```

Use a new output path for each run. Pairs run attribution off versus the existing #83 event
enabled with a synthetic key. The order alternates and each arm starts a fresh local Workerd
with disposable storage, the real gateway/router and SQLite Durable Object, and a closed
upstream fixture. It measures PvP, PvE and Seasonal standard progress GETs with four API
prefix forms, three sizes of synthetic progress, cold isolates and hot repeats, an injected
upstream failure with a client retry, an anonymous request, and concurrent saturation of
one synthetic account followed by cached denials. Quota admission is exercised inside Workerd.
The site and team data paths, write traffic, the IP rate-limiter binding and actual PostgreSQL
performance are outside this replay.

The JSON keeps each phase's status, requests, DO fetches and elapsed fetch time, upstream
calls and uncompressed response body bytes by method/endpoint, and response byte distribution.
Client elapsed timings include the local proxy and the wrapper's explicit background drain.
Linux process CPU sums the disposable Workerd children, including harness and DO work, with
OS clock tick precision. Compare paired runs and report spread. Null means this measurement
was unavailable. These are local workload measures. They cannot estimate billed duration,
physical SQLite rows, elapsed alarm cleanup, compressed transport, platform ingestion cost
or Supabase egress. For the current limiter, source and tests establish one storage put per
admitted quota fetch and a cold state read and alarm setup per fresh object. A future alarm
invocation and storage billing require a namespace measurement.
### Local result on the #98 baseline

Three pairs on WSL with Node 24.21 produced identical unit counts in all six arms.

| Workload | Measured result per arm |
| --- | --- |
| Cold full reads | 12 requests, 12 DO fetches, one alias RPC, six catalog fetches |
| Warm full vs conditional reads | 96 requests in each phase, each with 96 DO fetches, 320 Supabase RPCs, and 96 Pages availability probes. Full responses carried 321,344 body bytes and conditional responses carried zero. |
| Hot Seasonal account | The concurrent fill admitted 983 additional reads to reach 1,000. The first 429 used one DO fetch. The next 32 used zero DO fetches and still incurred token and accounting calls. |
| Injected upstream failure and client retry | One 500 followed by one 304, with a DO fetch and accounting call on each attempt. |
| #83 disabled vs enabled | 0 diagnostic events vs 118–130 of 1,222 eligible requests (9.7–10.6%), or 17,588–19,384 bytes of local console text. All sampled messages matched the fixed field allowlist. |

Whole-run Workerd process CPU was 3,598–4,489 ms per 1,000 requests with attribution off
and 3,369–3,802 ms with it on. The run-to-run spread and changing pair deltas leave logging
CPU overhead unresolved. An actual-region preview with a matched workload should measure
event ingestion units, per-invocation CPU and dropped events.

### Keep the other cost baselines separate

- API [#98](https://github.com/tarkovtracker-org/TarkovTracker-API/pull/98) covers the alias
  TTL. This replay counts cold and warm alias calls with the shipped TTL. It does not cover
  isolate lifetime or TTL expiry. Measure the production change as alias RPC calls per
  eligible gateway request on matched pre/post windows. The upper bound in #98 assumes the
  same isolates stay warm across the full ten-minute interval.
- API [#89](https://github.com/tarkovtracker-org/TarkovTracker-API/pull/89) was a disposable
  transactional quota lab. API [#96](https://github.com/tarkovtracker-org/TarkovTracker-API/pull/96)
  instead reads counts in token authentication and keeps asynchronous accounting. Tracker
  [#1980](https://github.com/tarkovtracker-org/TarkovTracker/pull/1980) adds that RPC. For #96
  the theoretical removal is one DO request per invocation that calls the limiter today
  and reaches the working v2 path. Cached denials and pre-auth rejections already bypass
  it. The missing-RPC fallback retains the DO call and adds a Supabase round trip. Any
  candidate comparison should measure v2 query time and bytes, accounting failures, concurrent
  overshoot and UTC rollover, along with namespace duration and rows. Treat the lab timings
  from #89 as a separate experiment.
- Tracker [#2007](https://github.com/tarkovtracker-org/TarkovTracker/pull/2007) has its own
  signed-in replay and focus/reconnect measurements. Its denominator is comparable browser
  sessions, including focus/rejoin patterns and rows/bytes per snapshot. Do not add those
  counts to API-worker request deltas or claim overlapping egress savings.

The next low-cost step is to compare normalized route CPU and downstream call counts across
representative UTC windows before proposing runtime changes. To project price impact, multiply
the per-unit delta by comparable traffic, then apply the account's included allocation, meter
rounding and overage price. Confirm regional latency/CPU and ingestion first in a separately
authorized preview. A production read-only follow-up can reconcile matched aggregate windows;
a daily bill is unnecessary for testing the unit deltas.
