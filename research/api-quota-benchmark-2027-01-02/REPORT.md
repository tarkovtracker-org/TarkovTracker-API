# API quota benchmark · 2 January 2027

**Keep the DO authority and leave draft #96 unchanged.** Atomic PostgreSQL with transactional usage deserves an isolated staging trial if strict accounting is worth making database write availability a condition of admission. The local evidence does not justify a production switch. Simply removing it and checking asynchronously reported usage would allow concurrent overspend.

The broad synthetic Worker replay favored full PG. Median run p95 fell from 144.5 to 99.8 ms. A direct loopback test showed only a 0.64 ms sequential p95 gain and worse concurrent tails on a short token read. Adding 5 ms of work while holding write locks reversed the hot-account win. Marginal DO request and state-write savings are roughly $0 to $1.05 per million incoming requests at this mix before other costs. The exact-quota requirement and the existing quota fail-open rule conflict under outages.

Confidence is high for observed fixture counts and transaction rollback, moderate for the local latency direction on this mix and low for geographic performance, actual resource headroom or net savings. No production access, account usage inspection, real API writes, application migrations, PR edits or deployment. All artifacts are synthetic or repository-derived. See README.md for reproduction and limitations.

Main and draft use a Durable Object (DO) for each account and operation. Lean PG reserves in PostgreSQL at authentication and reports usage later. Full PG also commits usage with the reservation and reports only final activity later.

## Local Worker measurements

Each cell gives p50 / p95 / p99 in milliseconds, taking the median of four run-level percentiles. Each arm handled 10,652 requests in the four rounds. The entire replay intentionally overweights a single conditional reader. The 12 cold samples per run give only a rough first-touch estimate. See phases.csv for pooled percentiles, per-run ranges and lock sampling.

| Workload | Main DO | Draft DO | Lean PG | Full PG |
|---|---:|---:|---:|---:|
| All | 49.9/141.2/168.6 | 47.1/144.5/184.5 | 34.2/106.7/130.3 | 32.5/99.8/123.8 |
| Cold progress | 226.1/244.1/244.1 | 215.8/234.4/234.4 | 112.9/124.3/124.3 | 123.2/136.1/136.1 |
| Hot 304, 8 | 49.5/64.4/77.1 | 44.9/56.2/60.1 | 33.1/59.7/82.8 | 31.5/47.3/62.0 |
| Mixed, 1 | 12.2/19.4/28.0 | 12.4/25.8/50.5 | 7.7/11.4/14.4 | 7.9/11.0/14.5 |
| Mixed, 8 | 43.7/60.7/70.6 | 56.6/85.3/95.8 | 29.0/43.7/52.1 | 27.4/40.8/48.5 |
| Mixed, 32 | 123.3/168.5/185.0 | 127.9/177.6/200.1 | 82.0/125.6/144.7 | 76.7/115.8/136.6 |
| Hot writes, 32 | 135.5/157.6/158.2 | 129.0/144.7/145.7 | 96.1/130.9/131.5 | 97.9/128.8/133.6 |
| Denied, 32 | 77.1/95.1/96.9 | 78.4/99.0/102.8 | 83.0/126.8/130.3 | 77.5/96.8/102.8 |

The fourth round slowed down after the full PG arm ran. Across all four runs, draft p95 ranged from 136 to 348 ms, lean from 94 to 287 ms and full from 97 to 113 ms. Pooled tails are sensitive to this imbalance. Two additional runs in opposite order produced draft p95 of 148 and 149 ms and full p95 of 99 and 101 ms. These extra runs are in paired.csv and excluded from the four-way table.

Median resource costs per 2,663-request run follow. CPU and elapsed times are seconds. SQL times are mean execution milliseconds per call, summarized by median run. WAL is decimal MB attributed to RPC statements.

| Arm | Drain | Workerd CPU | PG CPU | REST CPU | DO calls | DB rows changed | WAL | Auth or reserve | Report |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| main | 19.28 | 11.22 | 4.23 | 2.67 | 2438 | 7986 | 2.461 | 0.184 | 1.886 |
| draft | 19.43 | 11.12 | 4.10 | 2.56 | 2437 | 7986 | 2.467 | 0.181 | 1.890 |
| lean | 14.24 | 9.53 | 4.56 | 2.67 | 0 | 10423 | 2.777 | 2.045 | 0.913 |
| full | 13.67 | 9.27 | 4.29 | 2.59 | 0 | 10423 | 2.733 | 2.261 | 0.242 |

