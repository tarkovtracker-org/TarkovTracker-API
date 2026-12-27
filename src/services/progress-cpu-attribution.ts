import type { QuotaDecision } from '../authentication';
type ProgressReadActivity = {
  endpoint: 'GET /progress' | 'GET /team/progress';
  decision: QuotaDecision;
};
const SAMPLE_RATE = 0.1;
export function recordProgressCpuAttribution(
  secret: string | undefined,
  activity: { endpoint: string; decision: QuotaDecision },
  status: number
): Promise<void> | undefined {
  if (!secret || secret.length < 32) return;
  const { endpoint } = activity;
  if (endpoint !== 'GET /progress' && endpoint !== 'GET /team/progress') return;
  if (!activity.decision.tokenId || Math.random() >= SAMPLE_RATE) return;
  return emitProgressCpuAttribution(secret, { endpoint, decision: activity.decision }, status);
}
async function emitProgressCpuAttribution(
  secret: string,
  { endpoint, decision }: ProgressReadActivity,
  status: number
): Promise<void> {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const signature = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode('progress-cpu-attribution:v1:' + decision.tokenId)
    );
    const digest = Array.from(new Uint8Array(signature, 0, 16))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    console.info({
      event: 'progress_cpu_attribution_v1',
      route: endpoint === 'GET /progress' ? '/progress' : '/team/progress',
      caller: 'key_' + digest,
      status,
      quota: decision.outcome,
    });
  } catch {
    // Optional telemetry must not change a response or disclose an identifier on failure.
  }
}
