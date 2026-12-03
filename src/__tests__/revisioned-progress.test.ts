import { emptyTaskIdAliases } from '@tarkovtracker/progress-contracts/taskIdAliases';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleRevisionedGetProgress } from '../handlers/progress';
import { conditionalReadResponse } from '../responses';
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
    vi.stubGlobal('fetch', async () => Response.json({ game_edition: null, unchanged: false }));
    await expect(readApiProgress(env, token.user_id, 'pvp', 0)).resolves.toMatchObject({
      game_edition: 1,
    });
  });
  it('validates an unchanged null edition against the normalized known edition', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ game_edition: null, revision: 'current', unchanged: true })
    );
    const read = (gameEdition: number) =>
      readApiProgress(env, token.user_id, 'pvp', 0, { revision: 'current', gameEdition });
    await expect(read(1)).resolves.toMatchObject({ game_edition: 1, unchanged: true });
    await expect(read(2)).rejects.toThrow('Unexpected unchanged progress snapshot');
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
      expect(input).toBe(`${env.SUPABASE_URL}/rest/v1/rpc/read_api_progress`);
      const { p_known_revision: knownRevision } = JSON.parse(String(init.body));
      knownRevisions.push(knownRevision);
      return Response.json({
        revision: 'current',
        game_edition: 1,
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
