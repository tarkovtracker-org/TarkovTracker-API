import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchMapAvailableTaskIds, mapTaskProgress } from '../services/map-availability';
import type { Env, UserProgressData } from '../types';
const serviceEnv = { MAP_AVAILABILITY_SERVICE_TOKEN: 'fixture-secret' } as Env;
afterEach(() => vi.unstubAllGlobals());
describe('map task progress projection', () => {
  it('emits active only on selected quests and includes quests with no saved row', () => {
    expect(
      mapTaskProgress(
        [
          { id: 'accepted-but-not-available', complete: false, active: true },
          { id: 'complete', complete: true, active: false },
          { id: 'eligible', complete: false, active: false, invalid: true },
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
    const input = {
      level: 14,
      pmcFaction: 'USEC',
      prestigeLevel: 2,
      taskCompletions: { finished: { complete: true } },
      taskAvailability: { delayed: { confirmedAt: 123 } },
      traders: { prapor: { level: 3, reputation: 0.6 } },
      storyChapters: { chapter: { objectives: { step: { complete: true } } } },
    } as const;
    const saved = {
      ...input,
      displayName: 'private-name',
      taskObjectives: {},
    } as unknown as UserProgressData;
    expect(await fetchMapAvailableTaskIds(serviceEnv, 'player', 'seasonal', 2, saved)).toEqual(
      new Set(['eligible'])
    );
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe('https://tarkovtracker.org/_internal/map-quest-availability');
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { Authorization: 'Bearer fixture-secret' },
    });
    expect(JSON.parse(options.body)).toEqual({
      userId: 'player',
      mode: 'seasonal',
      gameEdition: 2,
      progress: input,
    });
  });
  it('cancels oversized Tracker response streams before decoding the payload', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1).fill(65));
      },
      cancel,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));
    await expect(
      fetchMapAvailableTaskIds(serviceEnv, 'player', 'pvp', 1, null)
    ).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('reports unavailable and malformed projections without inventing availability', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ activeTaskIds: [0] }));
    vi.stubGlobal('fetch', request);
    await expect(
      fetchMapAvailableTaskIds(serviceEnv, 'player', 'pvp', 1, null)
    ).resolves.toBeNull();
    await expect(
      fetchMapAvailableTaskIds(serviceEnv, 'player', 'pvp', 1, null)
    ).resolves.toBeNull();
  });
});
