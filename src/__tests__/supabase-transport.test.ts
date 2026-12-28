import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateToken } from '../auth';
import { handleUpdateLevel } from '../handlers/progress';
import { handleGetTeamProgress } from '../handlers/team';
import { readApiProgress } from '../services/read-api-progress';
import { resolveTier } from '../services/supporter';
import { recordUsage } from '../services/usage';
import type { ApiToken, Env } from '../types';
import { authResult as v1Result, tokenRow, usageToday } from './auth-fixture';
const authResult = { ...v1Result, ...usageToday() };
const env: Env = {
  API_GATEWAY_LIMITER: {} as Env['API_GATEWAY_LIMITER'],
  SUPABASE_URL: 'https://supabase.example',
  SUPABASE_ANON_KEY: 'test-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service',
};
const token: ApiToken = {
  token_id: 'token',
  user_id: 'user',
  token_hash: '',
  permissions: ['WP'],
  game_mode: 'pvp',
  is_active: true,
  usage_count: 0,
};
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe('gateway Supabase transport', () => {
  it('uses a credential-bearing request with manual redirects and the configured HTTPS path', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json(null));
    vi.stubGlobal('fetch', upstream);
    const result = await validateToken(
      { ...env, SUPABASE_URL: 'https://supabase.example/workspace/?ignored=true#fragment' },
      'PVP_test'
    );
    expect(result).toMatchObject({ status: 401 });
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(String(url)).toBe('https://supabase.example/workspace/rest/v1/rpc/authenticate_api_token_v2');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    const headers = new Headers(init?.headers);
    expect(headers.get('apikey')).toBe('test-service');
    expect(headers.get('Authorization')).toBe('Bearer test-service');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({
      p_token_hash: createHash('sha256').update('PVP_test').digest('hex'),
    });
  });
  it.each(['http://supabase.example', 'https://example-user:example-password@supabase.example'])(
    'rejects unsafe configuration %s before starting a request',
    async (SUPABASE_URL) => {
      const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json([]));
      vi.stubGlobal('fetch', upstream);
      const result = await validateToken({ ...env, SUPABASE_URL }, 'PVP_test');
      expect(result).toMatchObject({ status: 500 });
      expect(upstream).not.toHaveBeenCalled();
    }
  );
  it('logs diagnostic reason codes for optional calls without raw request errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('sensitive request details')));
    const invalid = { ...env, SUPABASE_URL: 'http://supabase.example' };
    await expect(resolveTier(invalid, 'test-transport-user')).resolves.toBe('free');
    await recordUsage(env, {
      userId: token.user_id,
      tokenId: token.token_id,
      tier: 'free',
      kind: 'read',
      throttled: false,
      userAgent: null,
    });
    expect(warn.mock.calls).toEqual([
      ['resolveTier failed, defaulting to free', { reason: 'invalid_url' }],
      ['recordUsage unavailable', { reason: 'network' }],
    ]);
  });
  it.each([
    [400, '{'],
    [404, 'null'],
    [404, JSON.stringify({ code: 'PGRST205' })],
    [404, JSON.stringify({ code: 'PGRST202', detail: 'x'.repeat(1024) })],
    ...[200, 302, 401, 403, 429, 500, 503].map((status): [number, string] => [
      status, JSON.stringify({ code: 'PGRST202' }),
    ]),
  ] as const)('fails closed without a legacy read on unconfirmed RPC absence (HTTP %i)', async (status, body) => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }));
    vi.stubGlobal('fetch', upstream);
    await expect(validateToken(env, 'PVP_test')).resolves.toEqual({
      valid: false, error: 'Token validation failed', status: 500,
    });
    expect(upstream).toHaveBeenCalledOnce();
  });
  it.each([
    [authResult], v1Result, { ...tokenRow, ...usageToday() }, { ...authResult, tier: 'unknown' }, { ...authResult, tier: ['chad'] },
    { ...authResult, token_hash: 'unexpected' }, { ...authResult, is_active: 'false' },
    { ...authResult, permissions: 'GP' }, { ...authResult, expires_at: 'invalid' },
    { ...authResult, daily_reads: undefined }, { ...authResult, daily_reads: '0' },
    { ...authResult, daily_reads: -1 }, { ...authResult, daily_writes: 0.5 },
    { ...authResult, usage_day: null }, { ...authResult, usage_day: '2026-02-31T00:00:00Z' },
    { ...authResult, usage_day: '2026-13-01' },
  ].map((result) => ({ result })))('rejects malformed authentication JSONB (case %#)', async ({ result }) => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json(result));
    vi.stubGlobal('fetch', upstream);
    await expect(validateToken(env, 'PVP_test', 'GP')).resolves.toMatchObject({ status: 500 });
    expect(upstream).toHaveBeenCalledOnce();
  });
  it.each(['network', 'invalid JSON'])('does not log request or payload details on %s', async (failure) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const upstream = vi.fn<typeof fetch>().mockImplementation(async () => {
      const detail = 'test-service PVP_test private-note';
      if (failure === 'network') throw new Error(detail);
      return new Response(detail);
    });
    vi.stubGlobal('fetch', upstream);
    await expect(validateToken(env, 'PVP_test')).resolves.toMatchObject({ status: 500 });
    expect(upstream).toHaveBeenCalledOnce();
    expect(error.mock.calls).toEqual([['Token validation error:', {
      reason: failure === 'network' ? 'network' : 'unexpected_response',
    }]]);
  });
  it('cancels the unread body of an unsuccessful token lookup', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 503 })));
    await expect(validateToken(env, 'PVP_test')).resolves.toMatchObject({ status: 500 });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([
    { name: 'token lookup', run: () => validateToken(env, 'PVP_test'), outcome: { status: 500 } },
    { name: 'progress write', run: () => handleUpdateLevel(env, token, 1, 'pvp') },
    { name: 'revisioned read', run: () => readApiProgress(env, token.user_id, 'pvp', 0) },
    { name: 'team read', run: () => handleGetTeamProgress(env, token, 'pvp') },
  ])('bounds $name with the required request deadline', async ({ run, outcome }) => {
    const actualTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => actualTimeout(5));
    const upstream = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const signal = init?.signal;
      if (!signal) return new Response(null, { status: 503 });
      signal.throwIfAborted();
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    vi.stubGlobal('fetch', upstream);
    const pending = run();
    if (outcome) await expect(pending).resolves.toMatchObject(outcome);
    else await expect(pending).rejects.toThrow();
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream.mock.calls[0][1]?.signal).toBe(timeout.mock.results[0].value);
    expect(upstream.mock.calls[0][1]?.signal?.reason).toMatchObject({ name: 'TimeoutError' });
  });
});
