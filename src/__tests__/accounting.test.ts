import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordAccounting } from '../services/accounting';
import type { Env } from '../types';
const env = { SUPABASE_URL: 'https://supabase.example', SUPABASE_SERVICE_ROLE_KEY: 'test' } as Env;
const identity = { userId: 'user', tokenId: 'token' };
const save = (outcome: 'throttled' | 'unavailable' | 'counted', kind: 'read' | 'write' = 'read') =>
  recordAccounting(
    env,
    identity,
    {
      endpoint: kind === 'read' ? 'GET /progress' : 'POST /progress/tasks',
      decision: {
        ...identity,
        kind,
        tier: 'free',
        outcome,
        at: '2026-12-20T00:00:00Z',
        limit: 100,
        remaining: 0,
        resetAt: 1000,
      },
    },
    outcome === 'throttled' ? 429 : 200,
    'Client/1',
    'PVP_secret'
  );
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('gateway accounting', () => {
  it.each([
    ['throttled', 'write', 0, 0, 1],
    ['counted', 'write', 0, 1, 0],
    ['unavailable', 'read', 1, 0, 0],
  ] as const)(
    'sends one transaction for %s %s',
    async (outcome, kind, reads, writes, throttled) => {
      const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
      vi.stubGlobal('fetch', fetch);
      await save(outcome, kind);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(String(url)).toMatch(/\/rpc\/record_api_gateway_accounting$/);
      expect(JSON.parse(init.body)).toMatchObject({
        p_reads: reads,
        p_writes: writes,
        p_throttled: throttled,
        p_client: 'client',
        p_user_agent: 'Client/1',
        p_outcome: outcome,
        p_user_id: 'user',
        p_token_id: 'token',
        p_status: throttled ? 429 : 200,
      });
      expect(init.body).not.toContain('PVP_secret');
    }
  );
  it('accounts only for lifetime usage before a decision', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    await recordAccounting(env, identity, undefined, 500, 'Client/1', 'PVP_secret');
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      p_user_id: 'user',
      p_token_id: 'token',
    });
  });
  it.each([500, 403, 404, 400, 0])('does not replay ambiguous failure %i', async (status) => {
    const fetch = vi.fn();
    if (status)
      fetch.mockResolvedValue(
        Response.json({ code: status >= 500 ? 'PGRST202' : 'other' }, { status })
      );
    else fetch.mockRejectedValue(new Error('network'));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await save('counted');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([400, 404])('retains both legacy usage signatures on %i PGRST202', async (status) => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const rpc = String(url).split('/').pop()!;
      calls.push(rpc);
      if (
        rpc === 'record_api_gateway_accounting' ||
        (rpc === 'record_api_usage' && 'p_user_agent' in JSON.parse(String(init.body)))
      )
        return Response.json({ code: 'PGRST202' }, { status });
      return new Response(null, { status: 204 });
    });
    await save('counted');
    expect(calls.sort()).toEqual([
      'increment_token_usage',
      'record_api_gateway_accounting',
      'record_api_request_activity',
      'record_api_usage',
      'record_api_usage',
    ]);
  });
});
