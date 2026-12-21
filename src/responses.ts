import { OPENAPI_JSON } from './openapi';
import {
  MAX_PROGRESS_BODY_BYTES,
  MAX_PROGRESS_ID_LENGTH,
  ProgressInputError,
} from './utils/progress-input';
import type { RateLimitResult } from './rateLimiter';
import type { LegacyTokenResponse } from './types';
function resolveOrigin(envOrigin?: string, requestOrigin?: string): string {
  if (!envOrigin || envOrigin === '*') return '*';
  const list = envOrigin
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (!list.length) return '*';
  if (requestOrigin && list.includes(requestOrigin)) return requestOrigin;
  return list[0];
}
export function corsHeaders(envOrigin?: string, requestOrigin?: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': resolveOrigin(envOrigin, requestOrigin),
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization,If-None-Match',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers':
      'ETag, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset',
    Vary: 'Origin',
  };
}
export function retryAfterSeconds(resetAt: number): number {
  return Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
}
export function rateLimitHeaders(rl: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {};
  if (typeof rl.limit === 'number') {
    headers['X-RateLimit-Limit'] = String(rl.limit);
  }
  if (typeof rl.remaining === 'number') {
    headers['X-RateLimit-Remaining'] = String(rl.remaining);
  }
  if (typeof rl.resetAt === 'number') {
    headers['X-RateLimit-Reset'] = String(Math.ceil(rl.resetAt / 1000));
    if (!rl.allowed) {
      headers['Retry-After'] = String(retryAfterSeconds(rl.resetAt));
    }
  }
  return headers;
}
export function docsResponse(envOrigin?: string, requestOrigin?: string): Response {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>TarkovTracker API Docs</title>
    <link rel="icon" href="https://tarkovtracker.org/favicon.ico" />
  </head>
  <body style="margin:0;min-height:100vh;background:#0e0f12;">
    <div id="app"></div>
    <script
      src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.43.1"
      integrity="sha384-HjTUYHbvChA/watX+X7iQtuhwMhsCYU600qyfXPYC90fYr/2Y/Mg7ybHlvkp+eUW"
      crossorigin="anonymous"
    ></script>
    <script>
      Scalar.createApiReference('#app', {
        url: '/openapi.json'
      });
    </script>
  </body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...corsHeaders(envOrigin, requestOrigin),
      'Cache-Control': 'no-store',
    },
  });
}
export function openApiResponse(envOrigin?: string, requestOrigin?: string): Response {
  return new Response(OPENAPI_JSON, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(envOrigin, requestOrigin),
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=60',
    },
  });
}
/**
 * Create a flat response for token endpoint (legacy format - no data wrapper)
 */
