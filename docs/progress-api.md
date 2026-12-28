# Progress API

Summary, flow, files and invariants for the public progress API. Client-facing behavior:
[api.md](./api.md).

Daily read leasing is disabled by default and applies only to the fallback quota. Shadow mode makes real single-unit decisions.
If separately enabled, local reads spend previously persisted reservations; remaining headers
include the local unspent balance but cannot account for concurrent activity elsewhere. Lost
reservations can exhaust quotas earlier. Writes never lease. See [rate limiting](rate-limiting.md).

## Progress API data flow

**Summary.** External clients (TarkovMonitor, RatScanner, tarkov.dev) read and write user progress
through the `api-gateway` Worker on `api.tarkovtracker.org`. A progress read touches several
layers; this section is the canonical map of those layers so a failure can be located quickly
instead of guessed at. Rate-limit ownership details live in
[`rate-limiting.md`](./rate-limiting.md); client-facing quota docs live in
[`api.md`](./api.md#rate-limits).

### Diagram

```mermaid
sequenceDiagram
  participant C as Client (Bearer token)
  participant W as api-gateway Worker
  participant AG as IP abuse gate (CF RateLimit binding)
  participant SB as Supabase
  participant TD as json.tarkov.dev (1h memory cache)
  participant T as TarkovTracker availability

  C->>W: GET /progress (User-Agent + Authorization)
  W->>AG: limit({ key: "api:{ip}" })
  alt abuse gate denies
    W-->>C: 429 + Retry-After (pre-auth, no X-RateLimit-*)
  end
  W->>SB: authenticate_api_token_v2 (SHA-256 hash)
  SB-->>W: Token fields, effective tier and today's usage, or null
  W->>W: Check mode, active flag, expiry and permission
  alt today's reads reached the tier limit
    W-->>C: 429 + Retry-After + X-RateLimit-*
  end
  W->>SB: user_game_mode_progress select (token mode + active season)
  W->>SB: user_progress select (account game edition)
  W->>TD: tasks + hideout metadata (cached)
  opt Availability credential configured
    W->>T: Evaluate saved progress and edition in the token’s mode
    T-->>W: Available quest IDs or service failure
  end
  W->>W: Transform progress, project available IDs or omit active flags, then hash payload
  alt If-None-Match matches payload ETag
    W-->>C: 304 Not Modified (empty body)
  else no acceptable Accept-Encoding
    W-->>C: 406 no_acceptable_encoding
  else
    W-->>C: 200 JSON (weak ETag, private max-age=15, gzip if accepted)
  end
```

### Flow

1. **Routing + User-Agent gate.** `src/router.ts` normalizes the path,
   enforces the api host boundary (non-api host requests outside `/health` return 404, while
   loopback hosts such as `localhost` and `127.0.0.1` are admitted for local development), and
   rejects protected endpoint requests without a 5–200 character `User-Agent`; infrastructure routes
   are exempt. `wrangler.toml` binds only `api.tarkovtracker.org/*`; retired apex/www addresses
   are answered by TarkovTracker Pages with a static 410 and never reach this Worker.
2. **Pre-auth abuse gate.** A Cloudflare Workers Rate Limiting binding (`API_ABUSE_LIMITER`) keys
   on `CF-Connecting-IP` and shields the `api_tokens` lookup from token-rotation floods. It is
   infrastructure protection, not a customer quota, and fails open on binding errors.
3. **Token auth.** After checking the prefix, `src/auth.ts` hashes the bearer token and
   `src/services/api-token-v2.ts` posts only the SHA-256 hex digest as `p_token_hash` to the
   service-only `authenticate_api_token_v2` RPC. No token lookup is cached. A scalar JSON `null`
   means no match (401); a match contains the ten selected token fields (no hash), the
   effective tier and the account's usage in the current UTC day. The Worker checks mode, active flag, expiry and permission (`GP`/`TP`/`WP`)
   before accounting. The tier is separate from the token and never added to `/token`.
   Only HTTP 400 or 404 with `PGRST202` in a bounded JSON error body permits the v1
   `authenticate_api_token` RPC, and only the same answer from v1 permits the old `api_tokens` lookup. Other failures, including invalid results, return 500 without retry.
   Validation marks the token for lifetime accounting after dispatch, even when later throttled
   or rejected by input validation. Invalid, inactive,
   expired, mode-mismatched, or permission-denied tokens do not count. Calls without a Worker
   execution context await accounting rather than leaving an unowned promise.
   Accounting is best effort: a request terminated before dispatch completes can lose the
   increment, and `waitUntil` does not provide durable or exactly-once delivery.
4. **Tier + daily quota.** Quota and usage accounting use the RPC tier directly, including
   `free`. Only after a successful legacy token check does `resolveTier` read
   `public.supporter_entitlements` (falling back to `public.supporters` only when that view is
   missing; cached up to 60s). The usage returned with the token decides the daily quota without
   another call. It counts admitted requests — downstream Supabase failures do not trigger refunds.
   Without v2, at most one `ApiGatewayRateLimiter` Durable Object call decides it instead and fails
   open when unavailable. See [rate limiting](rate-limiting.md#controls).
5. **Data fetch.** `src/handlers/progress.ts` selects the token mode's
   `progress_data` from `user_game_mode_progress` using the mode's season number, selects only
   account-wide `game_edition` from `user_progress`, resolves a display-name fallback from Supabase
   Auth (24h cache). This optional lookup uses the existing three-second Supabase request
   deadline, including body parsing; a timeout preserves the user-ID display fallback and is
   not cached. It loads matching tasks/hideout metadata from `json.tarkov.dev` via
   `src/services/tarkov.ts` (1h memory cache). New isolates first try a versioned, per-colo
   Cache API snapshot of the normalized public tasks/hideout data. A snapshot retains its
   original absolute expiry; restoring it never extends the one-hour freshness window.
   Missing, malformed, expired or unavailable cache entries fall back to the required upstream
   fetch. Only successfully normalized public metadata is stored; tokens, player progress,
   permissions, quotas and response bodies never enter this cache. Task snapshots rebuild
   their immutable prepared graph when restored. Bump the cache version in
   `src/services/catalog-cache.ts` when changing the normalized format or its interpretation.
   Concurrent misses share one fetch/normalization per resource and upstream mode within an isolate.
   The originating request retains that operation with `waitUntil`; streams are consumed there and
   only parsed public catalog data is shared. Every settled operation leaves the in-flight map;
   failures remain uncached and retryable, with the existing 30-second fetch timeout.
   Missing, empty, or structurally malformed required catalogs return 503 with the ordinary error
   envelope and any available quota headers. Progress and team reads do not return partial derived
   state or ETags on this path. Single and batch task writes validate IDs against the mode catalog
   and enabled identity manifest, then persist explicit states without evaluating dependency rules.
   Objective patches also validate IDs; level patches do not load catalogs. Expired catalogs are
   not used as a last-good fallback.
6. **Transform.** `src/utils/transform.ts` converts the JSONB objects into the
   public array format, applies invalidation (`@tarkovtracker/progress-contracts/progressInvalidation`, the same
   algorithm the app uses) and game-edition hideout auto-completes. Progress reads omit malformed
   containers and entries in task, objective, hideout module and hideout part maps. `tradersProgress`
   includes a row for each usable saved trader entry and defaults unusable values in those rows to
   level 1 or reputation 0. Traders without a saved entry are omitted.
   Browser and Worker catalogs compile completion-triggered failure edges through
   `@tarkovtracker/progress-contracts/taskFailureEdges`. The existing internal `alternatives` projection remains
   compatible with repair/action consumers; it is derived from `failConditions`, not upstream
   `alternatives`. Missing references do not create edges, and a reverse edge is inferred only
   for the existing active-only requirement pattern backed by an explicit completion failure.
   Gateway task catalogs are frozen and registered with a prepared dependency graph once per catalog
   snapshot. Expiry replaces the catalog and graph together. Each player still gets fresh invalidation
   state. The app's mutable entry point rebuilds its graph so in-place metadata edits remain visible.
7. **Conditional response.** `prepareReadRepresentation` in `src/responses.ts`
   serializes once and derives a weak `ETag` from the payload. Revalidated reads can skip both
   steps. `conditionalReadResponse` answers `304` on a matching
   `If-None-Match`, and sets `Cache-Control: private, max-age=15` plus
   `Vary: Accept-Encoding, Authorization, Origin`. Bodies ≥1 KiB are gzipped when the client
   accepts gzip; an explicit `gzip;q=0` is honored as a rejection, `identity;q=0` bypasses the
   size threshold, and a client that refuses every available coding gets `406`.
8. **Usage accounting.** One `waitUntil`, registered once the token is valid, retains the request
   and then `record_api_gateway_accounting`, so a client disconnect cannot skip the count.
   Lifetime usage, daily counters and final-status activity commit or roll back together. If no
   quota decision was reached, only lifetime usage is sent. The daily quota
   reads these counters on the next request.
   Only HTTP 400/404 with bounded PostgREST code `PGRST202` permits legacy accounting calls.
   Each request has a three-second deadline. Never replay ambiguous writes. Legacy `record_api_usage`
   retains its six-argument fallback; a missing legacy `increment_token_usage` (404/PGRST202)
   permits only a timestamp PATCH, not recovery of the increment. Check `gateway_accounting_failed`,
   `gateway_accounting_unavailable` and legacy `token_usage_outcome` for failures.

### Files

- `src/index.ts` — Worker entrypoint; delegates to the modules below
- `src/router.ts` — path normalization, User-Agent gate, API host boundary enforcement, route dispatch
- `src/authentication.ts` — abuse gate, token auth, daily-quota enforcement
- `src/rateLimiter.ts` — `ApiGatewayRateLimiter` Durable Object + quota client
- `src/responses.ts` — CORS, envelopes, conditional response, ETag/compression
- `src/auth.ts` — token validation
- `src/handlers/progress.ts`, `src/handlers/team.ts` —
  progress reads/writes
- `src/services/supporter.ts`, `src/services/usage.ts`,
  `src/services/tarkov.ts`
- `src/utils/transform.ts`
- `@tarkovtracker/progress-contracts/progressInvalidation` — runtime-independent task/objective invalidation
  (faction, failed-only and failed prerequisites, `failed`-tolerant requirements), shared by the
  app progress store, public profile/streamer views, and the Worker transform
- `@tarkovtracker/progress-contracts/requirementStatus` — runtime-independent task-requirement status predicates,
  shared by invalidation, app task actions, failed-state repair, and the Worker
- `@tarkovtracker/progress-contracts/taskTransitions` — runtime-independent requested task-state writes
  used by Worker task writes
- `@tarkovtracker/progress-contracts/userMetadata` — runtime-independent provider metadata parsing, shared with app
  user hydration through `@tarkovtracker/progress-contracts/userMetadata` in Nuxt and the Worker
- `src/utils/user-display-name.ts` — cached Auth metadata lookup shared by
  personal and legacy team API progress
- `src/services/read-api-team-progress.ts` — validated team snapshot and missing-RPC detection
- [rate-limiting.md](./rate-limiting.md), [api.md](./api.md) — ownership map and client-facing docs

### Player identity

These excerpts show only identity fields. In both requests, player B owns the token.

`GET /progress` returns the caller's ID in both fields for compatibility with clients
such as RatScanner.

```json
{
  "data": { "userId": "player-b" },
  "meta": { "self": "player-b" }
}
```

In `GET /team/progress`, the first row belongs to teammate A. The second belongs to
caller B because its `userId` matches `meta.self`.

```json
{
  "data": [{ "userId": "player-a" }, { "userId": "player-b" }],
  "meta": { "self": "player-b" }
}
```

Keep both personal fields in the current version. Before removing personal `meta.self`
in a future version, audit RatScanner, TarkovMonitor, Tarkov.dev and other consumers,
migrate personal parsers to `data.userId`, and test both versions. Team responses must
retain `meta.self` and each player's `userId`.

### Quest availability

`GET /progress` sends the token's current mode snapshot to Tracker's private availability
service when its credential is configured. Tracker uses the same catalog and rules as the
Available view. Personal reads emit `active: true` for eligible quests only. If the lookup fails
or the credential is absent, saved progress remains available with `taskAvailability: "unavailable"`
and no `active` flags.

The Worker asks Tracker on every personal request, including conditional reads. With revision
reads enabled, `read_api_progress_v2` checks revision, edition and trader-level preference.
The Worker rechecks fallback display name, aliases and public catalogs. A matching account,
mode and season can send just `{ mode, knownRelease }` for a previously verified
`X-Availability-Release`. A reusable release is `v2:<full lowercase build SHA>:<encoded catalog identity>`,
so evaluator changes invalidate cached projections even when catalog data is unchanged.
Only `unchanged: true` with that exact release permits direct reuse; legacy releases require full evaluation.
Missing, mismatched or failed probes require full evaluation, including explicit `false` preferences.
A failed probe followed by evaluation can cost two Pages requests and two timeout windows.
Without a verified release, only an identical ordered set of evaluated IDs permits reuse.
A missing v2 signature (400/404 `PGRST202`) uses v1 without preference-bearing validators;
Pages resolves the preference and full evaluations continue on every legacy read.
A changed projection rebuilds the response. An outage clears the entry and returns saved
progress without active flags. The isolate holds at most 32 such entries, each limited to
384 KiB of RPC text, availability request text, release, active IDs and identity/gzip payload bytes (4 MiB total).
Changed gates or outages reparse the original snapshot. No credentials or request headers
are retained.

### Invariants

- Single and batch task writes update only requested IDs through the atomic merge RPC; dependent
  completion, failure and acceptance records are preserved. Eligibility is derived from requirements,
  never persisted as implicit successor writes. Catalog availability is required for ID validation.
- On writes, `active` explicitly records acceptance. Terminal and `uncompleted` writes clear it.
  Team reads omit it for unfinished legacy rows with no evidence and return false for terminal
  and invalid rows. Personal reads use Tracker availability.
- App user hydration, personal API progress, and team API progress share provider metadata fallback
  ordering. Personal and legacy team reads share the per-user display-name cache. The team RPC
  returns fallback names directly, bypassing that cache and Auth lookups even for null names.
  The app and API share one invalidation algorithm:
  a requirement whose `status` includes `failed`
  never invalidates its task when the prerequisite is failed. Shared utilities must not import
  Nuxt or Worker runtime modules; invalidation logic must not be re-implemented per runtime.
- Gateway task catalogs are frozen with one prepared dependency graph per snapshot. Catalog expiry
  replaces the catalog and graph together.
- Each player receives fresh invalidation state; mutable player state is never shared between
  requests through the catalog or prepared graph.
- Completed and failed tasks (including legacy records with both flags set) and their objectives
  are never marked invalid. This terminal-state guard applies to faction, prerequisite, and legacy
  alternative entry points. Completed tasks stop propagation; failed tasks still invalidate strict
  dependents, but not dependents whose requirements accept failure. Faction mismatch alone does
  not cascade.
- A request makes no Durable Object call, or at most one (the fallback quota) while
  `authenticate_api_token_v2` is missing. There is no burst bucket, no
  IP backstop bucket, and no refund reconciliation; reintroducing any of those is a regression.
- The fallback quota fails open on DO unavailability (logs `daily_quota_unavailable`); the pre-auth
  abuse gate fails open on binding errors (logs `abuse_gate_unavailable`). Neither is recorded as a
  throttle in `api_usage_daily`.
- The daily quota counts admitted requests, not successful responses. A Supabase 500 after
  admission consumes one slot — no refund system exists or is needed.
- Invalid task/objective states return 400 with rate-limit headers after authentication and quota
  checks. Error messages preserve scalar values but label arrays and objects without invoking
  client-controlled string coercion, which could otherwise turn malformed input into a 500.
- Task/objective JSON write bodies are streamed with a 256 KiB actual-byte ceiling before JSON
  decoding. Oversized bodies return 413 with CORS headers. Quota headers are included when the
  quota service is available. The ceiling is independent of `Content-Length`. Batch arrays/maps
  allow at most 1000 entries; array duplicates count before
  transitions. IDs are nonblank and at most 64 characters, including padding before URL trimming.
  All requested task/objective IDs must belong to the token mode's current catalog or enabled
  permanent identity manifest before progress
  reads, transitions or persistence;
  stored unknown IDs never become an allowlist. A mixed known/unknown batch fails as a whole.
  Objective writes now also fail with 503 when that catalog is unavailable. These HTTP guards
  live in the Worker; shared pure transition rules and database migrations stay unchanged.
- Personal progress reads select one exact `(user_id, game_mode, season_number)` row and account
  metadata; team reads select that same mode and season for each member. Neither reads another
  mode's progress or uses `select=*`.
- Read responses derive the `ETag` from the serialized payload. Without the availability service
  or revision reads, the solo route keeps up to 32
  representations per isolate, each with at most 128 KiB of raw progress text and response bytes
  combined. Entries are scoped by database, user, mode, and season. Every request still goes through
  authentication, quota enforcement, and the normal source reads. Any change to the progress row,
  edition, display name, or catalog/alias snapshot regenerates the representation.
- With `PROGRESS_READ_REVISION_ENABLED=true` and no availability service credential, the solo route
  keeps up to 512 prior validators
  per isolate. After authentication and quota enforcement, a known ETag can use the
  `read_api_progress_v2` RPC to compare revision, edition and preference without returning the progress
  JSON. The Worker also checks the display name and catalog/alias snapshots. Cold, evicted or
  invalidated validators use the full data from the same RPC and regenerate the payload ETag.
- Every `GET /team/progress` calls `read_api_team_progress` with the authenticated user ID and
  token mode. SQL resolves the active season and returns a single snapshot with a 32-hex revision
  and unique members in ascending UUID order, including the caller (alone when not on a team).
  Only HTTP 400/404 with `PGRST202` falls back to legacy membership, season and member reads.
  Invalid snapshots and other failures never use a previous result or retry through legacy reads.
- Team reads keep at most 512 validators per isolate for five minutes, keyed by database, caller
  and mode. They retain only the revision, payload ETag and task, hideout and alias snapshot
  identities, never member data or response bytes. After validation, a matching `If-None-Match`,
  fresh SQL revision and unchanged input identities allow a bodyless 304 without transformation
  or hashing. Otherwise the Worker rebuilds and compares the payload ETag as usual; the SQL
  revision is never a public validator. Both paths enforce quota and return available quota headers.
- Read responses are `private` (token-scoped) — no shared/edge caching of authenticated progress.
- The ETag digest and the gzip decision both derive from the same serialized UTF-8 payload bytes,
  so the validator and the payload can never disagree. The wire body is those bytes uncompressed,
  or a `CompressionStream('gzip')` over them when gzip is negotiated — the ETag always represents
  the uncompressed entity, keyed by `Vary: Accept-Encoding`.
- Resident private progress reads lazily retain completed gzip bytes only if they fit the existing
  budgets (128 KiB per ordinary entry; 384 KiB per map entry and 4 MiB across map entries).
  The first gzip response for a resident read buffers compression before sending; nonresident and
  team reads still stream. No pending compression or response headers are shared. The map request's
  UTF-8 size is reused; only a trimmed byte-for-byte match to canonical, previously validated
  active-ID JSON skips parsing on full evaluations. Even on a match, replace the stored release
  with the evaluation's verified header or clear it if absent. This preserves resident gzip bytes
  without allowing stale release probes. Every map request still contacts Tracker. Task and objective
  validation indexes belong to frozen catalogs; team and hideout indexes are request-local.
- gzip is applied when the client accepts it and the payload clears the 1 KiB size threshold, or
  when the client accepts gzip but explicitly refused identity (`identity;q=0`), in which case
  uncompressed is not an acceptable response and the threshold is bypassed. If no acceptable
  encoding exists the gateway returns `406 no_acceptable_encoding`.

## Permanent task identities

With `TASK_ID_ALIASES_ENABLED=true`, the Worker reads the database's trusted, mode-scoped
`get_progress_task_id_aliases()` manifest. Verified placeholders remain accepted permanently;
responses and writes use their canonical task/objective IDs. A target in this manifest is valid
even before it appears in the raw upstream catalog. All other IDs still require catalog membership.
The last explicit state wins if a batch contains both identities for the same task.

Reads (including teams) reconcile without modifying stored progress. The newest recorded edit wins
an alias collision, including unchecks and reduced counts; canonical IDs win equal or absent clocks.
Objective patches preserve omitted fields. Reconciliation retains unknown records and never invents
timestamps or carries progress across reset epochs. Histories retain their original event IDs.
Database reconciliation under the progress-row lock also protects against older browser clients.

The production Worker configuration enables this flag. The Worker leaves aliases disabled when
the flag is unset. Any environment that enables it needs the matching Tracker schema and consumers. Verify authenticated reads with the ledger empty before
publishing its first mappings and corresponding catalog definitions. Manifest reads are bounded
to 256 KiB, cached for one minute per database origin, and fail closed after expiry if unavailable
or invalid. Publishing mappings does not require a bulk backfill.
