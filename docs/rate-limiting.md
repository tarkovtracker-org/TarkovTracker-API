# Gateway rate limiting

How the `api-gateway` Worker limits token-authenticated clients. Client-facing quotas and headers:
[api.md](./api.md#rate-limits). App mutation limits, Pages/Nitro limits, account deletion and
Supabase Auth limits belong to TarkovTracker
([ownership map](https://github.com/tarkovtracker-org/TarkovTracker/blob/main/docs/rate-limiting.md)).

```mermaid
flowchart LR
  C[External client + API token] --> W[api-gateway Worker]
  W --> ABUSE[IP abuse gate<br/>Cloudflare Rate Limiting binding]
  ABUSE --> AUTH[Validate token and resolve tier<br/>authenticate_api_token_v2 RPC]
  AUTH --> DAILY[Daily quota<br/>from the usage in that result]
  DAILY --> HANDLER[Progress / team handlers]
  HANDLER --> DB[(Supabase)]
  W --> ACCOUNTING[record_api_gateway_accounting RPC]
  ACCOUNTING --> USAGE[api_usage_daily]
  ACCOUNTING --> ACTIVITY[api_request_activity]
  USAGE -. today's reads and writes .-> AUTH
```

## Controls

- **Abuse gate.** `API_ABUSE_LIMITER` (`[[ratelimits]]` in `wrangler.toml`, 300 requests per
  60 seconds) keyed `api:<CF-Connecting-IP>`, before token lookup. Per-location and eventually
  consistent; it shields `api_tokens` and Supabase from floods. `period` must equal
  `ABUSE_GATE_PERIOD_SEC` in `src/limits.ts`.
- **Tier.** The service-only `authenticate_api_token_v2` lookup returns the effective tier on
  every request. Neither the token nor this tier is cached, even for cached denials. Only the
  [missing-RPC fallback](./progress-api.md#flow) uses the separate 60-second tier cache.
- **Daily quota.** `authenticate_api_token_v2` returns the account's reads and writes in the current
  UTC day, summed over all its tokens from `api_usage_daily`. The gateway compares them with
  `TIER_LIMITS` in `src/limits.ts`, with no Durable Object call or extra request. An admitted
  request counts even when it fails downstream. There is no burst bucket, IP backstop or refund of
  admitted requests; reintroducing any of them is a regression.
  Accounting is written after the response, so the count trails requests that are in flight or whose
  accounting has not committed. An account at its limit can pass it by that many requests, which only
  the per-IP abuse gate bounds. The accounting is retained as soon as the token is valid, so a client
  that disconnects early is still counted. A request whose accounting fails is not counted, and one
  that straddles UTC midnight counts toward the new day.
- **Fallback quota.** Only while the v2 function is confirmed missing (`PGRST202`) does the gateway
  make at most one `ApiGatewayRateLimiter` Durable Object call per request, keyed
  `daily-read:<userId>` or `daily-write:<userId>`, UTC-day window, automatic expiry. These counters
  do not include usage admitted through v2. The disabled lease experiment below applies only here
  and may return only reserved units that were never spent.
  The gateway accepts UTC-midnight reset timestamps up to five seconds outside its local window
  to allow for transit time and clock differences. After tier resolution, an isolate can reuse a
  zero-remaining denial for the same user and operation until reset, only at an equal or lower
  limit (1,000-entry LRU). A higher resolved limit goes back to the DO. Cached 429s still record
  usage and activity and recompute Retry-After. They avoid DO requests and cold reads, not counter
  writes. An existing denial remains effective even if the DO subsequently becomes unavailable.
- **Usage accounting.** After dispatch, `record_api_gateway_accounting` combines lifetime usage,
  `record_api_usage` and activity in one transaction. A failure rolls back all three, not the
  quota admission. Only a confirmed missing signature permits legacy calls.
  The daily quota reads the counters this writes.
- **Account history.** `record_api_request_activity` writes the final HTTP status and quota
  decision off the response path.
- **Shared namespace.** TarkovTracker Pages binds the same DO class through
  `script_name = "api-gateway"` for its own ephemeral limiter keys. Its protocol is pinned by
  `src/__tests__/pages-limiter-contract.test.ts`.

## Daily read lease experiment (disabled)

`DAILY_READ_LEASE_MODE` defaults to `off`. Owner approval is required even for `shadow`.
Shadow sends ordinary one-unit calls and records bounded `daily_read_lease_shadow` fields:
`would_serve_from_lease`, `would_return_on_renewal`, `would_lose_on_eviction_estimate`,
`observed_gap_ms` (bucket), `lease_size` (zero for local hits). No account identifiers.
Compare simulated hits, returns, and stranded reservations across traffic periods before
separately approving `enforce`. Shadow adds logging and does not save DO writes.

Enforcement reserves reads durably in the existing DO. A first call, changed limit, gap of at
least 60 seconds or <=50 remaining requests one. Otherwise request the smallest of 10,
whole observed gaps in 60 seconds (100 ms floor), and a tenth of remaining, minimum one.
Renewals in the final five seconds before UTC midnight request one unit to tolerate clock skew.
Only cache grants for the current UTC day outside that reset margin.
`cost` is optional (1–10); explicit costs get a `granted` count, possibly partial. Legacy
callers keep their wire shape. Same-reset `returnUnused` and `returnResetAt` reconcile only
unspent units at renewal, never admitted requests. No retry after ambiguous failures.
Enforced reads bypass denial caching because another isolate can return unused capacity.
Concurrent renewals fall back to a single charge. Only trusted internal callers may send credits.

The 1,000-entry isolate LRU expires leases at 60 seconds or UTC reset. Eviction, isolate loss,
concurrent locations and ambiguous failures can strand reservations and cause premature 429s.
The eviction estimate cannot see isolate shutdown; there is no fixed per-user waste bound.
Return to `off` to stop new reservations; prior charges can persist until midnight.

## Fail behavior

| Control     | On failure                                                                                                                 |
| ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| Abuse gate  | Fails open; logs `abuse_gate_unavailable`.                                                                                 |
| Daily quota | Decided from the token lookup, which fails closed with 500. |
| Usage accounting | Preserves the API response, leaves the request out of the daily quota; logs `gateway_accounting_failed` or `gateway_accounting_unavailable`. |
| Fallback quota | Fails open (product entitlement, not a DB-integrity boundary); logs `daily_quota_unavailable`; no `X-RateLimit-*` headers. |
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
| Requests left out of the daily quota  | message contains `gateway_accounting_`                                    | message               |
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
| Pages limiter keys      | Windows up to 5 minutes schedule cleanup 5 minutes after reset and reuse alarms with at least 150s of grace. Longer windows use a 1s grace. |
| Daily API quota keys (fallback) | Reset at UTC midnight. Schedule cleanup 7 days later and reuse alarms with at least 3 days of grace. Newer active windows survive cleanup.                                                 |
| Legacy burst/IP DO keys | Untouched keys without alarms can remain stored. See [#16](https://github.com/tarkovtracker-org/TarkovTracker-API/issues/16). |
| `api_usage_daily`       | 180 days, nightly pg_cron job owned by TarkovTracker `supabase/`.                                                                                    |
| `api_request_activity` | 30 days, enforced by the hourly `api-request-activity-cleanup` job owned by TarkovTracker. |

Daily requests use the same alarm path as Pages. Accessing an existing daily key schedules cleanup
without resetting its current count. Untouched legacy keys without alarms do not expire from storage
just because the Worker has been updated.

## Account request activity

After a valid token reaches the daily quota check, the gateway records the quota decision and
final HTTP status in a separate best-effort write. The record uses the route template and first
normalized User-Agent product name, omitting request paths with parameters, addresses, raw headers
and content. This includes daily quota throttles and fail-open decisions and excludes pre-auth
abuse throttles. The settings UI reads the latest recorded decision per account and quota kind.
The client label is absent when no usable product name is available, including generic Mozilla
user agents and names that overlap the token credential.
