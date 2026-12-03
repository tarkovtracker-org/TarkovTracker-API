import type { Env } from '../types';
export type SupabasePath = `/rest/v1/${string}` | `/auth/v1/${string}`;
const REQUIRED_TIMEOUT_MS = 10_000;
function supabaseUrl(base: string, path: SupabasePath): string {
  const url = URL.parse(base);
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Supabase URL must use HTTPS without embedded credentials');
  }
  // Use the configured origin and path prefix. Ignore configured query strings and fragments.
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${path}`;
}
export async function fetchSupabase(
  env: Env,
  path: SupabasePath,
  init: RequestInit = {}
): Promise<Response> {
  const url = supabaseUrl(env.SUPABASE_URL, path);
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
  headers.set('apikey', env.SUPABASE_SERVICE_ROLE_KEY);
  try {
    return await fetch(url, {
      ...init,
      headers,
      // Workerd supports manual redirects. Callers handle 3xx as unsuccessful responses.
      redirect: 'manual',
      signal: init.signal ?? AbortSignal.timeout(REQUIRED_TIMEOUT_MS),
    });
  } catch {
    // Transport errors may include credential-bearing request details.
    throw new Error('Supabase request failed');
  }
}
export async function discardSupabaseBody(response: Response): Promise<void> {
  if (response.body && !response.bodyUsed) {
    await response.body.cancel().catch(() => {});
  }
}
export async function requireSupabaseOk(response: Response, message: string): Promise<Response> {
  if (response.ok) return response;
  await discardSupabaseBody(response);
  throw new Error(message);
}
export async function fetchSupabaseJson<T>(
  env: Env,
  path: SupabasePath,
  message: string,
  init?: RequestInit
): Promise<T> {
  const response = await requireSupabaseOk(await fetchSupabase(env, path, init), message);
  try {
    return await response.json<T>();
  } catch {
    throw new Error(message);
  }
}
