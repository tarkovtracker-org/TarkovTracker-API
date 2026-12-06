import assert from 'node:assert/strict';
import test from 'node:test';
import { createTransport } from './transport.mjs';
const state = { account: 'account', namespace: 'namespace', version: 'version' };
const method = '$workers.event.request.method';
const status = '$workers.event.response.status';
function providerFixture({ boundNamespace = state.namespace, abuseErrors = 0, pagesIds = ['pages'], recentFailure = 0,
  readsAt, writesAt } = {}) {
  let pagesReads = 0;
  return async (url, settings) => {
    const address = new URL(url);
    if (address.host === 'api.tarkovtracker.org' || address.pathname === '/') return new Response('', { status: 200 });
    if (address.host === 'tarkovtracker.org') return Response.json({ statusMessage: 'Profile not found' }, { status: 404 });
    let result;
    if (address.pathname.endsWith('/deployments')) {
      result = { deployments: [{ versions: [{ version_id: state.version, percentage: 100 }] }] };
    } else if (address.pathname.endsWith('/settings')) {
      result = { bindings: [{ name: 'API_GATEWAY_LIMITER', namespace_id: state.namespace, class_name: 'ApiGatewayRateLimiter' }] };
    } else if (address.pathname.endsWith('/projects/tarkovtracker')) {
      result = { deployment_configs: { production: { durable_object_namespaces: {
        API_GATEWAY_LIMITER: { namespace_id: boundNamespace },
      } } }, canonical_deployment: { environment: 'production', latest_stage: { status: 'success' },
        id: pagesIds[Math.min(pagesReads++, pagesIds.length - 1)] } };
    } else {
      assert.match(address.pathname, /\/telemetry\/query$/);
      const query = JSON.parse(settings.body);
      assert.equal(query.dry, true);
      if (query.queryId.endsWith('requests')) {
        const route = query.parameters.filters.find(({ key }) => key === '$workers.event.request.url');
        assert.equal(route.operation, 'regex');
        const pattern = new RegExp(route.value);
        assert.ok(pattern.test('https://api.tarkovtracker.org/api/v2/progress'));
        assert.ok(pattern.test('https://api.tarkovtracker.org/team/progress'));
        assert.ok(!pattern.test('https://api.tarkovtracker.org/health'));
      }
      const row = (verb) => ({ group: [{ key: method, value: verb }, { key: status, value: 200 }], value: 1 });
      const inWindow = (at) => at === undefined || (query.timeframe.from <= at && at <= query.timeframe.to);
      const aggregates = query.queryId.endsWith('requests') ? [
        ...(inWindow(readsAt) ? [row('GET')] : []), ...(inWindow(writesAt) ? [row('POST')] : []),
      ]
        : query.queryId.endsWith('abuse') ? [{ value: abuseErrors }]
          : query.queryId.endsWith('failures') ? [{ value: recentFailure }] : [];
      result = { calculations: [{ aggregates }] };
    }
    return Response.json({ success: true, result });
  };
}
test('checks the Page namespace and stops when telemetry reports abuse-gate errors', async () => {
  const healthy = createTransport(state, 'operator', { request: providerFixture() });
  const start = new Date(Date.now() - 20_000).toISOString();
  assert.equal((await healthy.verify(start)).pagesVersion, 'pages');
  const wrong = createTransport(state, 'operator', { request: providerFixture({ boundNamespace: 'wrong' }) });
  await assert.rejects(wrong.verifyIdentity(), /binding changed/);
  const errors = createTransport(state, 'operator', { request: providerFixture({ abuseErrors: 1 }) });
  await assert.rejects(errors.verify(start), /limiter failures/);
  const drift = createTransport(state, 'operator', { request: providerFixture({ pagesIds: ['before', 'after'] }) });
  await assert.rejects(drift.verify(start), /Pages deployment changed during verification/);
});
test('quiet batches use recent authenticated traffic while still rejecting post-batch errors', async () => {
  const start = new Date(Date.now() - 20_000).toISOString();
  const readsAt = Date.now() - 10_000;
  const writesAt = Date.now() - 10 * 60_000;
  const wait = async () => {};
  const healthy = createTransport(state, 'operator', { request: providerFixture({ readsAt, writesAt }), wait });
  assert.equal((await healthy.verify(start)).writes, 1);
  const failing = createTransport(state, 'operator', { request: providerFixture({ readsAt, writesAt, recentFailure: 3 }), wait });
  await assert.rejects(failing.verify(start), /limiter failures/);
  const stale = createTransport(state, 'operator', { request: providerFixture({ readsAt, writesAt: Date.now() - 31 * 60_000 }), wait });
  await assert.rejects(stale.verify(start), /verification window/);
});
test('retains timeout facts without publishing subprocess output', () => {
  const execute = (_binary, args) => {
    assert.deepEqual(args.slice(-3), ['--cursor', 'opaque', '--apply']);
    return { status: null, error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM', stderr: 'secret', stdout: 'private' };
  };
  const transport = createTransport(state, 'operator', { execute });
  assert.deepEqual(transport.maintain({ mode: 'apply', cursor: 'opaque', limit: 10 }), {
    ok: false, receipt: null, exit: null, timedOut: true, signal: 'SIGTERM', spawnError: 'ETIMEDOUT',
    stderrReported: true, malformedReceipt: true,
  });
});
