import type { Env } from '../types';
export type SupabasePath = `/rest/v1/${string}` | `/auth/v1/${string}`;
const REQUIRED_TIMEOUT_MS = 10_000;
type TransportFailure = 'invalid_url' | 'timeout' | 'network';
class SupabaseTransportError extends Error {
  constructor(readonly reason: TransportFailure, message: string) {
    super(message);
  }
}
export function supabaseFailureReason(error: unknown): TransportFailure | 'unexpected_response' {
  return error instanceof SupabaseTransportError ? error.reason : 'unexpected_response';
}
function supabaseUrl(base: string, path: SupabasePath): string {
  const url = URL.parse(base);
  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new SupabaseTransportError(
      'invalid_url',
      'Supabase URL must use HTTPS without embedded credentials'
    );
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
  const signal = init.signal ?? AbortSignal.timeout(REQUIRED_TIMEOUT_MS);
  try {
    return await fetch(url, {
      ...init,
      headers,
      // Workerd supports manual redirects. Callers handle 3xx as unsuccessful responses.
      redirect: 'manual',
      signal,
    });
  } catch {
    // Transport errors may include credential-bearing request details.
    if (signal.aborted) throw new SupabaseTransportError('timeout', 'Supabase request timed out');
    throw new SupabaseTransportError('network', 'Supabase request failed');
  }
}
export async function discardSupabaseBody(response: Response): Promise<void> {
  if (response.body && !response.bodyUsed) {
    await response.body.cancel().catch(() => {});
  }
}
const ERROR_BODY_MAX_BYTES = 1024;
function parseErrorCode(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? Reflect.get(value, 'code') : null;
  } catch {
    return null;
  }
}
export async function readSupabaseErrorCode(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  try {
    return parseErrorCode(await readBoundedBody(reader));
  } finally {
    await reader.cancel().catch(() => {});
  }
}
async function readBoundedBody(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  let text = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > ERROR_BODY_MAX_BYTES) return '';
    text += decoder.decode(chunk.value, { stream: true });
  }
  return text + decoder.decode();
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
