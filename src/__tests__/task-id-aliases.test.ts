import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '@tarkovtracker/progress-contracts/fixtures/task-id-aliases.json';
import type { Env } from '../types';
const env = {
  SUPABASE_URL: 'https://aliases.example',
  SUPABASE_SERVICE_ROLE_KEY: 'test-only',
  TASK_ID_ALIASES_ENABLED: 'true',
} as Env;
beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('authoritative task identity manifests', () => {
  it('does not call a new RPC until enabled', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    expect(await getTaskIdAliases({ ...env, TASK_ID_ALIASES_ENABLED: 'false' }, 'pvp')).toEqual({
      tasks: {},
      objectives: {},
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('caches validated data, keeps modes isolated and revalidates after ten minutes', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => Response.json(fixture));
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    expect(await getTaskIdAliases(env, 'pvp')).toEqual(fixture.modes.regular);
    expect(await getTaskIdAliases(env, 'pve')).toEqual(fixture.modes.pve);
    expect(await getTaskIdAliases(env, 'seasonal')).toEqual(fixture.modes['pvp-season']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(599_999);
    expect(await getTaskIdAliases(env, 'pvp')).toEqual(fixture.modes.regular);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    fetchMock.mockImplementationOnce(async () => new Response('unavailable', { status: 503 }));
    await expect(getTaskIdAliases(env, 'pvp')).rejects.toThrow('unavailable');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('shares one frozen snapshot across concurrent callers and equivalent refreshes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const reordered = structuredClone(fixture);
    const objectives = Object.entries(reordered.modes.regular.objectives);
    reordered.modes.regular.objectives = Object.fromEntries(
      objectives.reverse()
    ) as typeof reordered.modes.regular.objectives;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => Response.json(fixture))
      .mockImplementation(async () => Response.json(reordered));
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    const getConcurrently = () =>
      Promise.all([
        getTaskIdAliases(env, 'pvp'),
        getTaskIdAliases(env, 'pvp'),
        getTaskIdAliases(env, 'seasonal'),
      ]);
    const [first, sameMode, seasonal] = await getConcurrently();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sameMode).toBe(first);
    expect(seasonal).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.tasks)).toBe(true);
    expect(Object.isFrozen(first.objectives)).toBe(true);
    expect(Object.values(first.objectives).every(Object.isFrozen)).toBe(true);
    vi.setSystemTime(Date.now() + 600_001);
    const [refreshed, peer, refreshedSeasonal] = await getConcurrently();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshed).toBe(first);
    expect(peer).toBe(first);
    expect(refreshedSeasonal).toBe(seasonal);
  });
  it('publishes changed aliases and retains references for unaffected modes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const changed = structuredClone(fixture);
    changed.modes.regular.objectives.placeholder_honest_review_obj01.id = '0123456789abcdef01234567';
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => Response.json(fixture))
      .mockImplementation(async () => Response.json(changed));
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    const first = await getTaskIdAliases(env, 'pvp');
    const seasonal = await getTaskIdAliases(env, 'seasonal');
    vi.setSystemTime(Date.now() + 600_001);
    const next = await getTaskIdAliases(env, 'pvp');
    expect(next).not.toBe(first);
    expect(next).toEqual(changed.modes.regular);
    expect(await getTaskIdAliases(env, 'seasonal')).toBe(seasonal);
  });
  it('retains completed snapshots for separate configured Supabase paths', async () => {
    const other = { ...env, SUPABASE_URL: 'https://aliases.example/second-project' };
    const otherFixture = structuredClone(fixture);
    otherFixture.modes.regular.objectives.placeholder_honest_review_obj01.id =
      '0123456789abcdef01234567';
    const fetchMock = vi.fn<typeof fetch>(async (url) =>
      Response.json(String(url).startsWith(other.SUPABASE_URL) ? otherFixture : fixture)
    );
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    const [first, second] = await Promise.all([
      getTaskIdAliases(env, 'pvp'),
      getTaskIdAliases(other, 'pvp'),
    ]);
    expect(first).toEqual(fixture.modes.regular);
    expect(second).toEqual(otherFixture.modes.regular);
    expect(await getTaskIdAliases(env, 'pvp')).toBe(first);
    expect(await getTaskIdAliases(other, 'pvp')).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('bounds the number of retained Supabase sources', async () => {
    const fetchMock = vi.fn(async () => Response.json(fixture));
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    const first = await getTaskIdAliases(env, 'pvp');
    for (let i = 0; i < 4; i++) {
      await getTaskIdAliases({ ...env, SUPABASE_URL: `${env.SUPABASE_URL}/project-${i}` }, 'pvp');
    }
    expect(await getTaskIdAliases(env, 'pvp')).not.toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
  it.each([
    { name: 'HTTP failure', reply: () => new Response('unavailable', { status: 503 }) },
    { name: 'invalid manifest', reply: () => Response.json({}) },
    { name: 'oversized manifest', reply: () => new Response(' '.repeat(256 * 1024 + 1)) },
    {
      name: 'timeout',
      reply: async (signal?: AbortSignal | null) => {
        if (!signal) throw new Error('Missing timeout signal');
        signal.throwIfAborted();
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    },
  ])('shares a $name and permits a new attempt after it', async ({ name, reply }) => {
    const actualTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout =
      name === 'timeout'
        ? vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => actualTimeout(5))
        : undefined;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_url, init) => reply(init?.signal))
      .mockImplementation(async () => Response.json(fixture));
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    const failures = await Promise.allSettled([
      getTaskIdAliases(env, 'pvp'),
      getTaskIdAliases(env, 'pve'),
    ]);
    expect(failures.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(fetchMock).toHaveBeenCalledOnce();
    if (timeout) {
      expect(timeout).toHaveBeenCalledWith(5000);
      expect(fetchMock.mock.calls[0][1]?.signal?.reason).toMatchObject({ name: 'TimeoutError' });
    }
    await expect(getTaskIdAliases(env, 'pvp')).resolves.toEqual(fixture.modes.regular);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('cancels the body of a failed manifest request', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status: 503 })));
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    await expect(getTaskIdAliases(env, 'pvp')).rejects.toThrow('unavailable');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([{}, { ...fixture, schemaVersion: 2 }])(
    'fails closed for an invalid manifest %j',
    async (value) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => Response.json(value))
      );
      const { getTaskIdAliases } = await import('../services/task-id-aliases');
      await expect(getTaskIdAliases(env, 'pvp')).rejects.toThrow();
    }
  );
  it('normalizes the RPC path and never follows service-credential redirects', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 302, headers: { location: 'https://other.invalid/' } })
    );
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    await expect(
      getTaskIdAliases(
        { ...env, SUPABASE_URL: 'https://aliases.example/project/?debug=1#fragment' },
        'pvp'
      )
    ).rejects.toThrow('unavailable');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://aliases.example/project/rest/v1/rpc/get_progress_task_id_aliases'
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });
  it('rejects insecure configuration before sending service credentials', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    await expect(
      getTaskIdAliases({ ...env, SUPABASE_URL: 'http://aliases.example' }, 'pvp')
    ).rejects.toThrow('HTTPS');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('bounds streamed responses without trusting content-length', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(' '.repeat(256 * 1024 + 1)))
    );
    const { getTaskIdAliases } = await import('../services/task-id-aliases');
    await expect(getTaskIdAliases(env, 'pvp')).rejects.toThrow('size limit');
  });
});
