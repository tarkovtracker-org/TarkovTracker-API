import gateway from '../../src';
import type { Env } from '../../src/types';
export { ApiGatewayRateLimiter } from '../../src';
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).hostname !== 'cost-replay.invalid') return new Response(null, { status: 404 });
    const pending: Promise<unknown>[] = [];
    let doRequests = 0;
    let doWallMs = 0;
    const limiter = env.API_GATEWAY_LIMITER;
    const wrapped = {
      idFromName: limiter.idFromName.bind(limiter),
      get(id: DurableObjectId) {
        const stub = limiter.get(id);
        return {
          async fetch(input: RequestInfo, init?: RequestInit) {
            doRequests++;
            const start = Date.now();
            try {
              return await stub.fetch(input, init);
            } finally {
              doWallMs += Date.now() - start;
            }
          },
        };
      },
    } as unknown as Env['API_GATEWAY_LIMITER'];
    const result = await gateway.fetch(request, { ...env, API_GATEWAY_LIMITER: wrapped }, {
      ...ctx,
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.allSettled(pending);
    const output = new Response(result.body, result);
    output.headers.set('replay-do-requests', String(doRequests));
    output.headers.set('replay-do-wall-ms', String(doWallMs));
    return output;
  },
} satisfies ExportedHandler<Env>;
