import { validateToken } from './auth';
import { ABUSE_GATE_PERIOD_SEC, DAILY_WINDOW_SEC, TIER_LIMITS, upgradeMessage } from './limits';
import { rateLimit } from './rateLimiter';
import { clearReadLeases, readQuota } from './readLeases';
import { errorResponse, rateLimitHeaders, retryAfterSeconds } from './responses';
import { resolveTier } from './services/supporter';
import type { ApiTier } from './limits';
import type { DailyUsage } from './services/api-token-v2';
import type { RateLimitResult } from './rateLimiter';
import type { ApiToken, Env, Permission } from './types';
type Action = 'progress-read' | 'progress-write' | 'token-info';
type UsageKind = 'read' | 'write';
export type QuotaDecision = {
  tier: ApiTier;
  tokenId: string;
  userId: string;
  kind: UsageKind;
  at: string;
  outcome: 'counted' | 'throttled' | 'unavailable';
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
};
type AuthSuccess = {
  validation: { valid: true; token: ApiToken };
  rlHeaders: Record<string, string>;
};
export type AuthenticationContext = {
  action: Action;
  onValidated: (token: ApiToken) => void;
  env: Env;
  envOrigin?: string;
  permission: Permission;
  rawToken: string;
  request: Request;
  requestOrigin?: string;
  onQuotaDecision: (decision: QuotaDecision) => void;
};
async function hashIp(ip: string, secret?: string): Promise<string | null> {
  if (!secret) return null;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(sig))
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
function sanitizeLogValue(value: unknown, redactions: string[]): string {
  let sanitized: string;
  try {
    sanitized = String(value);
  } catch {
    return 'Unknown';
  }
  sanitized = sanitized.slice(0, 256);
  for (const redaction of redactions) {
    if (redaction.length === 0 || redaction.length > sanitized.length) continue;
    const escaped = redaction.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    sanitized = sanitized.replace(new RegExp(escaped, 'gi'), '[redacted]');
  }
  return sanitized.slice(0, 200);
}
function readErrorProperty(error: Error, property: 'name' | 'message'): unknown {
  try {
    return error[property];
  } catch {
    return 'Unknown';
  }
}
function errorInfo(
  error: unknown,
  redactions: string[]
): { error_name: string; error_message: string } {
  try {
    if (error instanceof Error) {
      return {
        error_name: sanitizeLogValue(readErrorProperty(error, 'name'), redactions),
        error_message: sanitizeLogValue(readErrorProperty(error, 'message'), redactions),
      };
    }
  } catch {
    return { error_name: 'Unknown', error_message: 'Unknown' };
  }
  return {
    error_name: sanitizeLogValue(typeof error, redactions),
    error_message: sanitizeLogValue(error, redactions),
  };
}
function createIpHashGetter(clientIp: string, secret?: string): () => Promise<string | null> {
  let cached: Promise<string | null> | null = null;
  return () => {
    cached ??= hashIp(clientIp, secret).catch(() => null);
    return cached;
  };
}
async function enforceAbuseGate(context: AuthenticationContext): Promise<Response | null> {
  const clientIp = context.request.headers.get('CF-Connecting-IP')?.trim() || null;
  if (!clientIp || !context.env.API_ABUSE_LIMITER) return null;
  const getIpHash = createIpHashGetter(clientIp, context.env.IP_HASH_SECRET);
  let result: { success: boolean } | null = null;
  try {
    result = await context.env.API_ABUSE_LIMITER.limit({ key: 'api:' + clientIp });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'abuse_gate_unavailable',
        action: context.action,
        ip_hash: await getIpHash(),
        reason: 'binding_error',
        ...errorInfo(error, [clientIp]),
      })
    );
  }
  if (!result || result.success) return null;
  console.warn({
    event: 'abuse_gate_429',
    action: context.action,
    ip_hash: await getIpHash(),
  });
  return errorResponse('Too many requests', 429, context.envOrigin, context.requestOrigin, {
    'Retry-After': String(ABUSE_GATE_PERIOD_SEC),
  });
}
function unavailableQuotaResult(
  context: AuthenticationContext,
  token: ApiToken,
  daily: RateLimitResult
): AuthSuccess {
  console.warn(
    JSON.stringify({
      event: 'daily_quota_unavailable',
      action: context.action,
      user_id: token.user_id,
      token_id: token.token_id,
      reason: daily.reason,
    })
  );
  return { validation: { valid: true, token }, rlHeaders: {} };
}
function exceededQuotaResponse(
  context: AuthenticationContext,
  token: ApiToken,
  tier: ApiTier,
  kind: UsageKind,
  daily: RateLimitResult,
  headers: Record<string, string>
): Response {
  console.warn({
    event: 'daily_quota_429',
    action: context.action,
    kind,
    user_id: token.user_id,
    token_id: token.token_id,
    retry_after_s: typeof daily.resetAt === 'number' ? retryAfterSeconds(daily.resetAt) : null,
  });
  const message = tier === 'free' ? upgradeMessage(kind) : daily.message || 'Rate limit exceeded';
  return errorResponse(message, 429, context.envOrigin, context.requestOrigin, headers);
}
const MAX_DENIALS = 1000;
const denials = new Map<string, { limit: number; resetAt: number }>();
export function clearDailyDenials(): void {
  denials.clear();
  clearReadLeases();
}
export async function dailyQuota(
  env: Env,
  userId: string,
  kind: UsageKind,
  limit: number
): Promise<RateLimitResult> {
  const key = `daily-${kind}:${userId}`;
  // Other isolates can restore capacity when they return unspent units.
  if (kind === 'read' && env.DAILY_READ_LEASE_MODE === 'enforce') return readQuota(env, key, limit);
  const cached = denials.get(key);
  if (cached && limit <= cached.limit && Date.now() < cached.resetAt) {
    denials.delete(key);
    denials.set(key, cached);
    return { allowed: false, message: 'Rate limit exceeded', limit, remaining: 0, resetAt: cached.resetAt };
  }
  const result =
    kind === 'read'
      ? await readQuota(env, key, limit)
      : await rateLimit(env, key, limit, DAILY_WINDOW_SEC, { anchor: 'utc-day' });
  if (!result.allowed && result.remaining === 0 && result.resetAt && result.resetAt > Date.now()) {
    denials.delete(key);
    denials.set(key, { limit, resetAt: result.resetAt });
    if (denials.size > MAX_DENIALS) denials.delete(denials.keys().next().value!);
  }
  return result;
}
/**
 * Decides the daily quota from the count accounting already keeps, so it costs no extra call. That
 * count is written after each response: requests in flight together can pass the limit by as many as
 * were in flight, and a request whose accounting fails is not counted.
 */
