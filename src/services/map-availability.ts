import type { Env, GameMode, ProgressResponseTask, UserProgressData } from '../types';
const TRACKER_ENDPOINT = 'https://tarkovtracker.org/_internal/map-quest-availability';
const MAX_BODY_BYTES = 1024 * 1024;
const TRACKER_TIMEOUT_MS = 2000;
const MAX_ACTIVE_IDS = 4000;
const MAX_AVAILABILITY_RESPONSE_BYTES = 1024 * 1024;
// v2 is scoped to both the evaluator build and the catalog release. Older Pages
// deployments can still evaluate fully, but their catalog-only tokens cannot prove equivalence.
const VERIFIED_RELEASE = /^v2:[0-9a-f]{40}:(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+$/;
async function readAvailabilityText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    if (!response.ok) return null;
    const decoder = new TextDecoder();
    let size = 0;
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return (text + decoder.decode()).trim();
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
  const body = mapAvailabilityBody(userId, mode, gameEdition, progressData);
  const result = await requestAvailability(env, body, new TextEncoder().encode(body).byteLength);
  return result?.ids ?? null;
}
async function postAvailability(env: Env, body: string, bodyBytes: number) {
  const token = env.MAP_AVAILABILITY_SERVICE_TOKEN;
  if (!token) return null;
  if (bodyBytes > MAX_BODY_BYTES) return null;
  try {
    const response = await fetch(TRACKER_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    });
    const text = await readAvailabilityText(response);
    if (!text) return null;
    const release = response.headers.get('X-Availability-Release');
    return { text, release: release && VERIFIED_RELEASE.test(release) ? release : undefined };
  } catch {
    return null;
  }
}
export async function probeAvailability(env: Env, mode: GameMode, knownRelease: string): Promise<boolean> {
  if (!VERIFIED_RELEASE.test(knownRelease)) return false;
  const body = JSON.stringify({ mode, knownRelease });
  const result = await postAvailability(env, body, new TextEncoder().encode(body).byteLength);
  if (!result) return false;
  try {
    const data = JSON.parse(result.text) as { unchanged?: unknown; release?: unknown } | null;
    return data?.unchanged === true && data.release === knownRelease;
  } catch {
    return false;
  }
}
export async function requestAvailability(
  env: Env,
  body: string,
  bodyBytes: number,
  previousText?: string
): Promise<{ ids: Set<string> | null; release?: string } | null> {
  const result = await postAvailability(env, body, bodyBytes);
  if (!result) return null;
  const { text, release } = result;
  // Null ids in a positive result means an exact previously validated response.
  if (text === previousText) return { ids: null, release };
  try {
    const ids = (JSON.parse(text) as { activeTaskIds?: unknown } | null)?.activeTaskIds;
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_ACTIVE_IDS ||
      !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
    )
      return null;
    return { ids: new Set(ids), release };
  } catch {
    return null;
  }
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
