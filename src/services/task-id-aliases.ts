import {
  emptyTaskIdAliases,
  parseTaskIdAliases,
  taskAliasMode,
} from '@tarkovtracker/progress-contracts/taskIdAliases';
import type {
  AliasMode,
  TaskIdAliases,
  TaskIdAliasMapping,
} from '@tarkovtracker/progress-contracts/taskIdAliases';
import { waitUntil } from 'cloudflare:workers';
import type { Env, GameMode } from '../types';
const MAX_MANIFEST_BYTES = 256 * 1024;
const CACHE_MS = 60_000;
const MAX_CACHED_SOURCES = 4;
const disabledAliases = freezeManifest(emptyTaskIdAliases());
const cachedManifests = new Map<string, { expiresAt: number; value: TaskIdAliases }>();
const refreshes = new Map<string, Promise<TaskIdAliases>>();
function sameMapping(current: TaskIdAliasMapping, next: TaskIdAliasMapping): boolean {
  const tasks = Object.entries(next.tasks);
  if (
    tasks.length !== Object.keys(current.tasks).length ||
    tasks.some(([source, target]) => current.tasks[source] !== target)
  ) {
    return false;
  }
  const objectives = Object.entries(next.objectives);
  return (
    objectives.length === Object.keys(current.objectives).length &&
    objectives.every(([source, target]) => {
      const previous = current.objectives[source];
      return previous?.id === target.id && previous.taskId === target.taskId;
    })
  );
}
function freezeManifest(value: TaskIdAliases, previous?: TaskIdAliases): TaskIdAliases {
  for (const mode of Object.keys(value.modes) as AliasMode[]) {
    const next = value.modes[mode];
    const current = previous?.modes[mode];
    if (current && sameMapping(current, next)) {
      value.modes[mode] = current;
      continue;
    }
    Object.values(next.objectives).forEach(Object.freeze);
    Object.freeze(next.objectives);
    Object.freeze(next.tasks);
    Object.freeze(next);
  }
  Object.freeze(value.modes);
  return Object.freeze(value);
}
async function readManifest(response: Response): Promise<TaskIdAliases> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Task identity manifest unavailable');
  }
  if (!response.body) throw new Error('Task identity manifest unavailable');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MANIFEST_BYTES) throw new Error('Task identity manifest exceeds size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return parseTaskIdAliases(JSON.parse(new TextDecoder().decode(bytes)));
}
const manifestUrl = (base: string): URL => {
  const url = new URL(base);
  if (url.protocol !== 'https:') throw new Error('Task identity RPC requires HTTPS');
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/rest/v1/rpc/get_progress_task_id_aliases`;
  url.search = '';
  url.hash = '';
  return url;
};
async function fetchManifest(env: Env): Promise<TaskIdAliases> {
  const response = await fetch(manifestUrl(env.SUPABASE_URL), {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
    },
    body: '{}',
    signal: AbortSignal.timeout(5_000),
  });
  return readManifest(response);
}
function refreshManifest(env: Env, source: string): Promise<TaskIdAliases> {
  const pending = fetchManifest(env)
    .then((manifest) => {
      const previous = cachedManifests.get(source)?.value;
      const value = freezeManifest(manifest, previous);
      cachedManifests.delete(source);
      if (cachedManifests.size >= MAX_CACHED_SOURCES) {
        const oldest = cachedManifests.keys().next().value;
        if (oldest !== undefined) cachedManifests.delete(oldest);
      }
      cachedManifests.set(source, { expiresAt: Date.now() + CACHE_MS, value });
      return value;
    })
    .finally(() => refreshes.delete(source));
  refreshes.set(source, pending);
  // Keep the request that owns the upstream response alive while other callers await its data.
  waitUntil(pending.catch(() => {}));
  return pending;
}
/** Data-only cache, scoped to the database. Never accept client-provided identity maps. */
export async function getTaskIdAliases(env: Env, mode: GameMode): Promise<TaskIdAliasMapping> {
  const aliasMode = taskAliasMode(mode);
  if (env.TASK_ID_ALIASES_ENABLED !== 'true') return disabledAliases.modes[aliasMode];
  const source = env.SUPABASE_URL;
  const cached = cachedManifests.get(source);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value.modes[aliasMode];
  }
  const manifest = await (refreshes.get(source) ?? refreshManifest(env, source));
  return manifest.modes[aliasMode];
}