function usageQuota(usage: DailyUsage, kind: UsageKind, limit: number): RateLimitResult {
  const used = kind === 'write' ? usage.writes : usage.reads;
  const allowed = used < limit;
  return {
    allowed,
    limit,
    remaining: allowed ? limit - used - 1 : 0,
    resetAt: usage.resetAt,
    ...(!allowed && { message: 'Rate limit exceeded' }),
  };
}
async function enforceDailyQuota(
  context: AuthenticationContext,
  token: ApiToken,
  tier: ApiTier,
  usage: DailyUsage | undefined
): Promise<AuthSuccess | Response> {
  const kind: UsageKind = context.action === 'progress-write' ? 'write' : 'read';
  const limits = TIER_LIMITS[tier];
  const limit = kind === 'write' ? limits.writesPerDay : limits.readsPerDay;
  const daily = usage
    ? usageQuota(usage, kind, limit)
    : await dailyQuota(context.env, token.user_id, kind, limit);
  const headers = rateLimitHeaders(daily);
  context.onQuotaDecision({
    tier,
    tokenId: token.token_id,
    userId: token.user_id,
    kind,
    at: new Date().toISOString(),
    outcome: daily.unavailable ? 'unavailable' : daily.allowed ? 'counted' : 'throttled',
    limit: daily.limit ?? null,
    remaining: daily.remaining ?? null,
    resetAt: daily.resetAt ?? null,
  });
  if (daily.allowed) {
    return { validation: { valid: true, token }, rlHeaders: headers };
  }
  return daily.unavailable
    ? unavailableQuotaResult(context, token, daily)
    : exceededQuotaResponse(context, token, tier, kind, daily, headers);
}
export async function authenticateAndRateLimit(
  context: AuthenticationContext
): Promise<AuthSuccess | Response> {
  const abuseResponse = await enforceAbuseGate(context);
  if (abuseResponse) return abuseResponse;
  const validation = await validateToken(
    context.env,
    context.rawToken,
    context.permission,
    context.onValidated
  );
  if (!validation.valid) {
    return errorResponse(
      validation.error,
      validation.status,
      context.envOrigin,
      context.requestOrigin
    );
  }
  const tier = validation.tier ?? (await resolveTier(context.env, validation.token.user_id));
  return enforceDailyQuota(context, validation.token, tier, validation.usage);
}
