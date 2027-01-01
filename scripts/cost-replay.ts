import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, URL } from 'node:url';
import { createTestHarness } from 'wrangler';
import { authResult } from '../src/__tests__/auth-fixture';
import { emptyTaskIdAliases } from '@tarkovtracker/progress-contracts/taskIdAliases';
const host = 'https://cost-replay.invalid';
const supabase = 'https://supabase.cost-replay.invalid';
const authPrefixes = ['PVP', 'PVE', 'SZN'] as const;
const modes = ['pvp', 'pve', 'seasonal'] as const;
const accounts = Array.from({ length: 12 }, (_, id) => ({
  id,
  token: authPrefixes[id % 3] + '_synthetic_' + id,
  mode: modes[id % 3],
  size: [2, 40, 250][Math.floor(id / 3) % 3],
}));
const release = 'v2:' + 'a'.repeat(40) + ':synthetic';
const taskIds = Array.from({ length: 250 }, (_, i) => 'fixture-task-' + i);
const tasks = Object.fromEntries(taskIds.map((id) => [id, { id, objectives: [], failConditions: [], taskRequirements: [] }]));
const concurrency = 8;
function workerdCpuReader(): () => number | null {
  if (process.platform !== 'linux') return () => null;
  try {
    const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
    const children = execFileSync('ps', ['--ppid', String(process.pid), '-o', 'pid=,comm='], { encoding: 'utf8' });
    const pids = [...children.matchAll(/^\s*(\d+)[ \t]+workerd\s*$/gm)].map((match) => match[1]);
    if (!Number.isFinite(hz) || hz <= 0 || !pids.length) return () => null;
    return () => {
      try {
        return pids.reduce((total, pid) => {
          const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
          // Fields after comm start at field 3. utime and stime are fields 14 and 15.
          const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
          return total + (Number(fields[11]) + Number(fields[12])) * 1000 / hz;
        }, 0);
      } catch {
        return null;
      }
    };
  } catch {
    return () => null;
  }
}
function summarizeSizes(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
  return { total: values.reduce((a, b) => a + b, 0), p50: percentile(0.5), p95: percentile(0.95) };
}
async function replay(root: string, attribution: boolean) {
  const harness = createTestHarness({ root, workers: [{ config: {
    name: 'cost-replay',
    main: fileURLToPath(new URL('./fixtures/cost-replay-worker.ts', import.meta.url)),
    compatibility_date: '2026-08-25',
    vars: {
      API_HOST: new URL(host).hostname,
      SUPABASE_URL: supabase,
      SUPABASE_ANON_KEY: 'synthetic-anon',
      SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service',
      TASK_ID_ALIASES_ENABLED: 'true',
      PROGRESS_READ_REVISION_ENABLED: 'true',
      DAILY_READ_LEASE_MODE: 'off',
      MAP_AVAILABILITY_SERVICE_TOKEN: 'synthetic-map',
      ...(attribution ? { PROGRESS_CPU_ATTRIBUTION_SECRET: 'synthetic-local-only-attribution-key' } : {}),
    },
    durable_objects: { bindings: [{ name: 'API_GATEWAY_LIMITER', class_name: 'ApiGatewayRateLimiter' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['ApiGatewayRateLimiter'] }],
  } }] });
  let injectedFailure = false;
  let upstream: Record<string, { calls: number; responseBytes: number }> = {};
  const etags = new Map<number, string>();
  const originalFetch = globalThis.fetch;
  const unhandled = new Set<string>();
  const mock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const body = async () => input instanceof Request
      ? JSON.parse(await input.clone().text())
      : JSON.parse(await new Response(init?.body).text());
    const reply = (data: unknown, status = 200, headers?: HeadersInit) => {
      const key = method + ' ' + url.hostname + url.pathname;
      const counter = upstream[key] ??= { calls: 0, responseBytes: 0 };
      const text = data === null ? null : JSON.stringify(data);
      counter.calls++;
      counter.responseBytes += Buffer.byteLength(text ?? '');
      return new Response(text, { status, headers: { 'content-type': 'application/json', ...headers } });
    };
    if (url.origin === supabase) {
      switch (url.pathname) {
        case '/rest/v1/rpc/authenticate_api_token': {
          const args = await body();
          const account = accounts.find(({ token }) => createHash('sha256').update(token).digest('hex') === args.p_token_hash);
          assert(account, 'Unexpected synthetic token lookup');
          return reply({ ...authResult, user_id: 'fixture-' + account.id, token_id: 'fixture-token-' + account.id, game_mode: account.mode });
        }
        case '/rest/v1/rpc/record_api_gateway_accounting': return reply(null, 204);
        case '/rest/v1/rpc/get_progress_task_id_aliases': return reply(emptyTaskIdAliases());
        case '/rest/v1/rpc/get_active_season_number': return reply(1);
        case '/rest/v1/rpc/read_api_progress_v2': {
          if (injectedFailure) return reply({ message: 'Synthetic upstream error' }, 503);
          const args = await body();
          const account = accounts.find(({ id }) => args.p_user_id === 'fixture-' + id);
          assert(account, 'Unexpected synthetic progress lookup');
          const unchanged = args.p_known_revision === 'revision-1';
          return reply({
            unchanged, revision: 'revision-1', game_edition: 1, tasks_require_trader_levels: true,
            progress_data: unchanged ? null : {
              level: 7, displayName: 'Synthetic', pmcFaction: 'USEC',
              taskCompletions: Object.fromEntries(taskIds.slice(0, account.size).map((id) => [id, { complete: true }])),
            },
          });
        }
      }
    }
    if (url.origin === 'https://json.tarkov.dev') {
      if (url.pathname.endsWith('/tasks')) return reply({ data: { tasks } });
      if (url.pathname.endsWith('/hideout')) return reply({ data: { stash: { id: 'stash', levels: [] } } });
    }
    if (url.href === 'https://tarkovtracker.org/_internal/map-quest-availability') {
      const probe = (await body()).knownRelease === release;
      return reply(probe ? { unchanged: true, release } : { activeTaskIds: [] }, 200, { 'X-Availability-Release': release });
    }
    unhandled.add(method + ' ' + url.hostname + url.pathname);
    return reply(null, 500);
  };
  const request = async (id: number, conditional: boolean, expected: number) => {
    const headers: Record<string, string> = { 'User-Agent': 'CostReplay/1.0' };
    if (id >= 0) headers.Authorization = 'Bearer ' + accounts[id].token;
    if (conditional) {
      const etag = etags.get(id);
      assert(etag, 'Missing replay ETag');
      headers['If-None-Match'] = etag;
    }
    const start = performance.now();
    const path = ['/progress', '/api/v2/progress', '/v2/progress', '/api/progress'][(id + 4) % 4];
    const res = await harness.getWorker().fetch(host + path, { headers });
    const bytes = (await res.arrayBuffer()).byteLength;
    if (id >= 0) assert(res.headers.has('X-RateLimit-Remaining'), 'Local quota unexpectedly failed open');
    const wallMs = performance.now() - start;
    assert.equal(res.status, expected, 'Unexpected replay status for synthetic account ' + id);
    const etag = res.headers.get('etag');
    if (etag && res.status === 200) etags.set(id, etag);
    const doRequests = Number(res.headers.get('replay-do-requests'));
    return { bytes, wallMs, doRequests, doWallMs: Number(res.headers.get('replay-do-wall-ms')) };
  };
  async function phase(name: string, ids: number[], status: number, conditional = false) {
    upstream = {};
    const rows: Awaited<ReturnType<typeof request>>[] = [];
    const start = performance.now();
    for (let i = 0; i < ids.length; i += concurrency) {
      rows.push(...await Promise.all(ids.slice(i, i + concurrency).map((id) => request(id, conditional, status))));
    }
    const elapsed = performance.now() - start;
    return {
      name, route: 'GET /progress', requests: rows.length, status,
      responseBytes: summarizeSizes(rows.map((row) => row.bytes)),
      doRequests: rows.reduce((sum, row) => sum + row.doRequests, 0),
      upstream, timing: { elapsedMs: elapsed, responseAndBackgroundMs: summarizeSizes(rows.map((row) => row.wallMs)),
        doFetchWallMs: summarizeSizes(rows.filter((row) => row.doRequests).map((row) => row.doWallMs)) },
    };
  }
  try {
    await harness.listen();
    const readCpu = workerdCpuReader();
    const cpuStart = readCpu();
    globalThis.fetch = mock as typeof fetch;
    const phases = [];
    phases.push(await phase('cold', accounts.map(({ id }) => id), 200));
    phases.push(await phase('hot-full', Array.from({ length: 96 }, (_, i) => i % accounts.length), 200));
    phases.push(await phase('hot-conditional', Array.from({ length: 96 }, (_, i) => i % accounts.length), 304, true));
    injectedFailure = true;
    phases.push(await phase('upstream-error', [0], 500, true));
    injectedFailure = false;
    phases.push(await phase('client-retry', [0], 304, true));
    phases.push(await phase('anonymous', [-1], 401));
    // Account 11 has used 17 out of 1,000 reads. Fill it using one concurrent hot key.
    phases.push(await phase('hot-key-fill', Array<number>(983).fill(11), 304, true));
    phases.push(await phase('first-quota-denial', [11], 429, true));
    phases.push(await phase('cached-quota-denial', Array<number>(32).fill(11), 429, true));
    assert.equal(unhandled.size, 0, 'Unexpected outbound call in replay');
    const events = harness.getLogs().filter(({ message }) => message.includes('progress_cpu_attribution_v1'));
    for (const { message } of events) {
      assert(
        /^\{\s*event: 'progress_cpu_attribution_v1',\s*route: '\/progress',\s*caller: 'key_[a-f0-9]{32}',\s*status: (200|304|429|500),\s*quota: '(counted|throttled)'\s*\}$/.test(message),
        'Unexpected attribution fields in local Workerd log'
      );
    }
    const eligible = phases.filter(({ status }) => status !== 401).reduce((sum, row) => sum + row.requests, 0);
    for (const { name, status, requests, doRequests } of phases) {
      const expected = status === 401 || name === 'cached-quota-denial' ? 0 : requests;
      assert.equal(doRequests, expected, 'Unexpected DO call count in ' + name);
    }
    if (attribution) {
      assert(events.length / eligible >= 0.05 && events.length / eligible <= 0.15, 'Sample rate outside the local 5–15% sanity band');
    } else {
      assert.equal(events.length, 0, 'Attribution must default off');
    }
    const cpuEnd = readCpu();
    const workerdProcessCpuMs = cpuStart !== null && cpuEnd !== null && cpuEnd >= cpuStart ? cpuEnd - cpuStart : null;
    return { attribution, eligible, workerdProcessCpuMs,
      workerdProcessCpuMsPer1000Requests: workerdProcessCpuMs === null ? null :
        workerdProcessCpuMs * 1000 / phases.reduce((sum, row) => sum + row.requests, 0),
      diagnosticEvents: events.length,
      diagnosticEventBytes: events.reduce((sum, { message }) => sum + Buffer.byteLength(message), 0), phases };
  } finally {
    // Close Workerd first: after a failed phase, in-flight requests must still reach the mock.
    try {
      await harness.close();
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
}
const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || !/^[1-5]$/.test(args[1] ?? '3')) {
  throw new Error('Usage: pnpm exec tsx scripts/cost-replay.ts OUTPUT.json [PAIRS=3, range 1–5]');
}
const [output, pairs = '3'] = args;
// Miniflare otherwise downloads request.cf metadata from workers.cloudflare.com.
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false';
// Claim the output before the replay so a reused path fails immediately and is never overwritten.
const report = await open(output, 'wx');
let written = false;
let root: string | undefined;
try {
  root = await mkdtemp(join(tmpdir(), 'gateway-cost-replay-'));
  const runs: Awaited<ReturnType<typeof replay>>[] = [];
  for (let i = 0; i < Number(pairs); i++) {
    for (const mode of i % 2 === 0 ? [false, true] : [true, false]) {
      const run = await replay(root, mode);
      const units = run.phases.map(({ timing: _, ...row }) => row);
      if (runs[0]) {
        assert.deepEqual(units, runs[0].phases.map(({ timing: _, ...row }) => row), 'Replay changed measured units between runs');
      }
      runs.push(run);
    }
  }
  await report.writeFile(JSON.stringify({ concurrency, runs }, null, 2) + '\n');
  written = true;
} finally {
  await report.close();
  if (!written) await rm(output, { force: true });
  if (root) await rm(root, { recursive: true, force: true });
}
