import aliasFixture from '@tarkovtracker/progress-contracts/fixtures/task-id-aliases.json';
import { emptyTaskIdAliases } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { fileURLToPath, URL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';
import type { Env } from '../types';
const GATEWAY_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SUPABASE_URL = 'https://supabase.example/project';
const jsonResponse = (payload: unknown): Response =>
  new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  });
type OutboundRequest = {
  method: string;
  url: string;
};
const requestUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.toString() : input.url;
};
// Resolves once `arrive()` has been called `target` times. Lets tests wait on
// an observed upstream event instead of polling against a wall-clock deadline.
const createCountLatch = (target: number) => {
  let arrivals = 0;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    reached,
    arrive: () => {
      arrivals++;
      if (arrivals === target) open();
    },
  };
};
// Resolves when `latch` opens; rejects if any pending request settles first. None can
// finish while the catalog gate is held, so early settlement fails fast instead of
// leaving the test to hang until its timeout.
const latchBeforeSettlement = (latch: Promise<void>, pending: Promise<unknown>[]) =>
  new Promise<void>((resolve, reject) => {
    void latch.then(resolve);
    for (const request of pending) {
      void request.then(
        () => reject(new Error('Request settled before the upstream latch opened')),
        reject
      );
    }
  });
const createOutboundFetchMock = (
  requests: OutboundRequest[],
  unhandledUrls: string[],
  manifest: unknown = aliasFixture,
  userId = 'runtime-user'
) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(requestUrl(input));
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    requests.push({ method, url: url.toString() });
    if (url.pathname === '/project/rest/v1/api_tokens') {
      return jsonResponse([
        {
          token_id: 'runtime-token',
          user_id: userId,
          permissions: ['GP', 'WP'],
          game_mode: 'seasonal',
          note: 'runtime smoke',
          is_active: true,
          usage_count: 0,
          last_used_at: null,
          created_at: null,
          expires_at: null,
        },
      ]);
    }
    if (url.pathname === '/project/rest/v1/rpc/increment_token_usage') {
      return jsonResponse({ ok: true });
    }
    if (url.pathname === '/project/rest/v1/supporter_entitlements') return jsonResponse([]);
    if (url.pathname === '/project/rest/v1/rpc/record_api_usage') {
      return jsonResponse({ ok: true });
    }
    if (url.pathname === '/project/rest/v1/rpc/record_api_request_activity') {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/project/rest/v1/rpc/get_progress_task_id_aliases')
      return jsonResponse(manifest);
    if (url.pathname === '/project/rest/v1/rpc/get_active_season_number') {
      return jsonResponse(1);
    }
    if (url.pathname === '/project/rest/v1/rpc/merge_progress_data') return new Response('1');
    if (url.pathname === '/project/rest/v1/user_game_mode_progress') {
      return jsonResponse([
        {
          user_id: 'runtime-user',
          progress_data: {
            displayName: 'Runtime Smoke',
            level: 7,
            pmcFaction: 'USEC',
            taskCompletions: {},
            traders: { '54cb50c76803fa8b248b4571': { level: 3, reputation: 0.41 } },
          },
        },
      ]);
    }
    if (url.pathname === '/project/rest/v1/user_progress') {
      return jsonResponse([{ user_id: 'runtime-user', game_edition: 1 }]);
    }
    if (url.toString() === 'https://json.tarkov.dev/pvp-season/tasks') {
      return jsonResponse({
        data: {
          tasks: {
            unrelated: {
              id: 'unrelated',
              objectives: [{ id: 'runtime-objective', type: 'giveItem', count: 3 }],
              failConditions: [],
              taskRequirements: [],
            },
          },
        },
      });
    }
    if (url.toString() === 'https://json.tarkov.dev/pvp-season/hideout') {
      return jsonResponse({ data: { stash: { id: 'stash', levels: [] } } });
    }
    unhandledUrls.push(url.toString());
    return new Response('Unhandled outbound request', { status: 500 });
  });
