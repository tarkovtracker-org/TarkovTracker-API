import type { Env, GameMode, ProgressResponseTask, UserProgressData } from '../types';
const TRACKER_ENDPOINT = 'https://tarkovtracker.org/_internal/map-quest-availability';
const MAX_BODY_BYTES = 1024 * 1024;
const TRACKER_TIMEOUT_MS = 2000;
const MAX_ACTIVE_IDS = 4000;
const MAX_AVAILABILITY_RESPONSE_BYTES = 1024 * 1024;
type Availability = { activeTaskIds?: unknown; unchanged?: unknown; release?: unknown };
async function readAvailability(response: Response): Promise<Availability | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    if (!response.ok) return null;
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode()) as Availability | null;
      size += value.byteLength;
      if (size > MAX_AVAILABILITY_RESPONSE_BYTES) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export function mapAvailabilityBody(
  userId: string,
  mode: GameMode,
  gameEdition: number,
  progressData: UserProgressData | null,
  requireTraderLevels?: boolean
): string {
  const progress = progressData as (UserProgressData & { storyChapters?: unknown }) | null;
  return JSON.stringify({
    userId,
    mode,
    gameEdition,
    requireTraderLevels,
    progress: {
      level: progress?.level,
      pmcFaction: progress?.pmcFaction,
      taskCompletions: progress?.taskCompletions,
      taskAvailability: progress?.taskAvailability,
      traders: progress?.traders,
      prestigeLevel: progress?.prestigeLevel,
      storyChapters: progress?.storyChapters,
    },
  });
}
export async function fetchMapAvailableTaskIds(
  env: Env,
  userId: string,
  mode: GameMode,
  gameEdition: number,
  progressData: UserProgressData | null
): Promise<Set<string> | null> {
  if (!env.MAP_AVAILABILITY_SERVICE_TOKEN) return null;
  const result = await requestAvailability(
    env,
    mapAvailabilityBody(userId, mode, gameEdition, progressData)
  );
  return result?.ids ?? null;
}
async function postAvailability(env: Env, body: string) {
  const token = env.MAP_AVAILABILITY_SERVICE_TOKEN;
  if (!token) return null;
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) return null;
  try {
    const response = await fetch(TRACKER_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    });
    const data = await readAvailability(response);
    const release = response.headers.get('X-Availability-Release') || undefined;
    return { data, release };
  } catch {
    return null;
  }
}
export async function probeAvailability(env: Env, mode: GameMode, knownRelease: string) {
  const result = await postAvailability(env, JSON.stringify({ mode, knownRelease }));
  return result?.data?.unchanged === true && result.data.release === knownRelease;
}
export async function requestAvailability(env: Env, body: string) {
  const result = await postAvailability(env, body);
  const ids = result?.data?.activeTaskIds;
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_ACTIVE_IDS ||
    !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
  )
    return null;
  return { ids: new Set(ids), release: result?.release };
}
export function mapTaskProgress(
  rows: ProgressResponseTask[],
  available: ReadonlySet<string> | null
): ProgressResponseTask[] {
  const remaining = new Set(available);
  const tasks = rows.map(({ active: _, ...row }) => {
    const availableOnMap = remaining.delete(row.id);
    if (!availableOnMap || row.complete || row.failed) return row;
    // The Tracker evaluator owns map availability, including patched failure rules.
    const { invalid: _invalid, ...task } = row;
    return { ...task, active: true };
  });
  for (const id of remaining) tasks.push({ id, complete: false, active: true });
  return tasks;
}
