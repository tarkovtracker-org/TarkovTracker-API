# Gateway rate limiting

How the `api-gateway` Worker limits token-authenticated clients. Client-facing quotas and headers:
[api.md](./api.md#rate-limits). App mutation limits, Pages/Nitro limits, account deletion and
Supabase Auth limits belong to TarkovTracker
([ownership map](https://github.com/tarkovtracker-org/TarkovTracker/blob/main/docs/rate-limiting.md)).

```mermaid
flowchart LR
  C[External client + API token] --> W[api-gateway Worker]
  W --> ABUSE[IP abuse gate<br/>Cloudflare Rate Limiting binding]
  ABUSE --> AUTH[Validate token hash]
  AUTH --> TIER[Resolve supporter tier]
  TIER --> DAILY[DO daily quota<br/>utc-day window]
  DAILY --> HANDLER[Progress / team handlers]
  HANDLER --> DB[(Supabase)]
  W --> USAGE[record_api_usage RPC<br/>api_usage_daily]
  W --> ACTIVITY[record_api_request_activity RPC<br/>api_request_activity]
```

## Controls

- **Abuse gate.** `API_ABUSE_LIMITER` (`[[ratelimits]]` in `wrangler.toml`, 300 requests per
  60 seconds) keyed `api:<CF-Connecting-IP>`, before token lookup. Per-location and eventually
  consistent; it shields `api_tokens` and Supabase from floods. `period` must equal
  `ABUSE_GATE_PERIOD_SEC` in `src/limits.ts`.
- **Daily quota.** At most one `ApiGatewayRateLimiter` Durable Object call per request (none when
  the abuse gate or token checks reject it first), keyed
  `daily-read:<userId>` or `daily-write:<userId>`, UTC-day window, automatic expiry. Limits are
  `TIER_LIMITS` in `src/limits.ts`. A unit is consumed when an authenticated request is admitted;
  downstream failures are not refunded. There is no burst bucket, IP backstop or refund
  reconciliation; reintroducing any of them is a regression.
  The gateway accepts UTC-midnight reset timestamps up to five seconds outside its local window
  to allow for transit time and clock differences.
- **Usage accounting.** `record_api_usage` writes `public.api_usage_daily` off the response path.
  It is observability, not a limiter.
- **Account history.** `record_api_request_activity` writes the final HTTP status and quota
  decision off the response path.
- **Shared namespace.** TarkovTracker Pages binds the same DO class through
  `script_name = "api-gateway"` for its own ephemeral limiter keys. Its protocol is pinned by
  `src/__tests__/pages-limiter-contract.test.ts`.

## Fail behavior

| Control     | On failure                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| Abuse gate  | Fails open; logs `abuse_gate_unavailable`.                                                                                 |
| Daily quota | Fails open (product entitlement, not a DB-integrity boundary); logs `daily_quota_unavailable`; no `X-RateLimit-*` headers. |
| Account history | Preserves the API response and logs an activity write failure. |

Neither failure is recorded as a throttle in `api_usage_daily`. Do not change a control's fail
mode without weighing its abuse impact.

## Observability

Persisted Workers Logs is the query destination for `api-gateway`. The Worker logs structured
`daily_quota_429` (identifies `user_id`, `token_id`) and
`abuse_gate_429` (identifies `ip_hash`, a truncated HMAC-SHA-256 of the client IP keyed by
`IP_HASH_SECRET`; never the raw IP). In Workers Logs Query Builder, use **Last 24 hours**,
filter to the `api-gateway` service, and use **Count**, sorted descending:

| Purpose                               | Filters                                                                   | Group by              |
| ------------------------------------- | ------------------------------------------------------------------------- | --------------------- |
| Daily quota denials by user           | `event` equals `daily_quota_429`                                          | `user_id`             |
| Daily quota denials by user and token | `event` equals `daily_quota_429`                                          | `user_id`, `token_id` |
| Abuse-gate denials by hashed IP       | `event` equals `abuse_gate_429`; `ip_hash` matches Regex `^[0-9a-f]{16}$` | `ip_hash`             |
| Daily quota service failures          | `event` equals `daily_quota_unavailable`                                  | `reason`              |
| Abuse-gate service failures           | `event` equals `abuse_gate_unavailable`                                   | `reason`              |

Use an unfiltered event count for the same Worker and time window to confirm logs are available.
Record the query window, sampling, and any empty results. TarkovTracker's admin
`GET /api/admin/api-usage` reports top consumers from `api_usage_daily`.
Do not generate load by deliberately triggering denials.

The zone's shared API and diagnostics rate rule blocks at the edge. Verify its enabled state and
scope in the `http_ratelimit` ruleset. To verify enforcement, use Cloudflare Security Events and
filter to the current rule ID and the Block action. Use observed traffic for this check because
edge blocks can occur before the Worker starts. A matching event provides evidence of enforcement.

Check the [Workers Logs limits](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits)
and the account's retention before relying on longer query windows. Record the gateway alert owner,
thresholds, delivery channel, and a verified notification, or explicitly record a decision to defer
alerting in [#17](https://github.com/tarkovtracker-org/TarkovTracker-API/issues/17).

## Retention

| Store                   | Retention                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pages limiter keys      | Self-clean with alarms at `resetAt + 1s`.                                                                                                            |
| Daily API quota keys    | Reset at UTC midnight. An alarm one second later removes expired state and preserves a newer window.                                                 |
| Legacy burst/IP DO keys | Orphaned by the daily-quota refactor (no cleanup alarms); staged cleanup is [#16](https://github.com/tarkovtracker-org/TarkovTracker-API/issues/16). |
| `api_usage_daily`       | 180 days, nightly pg_cron job owned by TarkovTracker `supabase/`.                                                                                    |
| `api_request_activity` | 30 days, enforced by the hourly `api-request-activity-cleanup` job owned by TarkovTracker. |

Daily requests use the same alarm path as Pages. Accessing an existing daily key schedules cleanup
without resetting its current count. Untouched legacy keys without alarms do not expire from storage
just because the Worker has been updated.

## Expired-state maintenance (#16)

The binding-only `LimiterMaintenance.runBatch` service and
`ApiGatewayRateLimiter.maintainExpiredState` RPC support bounded dry-run and explicitly requested
cleanup. Neither is a public HTTP route. Deployment and production cleanup require separate
authorization; adding the tooling does not establish that any production state was reclaimed.
See [the operator procedure](./operations.md#expired-limiter-state-maintenance-16).

The service processes distinct objects in groups of up to four. Both RPC boundaries check the
executing Worker version before storage access. If a rollout leaves a partial receipt, the operator
verifies the replacement version and dry-runs the same page before resuming.

Object IDs are opaque: this process inventories **recognized expired state**, not exact legacy
burst/IP objects. It can reclaim expired daily or Pages state too, which the normal limiter already
treats as absent. Active quotas remain intact. Unknown, malformed, mixed-schema, extra KV or
unrecognized SQL schema objects are retained for separate investigation, without returning their
state or user/IP data. Only the single `state` KV entry and Cloudflare's `_cf_KV`/`_cf_METADATA`
catalog entries are accepted for complete storage deletion. The SQL check reads catalog names,
never internal KV or metadata contents.
`empty` means no KV entries and no unrecognized SQL schema; platform metadata or an alarm can
still exist. A SQL-only application schema is reported as `extra-storage` and retained.

Recognized fixed windows require a nonnegative safe-integer count, finite nonnegative `resetAt`,
positive finite `windowSec`, finite `windowSec * 1000` and only supported optional
`anchor`/`ephemeral` fields. Equality at expiry is
eligible. Historical sliding state from Tracker
[`0855aa5`](https://github.com/tarkovtracker-org/TarkovTracker/blob/0855aa5fea170bb3f5fd417adfc254904309d15c/workers/api-gateway/src/index.ts)
also requires `mode: 'sliding'`, ordered finite timestamps, matching count/oldest reset and no anchor.
Every timestamp must have expired by its full window; an elapsed oldest `resetAt` alone is unsafe.
Current and historical shapes outside this strict whitelist remain untouched.

Each applying call reads and classifies current storage again while serialized with normal requests
and alarms. It invalidates the loaded cache, cancels the alarm and deletes storage only after those
checks. A stale dry-run never authorizes deletion of newly active state. Dry-run invokes/accesses
the object and may initialize its runtime, but does not explicitly write storage, consume quota,
change its cache or schedule/cancel alarms. Platform billing, invocation logs and already scheduled
alarms can still occur independently of maintenance.

## Account request activity

After a valid token reaches the daily quota check, the gateway records the quota decision and
final HTTP status in a separate best-effort write. The record uses the route template and first
normalized User-Agent product name, omitting request paths with parameters, addresses, raw headers
and content. This includes daily quota throttles and fail-open decisions and excludes pre-auth
abuse throttles. The settings UI reads the latest recorded decision per account and quota kind.
The client label is absent when no usable product name is available, including generic Mozilla
user agents and names that overlap the token credential.
