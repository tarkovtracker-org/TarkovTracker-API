import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { ApiGatewayRateLimiter, type RateLimitState } from '../index';
import { rateLimit } from '../rateLimiter';
import { clearDailyDenials, dailyQuota } from '../authentication';
import { isKnownTier, TIER_LIMITS, UPGRADE_URL, type ApiTier } from '../limits';
import { authResult, tokenRow, usageToday } from './auth-fixture';
import type { Env } from '../types';
const DAY_MS = 86400000;
const makeState = () => {
  const store = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    storage: {
      get: async <T>(key: string) => store.get(key) as T | undefined,
      put: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
      deleteAll: async () => {
        store.clear();
        alarm = null;
      },
    },
  } as unknown as DurableObjectState;
};
const limiterRequest = (body: Record<string, unknown>) =>
  new Request('https://rate-limit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
type LimiterCall = { key: string; body: Record<string, unknown> };
const makeCapturingLimiter = (
  calls: LimiterCall[],
  respond: (call: LimiterCall) => { allowed: boolean; remaining: number; resetAt: number }
) =>
  ({
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: async (_url: string, init?: RequestInit) => {
        const call: LimiterCall = { key: String(id), body: JSON.parse(String(init?.body || '{}')) };
        calls.push(call);
        return new Response(JSON.stringify(respond(call)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  }) as unknown as Env['API_GATEWAY_LIMITER'];
const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const makeFetchMock = ({
  userId,
  tier = 'free',
  rpcCalls,
  activityCalls,
  activityStatus = 204,
  usage,
}: {
  userId: string;
  tier?: ApiTier;
  rpcCalls?: Array<Record<string, unknown>>;
  activityCalls?: Array<Record<string, unknown>>;
  activityStatus?: number;
  /** Omitted while v2 is not deployed: the v1 lookup leaves the quota to the Durable Object. */
  usage?: Record<string, unknown>;
}) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/rest/v1/rpc/authenticate_api_token_v2')) {
      return usage
        ? jsonResponse({ ...authResult, user_id: userId, permissions: ['GP', 'WP'], tier, ...usage })
        : jsonResponse({ code: 'PGRST202' }, 404);
    }
    if (url.endsWith('/rest/v1/rpc/authenticate_api_token')) {
      return jsonResponse({ ...authResult, user_id: userId, permissions: ['GP', 'WP'], tier });
    }
    // Keep the legacy accounting assertions exercising a staggered deployment.
    if (url.endsWith('/rpc/record_api_gateway_accounting')) {
      return Response.json({ code: 'PGRST202' }, { status: 404 });
    }
    if (url.includes('/rest/v1/rpc/record_api_usage')) {
      rpcCalls?.push(JSON.parse(String(init?.body || '{}')) as Record<string, unknown>);
      return jsonResponse({ ok: true });
    }
    if (url.includes('/rest/v1/rpc/record_api_request_activity')) {
      activityCalls?.push(JSON.parse(String(init?.body)));
      return new Response(null, { status: activityStatus });
    }
    if (url.includes('/rest/v1/rpc/increment_token_usage')) {
      return jsonResponse({ ok: true });
    }
    if (url.includes('/rest/v1/user_progress')) {
      return jsonResponse([
        { user_id: userId, game_edition: 1, pvp_data: { taskCompletions: {} }, pve_data: null },
      ]);
    }
    return new Response('Not Found', { status: 404 });
  });
const TEST_IP_HASH_SECRET = 'test-ip-hash-secret';
const expectedIpHash = async (ip: string, secret: string) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(sig))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};
const buildRequest = (path: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  if (!headers.has('User-Agent')) {
    headers.set('User-Agent', 'TestClient/1.0 (+https://example.com)');
  }
  return new Request(`https://api.tarkovtracker.org${path}`, { ...init, headers });
};
const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));
describe('adaptive daily reads', () => {
  beforeEach(() => {
    clearDailyDenials();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearDailyDenials();
  });
  const config = { anchor: 'utc-day', limit: 12, windowSec: 86400 };
  it.each([0, -1, 1.2, 11, '2', null])('rejects invalid cost %j', async (cost) => {
    const limiter = new ApiGatewayRateLimiter(makeState(), {} as Env);
    expect((await limiter.fetch(limiterRequest({ ...config, cost }))).status).toBe(400);
  });
  it('persists partial grants, ignores stale credits, and reconciles only unused units', async () => {
    const state = makeState();
    const consume = async (extra: Record<string, unknown>) => {
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      return (await limiter.fetch(limiterRequest({ ...config, ...extra }))).json();
    };
    const reset = Date.parse('2026-07-06T00:00:00Z');
    expect(await consume({ cost: 10 })).toMatchObject({ granted: 10, remaining: 2 });
    expect(await consume({ cost: 10, returnUnused: 4, returnResetAt: reset - 1 })).toMatchObject({
      granted: 2,
      remaining: 0,
    });
    expect(await consume({ cost: 1 })).toMatchObject({ granted: 0, allowed: false });
    expect(await consume({ cost: 1, returnUnused: 4, returnResetAt: reset })).toMatchObject({
      granted: 1,
      remaining: 3,
    });
    vi.setSystemTime(reset);
    expect(await consume({ cost: 2 })).toMatchObject({ granted: 2, remaining: 10 });
  });
  function setup(mode: 'shadow' | 'enforce') {
    const limiter = new ApiGatewayRateLimiter(makeState(), {} as Env);
    const calls: Record<string, unknown>[] = [];
    const env = {
      DAILY_READ_LEASE_MODE: mode,
      API_GATEWAY_LIMITER: {
        idFromName: (key: string) => key,
        get: () => ({
          fetch: (url: string, init: RequestInit) => {
            calls.push(JSON.parse(String(init.body)));
            return limiter.fetch(new Request(url, init));
          },
        }),
      },
    } as unknown as Env;
    return { calls, read: (limit = 1000) => dailyQuota(env, 'test', 'read', limit), env };
  }
  it('keeps renewals single-unit inside the UTC reset skew window', async () => {
    const { read, calls } = setup('enforce');
    const midnight = Date.parse('2026-07-06T00:00:00Z');
    vi.setSystemTime(midnight - 6000);
    await read();
    vi.setSystemTime(midnight - 5000);
    await read();
    await read();
    expect(calls.map((call) => call.cost)).toEqual([1, 1, 1]);
    vi.setSystemTime(midnight);
    await read();
    await read();
    expect(calls.map((call) => call.cost)).toEqual([1, 1, 1, 1, 10]);
  });
  it('simulates hits without changing decisions, payloads or write cost', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { read, calls, env } = setup('shadow');
    for (const remaining of [999, 998, 997]) expect((await read()).remaining).toBe(remaining);
    await dailyQuota(env, 'test', 'write', 100);
    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.cost === undefined && call.returnUnused === undefined)).toBe(true);
    expect(log).toHaveBeenCalledWith(
      'daily_read_lease_shadow',
      expect.objectContaining({ would_serve_from_lease: true })
    );
  });
  it('serves locally with smooth headers, returns on expiry and tier change, never across midnight', async () => {
    const { read, calls } = setup('enforce');
    for (const remaining of [999, 998, 997]) expect((await read()).remaining).toBe(remaining);
    expect(calls.map((c) => c.cost)).toEqual([1, 10]);
    vi.advanceTimersByTime(60_000);
    expect((await read()).remaining).toBe(996);
    expect(calls[2]).toMatchObject({ cost: 1, returnUnused: 8 });
    await read();
    expect((await read(2000)).remaining).toBe(1994);
    expect(calls[4]).toMatchObject({ cost: 1, returnUnused: 9 });
    await read(2000);
    vi.setSystemTime(Date.parse('2026-07-06T00:00:00Z'));
    expect((await read(2000)).remaining).toBe(1999);
    expect(calls.at(-1)).not.toHaveProperty('returnUnused');
  });
  it('rechecks exhausted enforced reads after another isolate restores capacity', async () => {
    const calls: LimiterCall[] = [];
    const env = {
      DAILY_READ_LEASE_MODE: 'enforce',
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: calls.length > 2,
        remaining: calls.length > 2 ? 3 : 0,
        resetAt: Date.parse('2026-07-06T00:00:00Z'),
      })),
    } as Env;
    const read = () => dailyQuota(env, 'test', 'read', 1000);
    expect((await read()).allowed).toBe(false);
    expect((await read()).allowed).toBe(false);
    expect((await read()).remaining).toBe(3);
    expect(calls).toHaveLength(3);
  });
  it('stays at one near exhaustion and adapts to polling intervals', async () => {
    const { read, calls } = setup('enforce');
    await read(51);
    await read(51);
    await read();
    vi.advanceTimersByTime(15_000);
    await read();
    expect(calls.map((c) => c.cost)).toEqual([1, 1, 1, 4]);
  });
});
describe('ApiGatewayRateLimiter durable object', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([
    ['malformed JSON', '{'],
    ['null JSON', 'null'],
    ['array JSON', '[]'],
    ['non-positive limit', JSON.stringify({ limit: 0, windowSec: 60 })],
    ['non-positive window', JSON.stringify({ limit: 1, windowSec: 0 })],
    ['unsupported anchor', JSON.stringify({ limit: 1, windowSec: 60, anchor: 'sliding' })],
    ['boolean limit', JSON.stringify({ limit: true, windowSec: 60 })],
    ['string limit', JSON.stringify({ limit: '5', windowSec: 60 })],
    ['single-element array limit', JSON.stringify({ limit: [5], windowSec: 60 })],
  ])('rejects %s without touching storage', async (_name, body) => {
    const state = makeState();
    const getSpy = vi.spyOn(state.storage, 'get');
    const limiter = new ApiGatewayRateLimiter(state, {} as Env);
    const response = await limiter.fetch(
      new Request('https://rate-limit', { method: 'POST', body })
    );
    expect(response.status).toBe(400);
    expect(getSpy).not.toHaveBeenCalled();
  });
  it('rejects unsupported methods without touching storage', async () => {
    const state = makeState();
    const getSpy = vi.spyOn(state.storage, 'get');
    const limiter = new ApiGatewayRateLimiter(state, {} as Env);
    const response = await limiter.fetch(new Request('https://rate-limit'));
    expect(response.status).toBe(405);
    expect(getSpy).not.toHaveBeenCalled();
  });
  it('anchors utc-day windows to the next UTC midnight', async () => {
    const limiter = new ApiGatewayRateLimiter(makeState(), {} as Env);
    const expectedReset = Math.floor(Date.now() / DAY_MS) * DAY_MS + DAY_MS;
    const first = await limiter.fetch(
      limiterRequest({ limit: 2, windowSec: 86400, anchor: 'utc-day' })
    );
    const firstBody = (await first.json()) as { allowed: boolean; resetAt: number };
    expect(firstBody.allowed).toBe(true);
    expect(firstBody.resetAt).toBe(expectedReset);
    await limiter.fetch(limiterRequest({ limit: 2, windowSec: 86400, anchor: 'utc-day' }));
    const third = await limiter.fetch(
      limiterRequest({ limit: 2, windowSec: 86400, anchor: 'utc-day' })
    );
    const thirdBody = (await third.json()) as { allowed: boolean; resetAt: number };
    expect(thirdBody.allowed).toBe(false);
    expect(thirdBody.resetAt).toBe(expectedReset);
  });
  it('resets utc-day counters after midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T23:59:30Z'));
    const limiter = new ApiGatewayRateLimiter(makeState(), {} as Env);
    const payload = { limit: 1, windowSec: 86400, anchor: 'utc-day' };
    const first = (await (await limiter.fetch(limiterRequest(payload))).json()) as {
      allowed: boolean;
    };
    expect(first.allowed).toBe(true);
    const blocked = (await (await limiter.fetch(limiterRequest(payload))).json()) as {
      allowed: boolean;
    };
    expect(blocked.allowed).toBe(false);
    vi.setSystemTime(new Date('2026-07-06T00:00:01Z'));
    const afterMidnight = (await (await limiter.fetch(limiterRequest(payload))).json()) as {
      allowed: boolean;
      resetAt: number;
    };
    expect(afterMidnight.allowed).toBe(true);
    expect(afterMidnight.resetAt).toBe(Date.parse('2026-07-07T00:00:00Z'));
  });
  it('keeps legacy fixed-window behavior for payloads without mode or anchor', async () => {
    const limiter = new ApiGatewayRateLimiter(makeState(), {} as Env);
    const payload = { limit: 2, windowSec: 60 };
    const first = (await (await limiter.fetch(limiterRequest(payload))).json()) as {
      allowed: boolean;
      remaining: number;
    };
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);
    await limiter.fetch(limiterRequest(payload));
    const blocked = (await (await limiter.fetch(limiterRequest(payload))).json()) as {
      allowed: boolean;
    };
    expect(blocked.allowed).toBe(false);
  });
  it('treats expired fixed-window persisted state as absent on load', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
      const state = makeState();
      await state.storage.put('state', {
        count: 1,
        resetAt: Date.parse('2026-07-05T11:00:00Z'),
        windowSec: 3600,
        anchor: 'utc-day',
      });
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      const res = (await (
        await limiter.fetch(limiterRequest({ limit: 1, windowSec: 86400, anchor: 'utc-day' }))
      ).json()) as { allowed: boolean; remaining: number };
      expect(res.allowed).toBe(true);
      expect(res.remaining).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('treats legacy sliding-window state as a config change and starts a fresh fixed window', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
      const state = makeState();
      await state.storage.put('state', {
        count: 5,
        resetAt: Date.parse('2026-07-05T11:00:00Z'),
        windowSec: 60,
        mode: 'sliding',
        timestamps: [Date.parse('2026-07-05T10:59:00Z')],
      });
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      const res = (await (
        await limiter.fetch(limiterRequest({ limit: 1, windowSec: 86400, anchor: 'utc-day' }))
      ).json()) as { allowed: boolean; resetAt: number };
      expect(res.allowed).toBe(true);
      expect(res.resetAt).toBe(Date.parse('2026-07-06T00:00:00Z'));
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not re-read storage on repeated calls within one object lifetime', async () => {
    const state = makeState();
    const getSpy = vi.spyOn(state.storage, 'get');
    const limiter = new ApiGatewayRateLimiter(state, {} as Env);
    await limiter.fetch(limiterRequest({ limit: 5, windowSec: 60 }));
    const firstCallCount = getSpy.mock.calls.length;
    await limiter.fetch(limiterRequest({ limit: 5, windowSec: 60 }));
    expect(getSpy.mock.calls.length).toBe(firstCallCount);
  });
  it('does not call setAlarm when retain is set', async () => {
    const state = makeState();
    const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
    const limiter = new ApiGatewayRateLimiter(state, {} as Env);
    await limiter.fetch(
      limiterRequest({ limit: 5, windowSec: 60, anchor: 'utc-day', retain: true })
    );
    await limiter.fetch(limiterRequest({ limit: 5, windowSec: 60, retain: true }));
    expect(setAlarmSpy).not.toHaveBeenCalled();
  });
  it('schedules cleanup alarm by default when retain is omitted', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
      const state = makeState();
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      const res = await limiter.fetch(limiterRequest({ limit: 5, windowSec: 60 }));
      const body = (await res.json()) as { allowed: boolean; resetAt: number };
      expect(body.allowed).toBe(true);
      expect(setAlarmSpy).toHaveBeenCalledTimes(1);
      expect(setAlarmSpy).toHaveBeenCalledWith(body.resetAt + 300_000);
      const stored = await state.storage.get<RateLimitState>('state');
      expect(stored?.ephemeral).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('re-stamps ephemeral on fixed-window increment of pre-flag stored state', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
      const state = makeState();
      const resetAt = Date.parse('2026-07-05T12:01:00Z');
      await state.storage.put('state', {
        count: 1,
        resetAt,
        windowSec: 60,
      });
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      const res = await limiter.fetch(limiterRequest({ limit: 5, windowSec: 60 }));
      const body = (await res.json()) as { allowed: boolean; resetAt: number };
      expect(body.allowed).toBe(true);
      const stored = await state.storage.get<RateLimitState>('state');
      expect(stored?.ephemeral).toBe(true);
      expect(stored?.count).toBe(2);
      expect(await state.storage.getAlarm()).toBe(body.resetAt + 300_000);
    } finally {
      vi.useRealTimers();
    }
  });
  it('alarm reschedules when ephemeral state is still active', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:00Z'));
      const state = makeState();
      const resetAt = Date.parse('2026-07-05T12:01:00Z');
      await state.storage.put('state', {
        count: 1,
        resetAt,
        windowSec: 60,
        ephemeral: true,
      });
      await state.storage.setAlarm(resetAt + 1000);
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      await limiter.alarm();
      expect(setAlarmSpy).toHaveBeenCalledWith(resetAt + 300_000);
      const stored = await state.storage.get<RateLimitState>('state');
      expect(stored).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it('alarm deletes storage when ephemeral state is expired', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:02:00Z'));
      const state = makeState();
      const resetAt = Date.parse('2026-07-05T12:00:00Z');
      await state.storage.put('state', {
        count: 1,
        resetAt,
        windowSec: 60,
        ephemeral: true,
      });
      const deleteAlarmSpy = vi.spyOn(state.storage, 'deleteAlarm');
      const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      await limiter.alarm();
      expect(deleteAlarmSpy).not.toHaveBeenCalled();
      expect(deleteAllSpy).toHaveBeenCalledTimes(1);
      expect(setAlarmSpy).not.toHaveBeenCalled();
      const stored = await state.storage.get<RateLimitState>('state');
      expect(stored).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
  it('alarm does not reschedule for non-ephemeral state (transitional drain)', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:00:30Z'));
      const state = makeState();
      const resetAt = Date.parse('2026-07-05T12:01:00Z');
      await state.storage.put('state', {
        count: 1,
        resetAt,
        windowSec: 60,
      });
      const setAlarmSpy = vi.spyOn(state.storage, 'setAlarm');
      const deleteAlarmSpy = vi.spyOn(state.storage, 'deleteAlarm');
      const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      await limiter.alarm();
      expect(setAlarmSpy).not.toHaveBeenCalled();
      expect(deleteAlarmSpy).not.toHaveBeenCalled();
      expect(deleteAllSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('alarm deletes storage for expired non-ephemeral state', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-05T12:02:00Z'));
      const state = makeState();
      const resetAt = Date.parse('2026-07-05T12:00:00Z');
      await state.storage.put('state', {
        count: 1,
        resetAt,
        windowSec: 60,
      });
      const deleteAlarmSpy = vi.spyOn(state.storage, 'deleteAlarm');
      const deleteAllSpy = vi.spyOn(state.storage, 'deleteAll');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      await limiter.alarm();
      expect(deleteAlarmSpy).not.toHaveBeenCalled();
      expect(deleteAllSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
describe('daily quota and abuse gate', () => {
  beforeEach(() => {
    clearDailyDenials();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const midnight = Date.parse('2026-07-06T00:00:00Z');
  it.each(['read', 'write'])('expires daily %s storage without resetting an active quota', async (kind) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight - 5000);
    const state = makeState();
    // An existing retained counter must keep its usage when automatic expiry starts.
    await state.storage.put('state', { count: 1, resetAt: midnight, windowSec: 86400, anchor: 'utc-day' });
    const limiter = new ApiGatewayRateLimiter(state, {} as Env);
    const env = {
      API_GATEWAY_LIMITER: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: (url: string, init: RequestInit) => limiter.fetch(new Request(url, init)) }),
      },
    } as unknown as Env;
    const consume = () => rateLimit(env, 'daily-' + kind + ':test', 2, 86400, { anchor: 'utc-day' });
    expect(await consume()).toMatchObject({ allowed: true, remaining: 0, resetAt: midnight });
    expect(await consume()).toMatchObject({ allowed: false, remaining: 0 });
    expect(await state.storage.getAlarm()).toBe(midnight + 7 * DAY_MS);
    clock.mockReturnValue(midnight + 500);
    expect(await consume()).toMatchObject({ allowed: true, remaining: 1, resetAt: midnight + DAY_MS });
    expect(await state.storage.getAlarm()).toBe(midnight + 7 * DAY_MS);
    clock.mockReturnValue(midnight + 1000);
    await limiter.alarm();
    expect(await state.storage.getAlarm()).toBe(midnight + 8 * DAY_MS);
    expect(await consume()).toMatchObject({ allowed: true, remaining: 0 });
    clock.mockReturnValue(midnight + DAY_MS + 1000);
    await limiter.alarm();
    expect(await state.storage.get('state')).toBeUndefined();
    expect(await state.storage.getAlarm()).toBeNull();
  });
  it.each([
    { windowSec: 60, buffer: 150_000, grace: 300_000 },
    { windowSec: 86400, buffer: 3 * DAY_MS, grace: 7 * DAY_MS },
  ])('only replaces alarms below the buffer for $windowSec seconds', async ({ windowSec, buffer, grace }) => {
    vi.spyOn(Date, 'now').mockReturnValue(midnight);
    const resetAt = midnight + windowSec * 1000;
    const anchor = windowSec === 86400 ? 'utc-day' : undefined;
    for (const delta of [-1, 0, 1]) {
      const state = makeState();
      await state.storage.setAlarm(resetAt + buffer + delta);
      const set = vi.spyOn(state.storage, 'setAlarm');
      const limiter = new ApiGatewayRateLimiter(state, {} as Env);
      await limiter.fetch(limiterRequest({ limit: 1, windowSec, anchor }));
      if (delta < 0) expect(set).toHaveBeenCalledWith(resetAt + grace);
      else expect(set).not.toHaveBeenCalled();
    }
  });
  it('bounds denial reuse by recency, kind, resolved limit and reset', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight - 1000);
    const calls: LimiterCall[] = [];
    const env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({ allowed: false, remaining: 0, resetAt: midnight })),
    } as Env;
    const check = (id: number, limit = 10) => dailyQuota(env, `lru-${id}`, 'read', limit);
    for (let i = 0; i < 1000; i++) await check(i);
    expect(await check(0, 5)).toMatchObject({ allowed: false, limit: 5, remaining: 0, resetAt: midnight });
    await check(1000);
    await check(0);
    expect(calls).toHaveLength(1001);
    await check(1);
    expect(calls).toHaveLength(1002);
    await check(0, 20);
    expect(calls).toHaveLength(1003);
    await dailyQuota(env, 'lru-0', 'write', 10);
    expect(calls).toHaveLength(1004);
    clock.mockReturnValue(midnight);
    await check(0);
    expect(calls).toHaveLength(1005);
  });
  const quotaEnvironment = (allowed: boolean, resetAt: number): Env => ({
    API_GATEWAY_LIMITER: makeCapturingLimiter([], () => ({
      allowed,
      remaining: allowed ? 5 : 0,
      resetAt,
    })),
    SUPABASE_URL: 'https://supabase.example',
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
  });
  it.each([
    { allowed: false, now: midnight + 1, resetAt: midnight, status: 429 },
    { allowed: true, now: midnight - 3, resetAt: midnight + DAY_MS, status: 200 },
  ])('preserves a valid $status quota decision across UTC midnight', async (testCase) => {
    const { allowed, now, resetAt, status } = testCase;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const response = await worker.fetch(
      buildRequest('/token', { headers: { Authorization: 'Bearer PVP_abc123' } }),
      quotaEnvironment(allowed, resetAt)
    );
    expect(response.status).toBe(status);
    expect(response.headers.get('X-RateLimit-Reset')).toBe(String(resetAt / 1000));
    expect(response.headers.get('X-RateLimit-Remaining')).toBe(allowed ? '5' : '0');
    expect(response.headers.get('Retry-After')).toBe(allowed ? null : '1');
  });
  it.each([
    { now: midnight, resetAt: -1 },
    { now: midnight, resetAt: Number.POSITIVE_INFINITY },
    { now: midnight, resetAt: midnight - 1 },
    { now: midnight + 5001, resetAt: midnight },
    { now: midnight - 5001, resetAt: midnight + DAY_MS },
  ])('rejects an invalid UTC reset $resetAt with clock at $now', async ({ now, resetAt }) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const result = await rateLimit(quotaEnvironment(true, resetAt), 'daily-read:test', 100, DAY_MS / 1000, {
      anchor: 'utc-day',
    });
    expect(result).toMatchObject({ unavailable: true, reason: 'bad_json' });
  });
  it('applies free-tier daily limit keyed by user id (single DO call)', async () => {
    const calls: LimiterCall[] = [];
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      env
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].key).toBe('daily-read:user-free');
    expect(calls[0].body).toMatchObject({
      limit: TIER_LIMITS.free.readsPerDay,
      windowSec: 86400,
      anchor: 'utc-day',
    });
    expect(calls[0].body).not.toHaveProperty('retain');
  });
  it.each([400, 404])('uses legacy token and tier reads only for HTTP %s PGRST202', async (status) => {
    const userId = `legacy-${status}`;
    const fetchMock = makeFetchMock({ userId });
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: 'PGRST202' }, status))
      .mockResolvedValueOnce(jsonResponse({ code: 'PGRST202' }, status))
      .mockResolvedValueOnce(jsonResponse([{ ...tokenRow, user_id: userId }]))
      .mockResolvedValueOnce(jsonResponse([{ tier: 'timmy', status: 'active' }]));
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/token', { headers: { Authorization: 'Bearer PVP_abc123' } }),
      quotaEnvironment(true, Date.now() + 1000)
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe(String(TIER_LIMITS.timmy.readsPerDay));
    const [withUsage, auth, lookup, entitlement, ...afterDispatch] = fetchMock.mock.calls;
    expect(String(withUsage[0])).toMatch(/\/rpc\/authenticate_api_token_v2$/);
    expect(withUsage[1]?.body).toBe(auth[1]?.body);
    expect(String(auth[0])).toMatch(/\/rpc\/authenticate_api_token$/);
    const hash = JSON.parse(String(auth[1]?.body)).p_token_hash;
    const legacyUrl = new URL(String(lookup[0]));
    expect(legacyUrl.pathname).toBe('/rest/v1/api_tokens');
    expect(lookup[1]?.method ?? 'GET').toBe('GET');
    const query = legacyUrl.searchParams;
    expect(query.get('token_hash')).toBe(`eq.${hash}`);
    expect(query.get('select')?.split(',').sort()).toEqual(Object.keys(tokenRow).sort());
    expect(query.get('limit')).toBe('1');
    expect(String(entitlement[0])).toContain(`/supporter_entitlements?user_id=eq.${userId}&`);
    // Lifetime accounting moves after dispatch, so it never precedes the tier read.
    expect(afterDispatch.map(([url]) => String(url).split('/').pop()))
      .toContain('record_api_gateway_accounting');
    // RPC recovery must supersede the cached legacy entitlement immediately.
    const recovered = await worker.fetch(
      buildRequest('/token', { headers: { Authorization: 'Bearer PVP_abc123' } }),
      quotaEnvironment(true, Date.now() + 1000)
    );
    expect(recovered.headers.get('X-RateLimit-Limit')).toBe(String(TIER_LIMITS.free.readsPerDay));
  });
  it('uses the RPC tier for both quota and usage without a separate entitlement read', async () => {
    const calls: LimiterCall[] = [];
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    const rpcCalls: Record<string, unknown>[] = [];
    const fetchMock = makeFetchMock({ userId: 'user-chad', tier: 'chad', rpcCalls });
    vi.stubGlobal('fetch', fetchMock);
    const res = await worker.fetch(
      buildRequest('/token', { method: 'GET', headers: { Authorization: 'Bearer PVP_abc123' } }),
      env
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('X-RateLimit-Limit')).toBe(String(TIER_LIMITS.chad.readsPerDay));
    expect(calls[0].body).toMatchObject({ limit: TIER_LIMITS.chad.readsPerDay });
    expect(rpcCalls).toMatchObject([{ p_tier: 'chad' }]);
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/rest/v1/rpc/'))).toBe(true);
  });
  it.each([
    { allowed: true, status: 400, outcome: 'counted', userAgent: 'ExampleSync/1.0 (+https://example.com/private)', client: 'examplesync', activityStatus: 204 },
    { allowed: false, status: 429, outcome: 'throttled', userAgent: 'ExampleSync/1.0', client: 'examplesync', activityStatus: 204 },
    { allowed: false, status: 429, outcome: 'throttled', userAgent: 'Bot-abc123/1.0', client: null, activityStatus: 404 },
  ])('records a normalized write with HTTP $status and its quota decision', async ({
    allowed, status, outcome, userAgent, client, activityStatus,
  }) => {
    const activityCalls: Record<string, unknown>[] = [];
    const resetAt = Date.now() + 60000;
    const remaining = allowed ? 19 : 0;
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter([], () => ({ allowed, remaining, resetAt })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free', activityCalls, activityStatus }));
    const response = await worker.fetch(buildRequest('/api/v2/progress/task/private-id?secret=omit', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer PVP_abc123',
        'User-Agent': userAgent,
        'Content-Type': 'application/json',
      },
      body: '{"state":"invalid","private":"do not store"}',
    }), env);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ success: false, error: expect.any(String) });
    expect(activityCalls).toEqual([{
      p_user_id: 'user-free',
      p_token_id: 'token-1',
      p_occurred_at: expect.any(String),
      p_endpoint: 'POST /progress/task/{id}',
      p_client: client,
      p_status: status,
      p_kind: 'write',
      p_outcome: outcome,
      p_limit: TIER_LIMITS.free.writesPerDay,
      p_remaining: remaining,
      p_reset_at_ms: resetAt,
    }]);
    if (activityStatus === 404)
      expect(warn).toHaveBeenCalledWith('record_api_request_activity failed', { status: 404 });
  });
  it('accounts for cached denials and bypasses them on tier refresh', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clock = vi.spyOn(Date, 'now').mockReturnValue(midnight - 120_000);
    const calls: LimiterCall[] = [];
    const rpcCalls: Array<Record<string, unknown>> = [];
    const userId = 'user-free';
    const env = quotaEnvironment(false, midnight);
    env.API_GATEWAY_LIMITER = makeCapturingLimiter(calls, ({ body }) => ({
      allowed: body.limit === TIER_LIMITS.chad.readsPerDay,
      remaining: 0,
      resetAt: midnight,
    }));
    const request = () => worker.fetch(buildRequest('/token', {
      headers: { Authorization: 'Bearer PVP_abc123' },
    }), env);
    vi.stubGlobal('fetch', makeFetchMock({ userId, rpcCalls }));
    const first = await request();
    expect(first.status).toBe(429);
    clock.mockReturnValue(midnight - 90_000);
    const cached = await request();
    expect(cached.status).toBe(429);
    expect(cached.headers.get('Retry-After')).toBe('90');
    expect(cached.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(await cached.json()).toEqual(await first.json());
    await flushAsync();
    expect(rpcCalls.map((call) => call.p_throttled)).toEqual([1, 1]);
    expect(calls).toHaveLength(1);
    // No tier cache on RPC success: an upgrade takes effect on the very next request.
    vi.stubGlobal('fetch', makeFetchMock({ userId, rpcCalls, tier: 'chad' }));
    expect((await request()).status).toBe(200);
    expect(calls).toHaveLength(2);
  });
  it.each([
    { tier: 'free', used: 0, status: 200, remaining: 999 },
    { tier: 'free', used: 999, status: 200, remaining: 0 },
    { tier: 'free', used: 1000, status: 429, remaining: 0 },
    { tier: 'free', used: 1001, status: 429, remaining: 0 },
    { tier: 'chad', used: 1000, status: 200, remaining: 3999 },
  ] as const)('decides $tier reads from $used recorded today without a DO call', async (testCase) => {
    const { tier, used, status, remaining } = testCase;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValue(midnight - 90_000);
    const calls: LimiterCall[] = [];
    const rpcCalls: Array<Record<string, unknown>> = [];
    const env = quotaEnvironment(false, midnight);
    env.API_GATEWAY_LIMITER = makeCapturingLimiter(calls, () => {
      throw new Error('Unexpected limiter call');
    });
    // Exhausted writes must not affect reads.
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user', tier, rpcCalls, usage: usageToday(used, 9999) }));
    const response = await worker.fetch(
      buildRequest('/token', { headers: { Authorization: 'Bearer PVP_abc123' } }),
      env
    );
    expect(response.status).toBe(status);
    expect(response.headers.get('X-RateLimit-Limit')).toBe(String(TIER_LIMITS[tier].readsPerDay));
    expect(response.headers.get('X-RateLimit-Remaining')).toBe(String(remaining));
    expect(response.headers.get('X-RateLimit-Reset')).toBe(String(midnight / 1000));
    expect(response.headers.get('Retry-After')).toBe(status === 429 ? '90' : null);
    if (status === 429) {
      expect(await response.json()).toMatchObject({ error: expect.stringContaining(UPGRADE_URL) });
    }
    await flushAsync();
    expect(rpcCalls).toMatchObject([
      status === 429 ? { p_reads: 0, p_throttled: 1 } : { p_reads: 1, p_throttled: 0 },
    ]);
    expect(calls).toHaveLength(0);
  });
  it('decides writes from the writes recorded today', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = (daily_writes: number) => {
      vi.stubGlobal('fetch', makeFetchMock({ userId: 'user', usage: usageToday(9999, daily_writes) }));
      return worker.fetch(
        buildRequest('/progress/level/0', {
          method: 'POST',
          headers: { Authorization: 'Bearer PVP_abc123' },
        }),
        quotaEnvironment(false, midnight)
      );
    };
    const admitted = await write(99);
    expect(admitted.status).toBe(400); // Admitted, then rejected as an invalid level.
    expect(admitted.headers.get('X-RateLimit-Limit')).toBe('100');
    expect(admitted.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect((await write(100)).status).toBe(429);
  });
  it('returns an upgrade message when a free user exhausts the daily quota', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000);
    const calls: LimiterCall[] = [];
    const rpcCalls: Array<Record<string, unknown>> = [];
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: false,
        remaining: 0,
        resetAt: Date.now() + 1000,
      })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free', rpcCalls }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '198.51.100.7' },
      }),
      env
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('1');
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toContain(UPGRADE_URL);
    expect(body.error).toContain('Daily read quota');
    expect(res.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(res.headers.get('X-RateLimit-Remaining')).toBe('0');
    await flushAsync();
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toMatchObject({ p_user_id: 'user-free', p_throttled: 1, p_reads: 0 });
    const throttleLog = warnSpy.mock.calls
      .map(([entry]) => entry)
      .find(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          'event' in entry &&
          entry.event === 'daily_quota_429'
      );
    expect(throttleLog).toEqual({
      event: 'daily_quota_429',
      action: 'token-info',
      kind: 'read',
      user_id: 'user-free',
      token_id: 'token-1',
      retry_after_s: expect.any(Number),
    });
    expect(res.headers.get('Retry-After')).toBe(
      String((throttleLog as Record<string, unknown>).retry_after_s)
    );
    expect(JSON.stringify(throttleLog)).not.toContain('PVP_abc123');
    expect(JSON.stringify(throttleLog)).not.toContain('198.51.100.7');
  });
  it('records successful usage through the record_api_usage rpc', async () => {
    const calls: LimiterCall[] = [];
    const rpcCalls: Array<Record<string, unknown>> = [];
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free', rpcCalls }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'User-Agent': '  TestClient/1.0  ' },
      }),
      env
    );
    expect(res.status).toBe(200);
    await flushAsync();
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toMatchObject({
      p_user_id: 'user-free',
      p_token_id: 'token-1',
      p_tier: 'free',
      p_reads: 1,
      p_writes: 0,
      p_throttled: 0,
      p_user_agent: 'TestClient/1.0',
    });
  });
  it('rejects inherited object keys as tiers', () => {
    expect(isKnownTier('__proto__')).toBe(false);
    expect(isKnownTier('constructor')).toBe(false);
    expect(isKnownTier('chad')).toBe(true);
  });
  it('returns 429 when the IP abuse gate limit is exceeded', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: LimiterCall[] = [];
    const abuseLimit = vi.fn().mockResolvedValue({ success: false });
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      API_ABUSE_LIMITER: { limit: abuseLimit } as unknown as RateLimit,
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
      IP_HASH_SECRET: TEST_IP_HASH_SECRET,
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '203.0.113.1' },
      }),
      env
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(res.headers.has('X-RateLimit-Limit')).toBe(false);
    expect(abuseLimit).toHaveBeenCalledWith({ key: 'api:203.0.113.1' });
    // No DO calls — abuse gate rejects before token validation.
    expect(calls).toHaveLength(0);
    const warnLog = warnSpy.mock.calls
      .map(([entry]) => entry)
      .find(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          'event' in entry &&
          entry.event === 'abuse_gate_429'
      );
    expect(warnLog).toEqual({
      event: 'abuse_gate_429',
      action: 'token-info',
      ip_hash: await expectedIpHash('203.0.113.1', TEST_IP_HASH_SECRET),
    });
    expect(JSON.stringify(warnLog)).not.toContain('203.0.113.1');
    expect(JSON.stringify(warnLog)).not.toContain('PVP_abc123');
  });
  it('logs a null hash when the abuse gate rejects without a hash secret', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: LimiterCall[] = [];
    const abuseLimit = vi.fn().mockResolvedValue({ success: false });
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      API_ABUSE_LIMITER: { limit: abuseLimit } as unknown as RateLimit,
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '203.0.113.2' },
      }),
      env
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(abuseLimit).toHaveBeenCalledWith({ key: 'api:203.0.113.2' });
    expect(calls).toHaveLength(0);
    const warnLog = warnSpy.mock.calls
      .map(([entry]) => entry)
      .find(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          'event' in entry &&
          entry.event === 'abuse_gate_429'
      );
    expect(warnLog).toEqual({ event: 'abuse_gate_429', action: 'token-info', ip_hash: null });
    expect(JSON.stringify(warnLog)).not.toContain('203.0.113.2');
    expect(JSON.stringify(warnLog)).not.toContain('PVP_abc123');
  });
  it('skips the abuse gate when the binding is absent', async () => {
    const calls: LimiterCall[] = [];
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '203.0.113.1' },
      }),
      env
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].key).toBe('daily-read:user-free');
  });
  it('fails open and logs when the abuse gate binding throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: LimiterCall[] = [];
    const abuseLimit = vi
      .fn()
      .mockRejectedValue(new Error('limiter binding failed for api:203.0.113.1'));
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      API_ABUSE_LIMITER: { limit: abuseLimit } as unknown as RateLimit,
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
      IP_HASH_SECRET: TEST_IP_HASH_SECRET,
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '203.0.113.1' },
      }),
      env
    );
    // Fail open: request proceeds to token validation and daily quota.
    expect(res.status).toBe(200);
    expect(abuseLimit).toHaveBeenCalledWith({ key: 'api:203.0.113.1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].key).toBe('daily-read:user-free');
    const warnLog = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('abuse_gate_unavailable'));
    expect(warnLog).toBeDefined();
    const parsed = JSON.parse(warnLog!);
    expect(parsed).toMatchObject({
      event: 'abuse_gate_unavailable',
      action: 'token-info',
      ip_hash: await expectedIpHash('203.0.113.1', TEST_IP_HASH_SECRET),
      reason: 'binding_error',
      error_name: 'Error',
      error_message: 'limiter binding failed for api:[redacted]',
    });
    expect(warnLog).not.toContain('203.0.113.1');
  });
  it('redacts a mixed-case IPv6 address even when the binding lowercases it', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: LimiterCall[] = [];
    const mixedCaseIp = '2001:DB8::1';
    const abuseLimit = vi
      .fn()
      .mockRejectedValue(new Error('limiter binding failed for api:2001:db8::1'));
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      API_ABUSE_LIMITER: { limit: abuseLimit } as unknown as RateLimit,
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
      IP_HASH_SECRET: TEST_IP_HASH_SECRET,
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': mixedCaseIp },
      }),
      env
    );
    expect(res.status).toBe(200);
    const warnLog = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('abuse_gate_unavailable'));
    expect(warnLog).toBeDefined();
    expect(JSON.parse(warnLog!)).toMatchObject({
      event: 'abuse_gate_unavailable',
      reason: 'binding_error',
      error_message: 'limiter binding failed for api:[redacted]',
    });
    expect(warnLog).not.toContain('2001:db8::1');
    expect(warnLog).not.toContain('2001:DB8::1');
  });
  it('redacts an IP that straddles the 200-char truncation boundary', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls: LimiterCall[] = [];
    const ip = '203.0.113.99';
    // Prefix is 24 chars; padding of 166 places the IP at char 190, so it
    // straddles the 200-char boundary (ends at 202). After replacement,
    // [redacted] (10 chars) lands at 190-199, fitting within the 200 cap.
    const prefix = 'limiter binding failed: ';
    const padding = 'x'.repeat(200 - prefix.length - ip.length + 2);
    const errorMessage = `${prefix}${padding}${ip} trailing`;
    const abuseLimit = vi.fn().mockRejectedValue(new Error(errorMessage));
    const env: Env = {
      API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
        allowed: true,
        remaining: 5,
        resetAt: Date.now() + 1000,
      })),
      API_ABUSE_LIMITER: { limit: abuseLimit } as unknown as RateLimit,
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
      IP_HASH_SECRET: TEST_IP_HASH_SECRET,
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': ip },
      }),
      env
    );
    expect(res.status).toBe(200);
    const warnLog = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('abuse_gate_unavailable'));
    expect(warnLog).toBeDefined();
    expect(warnLog).toContain('[redacted]');
    expect(warnLog).not.toContain(ip);
    expect(warnLog).not.toContain('203.0.113.');
  });
  for (const property of ['name', 'message'] as const) {
    it(`fails open when an abuse-gate error ${property} getter throws`, async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const limiterError = new Error('limiter binding failed');
      Object.defineProperty(limiterError, property, {
        get: () => {
          throw new Error(`${property} getter failed`);
        },
      });
      const calls: LimiterCall[] = [];
      const env: Env = {
        API_GATEWAY_LIMITER: makeCapturingLimiter(calls, () => ({
          allowed: true,
          remaining: 5,
          resetAt: Date.now() + 1000,
        })),
        API_ABUSE_LIMITER: {
          limit: vi.fn().mockRejectedValue(limiterError),
        } as unknown as RateLimit,
        SUPABASE_URL: 'https://supabase.example',
        SUPABASE_ANON_KEY: 'anon',
        SUPABASE_SERVICE_ROLE_KEY: 'service',
        ALLOWED_ORIGIN: '*',
      };
      vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free' }));
      const res = await worker.fetch(
        buildRequest('/token', {
          method: 'GET',
          headers: { Authorization: 'Bearer PVP_abc123', 'CF-Connecting-IP': '203.0.113.1' },
        }),
        env
      );
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      const warnLog = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .find((entry) => entry.includes('abuse_gate_unavailable'));
      expect(warnLog).toBeDefined();
      expect(JSON.parse(warnLog!)).toMatchObject({
        event: 'abuse_gate_unavailable',
        reason: 'binding_error',
        [`error_${property}`]: 'Unknown',
      });
    });
  }
  const malformedQuotaCases: Array<{
    name: string;
    payload: () => Record<string, unknown>;
  }> = [
    {
      name: 'missing allowed',
      payload: () => ({ remaining: 5, resetAt: Date.now() + 60_000 }),
    },
    {
      name: 'missing resetAt',
      payload: () => ({ allowed: true, remaining: 5 }),
    },
    {
      name: 'expired resetAt',
      payload: () => ({ allowed: false, remaining: 0, resetAt: Date.now() - 1000 }),
    },
    {
      name: 'out-of-range remaining',
      payload: () => ({
        allowed: true,
        remaining: Number.MAX_SAFE_INTEGER,
        resetAt: Date.now() + 60_000,
      }),
    },
    {
      name: 'fractional remaining',
      payload: () => ({ allowed: true, remaining: 0.5, resetAt: Date.now() + 60_000 }),
    },
    {
      name: 'contradictory allowed state',
      payload: () => ({ allowed: false, remaining: 3, resetAt: Date.now() + 60_000 }),
    },
    {
      name: 'far-future resetAt',
      payload: () => ({ allowed: false, remaining: 0, resetAt: Date.now() + 86_400_000 * 2 }),
    },
  ];
  for (const { name, payload } of malformedQuotaCases) {
    it(`treats a malformed daily quota DO payload (${name}) as unavailable and fails open`, async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const malformedPayload = payload();
      const rpcCalls: Array<Record<string, unknown>> = [];
      const env: Env = {
        API_GATEWAY_LIMITER: {
          idFromName: (key: string) => key,
          get: () => ({
            fetch: async () =>
              new Response(JSON.stringify(malformedPayload), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
          }),
        } as unknown as Env['API_GATEWAY_LIMITER'],
        SUPABASE_URL: 'https://supabase.example',
        SUPABASE_ANON_KEY: 'anon',
        SUPABASE_SERVICE_ROLE_KEY: 'service',
        ALLOWED_ORIGIN: '*',
      };
      vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free', rpcCalls }));
      const res = await worker.fetch(
        buildRequest('/token', {
          method: 'GET',
          headers: { Authorization: 'Bearer PVP_abc123' },
        }),
        env
      );
      expect(res.status).toBe(200);
      await flushAsync();
      expect(rpcCalls).toHaveLength(1);
      expect(rpcCalls[0]).toMatchObject({ p_user_id: 'user-free', p_throttled: 0, p_reads: 1 });
      const warnLog = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .find((s) => s.includes('daily_quota_unavailable'));
      expect(warnLog).toBeDefined();
      expect(JSON.parse(warnLog!)).toMatchObject({
        event: 'daily_quota_unavailable',
        action: 'token-info',
        user_id: 'user-free',
        token_id: 'token-1',
        reason: 'bad_json',
      });
    });
  }
  it('fails open and logs when the daily quota DO is unavailable', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rpcCalls: Array<Record<string, unknown>> = [];
    const env: Env = {
      API_GATEWAY_LIMITER: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async () => new Response('Internal Error', { status: 500 }),
        }),
      } as unknown as Env['API_GATEWAY_LIMITER'],
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'anon',
      SUPABASE_SERVICE_ROLE_KEY: 'service',
      ALLOWED_ORIGIN: '*',
    };
    vi.stubGlobal('fetch', makeFetchMock({ userId: 'user-free', rpcCalls }));
    const res = await worker.fetch(
      buildRequest('/token', {
        method: 'GET',
        headers: { Authorization: 'Bearer PVP_abc123' },
      }),
      env
    );
    expect(res.status).toBe(200);
    await flushAsync();
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toMatchObject({ p_user_id: 'user-free', p_throttled: 0, p_reads: 1 });
    const warnLog = warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((s) => s.includes('daily_quota_unavailable'));
    expect(warnLog).toBeDefined();
    const parsed = JSON.parse(warnLog!);
    expect(parsed).toMatchObject({
      event: 'daily_quota_unavailable',
      action: 'token-info',
      user_id: 'user-free',
      token_id: 'token-1',
      reason: 'http_status',
    });
  });
});