describe('api-gateway workerd smoke', () => {
  let harness: TestHarness | undefined;
  const makeHarness = (
    enableAliases = false,
    enableProgressRevision = false,
    availabilityToken?: string,
    postgresQuotaLab = false
  ) =>
    createTestHarness({
      root: GATEWAY_ROOT,
      workers: [
        {
          configPath: './wrangler.toml',
          vars: {
            ...(postgresQuotaLab
              ? { API_HOST: 'quota-lab.invalid', DAILY_QUOTA_BACKEND: 'postgres' }
              : {}),
            TASK_ID_ALIASES_ENABLED: String(enableAliases),
            PROGRESS_READ_REVISION_ENABLED: String(enableProgressRevision),
          },
          secrets: {
            IP_HASH_SECRET: 'ip-hash-secret',
            ...(availabilityToken ? { MAP_AVAILABILITY_SERVICE_TOKEN: availabilityToken } : {}),
            SUPABASE_URL,
            SUPABASE_ANON_KEY: 'anon-key',
            SUPABASE_SERVICE_ROLE_KEY: 'service-key',
          },
        },
      ],
    });
  beforeEach(async () => {
    harness = makeHarness();
    await harness.listen();
  }, 30_000);
  afterEach(async () => {
    await harness?.close();
    vi.unstubAllGlobals();
  }, 30_000);
  it('serves quota headers and preserves fail-open through the disposable Postgres RPC adapter', async () => {
    await harness?.close();
    harness = makeHarness(false, false, undefined, true);
    await harness.listen();
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    const outbound = createOutboundFetchMock(requests, unhandledUrls);
    const calls: unknown[] = [];
    const now = Date.now();
    const resetAt = Math.floor(now / 86_400_000) * 86_400_000 + 86_400_000;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!requestUrl(input).endsWith('/rpc/consume_api_daily_quota')) return outbound(input, init);
        const raw = input instanceof Request
          ? await input.clone().text()
          : await new Response(init?.body).text();
        calls.push(JSON.parse(raw));
        if (calls.length === 3) return new Response(null, { status: 503 });
        return jsonResponse([{
          allowed: calls.length === 1,
          remaining: 0,
          reset_at: new Date(resetAt).toISOString(),
        }]);
      })
    );
    const worker = harness.getWorker();
    const request = { headers: { Authorization: 'Bearer SZN_workerd_test', 'User-Agent': 'RuntimeSmoke/1.0' } };
    const anonymous = await worker.fetch('https://quota-lab.invalid/token', {
      headers: { 'User-Agent': 'RuntimeSmoke/1.0' },
    });
    expect(anonymous.status).toBe(401);
    expect(calls).toHaveLength(0);
    const first = await worker.fetch('https://quota-lab.invalid/token', request);
    expect(first.status).toBe(200);
    expect(first.headers.get('X-RateLimit-Limit'), JSON.stringify(harness.getLogs())).toBe('1000');
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(first.headers.get('X-RateLimit-Reset')).toBe(String(resetAt / 1000));
    const denied = await worker.fetch('https://quota-lab.invalid/token', request);
    expect(denied.status).toBe(429);
    expect(denied.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(Number(denied.headers.get('Retry-After'))).toBeGreaterThan(0);
    const cached = await worker.fetch('https://quota-lab.invalid/token', request);
    expect(cached.status).toBe(429);
    expect(calls).toHaveLength(2);
    const malformed = await worker.fetch('https://quota-lab.invalid/progress/tasks', {
      ...request,
      method: 'POST',
      headers: { ...request.headers, 'Content-Type': 'application/json' },
      body: '{',
    });
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('X-RateLimit-Limit')).toBeNull();
    expect(calls).toEqual([
      { p_user_id: 'runtime-user', p_kind: 'read', p_limit: 1000 },
      { p_user_id: 'runtime-user', p_kind: 'read', p_limit: 1000 },
      { p_user_id: 'runtime-user', p_kind: 'write', p_limit: 100 },
    ]);
    expect(unhandledUrls).toEqual([]);
  });
  it.skipIf(!process.env.QUOTA_LAB_POSTGREST_ORIGIN && !process.env.QUOTA_LAB_POSTGREST_JWT)(
    'enforces real disposable PostgREST quotas through Workerd',
    async () => {
      const rawOrigin = process.env.QUOTA_LAB_POSTGREST_ORIGIN;
      const fixtureJwt = process.env.QUOTA_LAB_POSTGREST_JWT;
      if (!rawOrigin || !fixtureJwt) throw new Error('Both disposable quota fixture settings are required');
      const origin = URL.parse(rawOrigin);
      if (!origin || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' ||
          !origin.port || origin.username || origin.password || origin.pathname !== '/' ||
          origin.search || origin.hash) {
        throw new Error('Only a disposable IPv4 loopback PostgREST origin is supported');
      }
      const user = '00000000-0000-0000-0000-000000000089';
      await harness?.close();
      harness = makeHarness(false, false, undefined, true);
      await harness.listen();
      const calls: string[] = [];
      const unhandledUrls: string[] = [];
      const requests: OutboundRequest[] = [];
      const outbound = createOutboundFetchMock(requests, unhandledUrls, aliasFixture, user);
      const networkFetch = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (requestUrl(input) !== SUPABASE_URL + '/rest/v1/rpc/consume_api_daily_quota') {
          return outbound(input, init);
        }
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        expect(method).toBe('POST');
        const raw = input instanceof Request
          ? await input.clone().text()
          : await new Response(init?.body).text();
        expect(JSON.parse(raw)).toEqual({ p_user_id: user, p_kind: 'read', p_limit: 1000 });
        calls.push(method);
        return networkFetch(new URL('/rpc/consume_api_daily_quota', origin), {
          method,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + fixtureJwt },
          body: raw,
          redirect: 'manual',
          signal: AbortSignal.timeout(3000),
        });
      }));
      const request = {
        headers: { Authorization: 'Bearer SZN_workerd_test', 'User-Agent': 'RuntimeSmoke/1.0' },
      };
      const worker = harness.getWorker();
      for (const [status, remaining] of [[200, '1'], [200, '0'], [429, '0'], [429, '0']] as const) {
        const response = await worker.fetch('https://quota-lab.invalid/token', request);
        expect(response.status).toBe(status);
        expect(response.headers.get('X-RateLimit-Remaining')).toBe(remaining);
        expect(response.headers.get('X-RateLimit-Limit')).toBe('1000');
        const resetAt = Number(response.headers.get('X-RateLimit-Reset'));
        expect(resetAt).toBeGreaterThan(Date.now() / 1000);
        expect(resetAt % 86_400).toBe(0);
        if (status === 429) expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
        await response.text();
      }
      expect(calls).toEqual(['POST', 'POST', 'POST']);
      expect(unhandledUrls).toEqual([]);
      const { API_GATEWAY_LIMITER } = await harness.getWorker<Env>().getEnv();
      const limiter = API_GATEWAY_LIMITER.get(API_GATEWAY_LIMITER.idFromName('parity-lab:' + user));
      for (const [allowed, remaining] of [[true, 1], [true, 0], [false, 0]] as const) {
        const response = await limiter.fetch('https://rate-limit', {
          method: 'POST',
          body: JSON.stringify({ limit: 2, windowSec: 86_400, anchor: 'utc-day' }),
        });
        expect(await response.json()).toMatchObject({
          allowed,
          remaining,
          resetAt: (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000,
        });
      }
    }
  );
  it.each([204, 503])(
    'retains delayed lifetime fallback after the response (PATCH %s)',
    async (status) => {
      if (!harness) throw new Error('Test harness did not start');
      const requests: OutboundRequest[] = [];
      const unhandledUrls: string[] = [];
      const outbound = createOutboundFetchMock(requests, unhandledUrls);
      let releaseIncrement!: () => void;
      let releaseFallback!: () => void;
      const incrementGate = new Promise<void>((resolve) => {
        releaseIncrement = resolve;
      });
      const fallbackGate = new Promise<void>((resolve) => {
        releaseFallback = resolve;
      });
      let fallbackStarted = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = requestUrl(input);
          const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
          if (url.endsWith('/rpc/increment_token_usage')) {
            await incrementGate;
            return new Response(JSON.stringify({ code: 'PGRST202' }), {
              status: 404,
            });
          }
          if (method === 'PATCH' && url.includes('/api_tokens?')) {
            fallbackStarted = true;
            await fallbackGate;
            return new Response(null, { status });
          }
          return outbound(input, init);
        })
      );
      try {
        const response = await harness.getWorker().fetch('https://api.tarkovtracker.org/token', {
          headers: {
            Authorization: 'Bearer SZN_workerd_test',
            'User-Agent': 'RuntimeSmoke/1.0',
          },
        });
        expect(response.status).toBe(200);
        await response.text();
        // Increment is still held upstream after the client has consumed the response.
        expect(JSON.stringify(harness.getLogs())).not.toContain('token_usage_outcome');
        releaseIncrement();
        await vi.waitFor(() => expect(fallbackStarted).toBe(true));
        // Workerd resumed the retained chain after the response, but it cannot report
        // fallback completion while its upstream gate remains held.
        expect(JSON.stringify(harness.getLogs())).not.toContain('timestamp_fallback');
        releaseFallback();
        await vi.waitFor(() => {
          const logs = JSON.stringify(harness!.getLogs());
          expect(logs).toContain('timestamp_fallback');
          expect(logs).toContain(status === 204 ? 'timestamp_only' : 'transient');
          expect(logs).not.toContain('service-key');
        });
        expect(unhandledUrls).toEqual([]);
        expect(requests.some(({ url }) => url.includes('/rpc/get_progress_task_id_aliases'))).toBe(
          false
        );
      } finally {
        releaseIncrement();
        releaseFallback();
      }
    },
    30_000
  );
  it('resolves a verified Seasonal alias in real workerd before writing', async () => {
    if (!harness) throw new Error('Test harness did not start');
    await harness.close();
    harness = makeHarness(true);
    await harness.listen();
    const requests: OutboundRequest[] = [];
    const unhandled: string[] = [];
    const outbound = createOutboundFetchMock(requests, unhandled);
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).includes('/rpc/merge_progress_data')) {
        const body =
          input instanceof Request
            ? await input.clone().text()
            : await new Response(init?.body).text();
        writes.push(JSON.parse(body));
      }
      return outbound(input, init);
    });
    const response = await harness
      .getWorker()
      .fetch('https://api.tarkovtracker.org/progress/task/placeholder_uninvited_guests_part_1', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer SZN_workerd_test',
          'User-Agent': 'RuntimeSmoke/1.0',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ state: 'completed' }),
      });
    expect(response.status).toBe(200);
    expect(writes[0]?.p_task_completions).toEqual({
      '6a4f528221e50974ab006f6f': expect.objectContaining({ complete: true }),
    });
    expect(unhandled).toEqual([]);
  }, 30_000);
  it('enforces progress write bounds in real workerd and preserves legitimate Seasonal writes', async () => {
    if (!harness) throw new Error('Test harness did not start');
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    const baseFetch = createOutboundFetchMock(requests, unhandledUrls);
    const writes: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).includes('/rpc/merge_progress_data')) {
        const body =
          input instanceof Request
            ? await input.clone().text()
            : await new Response(init?.body).text();
        writes.push(JSON.parse(body));
      }
      return baseFetch(input, init);
    });
    const headers = {
      Authorization: 'Bearer SZN_workerd_test',
      'User-Agent': 'RuntimeSmoke/1.0 (+https://example.com)',
      'Content-Type': 'application/json',
    };
    const limit = 256 * 1024;
    const encoded = new TextEncoder().encode(
      JSON.stringify([{ id: 'unrelated', state: 'completed', padding: 'é'.repeat(limit / 2) }])
    );
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset === encoded.length) return controller.close();
        const end = Math.min(offset + 4096, encoded.length);
        controller.enqueue(encoded.slice(offset, end));
        offset = end;
      },
    });
    const init = {
      method: 'POST',
      headers,
      body,
      duplex: 'half' as const,
    };
    const oversized = await harness
      .getWorker()
      .fetch('https://api.tarkovtracker.org/progress/tasks', init);
    expect(oversized.status).toBe(413);
    expect(oversized.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(oversized.headers.get('Access-Control-Allow-Origin')).toBe('https://tarkovtracker.org');
    await oversized.arrayBuffer();
    for (const [path, payload] of [
      [
        '/progress/tasks',
        Array.from({ length: 1001 }, () => ({
          id: 'unrelated',
          state: 'completed',
        })),
      ],
      [
        '/api/v2/progress/tasks',
        [
          { id: 'unrelated', state: 'completed' },
          { id: 'invented', state: 'completed' },
        ],
      ],
      ['/progress/task/objective/invented', { count: 1 }],
    ] as const) {
      const rejected = await harness.getWorker().fetch(`https://api.tarkovtracker.org${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(rejected.status).toBe(400);
      expect(rejected.headers.get('X-RateLimit-Limit')).toBe('100');
      await rejected.arrayBuffer();
    }
    expect(writes).toEqual([]);
    for (const [path, payload] of [
      ['/progress/tasks', [{ id: 'unrelated', state: 'failed' }]],
      ['/progress/tasks', { unrelated: 'uncompleted' }],
      ['/progress/task/unrelated', { state: 'completed' }],
      ['/progress/task/objective/runtime-objective', { count: 2 }],
    ] as const) {
      const accepted = await harness.getWorker().fetch(`https://api.tarkovtracker.org${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(accepted.status, JSON.stringify(harness.getLogs())).toBe(200);
      await accepted.arrayBuffer();
    }
    expect(writes).toHaveLength(4);
    expect(writes.every((write) => write.p_field === 'seasonal_data')).toBe(true);
    expect(unhandledUrls).toEqual([]);
    expect(requests.some(({ url }) => url.includes('/rpc/get_progress_task_id_aliases'))).toBe(
      false
    );
  }, 30_000);
  it('records client attribution for authenticated progress reads in real workerd', async () => {
    if (!harness) throw new Error('Test harness did not start');
    const unhandledUrls: string[] = [];
    const outbound = createOutboundFetchMock([], unhandledUrls);
    const activity: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).endsWith('/rpc/record_api_request_activity')) {
        const body =
          input instanceof Request
            ? await input.clone().text()
            : await new Response(init?.body).text();
        activity.push(JSON.parse(body));
      }
      return outbound(input, init);
    });
    const cases = [
      { origin: 'https://tarkov.dev', userAgent: 'Mozilla/5.0 Chrome/130.0', client: 'tarkov.dev' },
      { origin: 'https://tarkov.dev.example.com', userAgent: 'Mozilla/5.0 Chrome/130.0', client: null },
      { origin: undefined, userAgent: 'Mozilla/5.0 Chrome/130.0', client: null },
      { origin: undefined, userAgent: 'RatScanner/4.1.0-beta.1', client: 'ratscanner' },
    ];
    for (const [index, { origin, userAgent, client }] of cases.entries()) {
      const response = await harness.getWorker().fetch('https://api.tarkovtracker.org/progress', {
        headers: {
          Authorization: 'Bearer SZN_workerd_test',
          'User-Agent': userAgent,
          ...(origin ? { Origin: origin } : {}),
        },
      });
      expect(response.status).toBe(200);
      await response.json();
      await vi.waitFor(() => {
        expect(activity[index]).toMatchObject({
          p_token_id: 'runtime-token',
          p_endpoint: 'GET /progress',
          p_client: client,
          p_status: 200,
          p_outcome: 'counted',
        });
      });
    }
    expect(activity).toHaveLength(cases.length);
    expect(unhandledUrls).toEqual([]);
  }, 30_000);
  it('serves metadata-only 304s after quota checks and revalidates changed progress and edition', async () => {
    if (!harness) throw new Error('Test harness did not start');
    await harness.close();
    harness = makeHarness(false, true);
    await harness.listen();
    const unhandledUrls: string[] = [];
    const outbound = createOutboundFetchMock([], unhandledUrls);
    const activity: Record<string, unknown>[] = [];
    const readArgs: Record<string, unknown>[] = [];
    let level = 7;
    let edition = 1;
    let revision = 'first';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.endsWith('/rpc/read_api_progress') || url.endsWith('/rpc/record_api_request_activity')) {
        const body = input instanceof Request
          ? await input.clone().text()
          : await new Response(init?.body).text();
        const args = JSON.parse(body) as Record<string, unknown>;
        if (url.endsWith('/rpc/read_api_progress')) {
          readArgs.push(args);
          const unchanged = args.p_known_revision === revision && args.p_known_game_edition === edition;
          return jsonResponse({
            revision, game_edition: edition, unchanged,
            progress_data: unchanged ? null : { level, displayName: 'Runtime Smoke' },
          });
        }
        activity.push(args);
      }
      if (url.includes('/user_game_mode_progress?') || url.includes('/user_progress?')) {
        throw new Error('Revisioned reads must use the conditional RPC');
      }
      return outbound(input, init);
    });
    const read = (etag?: string) =>
      harness!.getWorker().fetch('https://api.tarkovtracker.org/progress', {
        headers: {
          Authorization: 'Bearer SZN_workerd_test',
          'User-Agent': 'RuntimeSmoke/1.0',
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
      });
    const initial = await read();
    expect(initial.status).toBe(200);
    await expect(initial.json()).resolves.toMatchObject({ data: { playerLevel: 7, gameEdition: 1 } });
    const etag = initial.headers.get('ETag')!;
    expect(etag).toMatch(/^W\//);
    const unchanged = await read(etag);
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get('ETag')).toBe(etag);
    expect(unchanged.headers.get('Cache-Control')).toContain('private');
    expect(Number(unchanged.headers.get('X-RateLimit-Remaining')))
      .toBe(Number(initial.headers.get('X-RateLimit-Remaining')) - 1);
    expect(await unchanged.text()).toBe('');
    expect(readArgs).toEqual([
      expect.objectContaining({ p_game_mode: 'seasonal', p_season_number: 1, p_known_revision: null }),
      expect.objectContaining({ p_known_revision: 'first', p_known_game_edition: 1 }),
    ]);
    await vi.waitFor(() => expect(activity).toContainEqual(expect.objectContaining({
      p_endpoint: 'GET /progress', p_status: 304, p_outcome: 'counted',
    })));
    level = 8;
    revision = 'second';
    const changed = await read(etag);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('ETag')).not.toBe(etag);
    await expect(changed.json()).resolves.toMatchObject({ data: { playerLevel: 8 } });
    edition = 2;
    const changedEdition = await read(changed.headers.get('ETag')!);
    expect(changedEdition.status).toBe(200);
    await expect(changedEdition.json()).resolves.toMatchObject({ data: { gameEdition: 2 } });
    expect(unhandledUrls).toEqual([]);
  }, 30_000);
  it('executes the Seasonal progress path with the revision flag off', async () => {
    if (!harness) throw new Error('Test harness did not start');
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    vi.stubGlobal('fetch', createOutboundFetchMock(requests, unhandledUrls));
    const response = await harness.getWorker().fetch('https://api.tarkovtracker.org/progress', {
      headers: {
        Authorization: 'Bearer SZN_workerd_test',
        'User-Agent': 'RuntimeSmoke/1.0 (+https://example.com)',
      },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      data: {
        tasksProgress: [],
        taskObjectivesProgress: [],
        hideoutModulesProgress: [],
        hideoutPartsProgress: [],
        tradersProgress: [{ id: '54cb50c76803fa8b248b4571', level: 3, reputation: 0.41 }],
        displayName: 'Runtime Smoke',
        userId: 'runtime-user',
        playerLevel: 7,
        gameEdition: 1,
        pmcFaction: 'USEC',
      },
      meta: {
        self: 'runtime-user',
        taskAvailability: 'unavailable',
      },
    });
    expect(requests).toContainEqual({
      method: 'POST',
      url: `${SUPABASE_URL}/rest/v1/rpc/get_active_season_number`,
    });
    const modeRequest = requests.find(({ url }) =>
      url.startsWith(`${SUPABASE_URL}/rest/v1/user_game_mode_progress?`)
    );
    expect(modeRequest).toBeDefined();
    const modeUrl = new URL(modeRequest!.url);
    expect(modeUrl.searchParams.get('user_id')).toBe('eq.runtime-user');
    expect(modeUrl.searchParams.get('game_mode')).toBe('eq.seasonal');
    expect(modeUrl.searchParams.get('season_number')).toBe('eq.1');
    expect(unhandledUrls).toEqual([]);
    expect(requests.some(({ url }) => url.includes('/rpc/get_progress_task_id_aliases'))).toBe(
      false
    );
  }, 30_000);
  it('reads Seasonal availability from Tracker on standard progress in workerd', async () => {
    if (!harness) throw new Error('Test harness did not start');
    await harness.close();
    harness = makeHarness(false, false, 'runtime-availability');
    await harness.listen();
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    const trackerRequests: Array<{ authorization: string | null; body: unknown }> = [];
    const upstream = createOutboundFetchMock(requests, unhandledUrls);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input) === 'https://tarkovtracker.org/_internal/map-quest-availability') {
        const authorization = input instanceof Request
          ? input.headers.get('Authorization')
          : new Headers(init?.headers).get('Authorization');
        const text = input instanceof Request
          ? await input.clone().text()
          : await new Response(init?.body).text();
        trackerRequests.push({ authorization, body: JSON.parse(text) });
        return jsonResponse({ activeTaskIds: ['seasonal-available'] });
      }
      return upstream(input, init);
    });
    const response = await harness.getWorker().fetch('https://api.tarkovtracker.org/progress', {
      headers: { Authorization: 'Bearer SZN_workerd_test', 'User-Agent': 'RuntimeSmoke/1.0' },
    });
    expect(response.status).toBe(200);
    expect(trackerRequests).toMatchObject([
      {
        authorization: 'Bearer runtime-availability',
        body: { mode: 'seasonal', gameEdition: 1, progress: { level: 7 } },
      },
    ]);
    expect(unhandledUrls).toEqual([]);
    await expect(response.json()).resolves.toMatchObject({
      data: { tasksProgress: [{ id: 'seasonal-available', complete: false, active: true }] },
      meta: { self: 'runtime-user', taskAvailability: 'tracker' },
    });
  }, 30_000);
  it('reads Seasonal progress with task aliases enabled and an empty ledger', async () => {
    if (!harness) throw new Error('Test harness did not start');
    await harness.close();
    harness = makeHarness(true);
    await harness.listen();
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    vi.stubGlobal('fetch', createOutboundFetchMock(requests, unhandledUrls, emptyTaskIdAliases()));
    const response = await harness.getWorker().fetch('https://api.tarkovtracker.org/progress', {
      headers: { Authorization: 'Bearer SZN_workerd_test', 'User-Agent': 'RuntimeSmoke/1.0' },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: { tasksProgress: [], taskObjectivesProgress: [], playerLevel: 7 },
      meta: { self: 'runtime-user', taskAvailability: 'unavailable' },
    });
    expect(requests).toContainEqual({
      method: 'POST',
      url: `${SUPABASE_URL}/rest/v1/rpc/get_progress_task_id_aliases`,
    });
    expect(unhandledUrls).toEqual([]);
  }, 30_000);
  it.each([
    { resource: 'catalog', enableAliases: false, expectedLoads: 2 },
    { resource: 'alias manifest', enableAliases: true, expectedLoads: 1 },
  ])('shares $resource I/O across requests after the initiating client disconnects', async ({
    enableAliases,
    expectedLoads,
  }) => {
    if (!harness) throw new Error('Test harness did not start');
    if (enableAliases) {
      await harness.close();
      harness = makeHarness(true);
      await harness.listen();
    }
    const requests: OutboundRequest[] = [];
    const unhandledUrls: string[] = [];
    const outbound = createOutboundFetchMock(requests, unhandledUrls);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sharedRequests = 0;
    const sharedLoadsStarted = createCountLatch(expectedLoads);
    // Initiator + 8 followers have each issued their progress read upstream.
    const progressReadsStarted = createCountLatch(9);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input);
        const shared = enableAliases
          ? url.endsWith('/rpc/get_progress_task_id_aliases')
          : url.startsWith('https://json.tarkov.dev/');
        if (shared) {
          sharedRequests++;
          sharedLoadsStarted.arrive();
          await gate;
        }
        if (url.includes('/user_game_mode_progress?')) progressReadsStarted.arrive();
        return outbound(input, init);
      })
    );
    const headers = {
      Authorization: 'Bearer SZN_workerd_test',
      'User-Agent': 'RuntimeSmoke/1.0 (+https://example.com)',
    };
    const controller = new AbortController();
    const first = harness.getWorker().fetch('https://api.tarkovtracker.org/progress', {
      headers,
      signal: controller.signal,
    });
    const cancellation = first.then(
      () => 'completed',
      () => 'aborted'
    );
    const followers: Promise<unknown>[] = [];
    try {
      // The shared loads are registered and held upstream before any follower exists.
      await latchBeforeSettlement(sharedLoadsStarted.reached, [first]);
      const others = Array.from({ length: 8 }, () =>
        harness!.getWorker().fetch('https://api.tarkovtracker.org/progress', { headers })
      );
      followers.push(...others);
      // Every follower has passed auth and issued its progress read before the initiating
      // client disconnects.
      await latchBeforeSettlement(progressReadsStarted.reached, [first, ...others]);
      // No follower started a duplicate shared load before the disconnect.
      expect(sharedRequests).toBe(expectedLoads);
      controller.abort();
      expect(await cancellation).toBe('aborted');
      release();
      const responses = await Promise.all(others);
      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          success: true,
          meta: { self: 'runtime-user', taskAvailability: 'unavailable' },
        });
      }
      expect(sharedRequests).toBe(expectedLoads);
      expect(unhandledUrls).toEqual([]);
      expect(requests.some(({ url }) => url.includes('/rpc/get_progress_task_id_aliases'))).toBe(
        enableAliases
      );
    } finally {
      release();
      // Let followers finish before afterEach closes workerd, so a failure above is
      // not followed by teardown socket errors from still-open requests.
      await Promise.allSettled(followers);
    }
  }, 30_000);
});