export function tokenFlatResponse(
  tokenData: LegacyTokenResponse,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Response {
  const body = { success: true, ...tokenData };
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(envOrigin, requestOrigin),
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}
/**
 * Create a success response with legacy envelope format
 */
export function successResponse(
  data: unknown,
  meta?: Record<string, unknown>,
  status = 200,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Response {
  const body: Record<string, unknown> = { success: true };
  // If data has its own data/meta structure, flatten it
  if (data && typeof data === 'object' && 'data' in data) {
    body.data = (data as Record<string, unknown>).data;
    body.meta = (data as Record<string, unknown>).meta || meta;
  } else {
    body.data = data;
    if (meta) body.meta = meta;
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(envOrigin, requestOrigin),
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}
/**
 * Create an error response with legacy envelope format
 */
export function errorResponse(
  error: string,
  status = 500,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify({ success: false, error }), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders(envOrigin, requestOrigin),
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
    },
  });
}
const READ_CACHE_CONTROL = 'private, max-age=15';
// Authorization: responses are token-scoped. Origin: the CORS allow-origin
// header is echoed per request. Accept-Encoding: bodies may be gzipped.
const READ_VARY = 'Accept-Encoding, Authorization, Origin';
const GZIP_MIN_BYTES = 1024;
async function weakEtag(payload: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', payload);
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `W/"${hex}"`;
}
export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const opaque = (value: string) => value.trim().replace(/^W\//i, '');
  return ifNoneMatch.split(',').some((candidate) => opaque(candidate) === opaque(etag));
}
// RFC 9110 qvalue grammar: 0[.0-3 digits] or 1[.up to three zeros]. Anything
// outside that range (q=2, q=abc) is malformed, not a stronger preference.
const QVALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;
// RFC 9110 Accept-Encoding negotiation. An explicit `gzip;q=0` is a rejection
// and must not be compressed; `*` only applies when a coding is not listed on
// its own. identity is always acceptable unless explicitly refused with
// `identity;q=0`. A malformed or out-of-range q-value falls back to "not
// acceptable" for that coding; gzip falls back to uncompressed (always
// decodable), and an identity rejection is honored.
type ContentCoding = 'gzip' | 'identity' | '*';
const CONTENT_CODINGS = new Set<ContentCoding>(['gzip', 'identity', '*']);
function parseQValue(qParam: string | undefined, qValue: string): number {
  if (!qParam) return 1;
  return QVALUE_PATTERN.test(qValue) ? Number(qValue) : 0;
}
function parseContentCoding(part: string): [ContentCoding, number] | null {
  const [rawCoding, ...params] = part.split(';');
  const coding = rawCoding.trim().toLowerCase() as ContentCoding;
  if (!CONTENT_CODINGS.has(coding)) return null;
  const qParam = params.map((param) => param.trim().toLowerCase()).find((param) => param.startsWith('q='));
  return [coding, parseQValue(qParam, qParam?.slice(2) ?? '')];
}
function contentCodingQuality(
  preferences: Map<ContentCoding, number>,
  coding: Exclude<ContentCoding, '*'>,
  fallback: number
): number {
  return preferences.get(coding) ?? preferences.get('*') ?? fallback;
}
function negotiateEncoding(header: string | null): { gzip: boolean; identity: boolean } {
  const preferences = new Map<ContentCoding, number>();
  for (const part of header?.split(',') ?? []) {
    const preference = parseContentCoding(part);
    if (preference) preferences.set(...preference);
  }
  return {
    gzip: contentCodingQuality(preferences, 'gzip', 0) > 0,
    identity: contentCodingQuality(preferences, 'identity', 1) > 0,
  };
}
export type ReadRepresentation = {
  readonly payload: Uint8Array;
  readonly etag: string;
  gzipped?: Uint8Array;
  retainGzip?: (bytes: Uint8Array) => void;
};
export function representationBytes(read: ReadRepresentation): number {
  return read.payload.byteLength + (read.gzipped?.byteLength ?? 0);
}
export type UnchangedRead = { readonly payload: null; readonly etag: string };
// The ETag, gzip threshold and response body all use the same serialized bytes.
export async function prepareReadRepresentation(data: unknown): Promise<ReadRepresentation> {
  const body: Record<string, unknown> = { success: true };
  if (data && typeof data === 'object' && 'data' in data) {
    const wrapped = data as Record<string, unknown>;
    body.data = wrapped.data;
    if (wrapped.meta !== undefined) body.meta = wrapped.meta;
  } else {
    body.data = data;
  }
  const payload = new TextEncoder().encode(JSON.stringify(body));
  return { payload, etag: await weakEtag(payload) };
}
export async function conditionalReadResponse(
  request: Request,
  read: ReadRepresentation | UnchangedRead,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Promise<Response> {
  const { payload, etag } = read;
  const headers: Record<string, string> = {
    ...corsHeaders(envOrigin, requestOrigin),
    'Cache-Control': READ_CACHE_CONTROL,
    Vary: READ_VARY,
    ETag: etag,
    ...(extraHeaders ?? {}),
  };
  if (etagMatches(request.headers.get('If-None-Match'), etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (!payload) throw new Error('Conditional read requires a matching ETag');
  const encoding = negotiateEncoding(request.headers.get('Accept-Encoding'));
  if (!encoding.gzip && !encoding.identity) {
    return errorResponse('no_acceptable_encoding', 406, envOrigin, requestOrigin, {
      Vary: READ_VARY,
      ...(extraHeaders ?? {}),
    });
  }
  headers['Content-Type'] = 'application/json';
  // Compress when gzip is acceptable and either the payload clears the size
  // threshold or the client explicitly refused identity (identity;q=0), in
  // which case uncompressed is not an acceptable response.
  if (encoding.gzip && (payload.byteLength >= GZIP_MIN_BYTES || !encoding.identity)) {
    headers['Content-Encoding'] = 'gzip';
    const init = { status: 200, headers, encodeBody: 'manual' as const };
    if (read.gzipped) return new Response(read.gzipped, init);
    const stream = new Blob([payload]).stream().pipeThrough(new CompressionStream('gzip'));
    // Team and nonresident reads still stream. Never share pending compression across requests.
    if (!read.retainGzip) return new Response(stream, init);
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    read.retainGzip?.(bytes);
    return new Response(bytes, init);
  }
  return new Response(payload, { status: 200, headers });
}
export function decodeUrlParam(
  raw: string,
  label: string,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): string | Response {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return errorResponse(`Invalid ${label} in URL`, 400, envOrigin, requestOrigin, extraHeaders);
  }
  if (decoded.length > MAX_PROGRESS_ID_LENGTH) {
    return errorResponse(
      `Invalid ${label} in URL (maximum 64 characters)`,
      400,
      envOrigin,
      requestOrigin,
      extraHeaders
    );
  }
  decoded = decoded.trim();
  if (!decoded) {
    return errorResponse(`Missing ${label} in URL`, 400, envOrigin, requestOrigin, extraHeaders);
  }
  return decoded;
}
function enforceProgressBodySize(
  bytes: number,
  reader: ReadableStreamDefaultReader<Uint8Array>
): void {
  if (bytes <= MAX_PROGRESS_BODY_BYTES) return;
  void reader.cancel().catch(() => {});
  throw new ProgressInputError('Request body exceeds 262144 bytes', 413);
}
async function readProgressBody(request: Request): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      enforceProgressBodySize(bytes, reader);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
export async function parseProgressJsonBody(
  request: Request,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Promise<unknown | Response> {
  try {
    return JSON.parse(await readProgressBody(request));
  } catch (error) {
    if (error instanceof ProgressInputError) {
      return errorResponse(error.message, error.status, envOrigin, requestOrigin, extraHeaders);
    }
    return errorResponse('Invalid JSON body', 400, envOrigin, requestOrigin, extraHeaders);
  }
}
export async function parseJsonObjectBody(
  request: Request,
  envOrigin?: string,
  requestOrigin?: string,
  extraHeaders?: Record<string, string>
): Promise<Record<string, unknown> | Response> {
  const parsedBody = await parseProgressJsonBody(request, envOrigin, requestOrigin, extraHeaders);
  if (parsedBody instanceof Response) return parsedBody;
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
    return errorResponse(
      'Invalid request body (expected object)',
      400,
      envOrigin,
      requestOrigin,
      extraHeaders
    );
  }
  return parsedBody as Record<string, unknown>;
}
