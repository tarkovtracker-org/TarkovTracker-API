/**
 * In-memory cache is per Worker instance; entries are not shared across the edge.
 * If you need distributed caching, use a Durable Object or Cloudflare KV.
 */
type CacheEntry = {
  value: unknown;
  expiresAt: number;
};
const CLEANUP_INTERVAL_MS = 60_000;
export function createMemoryCache(capacity: number) {
  const entries = new Map<string, CacheEntry>();
  let lastCleanup = 0;
  function maybeCleanup(now: number): void {
    if (now - lastCleanup <= CLEANUP_INTERVAL_MS) return;
    lastCleanup = now;
    for (const [key, entry] of entries) {
      if (now >= entry.expiresAt) entries.delete(key);
    }
  }
  return {
    // Callers must use a consistent value type per key.
    get<T>(key: string): T | null {
      const now = Date.now();
      maybeCleanup(now);
      const entry = entries.get(key);
      if (!entry) return null;
      if (now >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }
      return entry.value as T;
    },
    set<T>(key: string, value: T, ttlSeconds: number): void {
      if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
        entries.delete(key);
        return;
      }
      const now = Date.now();
      maybeCleanup(now);
      if (entries.size >= capacity && !entries.has(key)) {
        const firstKey = entries.keys().next().value;
        if (firstKey !== undefined) entries.delete(firstKey);
      }
      entries.set(key, { value, expiresAt: now + ttlSeconds * 1000 });
    },
    delete(key: string): void {
      entries.delete(key);
    },
  };
}
export const {
  get: getMemoryCache,
  set: setMemoryCache,
  delete: deleteMemoryCache,
} = createMemoryCache(1000);
// A task and hideout snapshot for each of the three modes, isolated from per-user entries.
export const catalogMemoryCache = createMemoryCache(6);
