import { emptyTaskIdAliases } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRevisionedGetProgress } from '../handlers/progress';
import { handleGetTeamProgress } from '../handlers/team';
import { conditionalReadResponse, representationBytes } from '../responses';
import { requestAvailability } from '../services/map-availability';
import { readApiProgress } from '../services/read-api-progress';
import { getTaskIdAliases } from '../services/task-id-aliases';
import { getHideoutStations, getTasks } from '../services/tarkov';
import { getUserDisplayName } from '../utils/user-display-name';
import type { ApiToken, Env } from '../types';
vi.mock('../services/task-id-aliases', () => ({ getTaskIdAliases: vi.fn() }));
vi.mock('../services/tarkov', () => ({ getTasks: vi.fn(), getHideoutStations: vi.fn() }));
vi.mock('../utils/user-display-name', () => ({ getUserDisplayName: vi.fn() }));
const env: Env = {
  API_GATEWAY_LIMITER: {} as Env['API_GATEWAY_LIMITER'],
  SUPABASE_URL: 'https://revisioned-progress.example',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
};
const token: ApiToken = {
  token_id: 'token',
  user_id: 'user',
  token_hash: '',
  permissions: ['GP'],
  game_mode: 'pvp',
  is_active: true,
  usage_count: 0,
};
afterEach(() => vi.unstubAllGlobals());
describe('revisioned progress validation', () => {
  it('defaults a null game edition to the legacy value', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ game_edition: null, unchanged: false, tasks_require_trader_levels: true }));
    await expect(readApiProgress(env, token.user_id, 'pvp', 0)).resolves.toMatchObject({
      game_edition: 1,
    });
  });
  it('validates an unchanged null edition against the normalized known edition', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ game_edition: null, revision: 'current', unchanged: true, tasks_require_trader_levels: false })
    );
    const read = (gameEdition: number, requireTraderLevels = false) =>
      readApiProgress(env, token.user_id, 'pvp', 0, { revision: 'current', gameEdition, requireTraderLevels });
    await expect(read(1)).resolves.toMatchObject({ game_edition: 1, unchanged: true });
    await expect(read(2)).rejects.toThrow('Unexpected unchanged progress snapshot');
    await expect(read(1, true)).rejects.toThrow('Unexpected unchanged progress snapshot');
  });
  it.each([0, -1, 1.5, '2', undefined])('rejects a malformed game edition %j', async (edition) => {
    vi.stubGlobal('fetch', async () => Response.json({ game_edition: edition, unchanged: false }));
    await expect(readApiProgress(env, token.user_id, 'pvp', 0)).rejects.toThrow('Invalid game edition');
  });
  it('recomputes the ETag when the fallback name or the public input snapshots change', async () => {
    vi.mocked(getTaskIdAliases).mockResolvedValue(emptyTaskIdAliases().modes.regular);
    vi.mocked(getTasks).mockResolvedValue([]);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    vi.mocked(getUserDisplayName).mockResolvedValue('Before');
    const knownRevisions: (string | null)[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      expect(input).toBe(`${env.SUPABASE_URL}/rest/v1/rpc/read_api_progress_v2`);
      const { p_known_revision: knownRevision } = JSON.parse(String(init.body));
      knownRevisions.push(knownRevision);
      return Response.json({
        revision: 'current',
        game_edition: 1,
        tasks_require_trader_levels: true,
        unchanged: knownRevision === 'current',
        progress_data: knownRevision === 'current'
          ? null
          : { level: 10, taskCompletions: { old: { complete: true } } },
      });
    });
    const initial = await handleRevisionedGetProgress(env, token, null);
    const response = async (etag: string) =>
      conditionalReadResponse(
        new Request('https://api.tarkovtracker.org/progress', { headers: { 'If-None-Match': etag } }),
        await handleRevisionedGetProgress(env, token, etag)
      );
    expect((await response(initial.etag)).status).toBe(304);
    vi.mocked(getUserDisplayName).mockResolvedValue('After');
    const renamed = await response(initial.etag);
    expect(renamed.status).toBe(200);
    await expect(renamed.json()).resolves.toMatchObject({ data: { displayName: 'After' } });
    const current = renamed.headers.get('ETag')!;
    vi.mocked(getTasks).mockResolvedValue([]);
    expect((await response(current)).status).toBe(304);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    expect((await response(current)).status).toBe(304);
    vi.mocked(getTaskIdAliases).mockResolvedValue({ tasks: { old: 'new' }, objectives: {} });
    const remapped = await response(current);
    expect(remapped.status).toBe(200);
    await expect(remapped.json()).resolves.toMatchObject({
      data: { tasksProgress: [{ id: 'new', complete: true }] },
    });
    // Identical catalog refreshes still use the normal ETag after a full read.
    expect(knownRevisions).toEqual([null, 'current', null, null, null, null]);
  });
});
describe('private projection reuse', () => {
  it('drops preference-bearing validators on legacy fallback', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 'PGRST202' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ game_edition: 2, revision: 'r', unchanged: false }));
    vi.stubGlobal('fetch', fetch);
    const result = await readApiProgress(env, token.user_id, 'pvp', 0,
      { revision: 'r', gameEdition: 2, requireTraderLevels: false });
    expect(result.tasks_require_trader_levels).toBeUndefined();
    expect(fetch.mock.calls[1][0]).toMatch(/\/read_api_progress$/);
    expect(JSON.parse(fetch.mock.calls[1][1].body).p_known_revision).toBeNull();
  });
  it.each(['pvp', 'pve', 'seasonal'] as const)('requires exact preference and release evidence in %s', async (mode) => {
    const account = { ...token, user_id: 'probe-' + mode, game_mode: mode };
    const configured = { ...env, MAP_AVAILABILITY_SERVICE_TOKEN: 'test' };
    vi.mocked(getTaskIdAliases).mockResolvedValue(emptyTaskIdAliases().modes.regular);
    vi.mocked(getTasks).mockResolvedValue([]);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    let preference = false;
    const catalog = '%5B%22catalog%22%5D';
    const versioned = (build: string) => 'v2:' + build.repeat(40) + ':' + catalog;
    let release = versioned('a');
    let activeId = 'one';
    let unchanged = true;
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).includes('get_active_season_number')) return Response.json(1);
      const args = JSON.parse(String(init.body));
      if (String(url).endsWith('/_internal/map-quest-availability')) {
        calls.push(args);
        if (args.knownRelease) return Response.json({ unchanged, release });
        return Response.json({ activeTaskIds: [activeId] }, { headers: { 'X-Availability-Release': release } });
      }
      const hit = args.p_known_revision === 'r' && args.p_known_require_trader_levels === preference;
      return Response.json({ revision: 'r', game_edition: 1, tasks_require_trader_levels: preference,
        unchanged: hit, progress_data: hit ? null : { displayName: 'Player', level: 5 } });
    });
    const read = () => handleRevisionedGetProgress(configured, account, null);
    const first = await read();
    expect(await read()).toBe(first);
    expect(calls).toEqual([expect.objectContaining({ requireTraderLevels: false }), { mode, knownRelease: versioned('a') }]);
    release = versioned('b');
    activeId = 'two';
    const second = await read();
    expect(second.etag).not.toBe(first.etag);
    expect(calls[3]).toHaveProperty('progress');
    if (!second.payload) throw new Error('Expected a full private read');
    const gzip = new Request('https://api.example/progress', {
      headers: { 'Accept-Encoding': 'gzip, identity;q=0' },
    });
    const compressed = await (await conditionalReadResponse(gzip, second)).arrayBuffer();
    const retained = second.gzipped;
    expect(retained).toEqual(new Uint8Array(compressed));
    unchanged = false;
    release = versioned('c');
    expect(await read()).toBe(second);
    expect(calls[4]).toEqual({ mode, knownRelease: versioned('b') });
    expect(calls[5]).toHaveProperty('progress');
    unchanged = true;
    expect(await read()).toBe(second);
    expect(calls[6]).toEqual({ mode, knownRelease: versioned('c') });
    // Updating only the verified build must preserve B4's completed gzip bytes.
    expect(second.gzipped).toBe(retained);
    preference = true;
    await read();
    expect(calls[7]).toMatchObject({ requireTraderLevels: true });
    expect(calls).toHaveLength(8);
    // Old Pages deployed again: full evaluation is allowed, but forget the legacy release.
    release = catalog;
    unchanged = false;
    const legacy = await read();
    expect(legacy.etag).toBe(second.etag);
    expect(calls[8]).toEqual({ mode, knownRelease: versioned('c') });
    expect(calls[9]).toHaveProperty('progress');
    expect(await read()).toBe(legacy);
    expect(calls[10]).toHaveProperty('progress');
    expect(calls).toHaveLength(11);
  });
  it('compares only exact trimmed canonical responses and enforces body bytes', async () => {
    const configured = { ...env, MAP_AVAILABILITY_SERVICE_TOKEN: 'test' };
    const text = JSON.stringify({ activeTaskIds: ['a'] });
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(` ${text}\n`))
      .mockResolvedValueOnce(Response.json({ activeTaskIds: [42] }));
    vi.stubGlobal('fetch', fetcher);
    expect(await requestAvailability(configured, '{}', 2, text)).toEqual({ ids: null, release: undefined });
    expect(await requestAvailability(configured, '{}', 2, text)).toBeNull();
    expect(await requestAvailability(configured, '{}', 1024 ** 2 + 1, text)).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('keeps full availability without trusting unversioned or malformed release headers', async () => {
    const configured = { ...env, MAP_AVAILABILITY_SERVICE_TOKEN: 'test' };
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ activeTaskIds: ['a'] }, {
        headers: { 'X-Availability-Release': '%5B%5D' },
      }))
      .mockResolvedValueOnce(Response.json({ activeTaskIds: ['a'] }, {
        headers: { 'X-Availability-Release': 'v2:' + 'A'.repeat(40) + ':%5B%5D' },
      }));
    vi.stubGlobal('fetch', fetcher);
    for (let i = 0; i < 2; i++) {
      expect(await requestAvailability(configured, '{}', 2)).toEqual({
        ids: new Set(['a']),
        release: undefined,
      });
    }
  });
  it.each(['pvp', 'pve', 'seasonal'] as const)('revalidates live map gates in %s', async (mode) => {
    const account = { ...token, user_id: 'map-' + mode, game_mode: mode };
    const configured = { ...env, MAP_AVAILABILITY_SERVICE_TOKEN: 'test' };
    vi.mocked(getTaskIdAliases).mockResolvedValue(emptyTaskIdAliases().modes.regular);
    vi.mocked(getTasks).mockResolvedValue([]);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    let ids: string[] | null = ['a', 'b'];
    let revision = 'v1';
    const revisions: (string | null)[] = [];
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).includes('get_active_season_number')) return Response.json(1);
      if (String(url).endsWith('/_internal/map-quest-availability')) {
        calls.push(String(init.body));
        return ids ? Response.json({ activeTaskIds: ids }) : new Response(null, { status: 503 });
      }
      const known = JSON.parse(String(init.body)).p_known_revision;
      revisions.push(known);
      return Response.json({
        game_edition: 1,
        revision,
        tasks_require_trader_levels: true,
        unchanged: known === revision,
        progress_data: known === revision ? null : { displayName: 'Player', level: revision === 'v1' ? 10 : 11 },
      });
    });
    const read = (etag: string | null) => handleRevisionedGetProgress(configured, account, etag);
    const first = await read(null);
    const repeat = await read(first.etag);
    expect(repeat).toBe(first);
    if (!first.payload) throw new Error('Expected a full private read');
    expect(first.gzipped).toBeUndefined();
    const gzip = new Request('https://api.example/progress', {
      headers: { 'Accept-Encoding': 'gzip, identity;q=0' },
    });
    const compressed = await (await conditionalReadResponse(gzip, first)).arrayBuffer();
    const retained = first.gzipped;
    expect(retained).toEqual(new Uint8Array(compressed));
    expect(representationBytes(first)).toBe(first.payload.byteLength + compressed.byteLength);
    const warm = await read(null);
    expect(warm).toBe(first);
    expect(await (await conditionalReadResponse(gzip, warm)).arrayBuffer()).toEqual(compressed);
    expect(first.gzipped).toBe(retained);
    first.retainGzip?.(new Uint8Array(384 * 1024));
    expect(first.gzipped).toBe(retained);
    ids = ['b', 'a'];
    const reordered = await read(first.etag);
    expect(reordered.etag).not.toBe(first.etag);
    if (!reordered.payload) throw new Error('Expected changed gates');
    reordered.retainGzip?.(new Uint8Array(384 * 1024));
    expect(reordered.gzipped).toBeUndefined();
    expect(new Set(calls).size).toBe(1);
    revision = 'v2';
    const changed = await read(reordered.etag);
    expect(changed.etag).not.toBe(reordered.etag);
    ids = null;
    const outage = await read(changed.etag);
    expect(outage.etag).not.toBe(changed.etag);
    ids = ['b', 'a'];
    expect((await read(outage.etag)).etag).toBe(changed.etag);
    expect(revisions).toEqual([null, 'v1', 'v1', 'v1', 'v1', 'v2', null]);
    expect(calls).toHaveLength(7);
  });
  it('skips oversized RPC bodies without dropping live availability checks', async () => {
    const configured = { ...env, MAP_AVAILABILITY_SERVICE_TOKEN: 'test' };
    vi.mocked(getTaskIdAliases).mockResolvedValue(emptyTaskIdAliases().modes.regular);
    vi.mocked(getTasks).mockResolvedValue([]);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    const known: unknown[] = [];
    let projections = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (String(url).endsWith('/_internal/map-quest-availability')) {
        projections++;
        return Response.json({ activeTaskIds: [] });
      }
      known.push(JSON.parse(String(init.body)).p_known_revision);
      return Response.json({
        game_edition: 1,
        tasks_require_trader_levels: false,
        revision: 'large',
        unchanged: false,
        progress_data: { displayName: 'Player', level: 10, padding: 'x'.repeat(200_000) },
      });
    });
    const account = { ...token, user_id: 'oversized' };
    const first = await handleRevisionedGetProgress(configured, account, null);
    const next = await handleRevisionedGetProgress(configured, account, first.etag);
    expect(next.etag).toBe(first.etag);
    expect(known).toEqual([null, null]);
    expect(projections).toBe(2);
  });
  it('refreshes legacy team data even if membership changes between reads', async () => {
    vi.mocked(getTaskIdAliases).mockResolvedValue(emptyTaskIdAliases().modes.regular);
    vi.mocked(getTasks).mockResolvedValue([]);
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    let members = ['other', token.user_id];
    let level = 10;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/rpc/read_api_team_progress')) {
        return Response.json({ code: 'PGRST202' }, { status: 400 });
      }
      if (url.includes('team_memberships?user_id')) return Response.json([{ team_id: 'team' }]);
      if (url.includes('team_memberships?team_id'))
        return Response.json(members.map((user_id) => ({ user_id })));
      if (url.includes('user_game_mode_progress')) {
        const ids = url.includes(`user_id=eq.${token.user_id}`) ? [token.user_id] : members;
        return Response.json(ids.map((user_id) => ({
          user_id, progress_data: { level, displayName: user_id },
        })));
      }
      if (url.includes('user_progress')) return Response.json([]);
      throw new Error('Unexpected team lookup');
    });
    const read = async () => {
      const { payload } = await handleGetTeamProgress(env, token, 'pvp');
      if (!payload) throw new Error('Expected a legacy team payload');
      return JSON.parse(new TextDecoder().decode(payload)).data;
    };
    const first = await read();
    expect(first).toHaveLength(2);
    expect(await read()).toEqual(first);
    level = 12;
    members = [token.user_id];
    expect(await read()).toMatchObject([{ userId: token.user_id, playerLevel: 12 }]);
    members = ['other'];
    expect(await read()).toMatchObject([{ userId: token.user_id, playerLevel: 12 }]);
  });
});