All arms issued 5,324 database RPCs per run. Exactly 2,662 authenticate or reserve calls and 2,662 background calls reached SQL. Full PG shifts the token and usage updates before dispatch. Every PG arm adds 2,437 successful counter changes on 2,662 upsert attempts. The conditional upsert can still lock an exhausted row. Each successful admission on DO uses one state put, separate from these SQL counts.


## Contention and I/O

Across four rounds the 20 ms observer saw no lock waits among 112 draft or 122 full PG active RPC observations in mixed batches of eight. In the hot write batches it saw 271 of 292 draft and 251 of 296 full PG active observations waiting for a lock. Both peaked at 27 simultaneous waiters. Draft waits concentrate on the background token update. Full PG waits concentrate on the foreground quota row. With 32 denied requests, peak waiters were 29 and 30 respectively. This is time sampling, not the fraction of individual requests blocked. The four-way runs read 0–7 shared blocks per run from outside PostgreSQL buffers across all options. Most accesses hit cache. The WAL increase for full PG was about 11% versus draft. Actual storage IOPS and replica pressure remain unmeasured.

Four batches of 32 requests per scenario reached the bare Worker. The stress probe adds one 5 ms sleep inside each mutating RPC before it releases locks. It applies to reporting in all arms and reservation in PG. A local read-only authentication lookup does not sleep. The database recorded 720 pauses for draft and 1,440 per PG arm. This is an intentionally adverse sensitivity test. It cannot predict deployed lock duration.

| Response p95 in ms | Draft DO | Lean PG | Full PG |
|---|---:|---:|---:|
| One account, writes | 64.0 | 40.8 | 39.5 |
| Same with extra 5 ms | 58.9 | 187.8 | 187.0 |
| One account, denied | 28.8 | 30.9 | 32.6 |
| Same with extra 5 ms | 25.8 | 183.9 | 184.8 |

The effect moves between client and background. With the pause, average time to drain a hot batch was 252 ms on draft versus 206 ms on full PG. DO returns early but its reporting still queues. The distributed-write control had a cold DO first-touch penalty. With 32 distinct users, the full PG p95 stayed close to 45 ms with or without the pause. See pressure.csv for all cases.

## Direct HTTP and regional sensitivity

A second harness sent real loopback HTTP to the bundled gateway without the replay wrapper. It tests GET /token without the IP binding to isolate the quota path. The main replay above includes that binding. Two repetitions per option, each with 48 sequential and 128 concurrent requests at each delay. These are pooled p50 / p95 milliseconds.

| Extra delay per DB RPC | Concurrency | Draft DO | Lean PG | Full PG |
|---|---:|---:|---:|---:|
| 0 ms | 1 | 4.49 / 5.85 | 3.61 / 4.46 | 3.85 / 5.21 |
| 0 ms | 8 | 16.61 / 19.53 | 10.22 / 28.60 | 10.73 / 49.04 |
| 20 ms | 1 | 24.83 / 26.30 | 24.63 / 26.85 | 24.58 / 26.77 |
| 20 ms | 8 | 33.50 / 36.84 | 26.53 / 30.47 | 26.75 / 29.73 |
| 80 ms | 1 | 85.13 / 115.76 | 87.14 / 100.09 | 87.70 / 116.25 |
| 80 ms | 8 | 95.31 / 119.16 | 87.04 / 90.42 | 91.23 / 103.30 |

The direct results rule out treating the broader harness speedup as a fixed per-request saving. Both options need one synchronous DB round trip. Higher common RTT can dominate. Relative to DO, PG adds transaction execution, lock and commit delay and removes a separate DO round trip on admissions. If the database stays equally close, every additional 10 ms of DO transit favors PG by roughly 10 ms on those calls. If writes must reach a primary 40 ms farther away than token reads, subtract 40 ms from that advantage. Cached denials have no DO transit to remove. These are first-order scenarios. There was no regional traffic or actual Smart Placement.

The bare Worker also admitted exactly one of 32 simultaneous valid writes for a single remaining slot across two tokens. Two independent PG runtimes shared the same authority. Each run reached 100 synthetic handler writes before the disconnect case. A dropped loopback socket during a held handler left the next write at 98 remaining on a fresh account. Across both cases the fixture recorded 102 writes, 31 throttles and 133 write activity rows. This does not simulate abrupt isolate termination, a database promotion or a real progress commit.

