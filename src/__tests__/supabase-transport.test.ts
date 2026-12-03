import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateToken } from '../auth';
import { handleUpdateLevel } from '../handlers/progress';
import { handleGetTeamProgress } from '../handlers/team';
import { readApiProgress } from '../services/read-api-progress';
import type { ApiToken, Env } from '../types';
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
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', upstream);
    const result = await validateToken(
      { ...env, SUPABASE_URL: 'https://supabase.example/workspace/?ignored=true#fragment' },
      'PVP_test'
    );
    expect(result).toMatchObject({ status: 401 });
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0];
    expect(String(url)).toMatch(/^https:\/\/supabase\.example\/workspace\/rest\/v1\/api_tokens\?/);
    expect(String(url)).not.toMatch(/ignored|fragment/);
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('apikey')).toBe('test-service');
  });
  it('rejects a non-HTTPS configuration before starting a request', async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(Response.json([]));
    vi.stubGlobal('fetch', upstream);
    const result = await validateToken({ ...env, SUPABASE_URL: 'http://supabase.example' }, 'PVP_test');
    expect(result).toMatchObject({ status: 500 });
    expect(upstream).not.toHaveBeenCalled();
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
