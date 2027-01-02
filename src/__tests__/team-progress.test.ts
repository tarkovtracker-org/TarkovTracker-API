import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleGetTeamProgress } from '../handlers/team';
import { readApiTeamProgress } from '../services/read-api-team-progress';
import { getTasks, getHideoutStations } from '../services/tarkov';
import { getTaskIdAliases } from '../services/task-id-aliases';
import { transformProgress } from '../utils/transform';
import type { ApiToken, Env } from '../types';
vi.mock('../services/tarkov', () => ({ getTasks: vi.fn(), getHideoutStations: vi.fn() }));
vi.mock('../services/task-id-aliases', () => ({ getTaskIdAliases: vi.fn() }));
vi.mock('../utils/transform', { spy: true });
const env: Env = {
  API_GATEWAY_LIMITER: {} as Env['API_GATEWAY_LIMITER'],
  SUPABASE_URL: 'https://team.example',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
};
const token: ApiToken = {
  token_id: 'token',
  user_id: '12345678-0000-0000-0000-000000000001',
  token_hash: '',
  permissions: ['TP'],
  game_mode: 'pvp',
  is_active: true,
  usage_count: 0,
};
const member = {
  user_id: token.user_id,
  game_edition: 3,
  progress_data: { level: 12, taskCompletions: { old: { complete: true } } },
};
const other = { ...member, user_id: '23456789-0000-0000-0000-000000000002' };
const snapshot = { revision: 'a'.repeat(32), members: [member] };
const read = (etag: string | null = null) => handleGetTeamProgress(env, token, 'pvp', etag);
const decode = (payload: Uint8Array | null) => {
  if (!payload) throw new Error('Expected a rebuilt response');
  return JSON.parse(new TextDecoder().decode(payload));
};
beforeEach(() => {
  vi.mocked(getTasks).mockResolvedValue([]);
  vi.mocked(getHideoutStations).mockResolvedValue([]);
  vi.mocked(getTaskIdAliases).mockResolvedValue({ tasks: {}, objectives: {} });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('team progress validators', () => {
  it('skips transformation only while SQL and all three public inputs still match', async () => {
    const upstream = vi.fn(async () => Response.json(snapshot));
    vi.stubGlobal('fetch', upstream);
    const first = await read();
    expect(decode(first.payload)).toMatchObject({ data: [{ displayName: 'PVP-PMC-123456' }] });
    expect(await read(first.etag)).toEqual({ payload: null, etag: first.etag });
    expect(transformProgress).toHaveBeenCalledTimes(1);
    vi.mocked(getTasks).mockResolvedValue([]);
    expect((await read(first.etag)).payload).not.toBeNull();
    vi.mocked(getHideoutStations).mockResolvedValue([]);
    expect((await read(first.etag)).payload).not.toBeNull();
    vi.mocked(getTaskIdAliases).mockResolvedValue({ tasks: { old: 'new' }, objectives: {} });
    const remapped = await read(first.etag);
    expect(remapped.etag).not.toBe(first.etag);
    expect(decode(remapped.payload)).toMatchObject({
      data: [{ tasksProgress: [{ id: 'new', complete: true }] }],
    });
    expect(transformProgress).toHaveBeenCalledTimes(4);
    expect(upstream).toHaveBeenCalledTimes(5);
  });
  it('uses fresh chosen names and editions, ignoring unmaterialized progress', async () => {
    const upstream = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json({
        revision: 'b'.repeat(32), members: [{ ...member, progress_data: { ...member.progress_data, displayName: 'Renamed' } }],
      }))
      .mockResolvedValueOnce(Response.json({
        revision: 'c'.repeat(32),
        members: [{ ...member, game_edition: 5, progress_data: { displayName: 'Not saved' } }],
      }));
    vi.stubGlobal('fetch', upstream);
    const first = await read();
    const renamed = await read(first.etag);
    expect(renamed.etag).not.toBe(first.etag);
    expect(decode(renamed.payload)).toMatchObject({ data: [{ displayName: 'Renamed' }] });
    const reset = await read(renamed.etag);
    expect(decode(reset.payload)).toMatchObject({
      data: [{ gameEdition: 5, playerLevel: 1, displayName: 'PVP-PMC-123456' }],
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  });
  it.each([
    ['pvp', 'PVP'],
    ['pve', 'PVE'],
    ['seasonal', 'SZN'],
  ] as const)('ignores login account names in a %s snapshot', async (mode, prefix) => {
    const members = [
      { ...member, fallback_display_name: 'Own Account' },
      { ...other, fallback_display_name: 'Jane Realname' },
      {
        ...other,
        user_id: '34567890-0000-0000-0000-000000000003',
        progress_data: { ...member.progress_data, displayName: 'Chosen' },
        fallback_display_name: 'jane.private',
      },
    ];
    vi.stubGlobal('fetch', async () => Response.json({ ...snapshot, members }));
    const body = decode((await handleGetTeamProgress(env, token, mode)).payload);
    expect(body.data.map((row: { displayName: string }) => row.displayName)).toEqual([
      `${prefix}-PMC-123456`, `${prefix}-PMC-234567`, 'Chosen',
    ]);
    expect(JSON.stringify(body)).not.toMatch(/Own Account|Jane Realname|jane\.private/);
  });
  it('never reuses validators across callers, modes, databases, expiry or unconditional reads', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async () => Response.json({ ...snapshot, members: [member, other] }));
    const { etag } = await read();
    const second = { ...token, user_id: other.user_id };
    const elsewhere = { ...env, SUPABASE_URL: 'https://other.example' };
    expect((await handleGetTeamProgress(env, second, 'pvp', etag)).etag).not.toBe(etag);
    expect((await handleGetTeamProgress(env, token, 'pve', etag)).payload).not.toBeNull();
    expect((await handleGetTeamProgress(elsewhere, token, 'pvp', etag)).payload).not.toBeNull();
    expect((await read()).payload).not.toBeNull();
    expect((await read('"different"')).payload).not.toBeNull();
    expect((await read(etag)).payload).toBeNull();
    vi.advanceTimersByTime(300_001);
    expect((await read(etag)).payload).not.toBeNull();
  });
  it('validates the entire snapshot before honoring a matching revision and ETag', async () => {
    const upstream = vi.fn()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json({ ...snapshot, members: [other] }));
    vi.stubGlobal('fetch', upstream);
    const first = await read();
    await expect(read(first.etag)).rejects.toThrow('Invalid team progress snapshot');
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
describe('team RPC contract', () => {
  it.each([
    null, [snapshot], {}, { ...snapshot, revision: 'g'.repeat(32) }, { ...snapshot, revision: 'a' },
    { ...snapshot, members: {} },
    ...[
      [], [null], [other], [member, member], [other, member], [member, { ...other, user_id: 'bad' }],
      ...[0, -1, 1.2, '2', null, undefined].map((game_edition) => [{ ...member, game_edition }]),
      ...[[], 'bad', false, undefined].map((progress_data) => [{ ...member, progress_data }]),
    ].map((members) => ({ ...snapshot, members })),
  ].map((value) => ({ value })))('rejects malformed snapshot case %$ without legacy reads', async ({ value }) => {
    const upstream = vi.fn(async () => Response.json(value));
    vi.stubGlobal('fetch', upstream);
    await expect(read()).rejects.toThrow('Invalid team progress snapshot');
    expect(upstream).toHaveBeenCalledOnce();
  });
  it.each([400, 404])('allows only confirmed missing RPCs (%i) to fall back', async (status) => {
    vi.stubGlobal('fetch', async () => Response.json({ code: 'PGRST202' }, { status }));
    await expect(readApiTeamProgress(env, token.user_id, 'pvp')).resolves.toBeNull();
  });
  it.each([
    [200, '{'], [400, 'null'], [404, 'Not Found'], [404, '{"code":"PGRST205"}'],
    [400, JSON.stringify({ code: 'PGRST202', detail: 'x'.repeat(1024) })],
    ...[401, 403, 429, 500, 503].map((status) => [status, '{"code":"PGRST202"}'] as const),
  ] as const)('fails closed on HTTP %i case %$', async (status, body) => {
    const upstream = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal('fetch', upstream);
    await expect(read()).rejects.toThrow(/team progress/);
    expect(upstream).toHaveBeenCalledOnce();
  });
});