## What exactness means

While the authority is available, a slot is consumed on admission, including conditional responses, invalid payloads and downstream 500s. A rejected request contributes one throttle and zero consumed units. Read and write budgets are separate per account and UTC date. One token cannot obtain a second budget by switching token or game mode. This is an upper bound on admissions, not exactly-once completion of a logical operation.

- **Main and draft** authenticate afresh and serialize each counter in the DO. Draft also remembers exhaustion on the final admission. It saves one DO call on the existing replay, 1,189 versus 1,190. Neither uses history to decide. See [authentication.ts:171–223](https://github.com/tarkovtracker-org/TarkovTracker-API/blob/2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94/src/authentication.ts#L171-L223) and [rateLimiter.ts:189–224](https://github.com/tarkovtracker-org/TarkovTracker-API/blob/2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94/src/rateLimiter.ts#L189-L224).
- **Lean PG** checks the token, mode, expiry, permission and tier, then reserves in that same database RPC. A unique key on UTC day, account and kind serializes conflicting inserts. The update executes only if the locked counter is below the positive tier cap. No returned row means denial. Concurrent waiters see the updated count. The Worker never reads history to authorize a request. Existing post-response accounting is unchanged.
- **Full PG** also updates lifetime and daily totals in that transaction, once per authenticated attempt. Its background path writes only the final activity event. The test deliberately skips both the combined writer and its legacy increments in this arm. This breaks the current all-three-together reporting contract, even though counters are more durable. Existing code is in [router.ts:446–480](https://github.com/tarkovtracker-org/TarkovTracker-API/blob/2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94/src/router.ts#L446-L480) and [accounting.ts:22–69](https://github.com/tarkovtracker-org/TarkovTracker-API/blob/2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94/src/services/accounting.ts#L22-L69).

All four arms had the same healthy totals per 2,663 requests. There were 2,110 reads, 327 writes, 225 throttles, 2,662 lifetime increments, 2,662 activity rows and one anonymous 401. Both PG arms reserved 2,437 units. A successful activity write did not increment them again. The reporting failure probe deliberately loses the last write's background call. All arms still returned 429 on the next attempt. DO and lean reported 99 writes. Full reported 100. All lost the final-status event. Even full cannot guarantee complete history on a lost callback.

With a simulated failed DO fetch at 99 writes, the existing [fail-open contract](https://github.com/tarkovtracker-org/TarkovTracker-API/blob/2b5f4e8a07c69e2f626d40ff3d151d8dcfb1cd94/docs/rate-limiting.md#L81-L88) admitted a write without headers. Recovery admitted another and reporting reached 101. This is distinct from a reporting failure. The PG experiment treats an unavailable combined RPC as an authentication failure, returning 500 before dispatch. That protects the cap at an availability cost. It cannot transparently preserve quota-only fail-open during a reservation fault and simultaneously promise an exact hard ceiling.

A lost auth response *after* commit spent one PG slot with no handler call. A fresh external retry left 98 of 100. DO had not been called on the failed lookup and the retry left 99. Full also recorded the first attempt in totals, without a status event. Before-send failure charged none. A transaction rollback restores the slot. Never blindly retry an ambiguous reservation or fall back to another authority. The fixture does not implement request idempotency, replication failover, recovery of final HTTP status or a durable outbox.


## Additional correctness evidence

- At 999 reads or 99 writes, 16 concurrent calls across two tokens and modes admitted one, denied 15 and returned zero remaining in every arm while background accounting was held. Each denial carried Retry-After. Once released, totals were 1,000 or 100 consumed units and 15 throttles. An invalid level costs one write before decoding.
- A real exception injected into the local daily usage insert rolled back all three combined reporting effects on draft and lean after HTTP 200. Their next write left 98. Full PG rolled back the reservation and counters, returned 500 without reaching the synthetic merge, then left 99 after recovery. This is a change in client-visible failure behavior.
- Simulated midnight tests on main and draft gave 99 remaining after rollover despite delayed history landing the next day. The PG test substituted a statement clock inside a rolled-back transaction. It verified exact reset timestamps, per-day totals, last slot, denial, rollback and tier changes in a non-UTC session. Full PG assigns usage to statement start. Lean and DO can report on the next day. Long-running boundary races and inter-region clock skew remain staging work.
- Invalid prefix-to-mode match, inactive, expired and missing permission fixtures incurred no charge. A paid write had 599 left. Short and overlong User-Agent values failed before DB access. Private progress responses, ETag-based 304s, 500 and retry, versioned routes, PvP, PvE and Seasonal ran through the gateway. An additional team probe verified 403 without TP, then 999 and 998 left for authorized team and token reads. It used a supplemental TP mapping in the experimental RPC. No real team or progress data was used.
- In a single minute the local binding allowed 300 calls and rejected the 301st before authentication, without a daily header, with a 60-second retry. Another IP could proceed against the same account. One initial sequential run straddled a minute and admitted all 301. This is a coarse location gate. See results/ip-window.txt. The lab used a single local gate and did not model a global IP budget.

## Marginal cost

Under [Cloudflare paid Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), one million requests per month are included, then $0.15 per million. SQLite writes include 50 million rows per month, then $1 per million. The KV put counts as a row write. Alarms and deletes also count. Duration includes 400,000 GB-s per month, then $12.50 per million GB-s. The [Worker CPU rate](https://developers.cloudflare.com/workers/platform/pricing/) above allowance is $0.02 per million CPU ms. No private usage, invoice or pricing agreement was consulted.

Per million incoming requests at this exact synthetic mix, draft avoids one call versus main per 2,663 requests. Removing daily DO calls from draft avoids about 915,133 calls and the same number of modeled state puts. If within allowances the direct saving can be $0. If only request overage applies it is about $0.137. If both request and state-write overage apply it is about $1.052. An illustrative 10 ms of non-overlapping billed duration per avoided call at 0.128 GB would add about $0.015 if duration is also above allowance. This is a scenario, not measured billing. It excludes alarm setup and cleanup, cold reads, storage, concurrency overlap and other users of the namespace. At 10 million monthly requests with no other usage, the request line alone would be about $1.22 and core state puts would still fit the write allowance.

The Worker request count and PostgREST request count do not decrease. No dollars are assigned to local workerd ticks. The PostgreSQL option adds roughly 915,133 successful quota row modifications per million incoming requests, plus conflict checks on denials, more WAL and larger auth results. Database compute headroom, IOPS, replicas, transfer and any plan increase are unknown. A database cost increase of just over $1.05 per million could erase the modeled request and state-write benefit when both are over allowance. No evidence of a net dollar saving.

## What a separate staging proposal would require

1. Get a product decision on fail-closed admission, the authoritative timestamp, ambiguous attempts and partial activity history. Keep usage reports separate from quota. If exact audit is required, design durable attempt IDs and a pending event in the same transaction, then idempotent finalization with an explicit unknown outcome. A disconnected client cannot prove what it received.
2. In Tracker, propose a versioned, service-only RPC and private per-account counter with UTC key, retention, constraints and explicit grants. Pin a single authoritative timestamp for authentication, expiry, tier, budget and reporting. Define how to handle a request that waits across midnight. Validate nullable fields, revoked tokens, tier transitions and GP, TP and WP against the real schema. Use one tier policy with parity tests. Reject invalid input before mutation. Keep the old RPC available for unrelated callers. Include pgTAP, concurrency, privilege and rollback tests, then ship schema first under separate approval.
3. In a separate API change, add typed response validation, update the Supabase surface and matching Tracker assertions, preserve the IP gate, headers and error contract, consume before decoding and ensure only one accounting path runs. Remove any read-only-auth fallback for this cohort. Keep the Worker, class, v1 namespace, Pages binding and DO protocol intact. No shadow reservations against live budgets.
4. Stage synthetic accounts isolated from production with real Worker placement, PostgREST pool, secrets, RLS, indexes and write durability. Interleave matched region pairs and cover all modes, team access, token rotation, all tiers, 304s, denied floods, 1/8/32-way bursts, lost responses, forced rollbacks, disconnects, eviction, failover and real UTC midnight. Record per-route latency, handler counts, authority totals, event gaps, lock and pool waits, WAL, egress, billing CPU and attributable DO units. Require zero excess grants or double counts and no unacceptable tail or availability regression. Set latency and budget thresholds before testing.
5. Fence routing by account and UTC day across all Workers and callers. Start a new authority only at a coordinated reset with prior traffic drained or with verified exact state transfer. Rolling back the code must keep that day's authority until a safe reset or reconciled transfer. Neither a plain mid-day flag flip nor seeding from lossy history is safe. A split budget can grant twice the cap. Roll forward with compatible readers if an old binary cannot use the selected authority.
