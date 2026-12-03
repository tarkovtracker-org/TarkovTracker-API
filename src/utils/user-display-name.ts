import {
  extractUserMetadataDisplayName,
  extractUserMetadataUsername,
  getUserMetadataString,
} from '@tarkovtracker/progress-contracts/userMetadata';
import { logger } from '@/utils/logger';
import { getMemoryCache, setMemoryCache } from '@/utils/memory-cache';
import type { Env } from '@/types';
import { discardSupabaseBody, fetchSupabase } from '../services/supabase';
const DISPLAY_NAME_CACHE_TTL_SECONDS = 86400;
// Match the existing Supabase tier, quota and usage request deadline.
const DISPLAY_NAME_FETCH_TIMEOUT_MS = 3000;
const metadataRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const resolveDisplayName = (data: Record<string, unknown>): string | null => {
  const metadata = metadataRecord(data.user_metadata);
  const provider = getUserMetadataString(metadataRecord(data.app_metadata), 'provider');
  const email = getUserMetadataString(data, 'email');
  const username = extractUserMetadataUsername(metadata, email, provider);
  return extractUserMetadataDisplayName(metadata, provider, username);
};
const fetchDisplayName = async (env: Env, userId: string): Promise<string | null> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DISPLAY_NAME_FETCH_TIMEOUT_MS);
  try {
    const response = await fetchSupabase(env, `/auth/v1/admin/users/${userId}`, {
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      await discardSupabaseBody(response);
      return null;
    }
    return resolveDisplayName(metadataRecord(await response.json()));
  } catch {
    if (controller.signal.aborted) {
      logger.warn('[getUserDisplayName] Display name lookup timed out', {
        timeoutMs: DISPLAY_NAME_FETCH_TIMEOUT_MS,
      });
    } else {
      logger.error('[getUserDisplayName] Failed to resolve display name');
    }
    return null;
  } finally {
    clearTimeout(timeout);
  }
};
export const getUserDisplayName = async (env: Env, userId: string): Promise<string | null> => {
  const cacheKey = `user-display:${userId}`;
  const cached = getMemoryCache<string>(cacheKey);
  if (cached) return cached;
  const displayName = await fetchDisplayName(env, userId);
  if (displayName) setMemoryCache(cacheKey, displayName, DISPLAY_NAME_CACHE_TTL_SECONDS);
  return displayName;
};
