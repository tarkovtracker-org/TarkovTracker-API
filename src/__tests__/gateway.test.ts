import aliasFixture from '@tarkovtracker/progress-contracts/fixtures/task-id-aliases.json';
import branchFixture from '@tarkovtracker/progress-contracts/fixtures/task-failure-branches.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDailyDenials } from '../authentication';
import worker, { ApiGatewayRateLimiter } from '../index';
import { getHideoutStations, getTasks } from '../services/tarkov';
import { catalogMemoryCache, deleteMemoryCache, setMemoryCache } from '../utils/memory-cache';
import type { Env, GameMode } from '../types';
import { authResult, usageToday } from './auth-fixture';
const makeLimiter = (
  payload: { allowed: boolean; remaining: number; resetAt?: number } = {
    allowed: true,
    remaining: 10,
  }
) =>
  ({
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async () =>
        new Response(
          JSON.stringify({
            allowed: payload.allowed,
            remaining: payload.remaining,
            resetAt: payload.resetAt ?? Date.now() + 60000,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        ),
    }),
  }) as unknown as Env['API_GATEWAY_LIMITER'];
const BASE_ENV: Env = {
  API_GATEWAY_LIMITER: makeLimiter(),
  SUPABASE_URL: 'https://supabase.example',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  ALLOWED_ORIGIN: '*',
};
const buildRequest = (path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', 'TestClient/1.0 (+https://example.com)');
  }
  return new Request(`https://api.tarkovtracker.org${path}`, { ...init, headers });
};
const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
function mockAccountRequest(url: string, method = 'GET'): Response {
  const { origin, pathname } = new URL(url);
  if (origin === BASE_ENV.SUPABASE_URL) {
    if (method === 'POST' && pathname === '/rest/v1/rpc/record_api_gateway_accounting') {
      return jsonResponse({ ok: true });
    }
    if (method === 'POST' && pathname === '/rest/v1/rpc/record_api_request_activity') {
      return new Response(null, { status: 204 });
    }
  }
  return new Response('Not Found', { status: 404 });
}
type MergeRpcPayload = {
  p_user_id: string;
  p_field: 'pvp_data' | 'pve_data' | 'seasonal_data';
  p_task_completions: Record<string, Record<string, unknown>> | null;
  p_task_objectives: Record<string, Record<string, unknown>> | null;
  p_set: Record<string, unknown> | null;
};
// Mirrors the merge semantics of the merge_progress_data SQL function:
// an unmaterialized persistent row is seeded from its legacy column, then taskCompletions
// shallow-merge, taskObjectives per-key deep-merge, set top-level merge.
const applyMergeRpc = (
  current: Record<string, unknown>,
  payload: MergeRpcPayload,
  legacy?: Record<string, unknown> | null
): Record<string, unknown> => {
  const seeded =
    typeof current.level !== 'number' && typeof legacy?.level === 'number' ? legacy : current;
  const data = { ...seeded };
  if (payload.p_task_completions) {
    data.taskCompletions = {
      ...((data.taskCompletions as Record<string, unknown>) ?? {}),
      ...payload.p_task_completions,
    };
  }
  if (payload.p_task_objectives) {
    const objectives = {
      ...((data.taskObjectives as Record<string, Record<string, unknown>>) ?? {}),
    };
    for (const [key, value] of Object.entries(payload.p_task_objectives)) {
      objectives[key] = { ...(objectives[key] ?? {}), ...value };
    }
    data.taskObjectives = objectives;
  }
  if (payload.p_set) {
    Object.assign(data, payload.p_set);
  }
  return data;
};
type BaseFetchMockOptions = {
  onMerge?: (payload: MergeRpcPayload) => void;
  mergeResult?: string;
  mergeStore?: { data: Record<string, unknown> };
  tasks?: Array<Record<string, unknown>>;
  userProgress?: Record<string, unknown>;
  permissions?: string[];
  gameMode?: GameMode;
  tokenId?: string;
  tokenUserId?: string;
  /** Null serves the token through the v1 lookup, whose quota is kept by the Durable Object. */
  usage?: ReturnType<typeof usageToday> | null;
  teamRpc?: () => Response;
  teamId?: string | null;
  teamMembers?: string[];
  missingProgressUserIds?: string[];
};
const tasksWithRequirement = (status: string[]) => [
  { id: 'task-main', taskRequirements: [] },
  {
    id: 'task-dependent',
    taskRequirements: [{ task: 'task-main', status }],
  },
];
const createBaseFetchMock = ({
  onMerge,
  mergeResult,
  mergeStore,
  tasks = [{ id: 'unrelated', objectives: [{ id: 'obj-1' }] }],
  userProgress = {
    user_id: 'user-1',
    game_edition: 1,
    pvp_data: { taskCompletions: {} },
    pve_data: null,
  },
  permissions = ['WP'],
  gameMode = 'pvp',
  tokenId = authResult.token_id,
  tokenUserId = 'user-1',
  usage = usageToday(989, 89), // 10 left after this request on the free tier.
  teamRpc = () => jsonResponse({ code: 'PGRST202' }, 404),
  teamId = null,
  teamMembers = ['user-1', 'user-2'],
  missingProgressUserIds = [],
}: BaseFetchMockOptions = {}) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const v2Lookup = url.endsWith('/rest/v1/rpc/authenticate_api_token_v2');
    if (v2Lookup && !usage) return jsonResponse({ code: 'PGRST202' }, 404);
    if (v2Lookup || url.endsWith('/rest/v1/rpc/authenticate_api_token')) {
      return jsonResponse({
        ...authResult,
        token_id: tokenId,
        user_id: tokenUserId,
        permissions,
        game_mode: gameMode,
        ...(v2Lookup && usage),
      });
    }
    if (url.includes('/rest/v1/rpc/increment_token_usage')) {
      return jsonResponse({ ok: true });
    }
    if (url.includes('/rest/v1/rpc/get_progress_task_id_aliases')) return jsonResponse(aliasFixture);
    if (url.includes('/rest/v1/rpc/get_active_season_number')) {
      return jsonResponse(1);
    }
    if (url.includes('/rest/v1/rpc/merge_progress_data')) {
      const payload = JSON.parse(String(init?.body || '{}')) as MergeRpcPayload;
      onMerge?.(payload);
      const result = mergeResult ?? '1';
      if (mergeStore && Number(result) > 0) {
        const legacyField =
          payload.p_field === 'pvp_data' || payload.p_field === 'pve_data' ? payload.p_field : null;
        mergeStore.data = applyMergeRpc(
          mergeStore.data,
          payload,
          legacyField
            ? ((userProgress[legacyField] as Record<string, unknown> | null) ?? null)
            : null
        );
      }
      return new Response(result, { status: 200 });
    }
    if (url.includes('/rest/v1/user_system')) {
      return jsonResponse([{ user_id: 'user-1', pvp_team_id: teamId, pve_team_id: teamId }]);
    }
    if (url.endsWith('/rest/v1/rpc/read_api_team_progress')) return teamRpc();
    if (url.includes('/rest/v1/team_memberships')) {
      const select = new URL(url).searchParams.get('select');
      if (select === 'team_id') {
        return jsonResponse(teamId ? [{ team_id: teamId }] : []);
      }
      return jsonResponse(teamMembers.map((id) => ({ user_id: id })));
    }
    if (url.includes('/rest/v1/user_game_mode_progress')) {
      const parsedUrl = new URL(url);
      const userIdParam = parsedUrl.searchParams.get('user_id') ?? '';
      let requestedUserIds: string[];
      if (userIdParam.startsWith('eq.')) {
        requestedUserIds = [userIdParam.slice(3)];
      } else if (userIdParam.startsWith('in.(') && userIdParam.endsWith(')')) {
        requestedUserIds = userIdParam
          .slice(4, -1)
          .split(',')
          .map((value) => value.trim());
      } else {
        requestedUserIds = [String(userProgress.user_id)];
      }
      const modeField =
        gameMode === 'pve' ? 'pve_data' : gameMode === 'seasonal' ? 'seasonal_data' : 'pvp_data';
      const sourceProgress = userProgress.progress_data ?? {
        level: 1,
        ...((userProgress[modeField] as Record<string, unknown> | null) ?? {}),
      };
      return jsonResponse(
        requestedUserIds
          .filter((userId) => !missingProgressUserIds.includes(userId))
          .map((userId) => ({
            progress_data: {
              ...(typeof sourceProgress === 'object' && sourceProgress !== null
                ? sourceProgress
                : {}),
              displayName: `Member-${userId}`,
            },
            user_id: userId,
          }))
      );
    }
    if (url.includes('/rest/v1/user_progress')) {
      const parsedUrl = new URL(url);
      const selectParam = parsedUrl.searchParams.get('select') ?? '*';
      const selectedColumns = selectParam === '*' ? null : selectParam.split(',');
      const userIdParam = parsedUrl.searchParams.get('user_id') ?? '';
      let requestedUserIds: string[];
      if (userIdParam.startsWith('eq.')) {
        requestedUserIds = [userIdParam.slice(3)];
      } else if (userIdParam.startsWith('in.(') && userIdParam.endsWith(')')) {
        requestedUserIds = userIdParam
          .slice(4, -1)
          .split(',')
          .map((s) => s.trim());
      } else {
        requestedUserIds = [String(userProgress.user_id)];
      }
      const buildRow = (userId: string): Record<string, unknown> => {
        const base: Record<string, unknown> = { ...userProgress, user_id: userId };
        if (!selectedColumns) return base;
        const row: Record<string, unknown> = {};
        for (const col of selectedColumns) {
          if (col in base) row[col] = base[col];
        }
        return row;
      };
      return jsonResponse(requestedUserIds.map(buildRow));
    }
    const apiGameMode =
      gameMode === 'pve' ? 'pve' : gameMode === 'seasonal' ? 'pvp-season' : 'regular';
    if (url === `https://json.tarkov.dev/${apiGameMode}/tasks`) {
      return jsonResponse({
        data: {
          tasks: Object.fromEntries(
            tasks.map((task) => [
              String(task.id),
              { objectives: [], failConditions: [], taskRequirements: [], ...task },
            ])
          ),
        },
      });
    }
    if (url === `https://json.tarkov.dev/${apiGameMode}/hideout`) {
      return jsonResponse({ data: { stash: { id: 'stash', levels: [] } } });
    }
    return mockAccountRequest(url, init?.method);
  });
