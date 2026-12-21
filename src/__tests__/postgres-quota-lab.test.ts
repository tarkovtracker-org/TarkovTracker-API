import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDailyDenials, dailyQuota } from '../authentication';
import { consumePostgresDailyQuota } from '../services/postgres-quota-lab';
import type { Env } from '../types';
const USER = '433541d9-d5bb-4b3e-bb40-4488cc9ecf33';
const NOW = Date.UTC(2026, 11, 22, 18);
const RESET = Date.UTC(2026, 11, 23);
const RESET_TEXT = '2026-12-23T00:00:00+00:00';
const makeEnv = () => {
  const doFetch = vi.fn(async () => Response.json({ allowed: true, remaining: 4, resetAt: RESET }));
  const env = {
    API_HOST: 'quota-lab.invalid',
    DAILY_QUOTA_BACKEND: 'postgres',
    SUPABASE_URL: 'https://supabase.example/project',
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
    API_GATEWAY_LIMITER: {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({ fetch: doFetch })),
    },
  } as unknown as Env;
  return { env, doFetch };
};
const permit = { allowed: true, remaining: 4, reset_at: RESET_TEXT };
describe('Postgres quota experiment', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    clearDailyDenials();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('uses one service-role RPC only with both disposable sentinels', async () => {
    const { env, doFetch } = makeEnv();
    const fetch = vi.fn().mockResolvedValue(Response.json([permit]));
    vi.stubGlobal('fetch', fetch);
    expect(await dailyQuota(env, USER, 'read', 5)).toMatchObject({
      allowed: true,
      remaining: 4,
      resetAt: RESET,
      limit: 5,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://supabase.example/project/rest/v1/rpc/consume_api_daily_quota');
    expect(init.method).toBe('POST');
    expect(init.headers.get('authorization')).toBe('Bearer synthetic-service-key');
    expect(init.redirect).toBe('manual');
    expect(JSON.parse(String(init.body))).toEqual({
      p_user_id: USER,
      p_kind: 'read',
      p_limit: 5,
    });
    expect(doFetch).not.toHaveBeenCalled();
    expect(await dailyQuota({ ...env, API_HOST: 'api.tarkovtracker.org' }, USER, 'read', 5))
      .toMatchObject({ allowed: true, remaining: 4 });
    expect(await dailyQuota({ ...env, DAILY_QUOTA_BACKEND: undefined }, USER, 'read', 5))
      .toMatchObject({ allowed: true, remaining: 4 });
    expect(doFetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not retry or switch counters after an ambiguous failure', async () => {
    const { env, doFetch } = makeEnv();
    const fetch = vi.fn().mockRejectedValue(new Error('connection closed after request'));
    vi.stubGlobal('fetch', fetch);
    expect(await dailyQuota(env, USER, 'write', 5)).toMatchObject({
      allowed: false, unavailable: true, reason: 'fetch_error',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(doFetch).not.toHaveBeenCalled();
  });
  it('keeps exact denials backend-specific and rechecks after a tier increase or UTC reset', async () => {
    const { env, doFetch } = makeEnv();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json([{ ...permit, allowed: false, remaining: 0 }]))
      .mockResolvedValueOnce(Response.json([{ ...permit, remaining: 0 }]))
      .mockResolvedValueOnce(Response.json([{ ...permit, reset_at: '2026-12-24T00:00:00Z' }]));
    vi.stubGlobal('fetch', fetch);
    expect((await dailyQuota(env, USER, 'read', 5)).allowed).toBe(false);
    expect((await dailyQuota(env, USER, 'read', 5)).allowed).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await dailyQuota({ ...env, DAILY_QUOTA_BACKEND: undefined }, USER, 'read', 5)).allowed).toBe(true);
    expect(doFetch).toHaveBeenCalledTimes(1);
    expect((await dailyQuota(env, USER, 'read', 6)).allowed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    vi.setSystemTime(RESET + 100);
    expect((await dailyQuota(env, USER, 'read', 5)).allowed).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it.each([
    [],
    [permit, permit],
    [{ ...permit, allowed: 'true' }],
    [{ ...permit, remaining: 5 }],
    [{ ...permit, reset_at: '2026-12-22T22:00:00Z' }],
    [{ ...permit, reset_at: '2026-12-23T00:00:00' }],
  ].map((payload) => ({ payload })))('rejects invalid results: $payload', async ({ payload }) => {
    const { env } = makeEnv();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(payload)));
    expect(await consumePostgresDailyQuota(env, USER, 'read', 5)).toMatchObject({
      allowed: false, unavailable: true, reason: 'bad_json',
    });
  });
});
