# Public API reference

Client-facing behavior of the `api-gateway` Worker. The machine-readable contract is the
OpenAPI document served at <https://api.tarkovtracker.org/openapi.json> (source: `src/openapi.ts`);
this page covers behavior the schema cannot express. Data flow and invariants live in
[progress-api.md](./progress-api.md); quota internals in [rate-limiting.md](./rate-limiting.md).

## Host

The API is served only on `https://api.tarkovtracker.org`, with clean paths (`/progress`); the
prefixes `/api/v2`, `/api` and `/v2` are accepted as aliases on that host (`API_HOST_PREFIXES` in
`src/router.ts`). `wrangler.toml` binds only `api.tarkovtracker.org/*`. On any other host the
Worker answers only `/health`; everything else returns 404. Loopback hosts are treated as the API
host for local development.

The legacy apex/www addresses (`tarkovtracker.org/api/v2`, `/api/token`, `/api/progress`,
`/api/team/progress` and their descendants) are retired. TarkovTracker Pages answers them with a
static `410 legacy_api_retired` JSON body pointing at this host; www first 308-redirects to the
apex. That response and its record are owned by the frontend repository
([retirement record](https://github.com/tarkovtracker-org/TarkovTracker/blob/main/docs/api-ownership.md#legacy-address-retirement)).

```diff
-POST https://tarkovtracker.org/api/v2/progress/task/{taskId}
+POST https://api.tarkovtracker.org/progress/task/{taskId}
```

## Endpoints

| Method | Path                                     | Permission |
| ------ | ---------------------------------------- | ---------- |
| GET    | `/health`, `/openapi.json`, `/docs`      | none       |
| GET    | `/token`                                 | `GP`       |
| GET    | `/progress`                              | `GP`       |
| GET    | `/team/progress`                         | `TP`       |
| POST   | `/progress/level/{level}`                | `WP`       |
| POST   | `/progress/task/{taskId}`                | `WP`       |
| POST   | `/progress/task/objective/{objectiveId}` | `WP`       |
| POST   | `/progress/tasks`                        | `WP`       |

Between seasons, Seasonal progress writes return `409 Conflict` with
`Seasonal tracking is paused`. Existing Seasonal tokens can still read and check token status.

Protected endpoints require a 5–200 character `User-Agent` (checked first, `400` otherwise) and
`Authorization: Bearer <token>`. `/health`, `/`, `/docs`, `/openapi.json`, `robots.txt` and
`OPTIONS` preflights are answered before either check. `/health` reports a fixed version, so it
does not identify a deployed build.

## Player identity

Use `userId` to identify the player whose progress you are reading. On `GET /progress`,
`data.userId` and `meta.self` both identify the authenticated caller. On `GET /team/progress`,
each `data[].userId` identifies that row's owner. Match it against `meta.self` to find the
caller's row regardless of ordering. See [response examples](progress-api.md#player-identity).

`displayName` is the name the player chose for that mode: up to 15 letters, digits, `-` or `_`.
Without a valid one it is generated from the mode and the first six characters of `userId`:
`PVP-PMC-1a2b3c`, `PVE-PMC-1a2b3c` or `SZN-PMC-1a2b3c`. It never comes from the player's login
account.

## Tokens

Tokens are created and revoked in TarkovTracker (Settings → API Tokens) through its `token-create`
Edge Function; this Worker only validates them. Facts clients rely on:

- Prefix `PVP_`, `PVE_` or `SZN_` declares the token's mode. The stored `game_mode` selects the
  exact `(user_id, game_mode, season_number)` progress row every read and write touches, never
  the mode the owner is viewing on the site. PvP/PvE use season `0`; Seasonal uses the active season.
- A token whose prefix disagrees with its stored mode returns `401 Token game mode mismatch`.
  Legacy `tt_` tokens return `401 Invalid token format`.
- Permissions are a non-empty subset of `GP` (read own progress), `TP` (read team progress) and
  `WP` (write progress).
- At most 3 active tokens per account (database trigger); creation is limited to 3 per hour.
  Renaming changes only the token's `note`.

API token activity uses the reported User-Agent product as the client label. Browser requests from
the exact origin `https://tarkov.dev` appear as `tarkov.dev`. The label is for activity reporting
only.

## Task acceptance and writes

Single and batch task updates accept `active`, `completed`, `failed` and `uncompleted`.
`active` means explicitly accepted, with `complete: false` and `failed: false`. Completed and failed
writes clear acceptance, as does `uncompleted`. Only requested task IDs are persisted; dependency
changes never reset or accept successors. Task writes validate IDs against the mode catalog and
enabled identity manifest before persisting the requested state; they do not evaluate dependencies.

Team progress reports recorded acceptance on saved task rows. Terminal and invalid rows return
`active: false`. Unfinished legacy rows with unknown acceptance omit `active`. Idempotent writes
refresh the requested record timestamp without creating a new `lastApiUpdate` notification.

### Quest availability in personal progress

`GET /progress` includes `active: true` only on quests TarkovTracker shows in Available,
including quests without saved progress. Unavailable quests omit `active`. Consumers can
use the returned flags directly when `meta.taskAvailability` is `tracker`. Use `GET /token`
to check token validity, permissions, and game mode before synchronizing progress.
Personal progress no longer returns `meta.gameMode` or `meta.supportsTaskAcceptance`.

If Tracker cannot evaluate availability, the response still returns saved progress with
`meta.taskAvailability: "unavailable"` and omits all `active` flags. This condition is distinct
from an evaluated account with zero Available quests. The projection never writes progress.

## Rate limits

Daily quotas are per account (not per token), reset at 00:00 UTC, and count authenticated
requests admitted for processing:

| Tier      | Reads/day | Writes/day |
| --------- | --------: | ---------: |
| Free      |     1,000 |        100 |
| Supporter |     2,000 |        250 |
| Scav      |     2,000 |        250 |
| Timmy     |     3,000 |        400 |
| Chad      |     5,000 |        600 |

The gateway checks the account's supporter entitlement with each token lookup. Active
subscriptions and past-due subscriptions within their recorded grace period keep paid limits;
expired ones return to Free. Only the legacy compatibility path caches the tier for up to
60 seconds. Token validation is never cached.

A pre-authentication, IP-keyed abuse gate shields token validation from floods. It is
infrastructure protection, not a customer quota, and is not advertised as a per-IP entitlement.

Authentication and the quota check run before input validation, so a malformed request from an
unauthenticated or over-quota client returns `401`/`429`, not `400`. Responses with a quota
decision carry `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (Unix
seconds), including validation `400`s and downstream `500`s after quota admission. A denial returns `429` with `Retry-After`
(free-tier bodies include an upgrade link). Abuse-gate `429`s carry only `Retry-After`. When the
quota service is unavailable the request is served without `X-RateLimit-*` headers (fail open).

## Progress write validation

The level path segment must decode to ASCII decimal digits representing a value from 1 through 79.
Authentication, permissions and quota enforcement precede decoding and validation.

Task, objective and batch JSON bodies are limited to 262144 bytes (256 KiB), counted from the
request stream before JSON decoding, independently of `Content-Length`. Larger bodies return
`413`. Authentication, permissions and daily quota checks still run first; admitted validation
errors retain CORS headers, plus quota headers when the daily-quota service is available, and
consume one daily write when quota enforcement succeeds. Quota-service fail-open responses omit
quota headers.

Batch writes accept either the legacy ID-to-state object or an array of `{id, state}` updates.
Each batch must contain 1–1000 entries; duplicate array IDs count toward the limit and retain
their existing ordered transition behavior. Task and objective IDs must be nonblank and at most
64 characters, including any whitespace padding. URL IDs are decoded, length-checked and then
trimmed; batch IDs are exact.
Every supplied ID must exist in the token mode's current task/objective catalog (or its enabled
permanent identity manifest, described below), even if a
previously stored progress map contains it. Invalid batches are rejected in full with `400`
before transitions or persistence. Unavailable catalogs return `503`, including objective writes.
Clients sending more than 1000 updates must split their requests; dependency cascades retain
their existing behavior within each request.

## Trader standing

`GET /progress` and each `GET /team/progress` member include `tradersProgress`: one
`{id, level, reputation}` entry per trader the user has saved, keyed by tarkov.dev trader ID.
Traders the user has never saved are omitted; clients should treat them as level 1, reputation 0
(the app's defaults). Within an entry, a stored level that is not an integer ≥ 1 is returned as 1,
and a stored reputation that is not a finite number is returned as 0. Standing comes from the same
progress row as the rest of the response, so it needs no extra permission and changes the `ETag`
when a level or reputation changes.

## Conditional requests and polling

`GET /progress` and `GET /team/progress` return a weak `ETag` derived from the response payload
and `Cache-Control: private, max-age=15`. Send it back in `If-None-Match`; an unchanged payload
returns `304` with an empty body. A `304` still counts against the daily quota.
Team progress members are ordered by user ID so database row order does not affect the ETag.

Bodies of 1 KiB or more are gzipped when the client accepts gzip; smaller ones are sent
uncompressed. `gzip;q=0` is honored as a refusal; `identity;q=0` with gzip accepted forces gzip
regardless of size; refusing every available coding returns `406 no_acceptable_encoding`.

Pollers (TarkovMonitor, tarkov.dev, RatScanner) should poll at intervals of 60 seconds or more and
always send `If-None-Match`.

## Errors

API-host responses use `{"success": false, "error": "..."}`. Client-correctable problems keep
specific `4xx` messages. Requests on any other host (except `/health`) get a plain-text
`Not Found` 404 instead. Unexpected failures always return `500` with the fixed body
`{"success": false, "error": "Internal server error"}`; details are logged server-side only, so
clients must not parse `500` bodies. Missing or malformed upstream task/hideout catalogs return
`503` in the same envelope.

## Permanent task identities

With `TASK_ID_ALIASES_ENABLED=true`, the Worker reads the database's trusted, mode-scoped
`get_progress_task_id_aliases()` manifest. Verified placeholders remain accepted permanently;
responses and writes use their canonical task/objective IDs. A target in this manifest is valid
even before it appears in the raw upstream catalog. A newly published mapping can take up to ten
minutes to reach every Worker isolate; until then, a write using its new canonical ID may be
rejected if the catalog does not list that ID yet. All other IDs still require catalog membership.
The last explicit state wins if a batch contains both identities for the same task.

Reads (including teams) reconcile without modifying stored progress. The newest recorded edit wins
an alias collision, including unchecks and reduced counts; canonical IDs win equal or absent clocks.
Objective patches preserve omitted fields. Reconciliation retains unknown records and never invents
timestamps or carries progress across reset epochs. Histories retain their original event IDs.
Database reconciliation under the progress-row lock also protects against older browser clients.

The production Worker configuration enables this flag. The Worker leaves aliases disabled when
the flag is unset. Any environment that enables it needs the matching Tracker schema and consumers. Verify authenticated reads with the ledger empty before
publishing its first mappings and corresponding catalog definitions. Manifest reads are bounded
to 256 KiB, cached for ten minutes per database origin, and fail closed after expiry if unavailable
or invalid. Publishing mappings does not require a bulk backfill.