beforeEach(() => {
  clearDailyDenials();
  deleteMemoryCache('user-display:user-1');
  deleteMemoryCache('user-display:user-2');
  catalogMemoryCache.delete('tarkov:tasks:regular');
  catalogMemoryCache.delete('tarkov:tasks:pve');
  catalogMemoryCache.delete('tarkov:tasks:pvp-season');
  catalogMemoryCache.delete('tarkov:hideout:regular');
  catalogMemoryCache.delete('tarkov:hideout:pve');
  catalogMemoryCache.delete('tarkov:hideout:pvp-season');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('Unmocked fetch: missing test handler', { status: 500 }))
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const AUTH_HEADERS = { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' };
const postObjectiveRequest = (objectiveId: string, body: unknown) =>
  buildRequest(`/progress/task/objective/${objectiveId}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const postTaskRequest = (taskId: string, body: unknown) =>
  buildRequest(`/progress/task/${taskId}`, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const expectErrorResponse = async (res: Response, status: number, error: string) => {
  expect(res.status).toBe(status);
  const body = (await res.json()) as { success: boolean; error: string };
  expect(body.success).toBe(false);
  expect(body.error).toBe(error);
};
describe('api-gateway', () => {
  it('serves health without auth', async () => {
    const res = await worker.fetch(buildRequest('/health'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { service: string } };
    expect(body.success).toBe(true);
    expect(body.data.service).toBe('tarkovtracker-api');
  });
  it('serves OpenAPI spec on api host', async () => {
    const res = await worker.fetch(buildRequest('/openapi.json'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { openapi: string; info?: { title?: string } };
    expect(body.openapi).toBe('3.1.0');
    expect(body.info?.title).toBe('TarkovTracker API Gateway');
    expect(res.headers.get('Vary')).toContain('Origin');
  });
  it('returns 404 for openapi.json and /api/v2/openapi.json on non-api host', async () => {
    const apexOpenApi = await worker.fetch(
      new Request('https://tarkovtracker.org/openapi.json', { method: 'GET' }),
      BASE_ENV
    );
    expect(apexOpenApi.status).toBe(404);
    const legacyOpenApi = await worker.fetch(
      new Request('https://tarkovtracker.org/api/v2/openapi.json', { method: 'GET' }),
      BASE_ENV
    );
    expect(legacyOpenApi.status).toBe(404);
  });
  it('serves Scalar docs at api root', async () => {
    const res = await worker.fetch(buildRequest('/'), BASE_ENV);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Scalar.createApiReference');
    expect(res.headers.get('content-type')).toContain('text/html');
  });
  it('serves robots.txt without auth on api host', async () => {
    const res = await worker.fetch(buildRequest('/robots.txt'), BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    expect(text).toContain('User-agent: *');
    expect(text).toContain('Disallow: /');
    expect(text).toContain('Sitemap: https://tarkovtracker.org/sitemap.xml');
  });
  it('rejects missing bearer token', async () => {
    const res = await worker.fetch(buildRequest('/token', { method: 'GET' }), BASE_ENV);
    await expectErrorResponse(res, 401, 'Unauthorized');
  });
  it('rejects legacy tt_ prefixed tokens without a token lookup', async () => {
    const fetchMock = createBaseFetchMock({ permissions: ['GP'] });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/token', { method: 'GET', headers: { Authorization: 'Bearer tt_abc123' } }),
      BASE_ENV
    );
    await expectErrorResponse(res, 401, 'Invalid token format');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects a token whose prefix contradicts its stored game mode', async () => {
    const fetchMock = createBaseFetchMock({ permissions: ['GP'], gameMode: 'pve' });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress', { method: 'GET', headers: { Authorization: 'Bearer PVP_abc123' } }),
      BASE_ENV
    );
    await expectErrorResponse(res, 401, 'Token game mode mismatch');
    expect(
      fetchMock.mock.calls.some((call) => String(call[0]).includes('/rest/v1/user_progress'))
    ).toBe(false);
  });
  it('rejects requests with a missing User-Agent header', async () => {
    const res = await worker.fetch(
      new Request('https://api.tarkovtracker.org/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      BASE_ENV
    );
    const body = (await res.json()) as { success: boolean; error: string };
    expect(res.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain('User-Agent must be 5-200 characters');
  });
  it('rejects requests with a too-short User-Agent header', async () => {
    const res = await worker.fetch(
      buildRequest('/token', { method: 'GET', headers: { 'User-Agent': 'ab' } }),
      BASE_ENV
    );
    const body = (await res.json()) as { success: boolean; error: string };
    expect(res.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toContain('User-Agent must be 5-200 characters');
  });
  it('rejects requests with an oversized User-Agent header', async () => {
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'User-Agent': 'x'.repeat(201) },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain('User-Agent must be 5-200 characters');
  });
  it('returns 404 for legacy /api/v2 routes on non-api hosts', async () => {
    const res = await worker.fetch(
      new Request('https://tarkovtracker.org/api/v2/progress', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(404);
    const withoutSlash = await worker.fetch(
      new Request('https://tarkovtracker.org/api/v2', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    expect(withoutSlash.status).toBe(404);
  });
  it('returns 404 for OPTIONS on legacy routes on non-api hosts', async () => {
    const res = await worker.fetch(
      new Request('https://tarkovtracker.org/api/v2/progress', {
        method: 'OPTIONS',
      }),
      BASE_ENV
    );
    expect(res.status).toBe(404);
  });
  it('returns 204 for OPTIONS on /health on non-api hosts', async () => {
    const res = await worker.fetch(
      new Request('https://tarkovtracker.org/health', {
        method: 'OPTIONS',
      }),
      BASE_ENV
    );
    expect(res.status).toBe(204);
  });
  it('returns 404 for legacy /api routes without /v2 prefix on non-api hosts', async () => {
    const res = await worker.fetch(
      new Request('https://tarkovtracker.org/api/progress', {
        method: 'GET',
        headers: {
          Authorization: 'Bearer PVP_abc123',
          'User-Agent': 'TestClient/1.0 (+https://example.com)',
        },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(404);
  });
  it('serves /api/v2 prefixed routes on api subdomain as path alias', async () => {
    const res = await worker.fetch(
      new Request('https://api.tarkovtracker.org/api/v2/progress', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    await expectErrorResponse(res, 401, 'Unauthorized');
  });
  it('serves canonical /health on both hosts but rejects /api/v2/health without auth', async () => {
    const apexHealth = await worker.fetch(
      new Request('https://tarkovtracker.org/health', { method: 'GET' }),
      BASE_ENV
    );
    expect(apexHealth.status).toBe(200);
    const legacyApexHealth = await worker.fetch(
      new Request('https://tarkovtracker.org/api/v2/health', { method: 'GET' }),
      BASE_ENV
    );
    expect(legacyApexHealth.status).toBe(404);
  });
  it('serves api routes and public endpoints on loopback dev hosts (localhost, 127.0.0.1)', async () => {
    const localHealth = await worker.fetch(
      new Request('http://localhost:8787/health', { method: 'GET' }),
      BASE_ENV
    );
    expect(localHealth.status).toBe(200);
    const localOpenApi = await worker.fetch(
      new Request('http://localhost:8787/openapi.json', { method: 'GET' }),
      BASE_ENV
    );
    expect(localOpenApi.status).toBe(200);
    const localProgress = await worker.fetch(
      new Request('http://localhost:8787/progress', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    await expectErrorResponse(localProgress, 401, 'Unauthorized');
    const localAliased = await worker.fetch(
      new Request('http://localhost:8787/api/v2/progress', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    await expectErrorResponse(localAliased, 401, 'Unauthorized');
    const ipProgress = await worker.fetch(
      new Request('http://127.0.0.1:8787/progress', {
        method: 'GET',
        headers: { 'User-Agent': 'TestClient/1.0 (+https://example.com)' },
      }),
      BASE_ENV
    );
    await expectErrorResponse(ipProgress, 401, 'Unauthorized');
  });
  it('returns token info for valid token', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      success: true,
      token: 'PVP_abc123',
      owner: 'user-1',
      permissions: ['GP'],
      note: 'test',
      calls: 0,
      gameMode: 'pvp',
    });
  });
  it('exposes rate-limit headers on successful responses', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('1000');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
    expect(res.headers.get('Retry-After')).toBeNull();
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain('X-RateLimit-Remaining');
  });
  it('returns Retry-After and rate-limit headers on 429', async () => {
    const resetAt = Date.now() + 30_000;
    const env: Env = {
      ...BASE_ENV,
      API_GATEWAY_LIMITER: makeLimiter({ allowed: false, remaining: 0, resetAt }),
    };
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'], usage: null }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      env
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('X-RateLimit-Limit')).toBe('1000');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(res.headers.get('X-RateLimit-Reset')).toBe(String(Math.ceil(resetAt / 1000)));
    const retryAfter = Number(res.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(31);
  });
  describe('level updates and quota response contracts', () => {
    const levelRequest = (segment: string, mode?: GameMode) =>
      buildRequest(`/progress/level/${segment}`, {
        method: 'POST',
        headers: mode === undefined ? undefined : { Authorization: bearerForMode(mode) },
      });
    const quotaHeaders = ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'];
    it.each([
      ['PT409', 409, 'Seasonal tracking is paused'],
      ['23505', 500, 'Internal server error'],
    ] as const)(
      'handles database write conflict %s with quota headers',
      async (code, status, message) => {
        const upstream = createBaseFetchMock({ gameMode: 'seasonal' });
        vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).endsWith('/rest/v1/rpc/merge_progress_data')
            ? jsonResponse({ code }, 409)
            : upstream(input, init)
        );
        const result = await worker.fetch(levelRequest('15', 'seasonal'), BASE_ENV);
        await expectErrorResponse(result, status, message);
        for (const header of quotaHeaders) expect(result.headers.get(header)).toMatch(/^\d+$/);
      }
    );
    it.each([
      ['pvp', '1', 1, 'pvp_data'],
      ['pve', '79', 79, 'pve_data'],
      ['seasonal', '%31', 1, 'seasonal_data'],
    ] as const)('updates %s levels through the correct field', async (mode, segment, level, field) => {
      const onMerge = vi.fn();
      vi.stubGlobal('fetch', createBaseFetchMock({ gameMode: mode, onMerge }));
      const result = await worker.fetch(levelRequest(segment, mode), BASE_ENV);
      expect(result.status).toBe(200);
      await expect(result.json()).resolves.toMatchObject({ data: { level } });
      expect(onMerge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ p_field: field, p_set: { level } })
      );
      for (const header of quotaHeaders) expect(result.headers.get(header)).toMatch(/^\d+$/);
    });
    it.each(['0', '80', '-1', 'abc', '1.5', '%20', '1%20', '1%0A', '1x', '%ZZ'])(
      'rejects an admitted invalid level %s with quota headers',
      async (segment) => {
        const onMerge = vi.fn();
        vi.stubGlobal('fetch', createBaseFetchMock({ onMerge }));
        const result = await worker.fetch(levelRequest(segment, 'pvp'), BASE_ENV);
        expect(result.status).toBe(400);
        await expect(result.json()).resolves.toMatchObject({
          error: 'Invalid level value (must be 1-79)',
        });
        for (const header of quotaHeaders) expect(result.headers.get(header)).toMatch(/^\d+$/);
        expect(onMerge).not.toHaveBeenCalled();
      }
    );
    it('runs authentication, permission and quota checks before level validation', async () => {
      const onMerge = vi.fn();
      vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'], onMerge }));
      expect((await worker.fetch(levelRequest('%ZZ'), BASE_ENV)).status).toBe(401);
      expect((await worker.fetch(levelRequest('%ZZ', 'pvp'), BASE_ENV)).status).toBe(403);
      vi.stubGlobal('fetch', createBaseFetchMock({ onMerge, usage: usageToday(0, 100) }));
      const response = await worker.fetch(levelRequest('%ZZ', 'pvp'), BASE_ENV);
      expect(response.status).toBe(429);
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
      expect(onMerge).not.toHaveBeenCalled();
    });
    it('preserves quota headers when a write fails after admission', async () => {
      vi.stubGlobal('fetch', createBaseFetchMock({ mergeResult: '0' }));
      const response = await worker.fetch(levelRequest('1', 'pvp'), BASE_ENV);
      expect(response.status).toBe(500);
      for (const header of quotaHeaders) expect(response.headers.get(header)).toMatch(/^\d+$/);
    });
    it('omits quota headers on 500 responses before admission or when quota fails open', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 503 })));
      const before = await worker.fetch(levelRequest('1', 'pvp'), BASE_ENV);
      expect(before.status).toBe(500);
      vi.stubGlobal('fetch', createBaseFetchMock({ mergeResult: '0', usage: null }));
      const failOpen = await worker.fetch(levelRequest('1', 'pvp'), {
        ...BASE_ENV,
        API_GATEWAY_LIMITER: makeLimiter({ allowed: true, remaining: -1 }),
      });
      expect(failOpen.status).toBe(500);
      for (const header of quotaHeaders) {
        expect(before.headers.get(header)).toBeNull();
        expect(failOpen.headers.get(header)).toBeNull();
      }
    });
    it('publishes quota headers on every authenticated success and the objective response minimum', async () => {
      const response = await worker.fetch(buildRequest('/openapi.json'), BASE_ENV);
      expect(response.status).toBe(200);
      type Operation = { responses: Record<string, { headers?: Record<string, unknown> }> };
      const spec = await response.json<{
        paths: Record<string, Record<string, Operation>>;
        components: { schemas: Record<string, unknown> };
      }>();
      const endpoints = [
        ['get', '/token'],
        ['get', '/progress'],
        ['get', '/team/progress'],
        ['post', '/progress/level/{level}'],
        ['post', '/progress/task/{taskId}'],
        ['post', '/progress/task/objective/{objectiveId}'],
        ['post', '/progress/tasks'],
      ];
      for (const [method, path] of endpoints) {
        expect(Object.keys(spec.paths[path][method].responses['200'].headers ?? {})).toEqual(
          expect.arrayContaining(quotaHeaders)
        );
      }
      expect(spec.components.schemas.UpdateObjectiveResponse).toMatchObject({
        properties: { data: { properties: { count: { minimum: 0 } } } },
      });
    });
  });
  it.each([
    ['single completed prerequisite', 'complete', '/progress/task/task-main', 'completed'],
    ['batch accepted prerequisite', 'active', '/progress/tasks', 'active'],
  ])(
    'does not persist an unrequested successor when a %s unlocks it',
    async (_label, requiredState, path, state) => {
      let mergePayload: MergeRpcPayload | null = null;
      const fetchMock = createBaseFetchMock({
        onMerge: (payload) => {
          mergePayload = payload;
        },
        tasks: tasksWithRequirement([requiredState]),
      });
      vi.stubGlobal('fetch', fetchMock);
      const body = path === '/progress/tasks' ? [{ id: 'task-main', state }] : { state };
      const res = await worker.fetch(
        buildRequest(path, {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify(body),
        }),
        BASE_ENV
      );
      expect(res.status).toBe(200);
      expect(mergePayload).not.toBeNull();
      const payload = mergePayload as unknown as MergeRpcPayload;
      expect(payload.p_task_completions).toHaveProperty('task-main');
      expect(payload.p_task_completions).not.toHaveProperty('task-dependent');
      expect(payload.p_set?.lastApiUpdate).toMatchObject({
        tasks: [{ id: 'task-main', state }],
      });
    }
  );
  it('writes the canonical active state for a single task update', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        onMerge: (payload) => {
          mergePayload = payload;
        },
        tasks: [
          {
            id: 'task-main',
            name: 'Main Task',
            factionName: 'Any',
            objectives: [],
            taskRequirements: [],
          },
        ],
      })
    );
    const res = await worker.fetch(postTaskRequest('task-main', { state: 'active' }), BASE_ENV);
    expect(res.status).toBe(200);
    const payload = mergePayload as unknown as MergeRpcPayload;
    expect(payload.p_task_completions?.['task-main']).toMatchObject({
      active: true,
      complete: false,
      failed: false,
    });
    expect(payload.p_set?.lastApiUpdate).toMatchObject({
      tasks: [{ id: 'task-main', state: 'active' }],
    });
  });
  it.each([
    ['single', '/progress/task/task-main'],
    ['batch', '/progress/tasks'],
  ] as const)('preserves an active successor on a repeated active %s update', async (_, path) => {
    let mergePayload: MergeRpcPayload | null = null;
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        onMerge: (payload) => {
          mergePayload = payload;
        },
        tasks: tasksWithRequirement(['active']),
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: {
            taskCompletions: {
              'task-main': { active: true, complete: false, failed: false, timestamp: 1 },
              'task-dependent': { active: true, complete: false, failed: false, timestamp: 2 },
            },
          },
          pve_data: null,
        },
      })
    );
    const body =
      path === '/progress/tasks' ? [{ id: 'task-main', state: 'active' }] : { state: 'active' };
    const res = await worker.fetch(
      buildRequest(path, {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify(body),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const payload = mergePayload as unknown as MergeRpcPayload;
    expect(payload.p_task_completions?.['task-dependent']).toBeUndefined();
  });
  it.each([
    ['completed', 'single', '/progress/task/task-main'],
    ['failed', 'single', '/progress/task/task-main'],
    ['completed', 'batch', '/progress/tasks'],
    ['failed', 'batch', '/progress/tasks'],
  ] as const)(
    'preserves a %s successor during an active-to-completed %s update',
    async (successorState, pathKind, path) => {
      let mergePayload: MergeRpcPayload | null = null;
      const successor =
        successorState === 'completed'
          ? { active: false, complete: true, failed: false, timestamp: 2 }
          : { active: false, complete: true, failed: true, timestamp: 2 };
      vi.stubGlobal(
        'fetch',
        createBaseFetchMock({
          onMerge: (payload) => {
            mergePayload = payload;
          },
          tasks: [
            { id: 'task-main', taskRequirements: [] },
            {
              id: 'task-dependent',
              taskRequirements: [{ task: 'task-main', status: ['active'] }],
            },
          ],
          userProgress: {
            user_id: 'user-1',
            game_edition: 1,
            pvp_data: {
              taskCompletions: {
                'task-main': { active: true, complete: false, failed: false, timestamp: 1 },
                'task-dependent': successor,
              },
            },
            pve_data: null,
          },
        })
      );
      const body =
        pathKind === 'batch' ? [{ id: 'task-main', state: 'completed' }] : { state: 'completed' };
      const res = await worker.fetch(
        buildRequest(path, {
          method: 'POST',
          headers: AUTH_HEADERS,
          body: JSON.stringify(body),
        }),
        BASE_ENV
      );
      expect(res.status).toBe(200);
      const payload = mergePayload as unknown as MergeRpcPayload;
      expect(payload.p_task_completions?.['task-dependent']).toBeUndefined();
    }
  );
  it('skips lastApiUpdate for idempotent single task updates', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: [
        {
          id: 'task-main',
          name: 'Main Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [],
        },
      ],
      userProgress: {
        user_id: 'user-1',
        game_edition: 1,
        pvp_data: {
          taskCompletions: { 'task-main': { complete: true, failed: false, timestamp: 1 } },
        },
        pve_data: null,
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress/task/task-main', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'completed' }),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(mergePayload).not.toBeNull();
    const payload = mergePayload as unknown as MergeRpcPayload;
    expect(payload.p_set).toBeNull();
  });
  it('preserves explicit dependent task states in batch updates', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: [
        {
          id: 'task-main',
          name: 'Main Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [],
        },
        {
          id: 'task-dependent',
          name: 'Dependent Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [{ task: 'task-main', status: ['active'] }],
        },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { id: 'task-main', state: 'active' },
          { id: 'task-dependent', state: 'active' },
        ]),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(mergePayload).not.toBeNull();
    const payload = mergePayload as unknown as MergeRpcPayload;
    const taskCompletions = payload.p_task_completions as Record<
      string,
      { active?: boolean; complete?: boolean; failed?: boolean; timestamp?: number }
    > | null;
    expect(taskCompletions?.['task-main']?.complete).toBe(false);
    expect(taskCompletions?.['task-main']?.failed).toBe(false);
    expect(taskCompletions?.['task-main']?.active).toBe(true);
    expect(taskCompletions?.['task-dependent']?.complete).toBe(false);
    expect(taskCompletions?.['task-dependent']?.failed).toBe(false);
    expect(taskCompletions?.['task-dependent']?.active).toBe(true);
  });
  it('lists only explicitly requested batch tasks and preserves dependent progress', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const task = (id: string, requires?: string) => ({
      id,
      name: id,
      factionName: 'Any',
      objectives: [],
      taskRequirements: requires ? [{ task: requires, status: ['complete'] }] : [],
    });
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: [task('task-a'), task('task-dependent', 'task-a'), task('task-b')],
      userProgress: {
        user_id: 'user-1',
        game_edition: 1,
        pvp_data: {
          taskCompletions: { 'task-dependent': { complete: true, failed: false, timestamp: 1 } },
        },
        pve_data: null,
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { id: 'task-a', state: 'completed' },
          { id: 'task-b', state: 'completed' },
        ]),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const payload = mergePayload as unknown as MergeRpcPayload;
    const lastApiUpdate = payload.p_set?.lastApiUpdate as { tasks: unknown[]; taskCount?: number };
    expect(lastApiUpdate.tasks).toEqual([
      { id: 'task-a', state: 'completed' },
      { id: 'task-b', state: 'completed' },
    ]);
    expect(lastApiUpdate.taskCount).toBeUndefined();
    expect(payload.p_task_completions).not.toHaveProperty('task-dependent');
  });
  it('caps lastApiUpdate tasks and records the total count', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const ids = Array.from({ length: 25 }, (_, index) => `task-${index}`);
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: ids.map((id) => ({
        id,
        name: id,
        factionName: 'Any',
        objectives: [],
        taskRequirements: [],
      })),
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify(ids.map((id) => ({ id, state: 'completed' }))),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const payload = mergePayload as unknown as MergeRpcPayload;
    const lastApiUpdate = payload.p_set?.lastApiUpdate as {
      tasks: Array<{ id: string }>;
      taskCount?: number;
    };
    expect(lastApiUpdate.tasks.map((entry) => entry.id)).toEqual(ids.slice(0, 20));
    expect(lastApiUpdate.taskCount).toBe(25);
    expect(Object.keys(payload.p_task_completions ?? {})).toHaveLength(25);
  });
  it.each([false, true])(
    'skips lastApiUpdate for idempotent batch task updates (intermediate update: %s)',
    async (intermediate) => {
      let mergePayload: MergeRpcPayload | null = null;
      const fetchMock = createBaseFetchMock({
        onMerge: (payload) => {
          mergePayload = payload;
        },
        tasks: [
          {
            id: 'task-main',
            name: 'Main Task',
            factionName: 'Any',
            objectives: [],
            taskRequirements: [],
          },
          {
            id: 'task-second',
            name: 'Second Task',
            factionName: 'Any',
            objectives: [],
            taskRequirements: [],
          },
        ],
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: {
            taskCompletions: {
              'task-main': { complete: true, failed: false, timestamp: 1 },
              'task-second': { complete: false, failed: false, timestamp: 1 },
            },
          },
          pve_data: null,
        },
      });
      vi.stubGlobal('fetch', fetchMock);
      const res = await worker.fetch(
        buildRequest('/progress/tasks', {
          method: 'POST',
          headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
          body: JSON.stringify([
            { id: 'task-main', state: 'completed' },
            ...(intermediate ? [{ id: 'task-second', state: 'active' }] : []),
            { id: 'task-second', state: 'uncompleted' },
          ]),
        }),
        BASE_ENV
      );
      expect(res.status).toBe(200);
      expect(mergePayload).not.toBeNull();
      const payload = mergePayload as unknown as MergeRpcPayload;
      expect(payload.p_set).toBeNull();
    }
  );
  it('rejects POST /progress/tasks with malformed JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: '{not json',
      }),
      BASE_ENV
    );
    await expectErrorResponse(res, 400, 'Invalid JSON body');
  });
  it.each([
    ['empty array', '[]'],
    ['empty object', '{}'],
    ['whitespace-only task id', JSON.stringify([{ id: '   ', state: 'completed' }])],
  ])('rejects POST /progress/tasks with %s', async (_name, body) => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body,
      }),
      BASE_ENV
    );
    await expectErrorResponse(res, 400, 'Invalid request body');
  });
  describe('progress write bounds', () => {
    const limit = 256 * 1024;
    const expectValidationHeaders = (response: Response) => {
      expect(response.headers.get('X-RateLimit-Limit')).toBe('100');
      expect(response.headers.get('X-RateLimit-Remaining')).toBe('10');
      expect(response.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    };
    const batchRequest = (body: unknown) =>
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify(body),
      });
    const streamRequest = (
      path: string,
      chunks: Uint8Array[],
      headers: Record<string, string> = {}
    ) => {
      const cancel = vi.fn();
      let index = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (index < chunks.length) controller.enqueue(chunks[index++]);
            else controller.close();
          },
          cancel,
        },
        { highWaterMark: 0 }
      );
      const init: RequestInit & { duplex: 'half' } = {
        method: 'POST',
        headers: { ...AUTH_HEADERS, ...headers },
        body: stream,
        duplex: 'half',
      };
      return { request: buildRequest(path, init), cancel, readChunks: () => index };
    };
    it.each([
      '/progress/tasks',
      '/progress/task/known',
      '/progress/task/objective/known-objective',
    ])(
      'rejects actual streamed bytes over the limit on %s before parsing or upstream work',
      async (path) => {
        const onMerge = vi.fn();
        const fetchMock = createBaseFetchMock({ onMerge });
        vi.stubGlobal('fetch', fetchMock);
        const { request, cancel, readChunks } = streamRequest(
          path,
          [new Uint8Array(limit).fill(32), new Uint8Array([32]), new Uint8Array([32])],
          { 'Content-Length': '1' }
        );
        const json = vi.spyOn(request, 'json');
        const response = await worker.fetch(request, BASE_ENV);
        await expectErrorResponse(response, 413, 'Request body exceeds 262144 bytes');
        expectValidationHeaders(response);
        expect(json).not.toHaveBeenCalled();
        expect(cancel).toHaveBeenCalledOnce();
        expect(readChunks()).toBe(2);
        expect(onMerge).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('json.tarkov.dev'))).toBe(
          false
        );
      }
    );
    it.each([undefined, '1', 'invalid'])(
      'counts UTF-8 bytes without trusting Content-Length %s',
      async (contentLength) => {
        vi.stubGlobal('fetch', createBaseFetchMock());
        const body = JSON.stringify([
          { id: 'known', state: 'completed', padding: 'é'.repeat(limit / 2) },
        ]);
        expect(body.length).toBeLessThan(limit);
        const chunks = [new TextEncoder().encode(body)];
        const { request } = streamRequest(
          '/progress/tasks',
          chunks,
          contentLength === undefined ? {} : { 'Content-Length': contentLength }
        );
        const response = await worker.fetch(request, BASE_ENV);
        expect(response.status).toBe(413);
        expectValidationHeaders(response);
      }
    );
    it('accepts exactly the byte boundary and split UTF-8 characters', async () => {
      const onMerge = vi.fn();
      vi.stubGlobal('fetch', createBaseFetchMock({ onMerge, tasks: [{ id: 'known' }] }));
      const base = JSON.stringify([{ id: 'known', state: 'completed', padding: 'é' }]);
      const encoded = new TextEncoder().encode(base);
      const body = new TextEncoder().encode(base + ' '.repeat(limit - encoded.byteLength));
      const split = encoded.indexOf(0xc3) + 1;
      const { request } = streamRequest('/progress/tasks', [
        body.slice(0, split),
        body.slice(split),
      ]);
      const response = await worker.fetch(request, BASE_ENV);
      expect(response.status).toBe(200);
      expect(onMerge).toHaveBeenCalledOnce();
    });
    it.each(['array', 'map'])(
      'rejects 1001 %s entries before catalog reads or persistence',
      async (form) => {
        const onMerge = vi.fn();
        const body =
          form === 'array'
            ? Array.from({ length: 1001 }, () => ({ id: 'known', state: 'completed' }))
            : Object.fromEntries(
                Array.from({ length: 1001 }, (_, index) => [`task-${index}`, 'completed'])
              );
        const tasks =
          form === 'array' ? [{ id: 'known' }] : Object.keys(body).map((id) => ({ id }));
        const fetchMock = createBaseFetchMock({ onMerge, tasks });
        vi.stubGlobal('fetch', fetchMock);
        const response = await worker.fetch(batchRequest(body), BASE_ENV);
        await expectErrorResponse(response, 400, 'Batch exceeds 1000 task updates');
        expectValidationHeaders(response);
        expect(onMerge).not.toHaveBeenCalled();
        expect(fetchMock.mock.calls.some(([url]) => String(url).includes('json.tarkov.dev'))).toBe(
          false
        );
      }
    );
    it('enumerates only own task-map properties', async () => {
      const onMerge = vi.fn();
      vi.stubGlobal('fetch', createBaseFetchMock({ onMerge, tasks: [{ id: 'known' }] }));
      Object.defineProperty(Object.prototype, 'inherited-task', {
        value: 'completed',
        enumerable: true,
        configurable: true,
        writable: true,
      });
      try {
        const response = await worker.fetch(batchRequest({ known: 'completed' }), BASE_ENV);
        expect(response.status).toBe(200);
        expect(onMerge).toHaveBeenCalledOnce();
        expect(Object.keys(onMerge.mock.calls[0][0].p_task_completions)).toEqual(['known']);
      } finally {
        Reflect.deleteProperty(Object.prototype, 'inherited-task');
      }
    });
    it('publishes non-whitespace OpenAPI ID patterns', async () => {
      const response = await worker.fetch(buildRequest('/openapi.json'), BASE_ENV);
      const spec = (await response.json()) as {
        components: {
          schemas: {
            BatchTaskUpdateItem: { properties: { id: { pattern: string } } };
            LegacyTaskUpdateMap: { propertyNames: { pattern: string } };
          };
        };
      };
      for (const pattern of [
        spec.components.schemas.BatchTaskUpdateItem.properties.id.pattern,
        spec.components.schemas.LegacyTaskUpdateMap.propertyNames.pattern,
      ]) {
        expect(new RegExp(pattern).test('task-1')).toBe(true);
        expect(new RegExp(pattern).test('   ')).toBe(false);
      }
    });
    it.each(['array', 'map'])(
      'accepts exactly 1000 %s entries, counting duplicate array IDs',
      async (form) => {
        const ids = Array.from({ length: 1000 }, (_, index) =>
          form === 'array' ? 'known' : `task-${index}`
        );
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, tasks: [...new Set(ids)].map((id) => ({ id })) })
        );
        const body =
          form === 'array'
            ? ids.map((id) => ({ id, state: 'completed' }))
            : Object.fromEntries(ids.map((id) => [id, 'completed']));
        const response = await worker.fetch(batchRequest(body), BASE_ENV);
        expect(response.status).toBe(200);
        expect(onMerge).toHaveBeenCalledOnce();
      }
    );
    it.each(['array', 'map', 'task', 'objective'])(
      'rejects a 65-character known ID in the %s form',
      async (form) => {
        const id = 'x'.repeat(65);
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, tasks: [{ id, objectives: [{ id }] }] })
        );
        const request =
          form === 'array'
            ? batchRequest([{ id, state: 'completed' }])
            : form === 'map'
              ? batchRequest({ [id]: 'completed' })
              : form === 'task'
                ? postTaskRequest(id, { state: 'completed' })
                : postObjectiveRequest(id, { count: 1 });
        const response = await worker.fetch(request, BASE_ENV);
        expect(response.status).toBe(400);
        expectValidationHeaders(response);
        expect(onMerge).not.toHaveBeenCalled();
      }
    );
    it.each(['task', 'objective'])(
      'rejects a padded decoded URL ID over 64 characters for %s',
      async (form) => {
        const id = 'x'.repeat(63);
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, tasks: [{ id, objectives: [{ id }] }] })
        );
        const paddedId = encodeURIComponent(` ${id} `);
        const request =
          form === 'task'
            ? postTaskRequest(paddedId, { state: 'completed' })
            : postObjectiveRequest(paddedId, { count: 1 });
        const response = await worker.fetch(request, BASE_ENV);
        await expectErrorResponse(
          response,
          400,
          `Invalid ${form === 'task' ? 'task' : 'objective'} ID in URL (maximum 64 characters)`
        );
        expectValidationHeaders(response);
        expect(onMerge).not.toHaveBeenCalled();
      }
    );
    it.each(['task', 'objective'])(
      'accepts a padded decoded URL ID at exactly 64 characters for %s',
      async (form) => {
        const id = 'x'.repeat(62);
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, tasks: [{ id, objectives: [{ id }] }] })
        );
        const paddedId = encodeURIComponent(` ${id} `);
        const request =
          form === 'task'
            ? postTaskRequest(paddedId, { state: 'completed' })
            : postObjectiveRequest(paddedId, { count: 1 });
        const response = await worker.fetch(request, BASE_ENV);
        expect(response.status).toBe(200);
        expectValidationHeaders(response);
        expect(onMerge).toHaveBeenCalledOnce();
      }
    );
    it.each(['pvp', 'pve', 'seasonal'] as const)(
      'preserves known 64-character IDs, array/map batches and objective writes in %s',
      async (gameMode) => {
        const id = 'x'.repeat(64);
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, gameMode, tasks: [{ id, objectives: [{ id }] }] })
        );
        const prefix = gameMode === 'pvp' ? 'PVP' : gameMode === 'pve' ? 'PVE' : 'SZN';
        const requests = [
          batchRequest([{ id, state: 'failed' }]),
          batchRequest({ [id]: 'uncompleted' }),
          postTaskRequest(id, { state: 'completed' }),
          postObjectiveRequest(id, { state: 'uncompleted', count: 2 }),
        ];
        for (const request of requests) {
          request.headers.set('Authorization', `Bearer ${prefix}_abc123`);
          const response = await worker.fetch(request, BASE_ENV);
          expect(response.status).toBe(200);
          await response.arrayBuffer();
        }
        expect(onMerge).toHaveBeenCalledTimes(4);
        for (const [payload] of onMerge.mock.calls)
          expect(payload.p_field).toBe(`${gameMode}_data`);
      }
    );
    it.each(['array', 'map', 'task', 'objective'])(
      'rejects unknown IDs in the %s form without partial persistence, even when already stored',
      async (form) => {
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({
            onMerge,
            tasks: [{ id: 'known', objectives: [{ id: 'known-objective' }] }],
            userProgress: {
              user_id: 'user-1',
              pvp_data: {
                taskCompletions: { invented: { complete: true } },
                taskObjectives: { invented: { count: 1 } },
              },
            },
          })
        );
        const request =
          form === 'array'
            ? batchRequest([
                { id: 'known', state: 'completed' },
                { id: 'invented', state: 'completed' },
              ])
            : form === 'map'
              ? batchRequest({ known: 'completed', invented: 'completed' })
              : form === 'task'
                ? postTaskRequest('invented', { state: 'completed' })
                : postObjectiveRequest('invented', { count: 1 });
        const response = await worker.fetch(request, BASE_ENV);
        await expectErrorResponse(
          response,
          400,
          form === 'objective'
            ? 'Unknown objective ID for token game mode'
            : 'Unknown task ID for token game mode'
        );
        expectValidationHeaders(response);
        expect(onMerge).not.toHaveBeenCalled();
      }
    );
    it.each(['pvp', 'pve', 'seasonal'] as const)(
      'rejects IDs outside the %s catalog through route aliases',
      async (gameMode) => {
        const onMerge = vi.fn();
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({ onMerge, gameMode, tasks: [{ id: `${gameMode}-known` }] })
        );
        const prefix = gameMode === 'pvp' ? 'PVP' : gameMode === 'pve' ? 'PVE' : 'SZN';
        for (const id of ['foreign-mode-id', '__proto__', 'constructor']) {
          const request = buildRequest('/api/v2/progress/tasks', {
            method: 'POST',
            headers: { ...AUTH_HEADERS, Authorization: `Bearer ${prefix}_abc123` },
            body: JSON.stringify({ [id]: 'completed' }),
          });
          const response = await worker.fetch(request, BASE_ENV);
          expect(response.status).toBe(400);
          expectValidationHeaders(response);
        }
        expect(onMerge).not.toHaveBeenCalled();
      }
    );
    it('rejects objective writes with 503 when the catalog is unavailable', async () => {
      const onMerge = vi.fn();
      const baseFetch = createBaseFetchMock({ onMerge });
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).includes('json.tarkov.dev')
          ? Promise.resolve(new Response('Unavailable', { status: 503 }))
          : baseFetch(input, init)
      );
      const response = await worker.fetch(postObjectiveRequest('obj-1', { count: 1 }), BASE_ENV);
      expect(response.status).toBe(503);
      expectValidationHeaders(response);
      expect(onMerge).not.toHaveBeenCalled();
    });
    it.each(['unauthenticated', 'forbidden', 'over quota'])(
      'does not read or decode the body when %s',
      async (condition) => {
        vi.stubGlobal(
          'fetch',
          createBaseFetchMock({
            permissions: condition === 'forbidden' ? ['GP'] : ['WP'],
            usage: usageToday(0, condition === 'over quota' ? 100 : 0),
          })
        );
        const { request, readChunks } = streamRequest('/progress/tasks', [
          new Uint8Array(limit + 1),
        ]);
        if (condition === 'unauthenticated')
          request.headers.set('Authorization', 'Bearer tt_invalid');
        const response = await worker.fetch(request, BASE_ENV);
        expect(response.status).toBe(
          condition === 'unauthenticated' ? 401 : condition === 'forbidden' ? 403 : 429
        );
        expect(readChunks()).toBe(0);
        await request.body?.cancel();
      }
    );
  });
  it('returns an error when the merge RPC matches no progress row', async () => {
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        mergeResult: '0',
        tasks: [
          {
            id: 'task-main',
            name: 'Main Task',
            factionName: 'Any',
            objectives: [],
            taskRequirements: [],
          },
        ],
      })
    );
    const res = await worker.fetch(postTaskRequest('task-main', { state: 'completed' }), BASE_ENV);
    await expectErrorResponse(res, 500, 'Internal server error');
  });
  it('does not lose unrelated keys when two writers merge concurrently', async () => {
    // Both writers read the same stale snapshot (GET always returns the
    // original row), but merges apply server-side to shared state, so
    // neither write clobbers the other's task.
    const mergeStore: { data: Record<string, unknown> } = {
      data: { level: 5, taskCompletions: {} },
    };
    const tasks = ['task-a', 'task-b'].map((id) => ({
      id,
      name: id,
      factionName: 'Any',
      objectives: [],
      taskRequirements: [],
    }));
    vi.stubGlobal('fetch', createBaseFetchMock({ mergeStore, tasks }));
    const [resA, resB] = await Promise.all([
      worker.fetch(postTaskRequest('task-a', { state: 'completed' }), BASE_ENV),
      worker.fetch(postTaskRequest('task-b', { state: 'completed' }), BASE_ENV),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    const taskCompletions = mergeStore.data.taskCompletions as Record<
      string,
      { complete?: boolean }
    >;
    expect(taskCompletions['task-a']?.complete).toBe(true);
    expect(taskCompletions['task-b']?.complete).toBe(true);
    expect(mergeStore.data.level).toBe(5);
  });
  it('returns progress for valid token', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/rest/v1/rpc/authenticate_api_token_v2')) {
        return jsonResponse({ ...authResult, ...usageToday() });
      }
      if (url.includes('/rest/v1/rpc/increment_token_usage')) {
        return jsonResponse({ ok: true });
      }
      if (url.includes('/rest/v1/user_game_mode_progress')) {
        return jsonResponse([
          {
            user_id: 'user-1',
            progress_data: {
              level: 10,
              pmcFaction: 'USEC',
              displayName: 'Tester',
              taskObjectives: { 'obj-1': { complete: false, count: 0, timestamp: 1 } },
              taskCompletions: { 'task-1': { complete: true, failed: false, timestamp: 1 } },
              hideoutParts: { 'part-1': { complete: false, count: 0 } },
              hideoutModules: { 'module-1': { complete: false } },
              traders: {},
              skills: {},
              prestigeLevel: 0,
              skillOffsets: {},
            },
          },
        ]);
      }
      if (url.includes('/rest/v1/user_progress')) {
        return jsonResponse([{ user_id: 'user-1', game_edition: 1 }]);
      }
      if (url === 'https://json.tarkov.dev/regular/tasks') {
        return jsonResponse({
          data: {
            tasks: {
              'task-1': {
                id: 'task-1',
                name: 'Task One',
                factionName: 'Any',
                objectives: [{ id: 'obj-1', type: 'find', count: 2 }],
                failConditions: [],
                taskRequirements: [],
              },
            },
          },
        });
      }
      if (url === 'https://json.tarkov.dev/regular/hideout') {
        return jsonResponse({
          data: {
            'station-1': {
              id: 'station-1',
              levels: [
                {
                  id: 'module-1',
                  level: 1,
                  itemRequirements: [{ id: 'part-1', count: 1 }],
                },
              ],
            },
          },
        });
      }
      return mockAccountRequest(url, init?.method);
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: {
        userId: string;
        tasksProgress: Array<Record<string, unknown>>;
        taskObjectivesProgress: Array<Record<string, unknown>>;
        hideoutPartsProgress: Array<Record<string, unknown>>;
      };
    };
    expect(body.success).toBe(true);
    expect(body.data.userId).toBe('user-1');
    const task = body.data.tasksProgress[0] as Record<string, unknown>;
    expect('failed' in task).toBe(false);
    expect('invalid' in task).toBe(false);
    const objective = body.data.taskObjectivesProgress[0] as Record<string, unknown>;
    expect('count' in objective).toBe(false);
    expect('invalid' in objective).toBe(false);
    const hideoutPart = body.data.hideoutPartsProgress[0] as Record<string, unknown>;
    expect('count' in hideoutPart).toBe(false);
  });
  it('rejects POST /progress/task with URL-encoded whitespace ID', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('%20%20', { state: 'completed' }), BASE_ENV);
    await expectErrorResponse(res, 400, 'Missing task ID in URL');
  });
  it('rejects POST /progress/task with malformed encoded ID', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('%E0%A4%A', { state: 'completed' }), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid task ID in URL');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
  });
  it('rejects POST /progress/task with malformed JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', '{not json'), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid JSON body');
  });
  it('rejects POST /progress/task with null JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', 'null'), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid request body (expected object)');
  });
  it('rejects POST /progress/task with array JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', '[]'), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid request body (expected object)');
  });
  it('rejects POST /progress/task with invalid state and echoes the value', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', { state: 'foo' }), BASE_ENV);
    await expectErrorResponse(
      res,
      400,
      'Invalid state "foo" (must be active, completed, uncompleted, or failed)'
    );
  });
  it('rejects POST /progress/task when state is not a string', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', { state: 123 }), BASE_ENV);
    await expectErrorResponse(
      res,
      400,
      'Invalid state "123" (must be active, completed, uncompleted, or failed)'
    );
  });
  it.each([
    { state: { toString: null }, display: '[object]' },
    { state: [{ toString: null }], display: '[array]' },
  ])('rejects an unstringifiable task state: $display', async ({ state, display }) => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postTaskRequest('task-1', { state }), BASE_ENV);
    await expectErrorResponse(
      res,
      400,
      `Invalid state "${display}" (must be active, completed, uncompleted, or failed)`
    );
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
  });
  it('accepts POST /progress/task with URL-encoded valid task ID', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: [
        {
          id: 'task-main',
          name: 'Main Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [],
        },
      ],
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      postTaskRequest('task-main%20', { state: 'completed' }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(mergePayload).not.toBeNull();
    const taskCompletions = (mergePayload as unknown as MergeRpcPayload)
      .p_task_completions as Record<string, { complete?: boolean }> | null;
    expect(taskCompletions?.['task-main']?.complete).toBe(true);
  });
  it('rejects POST /progress/task/objective with URL-encoded whitespace ID', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      postObjectiveRequest('%20%20', { state: 'completed' }),
      BASE_ENV
    );
    await expectErrorResponse(res, 400, 'Missing objective ID in URL');
  });
  it('rejects POST /progress/task/objective with malformed encoded ID', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      postObjectiveRequest('%E0%A4%A', { state: 'completed' }),
      BASE_ENV
    );
    await expectErrorResponse(res, 400, 'Invalid objective ID in URL');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
  });
  it('authenticates before decoding malformed-URL task writes', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      buildRequest('/progress/task/%E0%A4%A', {
        method: 'POST',
        headers: { Authorization: 'Bearer tt_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'completed' }),
      }),
      BASE_ENV
    );
    await expectErrorResponse(res, 401, 'Invalid token format');
  });
  it('authenticates before decoding malformed-URL objective writes', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(
      buildRequest('/progress/task/objective/%E0%A4%A', {
        method: 'POST',
        headers: { Authorization: 'Bearer tt_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'completed' }),
      }),
      BASE_ENV
    );
    await expectErrorResponse(res, 401, 'Invalid token format');
  });
  it('returns 429 (not 400) on malformed-URL writes when the daily quota is exceeded', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ usage: usageToday(0, 100) }));
    const res = await worker.fetch(postTaskRequest('%E0%A4%A', { state: 'completed' }), BASE_ENV);
    expect(res.status).toBe(429);
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0');
  });
  it('rejects POST /progress/task/objective with malformed JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', '{not json'), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid JSON body');
  });
  it('rejects POST /progress/task/objective with array JSON body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', '[]'), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid request body (expected object)');
  });
  it('rejects POST /progress/task/objective without state or count', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', {}), BASE_ENV);
    await expectErrorResponse(res, 400, 'Must provide state or count');
  });
  it('rejects POST /progress/task/objective with invalid state and echoes the value', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', { state: 'foo' }), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid state "foo" (must be completed or uncompleted)');
  });
  it('rejects POST /progress/task/objective when state is not a string', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', { state: 123 }), BASE_ENV);
    await expectErrorResponse(res, 400, 'Invalid state "123" (must be completed or uncompleted)');
  });
  it.each([
    { state: { toString: null }, display: '[object]' },
    { state: [{ toString: null }], display: '[array]' },
  ])('rejects an unstringifiable objective state: $display', async ({ state, display }) => {
    vi.stubGlobal('fetch', createBaseFetchMock());
    const res = await worker.fetch(postObjectiveRequest('obj-1', { state }), BASE_ENV);
    await expectErrorResponse(
      res,
      400,
      `Invalid state "${display}" (must be completed or uncompleted)`
    );
    expect(res.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(res.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
  });
  it.each([-1, 0, 3])(
    'objective count %s agrees with the served OpenAPI constraint',
    async (count) => {
      let mergePayload: MergeRpcPayload | null = null;
      vi.stubGlobal(
        'fetch',
        createBaseFetchMock({
          onMerge: (payload) => {
            mergePayload = payload;
          },
        })
      );
      const specResponse = await worker.fetch(buildRequest('/openapi.json'), BASE_ENV);
      const spec = (await specResponse.json()) as {
        components: {
          schemas: {
            ObjectiveUpdateRequest: {
              properties: { count: { type: string; minimum: number } };
            };
          };
        };
      };
      const constraint = spec.components.schemas.ObjectiveUpdateRequest.properties.count;
      expect(constraint).toMatchObject({ type: 'number', minimum: 0 });
      const res = await worker.fetch(postObjectiveRequest('obj-1', { count }), BASE_ENV);
      expect(res.status).toBe(count >= constraint.minimum ? 200 : 400);
      if (count < 0) {
        await expectErrorResponse(res, 400, 'Invalid count (must be a non-negative number)');
        expect(mergePayload).toBeNull();
      } else {
        expect(mergePayload).toMatchObject({
          p_task_objectives: { 'obj-1': { count } },
        });
      }
    }
  );
  it('accepts POST /progress/task/objective with URL-encoded valid objective ID', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      postObjectiveRequest('obj-1%20', { state: 'completed' }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(mergePayload).not.toBeNull();
    const taskObjectives = (mergePayload as unknown as MergeRpcPayload).p_task_objectives as Record<
      string,
      { complete?: boolean }
    > | null;
    expect(taskObjectives?.['obj-1']?.complete).toBe(true);
  });
  it('objective count-only update does not carry stale complete state', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const fetchMock = createBaseFetchMock({
      onMerge: (payload) => {
        mergePayload = payload;
      },
      userProgress: {
        user_id: 'user-1',
        game_edition: 1,
        pvp_data: { taskObjectives: { 'obj-1': { complete: true, count: 0, timestamp: 1 } } },
        pve_data: null,
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(postObjectiveRequest('obj-1', { count: 5 }), BASE_ENV);
    expect(res.status).toBe(200);
    const objectives = (mergePayload as unknown as MergeRpcPayload).p_task_objectives as Record<
      string,
      Record<string, unknown>
    > | null;
    expect(objectives?.['obj-1']?.count).toBe(5);
    expect('complete' in (objectives?.['obj-1'] ?? {})).toBe(false);
  });
  const bearerForMode = (mode: GameMode) =>
    `Bearer ${mode === 'seasonal' ? 'SZN' : mode.toUpperCase()}_abc123`;
  const progressRequest = (mode: GameMode = 'pvp', headers: Record<string, string> = {}) =>
    buildRequest('/progress', {
      method: 'GET',
      headers: { Authorization: bearerForMode(mode), ...headers },
    });
  const findModeProgressRequest = (fetchMock: ReturnType<typeof vi.fn>): URL | undefined => {
    const requestUrl = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .find((url) => url.includes('/rest/v1/user_game_mode_progress'));
    return requestUrl ? new URL(requestUrl) : undefined;
  };
  it.each([
    ['pvp', 0, 'user_id,game_edition'],
    ['pve', 0, 'user_id,game_edition'],
    ['seasonal', 1, 'user_id,game_edition'],
  ] as const)(
    'loads the normalized %s progress row for its season',
    async (mode, expectedSeason, expectedMetadataSelect) => {
      const fetchMock = createBaseFetchMock({ permissions: ['GP'], gameMode: mode });
      vi.stubGlobal('fetch', fetchMock);
      const res = await worker.fetch(progressRequest(mode), BASE_ENV);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { userId: string }; meta: { self: string } };
      expect(body.meta).toEqual({ self: 'user-1', taskAvailability: 'unavailable' });
      expect(body.data.userId).toBe(body.meta.self);
      const requestUrl = findModeProgressRequest(fetchMock as unknown as ReturnType<typeof vi.fn>);
      expect(requestUrl?.searchParams.get('game_mode')).toBe(`eq.${mode}`);
      expect(requestUrl?.searchParams.get('season_number')).toBe(`eq.${expectedSeason}`);
      expect(requestUrl?.searchParams.get('select')).toBe('user_id,progress_data');
      const metadataRequest = fetchMock.mock.calls
        .map((call) => new URL(String(call[0])))
        .find((url) => url.pathname.endsWith('/rest/v1/user_progress'));
      expect(metadataRequest?.searchParams.get('select')).toBe(expectedMetadataSelect);
    }
  );
  it('defaults missing normalized progress without reading legacy progress', async () => {
    const fetchMock = createBaseFetchMock({
      gameMode: 'pvp',
      missingProgressUserIds: ['user-1'],
      permissions: ['GP'],
      userProgress: {
        game_edition: 3,
        pvp_data: { displayName: 'Legacy Player', level: 37, taskCompletions: {} },
        user_id: 'user-1',
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(progressRequest('pvp'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { displayName: string; gameEdition: number; playerLevel: number };
    };
    expect(body.data).toMatchObject({
      gameEdition: 3,
      playerLevel: 1,
    });
  });
  it('does not use legacy progress as the task transition diff base', async () => {
    let mergePayload: MergeRpcPayload | null = null;
    const mergeStore: { data: Record<string, unknown> } = { data: { taskCompletions: {} } };
    const fetchMock = createBaseFetchMock({
      mergeStore,
      onMerge: (payload) => {
        mergePayload = payload;
      },
      tasks: [
        {
          id: 'task-main',
          name: 'Main Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [],
        },
        {
          id: 'task-other',
          name: 'Other Task',
          factionName: 'Any',
          objectives: [],
          taskRequirements: [],
        },
      ],
      userProgress: {
        game_edition: 1,
        progress_data: { taskCompletions: {} },
        pve_data: null,
        pvp_data: {
          displayName: 'Legacy Player',
          level: 37,
          taskCompletions: {
            'task-main': { complete: true, failed: false, timestamp: 1 },
            'task-other': { complete: true, failed: false, timestamp: 2 },
          },
        },
        user_id: 'user-1',
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/progress/task/task-main', {
        method: 'POST',
        headers: { Authorization: 'Bearer PVP_abc123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'completed' }),
      }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const payload = mergePayload as unknown as MergeRpcPayload;
    // A legacy completion must not suppress a new normalized task transition.
    expect(payload.p_task_completions?.['task-main']).toMatchObject({ complete: true });
    expect(payload.p_set?.lastApiUpdate).toBeDefined();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('select=pvp_data'))).toBe(
      false
    );
    // The RPC seeds the unmaterialized row from the legacy column, so nothing is lost.
    expect(mergeStore.data).toMatchObject({
      displayName: 'Legacy Player',
      level: 37,
    });
    const storedCompletions = mergeStore.data.taskCompletions as Record<
      string,
      { complete?: boolean }
    >;
    expect(storedCompletions['task-main']?.complete).toBe(true);
    expect(storedCompletions['task-other']?.complete).toBe(true);
  });
  it('defaults unmaterialized normalized progress without reading legacy progress', async () => {
    const fetchMock = createBaseFetchMock({
      gameMode: 'pvp',
      permissions: ['GP'],
      userProgress: {
        game_edition: 3,
        progress_data: { taskCompletions: {} },
        pvp_data: { displayName: 'Legacy Player', level: 37, taskCompletions: {} },
        user_id: 'user-1',
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(progressRequest('pvp'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { playerLevel: number } };
    expect(body.data.playerLevel).toBe(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('select=pvp_data'))).toBe(
      false
    );
  });
  it('retains account edition when a team member has no active mode progress row', async () => {
    const fetchMock = createBaseFetchMock({
      permissions: ['TP'],
      gameMode: 'seasonal',
      teamId: 'team-1',
      teamMembers: ['user-1', 'user-2'],
      missingProgressUserIds: ['user-2'],
      userProgress: { user_id: 'user-1', game_edition: 4 },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(teamProgressRequest('seasonal'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ gameEdition: number; userId: string }> };
    const byUser = new Map(body.data.map((entry) => [entry.userId, entry.gameEdition]));
    expect(byUser.get('user-1')).toBe(4);
    expect(byUser.get('user-2')).toBe(4);
  });
  it('returns each team member own trader standing', async () => {
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        permissions: ['TP'],
        teamId: 'team-1',
        teamMembers: ['user-1', 'user-2'],
        // user-2 has no stored progress, so copying user-1's standing to it would fail.
        missingProgressUserIds: ['user-2'],
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: {
            taskCompletions: {},
            traders: { '54cb50c76803fa8b248b4571': { level: 2, reputation: 0.27 } },
          },
        },
      })
    );
    const res = await worker.fetch(teamProgressRequest('pvp'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ tradersProgress: unknown; userId: string }>;
    };
    const byUser = new Map(body.data.map((entry) => [entry.userId, entry.tradersProgress]));
    expect(byUser.get('user-1')).toEqual([
      { id: '54cb50c76803fa8b248b4571', level: 2, reputation: 0.27 },
    ]);
    expect(byUser.get('user-2')).toEqual([]);
  });
  it('defaults missing normalized team progress without reading legacy progress', async () => {
    const fetchMock = createBaseFetchMock({
      gameMode: 'pve',
      missingProgressUserIds: ['user-2'],
      permissions: ['TP'],
      teamId: 'team-1',
      teamMembers: ['user-1', 'user-2'],
      userProgress: {
        game_edition: 2,
        pve_data: { displayName: 'Legacy Teammate', level: 31, taskCompletions: {} },
        user_id: 'user-1',
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(teamProgressRequest('pve'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ displayName: string; playerLevel: number; userId: string }>;
    };
    expect(body.data.find((entry) => entry.userId === 'user-2')).toMatchObject({
      playerLevel: 1,
    });
    const editionRequest = fetchMock.mock.calls
      .map((call) => new URL(String(call[0])))
      .find((url) => url.pathname.endsWith('/rest/v1/user_progress'));
    expect(editionRequest?.searchParams.get('select')).toBe('user_id,game_edition');
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/rest/v1/user_progress'))
    ).toHaveLength(1);
  });
  it.each([
    ['pvp', 'user_id,game_edition'],
    ['pve', 'user_id,game_edition'],
    ['seasonal', 'user_id,game_edition'],
  ] as const)(
    'narrows the solo team-progress edition select for %s',
    async (mode, expectedEditionSelect) => {
      const fetchMock = createBaseFetchMock({
        permissions: ['TP'],
        gameMode: mode,
        teamId: null,
        userProgress: { user_id: 'user-1', game_edition: 5 },
      });
      vi.stubGlobal('fetch', fetchMock);
      const res = await worker.fetch(teamProgressRequest(mode), BASE_ENV);
      expect(res.status).toBe(200);
      const editionRequest = fetchMock.mock.calls
        .map((call) => new URL(String(call[0])))
        .find((url) => url.pathname.endsWith('/rest/v1/user_progress'));
      expect(editionRequest?.searchParams.get('select')).toBe(expectedEditionSelect);
    }
  );
  it.each(['pvp', 'pve'] as const)(
    'defaults legacy-only solo team progress for %s',
    async (mode) => {
      const fetchMock = createBaseFetchMock({
        permissions: ['TP'],
        gameMode: mode,
        teamId: null,
        missingProgressUserIds: ['user-1'],
        userProgress: {
          user_id: 'user-1',
          game_edition: 5,
          pvp_data: { level: 42, displayName: 'Legacy Solo' },
          pve_data: { level: 42, displayName: 'Legacy Solo' },
        },
      });
      vi.stubGlobal('fetch', fetchMock);
      const response = await worker.fetch(teamProgressRequest(mode), BASE_ENV);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: Array<{ playerLevel: number; gameEdition: number }>;
      };
      expect(body.data).toEqual([expect.objectContaining({ playerLevel: 1, gameEdition: 5 })]);
      const metadataRequests = fetchMock.mock.calls
        .map(([url]) => new URL(String(url)))
        .filter((url) => url.pathname.endsWith('/rest/v1/user_progress'));
      expect(metadataRequests).toHaveLength(1);
      expect(metadataRequests[0]?.searchParams.get('select')).toBe('user_id,game_edition');
    }
  );
  it('retains account edition in solo fallback without an active mode progress row', async () => {
    const fetchMock = createBaseFetchMock({
      permissions: ['TP'],
      gameMode: 'seasonal',
      teamId: null,
      missingProgressUserIds: ['user-1'],
      userProgress: { user_id: 'user-1', game_edition: 5 },
    });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(teamProgressRequest('seasonal'), BASE_ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ gameEdition: number; userId: string }> };
    expect(body.data).toEqual([expect.objectContaining({ gameEdition: 5, userId: 'user-1' })]);
  });
  const teamProgressRequest = (mode: GameMode = 'pvp', headers: Record<string, string> = {}) =>
    buildRequest('/team/progress', {
      method: 'GET',
      headers: { Authorization: bearerForMode(mode), ...headers },
    });
  const teamCaller = 'aaaaaaaa-0000-0000-0000-000000000001';
  it.each(['pvp', 'pve', 'seasonal'] as const)(
    'rechecks one %s snapshot per poll and skips the payload digest on a warm 304',
    async (mode) => {
      const caller = {
        user_id: teamCaller,
        game_edition: 2,
        progress_data: { level: 20, displayName: ' Stored ' },
        fallback_display_name: 'Ignored',
      };
      const other = {
        user_id: 'bbbbbbbb-0000-0000-0000-000000000002',
        game_edition: 5,
        progress_data: null,
        fallback_display_name: 'Teammate',
      };
      let snapshot = { revision: '1'.repeat(32), members: [caller, other] };
      const usage = usageToday(989);
      const upstream = createBaseFetchMock({
        permissions: ['TP'], gameMode: mode, tokenUserId: teamCaller, usage,
        teamRpc: () => jsonResponse(snapshot),
      });
      vi.stubGlobal('fetch', upstream);
      const first = await worker.fetch(teamProgressRequest(mode), BASE_ENV);
      expect(first.status).toBe(200);
      const bytes = await first.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const etag = `W/"${Buffer.from(digest).subarray(0, 16).toString('hex')}"`;
      expect(first.headers.get('ETag')).toBe(etag);
      expect(JSON.parse(new TextDecoder().decode(bytes))).toMatchObject({
        data: [
          { userId: teamCaller, displayName: 'Stored', playerLevel: 20, gameEdition: 2 },
          { userId: other.user_id, displayName: 'Teammate', playerLevel: 1, gameEdition: 5 },
        ],
        meta: { self: teamCaller, hiddenTeammates: [] },
      });
      const poll = () => teamProgressRequest(mode, { 'If-None-Match': `"old", ${etag.slice(2)}` });
      const hash = vi.spyOn(crypto.subtle, 'digest');
      try {
        usage.daily_reads++;
        const next = await worker.fetch(poll(), BASE_ENV);
        expect(next.status).toBe(304);
        expect(await next.text()).toBe('');
        expect(next.headers.get('ETag')).toBe(etag);
        expect(next.headers.get('Cache-Control')).toBe('private, max-age=15');
        expect(next.headers.get('Vary')).toBe('Accept-Encoding, Authorization, Origin');
        expect(next.headers.get('X-RateLimit-Limit')).toBe('1000');
        expect(next.headers.get('X-RateLimit-Remaining')).toBe('9');
        expect(next.headers.get('X-RateLimit-Reset')).toMatch(/^\d+$/);
        expect(hash).toHaveBeenCalledTimes(1); // Only authentication hashes the token.
      } finally {
        hash.mockRestore();
      }
      snapshot = { revision: '2'.repeat(32), members: [caller] };
      const solo = await worker.fetch(poll(), BASE_ENV);
      expect(solo.status).toBe(200);
      expect(solo.headers.get('ETag')).not.toBe(etag);
      expect(await solo.json()).toMatchObject({ data: [{ userId: teamCaller }] });
      const calls = upstream.mock.calls.filter(([url]) => String(url).endsWith('/rpc/read_api_team_progress'));
      expect(calls).toHaveLength(3);
      for (const [, init] of calls) {
        expect(init?.method).toBe('POST');
        expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
        expect(JSON.parse(String(init?.body))).toEqual({ p_user_id: teamCaller, p_game_mode: mode });
      }
      expect(upstream.mock.calls.map(([url]) => String(url)).join('\n')).not.toMatch(
        /team_memberships|user_game_mode_progress|user_progress|get_active_season_number|\/auth\/v1\//
      );
    }
  );
  it('does not turn an RPC failure into a 304 or a legacy read', async () => {
    const upstream = createBaseFetchMock({
      permissions: ['TP'], tokenUserId: teamCaller,
      teamRpc: () => jsonResponse({ code: 'PGRST202' }, 500),
    });
    vi.stubGlobal('fetch', upstream);
    const result = await worker.fetch(teamProgressRequest('pvp', { 'If-None-Match': '*' }), BASE_ENV);
    await expectErrorResponse(result, 500, 'Internal server error');
    expect(result.headers.get('X-RateLimit-Remaining')).toBe('10');
    expect(upstream.mock.calls.some(([url]) => String(url).includes('team_memberships'))).toBe(false);
  });
  it('falls back to the auth display name for a legacy non-string teammate name', async () => {
    const baseFetch = createBaseFetchMock({
      permissions: ['TP'],
      teamId: 'team-1',
      teamMembers: ['user-1', 'user-2'],
    });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/user_game_mode_progress')) {
        return jsonResponse([
          { user_id: 'user-1', progress_data: { displayName: 'Teammate', level: 6 } },
          { user_id: 'user-2', progress_data: { displayName: 42, level: 7 } },
        ]);
      }
      if (url.pathname.endsWith('/auth/v1/admin/users/user-2')) {
        return jsonResponse({ user_metadata: { full_name: 'Recovered Name' } });
      }
      return baseFetch(input, init);
    });
    const response = await worker.fetch(teamProgressRequest(), BASE_ENV);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      data: [
        { userId: 'user-1', displayName: 'Teammate', playerLevel: 6 },
        { userId: 'user-2', displayName: 'Recovered Name', playerLevel: 7 },
      ],
    });
  });
  it('keeps team order and the ETag stable across membership response order changes', async () => {
    const baseFetch = createBaseFetchMock({ permissions: ['TP'], teamId: 'team-1' });
    const orders: Array<string | null> = [];
    const reversed = ['user-2', 'user-1'];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/team_memberships') && url.searchParams.has('team_id')) {
        orders.push(url.searchParams.get('order'));
        const ids = orders.length === 1 ? reversed : [...reversed].reverse();
        return jsonResponse(ids.map((user_id) => ({ user_id })));
      }
      return baseFetch(input, init);
    });
    const first = await worker.fetch(teamProgressRequest(), BASE_ENV);
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    const next = await worker.fetch(teamProgressRequest('pvp', { 'If-None-Match': etag! }), BASE_ENV);
    expect(next.status).toBe(304);
    expect(next.headers.get('ETag')).toBe(etag);
    await expect(first.json()).resolves.toMatchObject({
      data: [{ userId: 'user-1' }, { userId: 'user-2' }],
      meta: { self: 'user-1' },
    });
    expect(orders).toEqual(['user_id.asc', 'user_id.asc']);
  });
  const metadataCases = [
    { provider: 'email', metadata: { full_name: 'QA Member' }, expected: 'QA Member' },
    { provider: 'discord', metadata: { name: 'Legacy#1234' }, expected: 'Legacy' },
    {
      provider: 'twitch',
      metadata: { preferred_username: 'streamer', full_name: 'Streamer Name' },
      expected: 'Streamer Name',
    },
  ];
  for (const mode of ['pvp', 'pve', 'seasonal'] as const) {
    it.each(
      metadataCases.flatMap((scenario) =>
        (['team', 'personal'] as const).map((first) => ({ ...scenario, first }))
      )
    )(
      `shares provider metadata after $first progress warms the cache (${mode}, $provider)`,
      async ({ provider, metadata, expected, first }) => {
        const baseFetch = createBaseFetchMock({
          permissions: ['GP', 'TP'],
          gameMode: mode,
          teamId: 'team-1',
        });
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname.includes('/auth/v1/admin/users/')) {
            return jsonResponse({
              email: 'qa@example.invalid',
              app_metadata: { provider },
              user_metadata: metadata,
            });
          }
          if (url.pathname.endsWith('/rest/v1/user_game_mode_progress')) {
            const filter = url.searchParams.get('user_id') ?? '';
            const ids = filter.startsWith('eq.') ? [filter.slice(3)] : ['user-1', 'user-2'];
            return jsonResponse(ids.map((id) => ({ user_id: id, progress_data: { level: 1 } })));
          }
          return baseFetch(input, init);
        });
        vi.stubGlobal('fetch', fetchMock);
        const order = first === 'team' ? ['team', 'personal'] : ['personal', 'team'];
        for (const kind of order) {
          const request = kind === 'team' ? teamProgressRequest(mode) : progressRequest(mode);
          const res = await worker.fetch(request, BASE_ENV);
          expect(res.status).toBe(200);
          const body = (await res.json()) as {
            data: { displayName: string } | Array<{ displayName: string }>;
          };
          const rows = Array.isArray(body.data) ? body.data : [body.data];
          expect(rows).toHaveLength(kind === 'team' ? 2 : 1);
          expect(rows.map((row) => row.displayName)).toEqual(rows.map(() => expected));
        }
        expect(
          fetchMock.mock.calls.filter(([url]) => String(url).includes('/auth/v1/admin/users/'))
        ).toHaveLength(2);
      }
    );
  }
  it.each([
    ['pvp', 0],
    ['pve', 0],
    ['seasonal', 1],
  ] as const)(
    'loads normalized team progress for %s and its season',
    async (mode, expectedSeason) => {
      const fetchMock = createBaseFetchMock({
        permissions: ['TP'],
        gameMode: mode,
        teamId: 'team-1',
        teamMembers: ['user-1', 'user-2'],
      });
      vi.stubGlobal('fetch', fetchMock);
      const res = await worker.fetch(teamProgressRequest(mode), BASE_ENV);
      expect(res.status).toBe(200);
      const requestUrl = findModeProgressRequest(fetchMock as unknown as ReturnType<typeof vi.fn>);
      expect(requestUrl?.searchParams.get('game_mode')).toBe(`eq.${mode}`);
      expect(requestUrl?.searchParams.get('season_number')).toBe(`eq.${expectedSeason}`);
      // Verify per-member mapping: each member gets their own row's displayName.
      const body = (await res.json()) as {
        data: Array<{ userId: string; displayName: string }>;
      };
      const byUser = new Map(body.data.map((d) => [d.userId, d.displayName]));
      expect(byUser.get('user-1')).toBe('Member-user-1');
      expect(byUser.get('user-2')).toBe('Member-user-2');
    }
  );
  it.each([
    ['pvp', 0],
    ['pve', 0],
    ['seasonal', 1],
  ] as const)(
    'loads normalized solo fallback progress for %s and its season',
    async (mode, expectedSeason) => {
      const fetchMock = createBaseFetchMock({
        permissions: ['TP'],
        gameMode: mode,
        teamId: null,
      });
      vi.stubGlobal('fetch', fetchMock);
      const res = await worker.fetch(teamProgressRequest(mode), BASE_ENV);
      expect(res.status).toBe(200);
      const requestUrl = findModeProgressRequest(fetchMock as unknown as ReturnType<typeof vi.fn>);
      expect(requestUrl?.searchParams.get('game_mode')).toBe(`eq.${mode}`);
      expect(requestUrl?.searchParams.get('season_number')).toBe(`eq.${expectedSeason}`);
    }
  );
  const manyCompletions = Object.fromEntries(
    Array.from({ length: 80 }, (_, i) => [
      `task-${i}`,
      { complete: true, failed: false, timestamp: 1 },
    ])
  );
  it.each([false, true])(
    'projects Tracker availability in standard progress (revisioned: %s)',
    async (revisioned) => {
      const progress = {
        level: 10,
        taskCompletions: {
          recorded: { complete: false, active: true },
          finished: { complete: true },
        },
      };
      const fallbackFetch = createBaseFetchMock({
        permissions: ['GP'],
        userProgress: { user_id: 'user-1', pvp_data: progress },
      });
      const projection = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ activeTaskIds: ['eligible'] }))
        .mockResolvedValueOnce(jsonResponse({ activeTaskIds: [] }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith('/_internal/map-quest-availability')) return projection();
        if (String(input).endsWith('/rest/v1/rpc/read_api_progress_v2')) {
          return jsonResponse({
            tasks_require_trader_levels: true,
            revision: 'fixture-revision',
            unchanged: Boolean(JSON.parse(String(init?.body)).p_known_revision),
            game_edition: 1,
            progress_data: progress,
          });
        }
        return fallbackFetch(input, init);
      });
      vi.stubGlobal('fetch', fetchMock);
      const env = {
        ...BASE_ENV,
        MAP_AVAILABILITY_SERVICE_TOKEN: 'fixture-token',
        PROGRESS_READ_REVISION_ENABLED: String(revisioned),
      };
      const response = await worker.fetch(progressRequest(), env);
      expect(response.status).toBe(200);
      const projected = (await response.json()) as {
        meta: { taskAvailability: string };
        data: { tasksProgress: unknown[] };
      };
      expect(projected.meta).toEqual({ self: 'user-1', taskAvailability: 'tracker' });
      expect(projected.data.tasksProgress).toEqual([
        { id: 'recorded', complete: false },
        { id: 'finished', complete: true },
        { id: 'eligible', complete: false, active: true },
      ]);
      const second = await worker.fetch(
        progressRequest('pvp', { 'If-None-Match': response.headers.get('ETag')! }),
        env
      );
      expect(second.status).toBe(200);
      expect(second.headers.get('ETag')).not.toBe(response.headers.get('ETag'));
      expect(await second.json()).toMatchObject({
        meta: { taskAvailability: 'tracker' },
        data: { tasksProgress: [{ id: 'recorded', complete: false }, { id: 'finished', complete: true }] },
      });
      const outage = await worker.fetch(progressRequest(), env);
      expect(outage.status).toBe(200);
      const saved = (await outage.json()) as {
        meta: { taskAvailability: string };
        data: { tasksProgress: Array<{ active?: boolean }> };
      };
      expect(saved.meta.taskAvailability).toBe('unavailable');
      expect(saved.data.tasksProgress).toEqual([
        { id: 'recorded', complete: false },
        { id: 'finished', complete: true },
      ]);
      expect(projection).toHaveBeenCalledTimes(3);
    }
  );
  it('sets ETag, private Cache-Control, and Vary on GET /progress', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(progressRequest(), BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=15');
    expect(res.headers.get('Vary')).toBe('Accept-Encoding, Authorization, Origin');
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain('ETag');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('If-None-Match');
  });
  it('returns 304 with rate-limit headers when If-None-Match matches', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const first = await worker.fetch(progressRequest(), BASE_ENV);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    const second = await worker.fetch(progressRequest('pvp', { 'If-None-Match': etag! }), BASE_ENV);
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
    expect(second.headers.get('ETag')).toBe(etag);
    expect(second.headers.get('X-RateLimit-Limit')).toBe('1000');
    expect(second.headers.get('Cache-Control')).toBe('private, max-age=15');
  });
  it('reuses the payload digest while fresh inputs match and rebuilds after an edition change', async () => {
    const userProgress = {
      user_id: 'user-1',
      game_edition: 1,
      pvp_data: { taskCompletions: manyCompletions },
      pve_data: null,
    };
    const fetchMock = createBaseFetchMock({ permissions: ['GP'], userProgress });
    vi.stubGlobal('fetch', fetchMock);
    const first = await worker.fetch(progressRequest(), BASE_ENV);
    const etag = first.headers.get('ETag')!;
    const conditional = { 'If-None-Match': etag };
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      const unchanged = await worker.fetch(progressRequest('pvp', conditional), BASE_ENV);
      expect(unchanged.status).toBe(304);
      expect(digest).toHaveBeenCalledTimes(1); // Auth still hashes the token.
      userProgress.game_edition = 2;
      const changed = await worker.fetch(progressRequest('pvp', conditional), BASE_ENV);
      expect(changed.status).toBe(200);
      expect(changed.headers.get('ETag')).not.toBe(etag);
      expect(await changed.json()).toMatchObject({ data: { gameEdition: 2 } });
      catalogMemoryCache.delete('tarkov:tasks:regular');
      digest.mockClear();
      const refreshed = await worker.fetch(
        progressRequest('pvp', { 'If-None-Match': changed.headers.get('ETag')! }),
        BASE_ENV
      );
      expect(refreshed.status).toBe(304);
      expect(digest).toHaveBeenCalledTimes(2); // A refreshed catalog requires a fresh payload.
    } finally {
      digest.mockRestore();
    }
  });
  it('preserves the catalog references and metadata-only 304 during user cache churn', async () => {
    const baseFetch = createBaseFetchMock({ permissions: ['GP'] });
    const knownRevisions: Array<string | null> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/rest/v1/rpc/read_api_progress_v2')) {
        const { p_known_revision } = JSON.parse(String(init?.body));
        knownRevisions.push(p_known_revision);
        const unchanged = p_known_revision === 'catalog-cache-test';
        return jsonResponse({
          revision: 'catalog-cache-test',
          tasks_require_trader_levels: true,
          game_edition: 1,
          unchanged,
          progress_data: unchanged ? null : { level: 5, displayName: 'Test player' },
        });
      }
      return baseFetch(url, init);
    });
    const env: Env = { ...BASE_ENV, PROGRESS_READ_REVISION_ENABLED: 'true' };
    const first = await worker.fetch(progressRequest(), env);
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag');
    expect(etag).toBeTruthy();
    const [tasks, hideout] = await Promise.all([getTasks('pvp'), getHideoutStations('pvp')]);
    const userKeys = Array.from({ length: 600 }, (_, i) => [
      `tier:cache-test-${i}`,
      `user-display:cache-test-${i}`,
    ]).flat();
    try {
      for (const key of userKeys) setMemoryCache(key, 'test', 60);
      const response = await worker.fetch(progressRequest('pvp', { 'If-None-Match': etag! }), env);
      expect(response.status).toBe(304);
      expect(knownRevisions).toEqual([null, 'catalog-cache-test']);
      expect(await getTasks('pvp')).toBe(tasks);
      expect(await getHideoutStations('pvp')).toBe(hideout);
    } finally {
      for (const key of userKeys) deleteMemoryCache(key);
    }
  });
  it('returns the full body when If-None-Match does not match', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      progressRequest('pvp', { 'If-None-Match': 'W/"0000000000000000000000000000dead"' }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });
  it('treats a legacy non-string display name as absent', async () => {
    const baseFetch = createBaseFetchMock({ permissions: ['GP'] });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('/rest/v1/user_game_mode_progress')) {
        return jsonResponse([{ user_id: 'user-1', progress_data: { level: 12, displayName: 42 } }]);
      }
      return baseFetch(url, init);
    });
    const result = await worker.fetch(progressRequest(), BASE_ENV);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ data: { displayName: 'user-1', playerLevel: 12 } });
  });
  it('gzips large /progress responses when the client accepts gzip', async () => {
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        permissions: ['GP'],
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: { taskCompletions: manyCompletions },
          pve_data: null,
        },
      })
    );
    const res = await worker.fetch(
      progressRequest('pvp', { 'Accept-Encoding': 'gzip, br' }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBe('gzip');
    const decompressed = res.body!.pipeThrough(new DecompressionStream('gzip'));
    const body = (await new Response(decompressed).json()) as {
      success: boolean;
      data: { tasksProgress: unknown[] };
    };
    expect(body.success).toBe(true);
    expect(body.data.tasksProgress).toHaveLength(80);
  });
  it('does not gzip when the client does not accept gzip', async () => {
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        permissions: ['GP'],
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: { taskCompletions: manyCompletions },
          pve_data: null,
        },
      })
    );
    const res = await worker.fetch(progressRequest(), BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBeNull();
    const body = (await res.json()) as { success: boolean };
    expect(body.success).toBe(true);
  });
  it.each([
    ['gzip;q=0', null],
    ['gzip;q=0.0', null],
    ['br, gzip;q=0', null],
    ['*;q=0, gzip', 'gzip'],
    ['gzip;q=0, *', null],
    ['*', 'gzip'],
    ['identity', null],
    ['gzip;q=0.5', 'gzip'],
    ['gzip;q=2', null],
    ['gzip;q=abc', null],
    ['gzip;q=1.0', 'gzip'],
  ])('honors Accept-Encoding %s', async (acceptEncoding, expected) => {
    vi.stubGlobal(
      'fetch',
      createBaseFetchMock({
        permissions: ['GP'],
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          pvp_data: { taskCompletions: manyCompletions },
          pve_data: null,
        },
      })
    );
    const res = await worker.fetch(
      progressRequest('pvp', { 'Accept-Encoding': acceptEncoding }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBe(expected);
  });
  it('does not gzip small responses even when the client accepts gzip', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(progressRequest('pvp', { 'Accept-Encoding': 'gzip' }), BASE_ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBeNull();
  });
  it('gzips small responses when the client accepts gzip but refuses identity', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      progressRequest('pvp', { 'Accept-Encoding': 'gzip, identity;q=0' }),
      BASE_ENV
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Encoding')).toBe('gzip');
  });
  it('returns 406 when no acceptable encoding exists', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      progressRequest('pvp', { 'Accept-Encoding': 'gzip;q=0, identity;q=0' }),
      BASE_ENV
    );
    expect(res.status).toBe(406);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toBe('no_acceptable_encoding');
  });
  it('declares Vary and rate-limit headers on the 406 response', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      progressRequest('pvp', { 'Accept-Encoding': '*;q=0' }),
      BASE_ENV
    );
    expect(res.status).toBe(406);
    expect(res.headers.get('Vary')).toBe('Accept-Encoding, Authorization, Origin');
    expect(res.headers.get('X-RateLimit-Limit')).toBe('1000');
    expect(res.headers.get('X-RateLimit-Remaining')).toBeTruthy();
    expect(res.headers.get('X-RateLimit-Reset')).toBeTruthy();
  });
  it('returns 304 for a wildcard If-None-Match without encoding the body', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const res = await worker.fetch(
      progressRequest('pvp', { 'If-None-Match': '*', 'Accept-Encoding': 'gzip, identity;q=0' }),
      BASE_ENV
    );
    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('Content-Encoding')).toBeNull();
    expect(res.headers.get('Content-Type')).toBeNull();
    expect(res.headers.get('Vary')).toBe('Accept-Encoding, Authorization, Origin');
    expect(res.headers.get('ETag')).toMatch(/^W\/"[0-9a-f]{32}"$/);
  });
  it('supports the ETag/304 round-trip on GET /team/progress', async () => {
    const teamMock = () =>
      createBaseFetchMock({
        permissions: ['TP'],
        teamId: 'team-1',
        teamMembers: ['user-1', 'user-2'],
      });
    vi.stubGlobal('fetch', teamMock());
    const first = await worker.fetch(teamProgressRequest(), BASE_ENV);
    expect(first.status).toBe(200);
    const etag = first.headers.get('ETag');
    expect(etag).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(first.headers.get('Cache-Control')).toBe('private, max-age=15');
    expect(first.headers.get('Vary')).toBe('Accept-Encoding, Authorization, Origin');
    vi.stubGlobal('fetch', teamMock());
    const second = await worker.fetch(
      teamProgressRequest('pvp', { 'If-None-Match': etag! }),
      BASE_ENV
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
    expect(second.headers.get('ETag')).toBe(etag);
  });
  it('routes a conditional-read failure through the router error envelope', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const digest = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementation(
        async (
          algorithm: string | SubtleCryptoHashAlgorithm,
          data: ArrayBuffer | ArrayBufferView
        ) => {
          if (new TextDecoder().decode(data).startsWith('{"success":')) {
            throw new Error('digest unavailable');
          }
          return realDigest(algorithm, data);
        }
      );
    try {
      const res = await worker.fetch(progressRequest(), BASE_ENV);
      expect(res.status).toBe(500);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBeTruthy();
      const body = (await res.json()) as { success: boolean; error: string };
      expect(body.success).toBe(false);
      expect(body.error).toBe('Internal server error');
    } finally {
      digest.mockRestore();
    }
  });
});
describe('ApiGatewayRateLimiter storage cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const createStorageMock = () => {
    const store = new Map<string, unknown>();
    let alarm: number | null = null;
    return {
      store,
      getAlarmCalls: () => alarm,
      deleteAllCount: 0,
      storage: {
        get: vi.fn(async (key: string) => store.get(key)),
        put: vi.fn(async (key: string, value: unknown) => {
          store.set(key, value);
        }),
        getAlarm: vi.fn(async () => alarm),
        setAlarm: vi.fn(async (time: number) => {
          alarm = time;
        }),
        deleteAlarm: vi.fn(async () => {
          alarm = null;
        }),
        deleteAll: vi.fn(async () => {
          store.clear();
          alarm = null;
        }),
      },
    };
  };
  const callLimit = (
    limiter: ApiGatewayRateLimiter,
    limit = 5,
    windowSec = 60,
    options: { retain?: boolean } = {}
  ) =>
    limiter.fetch(
      new Request('https://rate-limit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit, windowSec, ...options }),
      })
    );
  it('does not schedule a cleanup alarm when retain is set', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    await callLimit(limiter, 5, 60, { retain: true });
    expect(mock.storage.setAlarm).not.toHaveBeenCalled();
  });
  it('schedules a cleanup alarm by default when retain is omitted', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    const res = await callLimit(limiter);
    const body = (await res.json()) as { resetAt: number };
    expect(mock.storage.setAlarm).toHaveBeenCalledWith(body.resetAt + 300_000);
  });
  it('wipes all storage when a cleanup alarm fires after expiry', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    await callLimit(limiter, 5, 60);
    expect(mock.store.has('state')).toBe(true);
    const stored = mock.store.get('state') as { resetAt: number };
    vi.spyOn(Date, 'now').mockReturnValue(stored.resetAt + 5000);
    await limiter.alarm();
    expect(mock.storage.deleteAlarm).not.toHaveBeenCalled();
    expect(mock.storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(mock.store.has('state')).toBe(false);
  });
  it('retained active state is preserved by transitional alarm without rescheduling', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    await callLimit(limiter, 5, 60, { retain: true });
    // Seed a legacy alarm over retained state (pre-deploy transitional drain).
    const stored = mock.store.get('state') as { resetAt: number };
    mock.storage.setAlarm.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(stored.resetAt - 1000);
    await limiter.alarm();
    expect(mock.storage.deleteAlarm).not.toHaveBeenCalled();
    expect(mock.storage.deleteAll).not.toHaveBeenCalled();
    expect(mock.store.has('state')).toBe(true);
    expect(mock.storage.setAlarm).not.toHaveBeenCalled();
  });
  it('ephemeral active state is preserved and rescheduled by alarm', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    await callLimit(limiter, 5, 60);
    const stored = mock.store.get('state') as { resetAt: number };
    mock.storage.setAlarm.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(stored.resetAt - 1000);
    await limiter.alarm();
    expect(mock.storage.deleteAlarm).not.toHaveBeenCalled();
    expect(mock.storage.deleteAll).not.toHaveBeenCalled();
    expect(mock.store.has('state')).toBe(true);
    expect(mock.storage.setAlarm).toHaveBeenCalledWith(stored.resetAt + 300_000);
  });
  it('cleanup alarm wipes expired state without rescheduling', async () => {
    const mock = createStorageMock();
    const limiter = new ApiGatewayRateLimiter(
      {
        storage: mock.storage,
      } as unknown as DurableObjectState,
      {} as Env
    );
    await callLimit(limiter, 5, 60);
    const stored = mock.store.get('state') as { resetAt: number };
    mock.storage.setAlarm.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(stored.resetAt + 5000);
    await limiter.alarm();
    expect(mock.storage.deleteAlarm).not.toHaveBeenCalled();
    expect(mock.storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(mock.store.has('state')).toBe(false);
    expect(mock.storage.setAlarm).not.toHaveBeenCalled();
  });
});
describe('required catalog availability', () => {
  const failures = [
    { name: '503', response: async () => new Response('', { status: 503 }) },
    {
      name: 'transport',
      response: async () => {
        throw new Error('offline');
      },
    },
    {
      name: 'timeout',
      response: async () => {
        throw new DOMException('deadline', 'TimeoutError');
      },
    },
    { name: 'malformed JSON', response: async () => new Response('{') },
    { name: 'absent rules', response: async () => jsonResponse({ data: {} }) },
    { name: 'empty rules', response: async () => jsonResponse({ data: { tasks: {} } }) },
    {
      name: 'malformed rules',
      response: async () =>
        jsonResponse({ data: { tasks: { A: { id: 'A', objectives: [], taskRequirements: {} } } } }),
    },
    {
      name: 'partial rules',
      response: async () =>
        jsonResponse({
          data: {
            tasks: {
              A: { id: 'A', objectives: [], failConditions: [], taskRequirements: [] },
              B: null,
            },
          },
        }),
    },
  ];
  const modes = ['pvp', 'pve', 'seasonal'] as const;
  const headersFor = (mode: GameMode) => ({
    ...AUTH_HEADERS,
    Authorization: 'Bearer ' + { pvp: 'PVP', pve: 'PVE', seasonal: 'SZN' }[mode] + '_abc123',
  });
  const tasks = [
    { id: 'A', taskRequirements: [] },
    { id: 'B', taskRequirements: [{ task: 'A', status: ['complete'] }] },
  ];
  it.each(modes.flatMap((mode) => failures.map((failure) => ({ mode, ...failure }))))(
    'rejects single and batch acceptance without writes for $mode/$name catalogs, then recovers',
    async ({ mode, response }) => {
      const initial = {
        level: 1,
        taskCompletions: { A: { complete: true }, B: { complete: true } },
      };
      const mergeStore = { data: structuredClone(initial) };
      const merges = vi.fn();
      const base = createBaseFetchMock({
        gameMode: mode,
        tasks,
        onMerge: merges,
        mergeStore,
        userProgress: {
          user_id: 'user-1',
          game_edition: 1,
          progress_data: structuredClone(initial),
        },
      });
      let unavailable = true;
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/tasks') && unavailable ? response() : base(input, init)
      );
      vi.stubGlobal('fetch', fetchMock);
      const single = () =>
        buildRequest('/progress/task/A', {
          method: 'POST',
          headers: headersFor(mode),
          body: JSON.stringify({ state: 'active' }),
        });
      const batch = () =>
        buildRequest('/progress/tasks', {
          method: 'POST',
          headers: headersFor(mode),
          body: JSON.stringify([{ id: 'A', state: 'active' }]),
        });
      for (const request of [single(), batch()]) {
        const res = await worker.fetch(request, BASE_ENV);
        await expectErrorResponse(res, 503, 'Game data temporarily unavailable');
        expect(res.headers.get('X-RateLimit-Remaining')).not.toBeNull();
      }
      expect(merges).not.toHaveBeenCalled();
      expect(mergeStore.data).toEqual(initial);
      unavailable = false;
      expect((await worker.fetch(single(), BASE_ENV)).status).toBe(200);
      expect(merges).toHaveBeenCalledOnce();
      expect(merges.mock.calls[0]![0].p_task_completions).toEqual({
        A: expect.objectContaining({ complete: false, failed: false, active: true }),
      });
      expect(mergeStore.data.taskCompletions.B).toEqual(initial.taskCompletions.B);
    }
  );
  it.each(['/progress', '/team/progress'])(
    'fails %s reads when hideout rules are unavailable',
    async (path) => {
      const base = createBaseFetchMock({ tasks, permissions: ['GP', 'TP'], teamId: 'team-1' });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).endsWith('/hideout') ? new Response('', { status: 503 }) : base(input, init)
        )
      );
      const res = await worker.fetch(buildRequest(path, { headers: AUTH_HEADERS }), BASE_ENV);
      await expectErrorResponse(res, 503, 'Game data temporarily unavailable');
      expect(res.headers.get('ETag')).toBeNull();
      expect(res.headers.get('X-RateLimit-Remaining')).not.toBeNull();
    }
  );
});
describe('failure branch response parity', () => {
  it.each(['pvp', 'pve', 'seasonal'] as const)(
    'applies hydrated branch rules to individual and team reads in %s',
    async (mode) => {
      const sourceId = '597a0f5686f774273b74f676';
      const targetId = '597a160786f77477531d39d2';
      vi.stubGlobal(
        'fetch',
        createBaseFetchMock({
          gameMode: mode,
          tasks: Object.values(branchFixture.data.tasks),
          permissions: ['GP', 'TP'],
          teamId: 'team-1',
          userProgress: {
            user_id: 'user-1',
            game_edition: 1,
            progress_data: {
              level: 1,
              pmcFaction: 'USEC',
              taskCompletions: { [sourceId]: { complete: true }, [targetId]: { complete: false } },
            },
          },
        })
      );
      const headers = {
        Authorization: 'Bearer ' + { pvp: 'PVP', pve: 'PVE', seasonal: 'SZN' }[mode] + '_abc123',
      };
      const progress = await worker.fetch(buildRequest('/progress', { headers }), BASE_ENV);
      expect(progress.status).toBe(200);
      const single = (await progress.json()) as {
        data: { tasksProgress: Array<{ id: string; invalid?: boolean }> };
      };
      expect(single.data.tasksProgress.find((task) => task.id === targetId)?.invalid).toBe(true);
      const team = await worker.fetch(buildRequest('/team/progress', { headers }), BASE_ENV);
      expect(team.status).toBe(200);
      const members = (await team.json()) as {
        data: Array<{ tasksProgress: Array<{ id: string; invalid?: boolean }> }>;
      };
      expect(members.data).toHaveLength(2);
      for (const member of members.data)
        expect(member.tasksProgress.find((task) => task.id === targetId)?.invalid).toBe(true);
    }
  );
});
describe('mode-scoped task aliases at the HTTP boundary', () => {
  const source = 'placeholder_honest_review';
  const target = '6a764077161e4b45b101566e';
  const objective = '6a7640eeb85e5647f3dac115';
  const aliasEnv: Env = { ...BASE_ENV, TASK_ID_ALIASES_ENABLED: 'true' };
  afterEach(() => vi.unstubAllGlobals());
  it.each(['pvp', 'pve', 'seasonal'] as const)(
    'accepts active state only for verified %s aliases and returns canonical IDs',
    async (mode) => {
      const onMerge = vi.fn();
      vi.stubGlobal('fetch', createBaseFetchMock({ gameMode: mode, onMerge }));
      const headers = {
        ...AUTH_HEADERS,
        Authorization: `Bearer ${mode === 'pve' ? 'PVE' : mode === 'seasonal' ? 'SZN' : 'PVP'}_alias_test`,
      };
      const task = await worker.fetch(
        buildRequest(`/progress/task/${source}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ state: 'active' }),
        }),
        aliasEnv
      );
      expect(task.status).toBe(mode === 'pve' ? 400 : 200);
      if (mode === 'pve') {
        expect(onMerge).not.toHaveBeenCalled();
        return;
      }
      expect(onMerge.mock.calls[0]![0].p_task_completions[target]).toMatchObject({
        complete: false,
        failed: false,
        active: true,
      });
      expect(onMerge.mock.calls[0]![0].p_task_completions).not.toHaveProperty(source);
      const obj = await worker.fetch(
        buildRequest(`/progress/task/objective/${source}_obj01`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ count: 0 }),
        }),
        aliasEnv
      );
      expect(obj.status).toBe(200);
      expect(onMerge.mock.calls[1]![0].p_task_objectives[objective]).toMatchObject({ count: 0 });
      expect(onMerge.mock.calls[1]![0].p_task_objectives[objective]).not.toHaveProperty('complete');
      const invalid = await worker.fetch(
        buildRequest('/progress/task/placeholder_not_proven', {
          method: 'POST',
          headers,
          body: JSON.stringify({ state: 'completed' }),
        }),
        aliasEnv
      );
      expect(invalid.status).toBe(400);
    }
  );
  it('uses the last explicit batch state when an alias and canonical ID both occur', async () => {
    const onMerge = vi.fn();
    vi.stubGlobal('fetch', createBaseFetchMock({ onMerge }));
    const response = await worker.fetch(
      buildRequest('/progress/tasks', {
        method: 'POST',
        headers: AUTH_HEADERS,
        body: JSON.stringify([
          { id: source, state: 'completed' },
          { id: target, state: 'active' },
        ]),
      }),
      aliasEnv
    );
    expect(response.status).toBe(200);
    expect(onMerge.mock.calls[0]![0].p_task_completions).toEqual({
      [target]: expect.objectContaining({ complete: false, failed: false, active: true }),
    });
  });
  it.each([null, 'team-1'])(
    'canonicalizes solo/team reads without rewriting saved data (%s)',
    async (teamId) => {
      const saved = {
        level: 10,
        taskCompletions: {
          [source]: { complete: true, timestamp: 1 },
          [target]: { complete: false, timestamp: 2 },
        },
        taskObjectives: { [`${source}_obj01`]: { count: 3, complete: true } },
      };
      const onMerge = vi.fn();
      vi.stubGlobal(
        'fetch',
        createBaseFetchMock({
          teamId,
          onMerge,
          permissions: ['GP', 'TP'],
          userProgress: { user_id: 'user-1', progress_data: saved },
        })
      );
      for (const path of ['/progress', '/team/progress']) {
        const response = await worker.fetch(
          buildRequest(path, { headers: AUTH_HEADERS }),
          aliasEnv
        );
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          data: Record<string, unknown> | Record<string, unknown>[];
        };
        for (const data of Array.isArray(body.data) ? body.data : [body.data]) {
          expect(data.tasksProgress).toContainEqual(
            expect.objectContaining({ id: target, complete: false })
          );
          expect(data.taskObjectivesProgress).toContainEqual(
            expect.objectContaining({ id: objective, count: 3 })
          );
          expect(JSON.stringify(data)).not.toContain('placeholder_honest_review');
        }
      }
      expect(onMerge).not.toHaveBeenCalled();
      expect(saved.taskCompletions).toHaveProperty(source);
    }
  );
});
describe('progress CPU attribution', () => {
  const secret = 'local test value for progress attribution only';
  function deferredWork() {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
    return { pending, ctx: ctx as unknown as ExecutionContext };
  }
  it('joins both read routes by pseudonymous credential without altering responses', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP', 'TP'], teamId: 'team-1' }));
    const { pending, ctx } = deferredWork();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const env = { ...BASE_ENV, PROGRESS_CPU_ATTRIBUTION_SECRET: secret };
      const first = await worker.fetch(buildRequest('/progress', { headers: AUTH_HEADERS }), env, ctx);
      const tag = first.headers.get('ETag')!;
      expect(first.status).toBe(200);
      expect(first.headers.get('Cache-Control')).toBe('private, max-age=15');
      expect(tag).toBeTruthy();
      await Promise.all(pending.splice(0));
      const cached = await worker.fetch(buildRequest('/api/v2/progress', { headers: { ...AUTH_HEADERS, 'If-None-Match': tag } }), env, ctx);
      expect(cached.status).toBe(304);
      expect(cached.headers.get('ETag')).toBe(tag);
      await Promise.all(pending.splice(0));
      const team = await worker.fetch(buildRequest('/team/progress', { headers: AUTH_HEADERS }), env, ctx);
      expect(team.status).toBe(200);
      await Promise.all(pending.splice(0));
      const events = info.mock.calls.map(([entry]) => entry).filter(
        (entry) => entry?.event === 'progress_cpu_attribution_v1'
      );
      const caller = events[0]?.caller;
      expect(caller).toMatch(/^key_[0-9a-f]{32}$/);
      expect(events).toEqual([
        { event: 'progress_cpu_attribution_v1', route: '/progress', caller, status: 200, quota: 'counted' },
        { event: 'progress_cpu_attribution_v1', route: '/progress', caller, status: 304, quota: 'counted' },
        { event: 'progress_cpu_attribution_v1', route: '/team/progress', caller, status: 200, quota: 'counted' },
      ]);
    } finally {
      random.mockRestore();
      info.mockRestore();
    }
  });
  it('leaves authenticated reads intact when attribution fails', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const { pending, ctx } = deferredWork();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const sign = vi.spyOn(crypto.subtle, 'sign').mockRejectedValue(new Error('unavailable'));
    try {
      const env = { ...BASE_ENV, PROGRESS_CPU_ATTRIBUTION_SECRET: secret };
      const response = await worker.fetch(buildRequest('/progress', { headers: AUTH_HEADERS }), env, ctx);
      expect(response.status).toBe(200);
      expect(response.headers.get('ETag')).toBeTruthy();
      await expect(Promise.all(pending)).resolves.toBeDefined();
      expect(sign).toHaveBeenCalledOnce();
    } finally {
      sign.mockRestore();
      random.mockRestore();
    }
  });
  it('returns the permission error unchanged when a valid token never reaches a quota decision', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const { pending, ctx } = deferredWork();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const env = { ...BASE_ENV, PROGRESS_CPU_ATTRIBUTION_SECRET: secret };
      const denied = await worker.fetch(buildRequest('/team/progress', { headers: AUTH_HEADERS }), env, ctx);
      expect(denied.status).toBe(403);
      await Promise.all(pending);
      expect(info.mock.calls.some(([entry]) => entry?.event === 'progress_cpu_attribution_v1')).toBe(false);
    } finally {
      random.mockRestore();
      info.mockRestore();
    }
  });
  it('emits nothing by default, for unsampled requests, or before authentication', async () => {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP'] }));
    const { pending, ctx } = deferredWork();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      expect((await worker.fetch(buildRequest('/progress', { headers: AUTH_HEADERS }), BASE_ENV, ctx)).status).toBe(200);
      const env = { ...BASE_ENV, PROGRESS_CPU_ATTRIBUTION_SECRET: secret };
      expect((await worker.fetch(buildRequest('/progress'), env, ctx)).status).toBe(401);
      random.mockReturnValue(0.1);
      expect((await worker.fetch(buildRequest('/progress', { headers: AUTH_HEADERS }), env, ctx)).status).toBe(200);
      await Promise.all(pending);
      expect(info.mock.calls.some(([entry]) => entry?.event === 'progress_cpu_attribution_v1')).toBe(false);
    } finally {
      random.mockRestore();
      info.mockRestore();
    }
  });
  async function attributionEvents(
    path: string,
    { env = {}, init, mock = {} }: { env?: Partial<Env>; init?: RequestInit; mock?: BaseFetchMockOptions } = {}
  ) {
    vi.stubGlobal('fetch', createBaseFetchMock({ permissions: ['GP', 'TP', 'WP'], ...mock }));
    const { pending, ctx } = deferredWork();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const response = await worker.fetch(
        buildRequest(path, { headers: AUTH_HEADERS, ...init }),
        { ...BASE_ENV, PROGRESS_CPU_ATTRIBUTION_SECRET: secret, ...env },
        ctx
      );
      await Promise.all(pending);
      const events = info.mock.calls
        .map(([entry]) => entry)
        .filter((entry) => entry?.event === 'progress_cpu_attribution_v1');
      return { status: response.status, events };
    } finally {
      random.mockRestore();
      info.mockRestore();
    }
  }
  // HMAC-SHA-256(secret, 'progress-cpu-attribution:v1:token-1'), first 16 bytes.
  const expectedLabel = 'key_ec9ded1c5d840a46d99dba2e9b0b80ca';
  it('labels a caller with the keyed digest of its token id', async () => {
    const { events } = await attributionEvents('/progress');
    expect(events.map((event) => event.caller)).toEqual([expectedLabel]);
  });
  it('labels two tokens of one user differently', async () => {
    const first = await attributionEvents('/progress', { mock: { tokenId: 'token-1' } });
    const second = await attributionEvents('/progress', { mock: { tokenId: 'token-2' } });
    expect(first.events).toHaveLength(1);
    expect(second.events).toHaveLength(1);
    expect(second.events[0].caller).not.toBe(first.events[0].caller);
  });
  it.each([
    [31, 0],
    [32, 1],
  ])('with a %i-character secret emits %i events', async (length, count) => {
    const env = { PROGRESS_CPU_ATTRIBUTION_SECRET: 'x'.repeat(length) };
    const { status, events } = await attributionEvents('/progress', { env });
    expect(status).toBe(200);
    expect(events).toHaveLength(count);
  });
  it.each([
    ['GET /token', '/token', undefined],
    ['a POST', '/progress/level/5', { method: 'POST', headers: AUTH_HEADERS }],
  ])('emits nothing for %s', async (_name, path, init) => {
    const { status, events } = await attributionEvents(path, { init });
    expect(status).toBe(200);
    expect(events).toEqual([]);
  });
  // The label only protects the exported report: these logs name the caller beside it.
  it.each([
    ['throttled', 'daily_quota_429', makeLimiter({ allowed: false, remaining: 0 })],
    [
      'unavailable',
      'daily_quota_unavailable',
      {
        idFromName: (name: string) => name,
        get: () => ({ fetch: async () => new Response(null, { status: 500 }) }),
      } as unknown as Env['API_GATEWAY_LIMITER'],
    ],
  ])('logs raw ids beside the label when quota is %s', async (quota, logName, limiter) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { status, events } = await attributionEvents('/progress', {
        env: { API_GATEWAY_LIMITER: limiter },
        mock: { usage: null },
      });
      expect(status).toBe(quota === 'throttled' ? 429 : 200);
      expect(events).toEqual([expect.objectContaining({ caller: expectedLabel, quota })]);
      const logs = warn.mock.calls.map(([entry]) =>
        typeof entry === 'string' ? JSON.parse(entry) : entry
      );
      expect(logs).toContainEqual(
        expect.objectContaining({ event: logName, user_id: 'user-1', token_id: 'token-1' })
      );
    } finally {
      warn.mockRestore();
    }
  });
});
