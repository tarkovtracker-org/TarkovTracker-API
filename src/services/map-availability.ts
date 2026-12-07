import { CatalogUnavailableError } from './catalog-error';
import type { Env, GameMode, ProgressResponseTask, UserProgressData } from '../types';
const TRACKER_ENDPOINT = 'https://tarkovtracker.org/_internal/map-quest-availability';
const MAX_BODY_BYTES = 1024 * 1024;
const TRACKER_TIMEOUT_MS = 5000;
const MAX_ACTIVE_IDS = 4000;
export async function fetchMapAvailableTaskIds(
  env: Env,
  userId: string,
  mode: GameMode,
  gameEdition: number,
  progressData: UserProgressData | null
): Promise<Set<string>> {
  const token = env.MAP_AVAILABILITY_SERVICE_TOKEN;
  if (!token) throw new CatalogUnavailableError();
  const progress = progressData as (UserProgressData & { storyChapters?: unknown }) | null;
  const body = JSON.stringify({
    userId,
    mode,
    gameEdition,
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
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES)
    throw new CatalogUnavailableError();
  try {
    const response = await fetch(TRACKER_ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(TRACKER_TIMEOUT_MS),
    });
    if (!response.ok) throw new CatalogUnavailableError();
    const payload = await response.json<{ activeTaskIds?: unknown }>();
    const ids = payload?.activeTaskIds;
    if (
      !Array.isArray(ids) ||
      ids.length > MAX_ACTIVE_IDS ||
      !ids.every((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
    )
      throw new CatalogUnavailableError();
    return new Set(ids);
  } catch {
    throw new CatalogUnavailableError();
  }
}
export function mapTaskProgress(
  rows: ProgressResponseTask[],
  available: ReadonlySet<string>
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
