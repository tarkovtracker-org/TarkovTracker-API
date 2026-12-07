import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMapAvailableTaskIds, mapTaskProgress } from '../services/map-availability';
import type { Env } from '../types';
const serviceEnv = { MAP_AVAILABILITY_SERVICE_TOKEN: 'fixture-secret' } as Env;
afterEach(() => vi.unstubAllGlobals());
describe('map task progress projection', () => {
  it('emits active only on selected quests and includes quests with no saved row', () => {
    expect(
      mapTaskProgress(
        [
          { id: 'accepted-but-not-available', complete: false, active: true },
          { id: 'complete', complete: true, active: false },
          { id: 'eligible', complete: false, active: false },
          { id: 'failed', complete: false, failed: true },
        ],
        new Set(['eligible', 'unsaved', 'complete', 'failed'])
      )
    ).toEqual([
      { id: 'accepted-but-not-available', complete: false },
      { id: 'complete', complete: true },
      { id: 'eligible', complete: false, active: true },
      { id: 'failed', complete: false, failed: true },
      { id: 'unsaved', complete: false, active: true },
    ]);
  });
  it('sends only availability inputs to the Tracker service', async () => {
    const request = vi.fn().mockResolvedValue(Response.json({ activeTaskIds: ['eligible'] }));
    vi.stubGlobal('fetch', request);
    expect(await fetchMapAvailableTaskIds(serviceEnv, 'player', 'seasonal', 2, null)).toEqual(
      new Set(['eligible'])
    );
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe('https://tarkovtracker.org/_internal/map-quest-availability');
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: 'Bearer fixture-secret' },
    });
    expect(JSON.parse(options.body)).toEqual({
      userId: 'player',
      mode: 'seasonal',
      gameEdition: 2,
      progress: {},
    });
  });
  it('rejects unavailable and malformed projections instead of inventing availability', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ activeTaskIds: [0] }));
    vi.stubGlobal('fetch', request);
    await expect(fetchMapAvailableTaskIds(serviceEnv, 'player', 'pvp', 1, null)).rejects.toThrow();
    await expect(fetchMapAvailableTaskIds(serviceEnv, 'player', 'pvp', 1, null)).rejects.toThrow();
  });
});
