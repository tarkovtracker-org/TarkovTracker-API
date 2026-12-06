import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const repo = resolve(import.meta.dirname, '../..');
export function createTransport({ account, namespace, version }, token, { request = fetch, execute = spawnSync, wait = sleep } = {}) {
  async function readResponse(url, settings, label, timeout, retryStatus = false) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await request(url, {
          ...settings, redirect: 'error', signal: AbortSignal.timeout(timeout),
        });
        if (!retryStatus || attempt === 2 || (response.status !== 429 && response.status < 500)) {
          return response;
        }
        await response.body?.cancel();
      } catch (error) {
        if (attempt === 2) {
          const code = error.cause?.code ?? error.code ?? error.name;
          throw new Error('Verification transport failed at ' + label + ' (' +
            (/^[A-Za-z0-9_]+$/.test(String(code)) ? code : 'unknown') + ')');
        }
      }
      await wait(1000 * (attempt + 1));
    }
  }
  async function provider(path, body) {
    const response = await readResponse('https://api.cloudflare.com/client/v4/accounts/' + account + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }, 'Cloudflare checks', 22000, true);
    if (!response.ok) throw new Error('Cloudflare ' + path + ' returned HTTP ' + response.status);
    const json = await response.json();
    if (!json.success) throw new Error('Cloudflare ' + path + ' rejected the check');
    return json.result;
  }
  async function verifyIdentity() {
    const nsName = 'API_GATEWAY_LIMITER';
    const worker = '/workers/scripts/api-gateway';
    const [deployment, settings, tracker] = await Promise.all([
      provider(worker + '/deployments'), provider(worker + '/settings'), provider('/pages/projects/tarkovtracker'),
    ]);
    const active = (deployment.deployments ?? deployment)[0]?.versions;
    const pagesBinding = tracker.deployment_configs?.production?.durable_object_namespaces?.[nsName];
    const pagesDeployment = tracker.canonical_deployment;
    if (active?.length !== 1 || active[0].version_id !== version || active[0].percentage !== 100 ||
        !settings.bindings?.some(binding => binding.name === nsName && binding.namespace_id === namespace &&
          binding.class_name === 'ApiGatewayRateLimiter') ||
        pagesBinding?.namespace_id !== namespace ||
        (pagesBinding.class_name !== undefined && pagesBinding.class_name !== 'ApiGatewayRateLimiter') ||
        (pagesBinding.service !== undefined && pagesBinding.service !== 'api-gateway') ||
        pagesDeployment?.environment !== 'production' ||
        pagesDeployment?.latest_stage?.status !== 'success' || !pagesDeployment.id) {
      throw new Error('The approved Worker or Pages deployment or binding changed');
    }
    return pagesDeployment.id;
  }
  const workerService = { key: '$metadata.service', operation: 'eq', type: 'string', value: 'api-gateway' };
  const method = { type: 'string', value: '$workers.event.request.method' };
  const status = { type: 'number', value: '$workers.event.response.status' };
  const authenticatedRoute = { key: '$workers.event.request.url', operation: 'regex', type: 'string',
    value: '^https://api\\.tarkovtracker\\.org/(api/v2/|api/|v2/)?(progress|token|team/progress)(/|[?]|$)' };
  async function counts(start) {
    const to = Date.now() - 2000;
    const from = Math.max(to - 5 * 60_000, Date.parse(start));
    if (!Number.isFinite(from)) throw new Error('Invalid verification window');
    if (to - from < 5000) return null;
    const aggregate = (suffix, extra, groupBys, since = from) => provider('/workers/observability/telemetry/query', {
      queryId: 'limiter16-operator-' + suffix, dry: true, view: 'calculations', ignoreSeries: true,
      timeframe: { from: since, to }, parameters: {
        filters: [workerService, ...extra], filterCombination: 'and', groupBys,
        calculations: [{ operator: 'count', alias: 'events' }],
      },
    });
    const result = await Promise.all([
      // Traffic can be sparse. Use recent authenticated successes for continuity,
      // while keeping failure checks in the independent post-apply window.
      aggregate('requests', [authenticatedRoute], [method, status], to - 30 * 60_000),
      aggregate('failures', [{ key: status.value, operation: 'gte', type: 'number', value: 500 },
        { key: status.value, operation: 'lt', type: 'number', value: 600 }], []),
      aggregate('quota', [{ key: 'event', operation: 'eq', type: 'string', value: 'daily_quota_unavailable' }], []),
      aggregate('abuse', [{ key: 'event', operation: 'eq', type: 'string', value: 'abuse_gate_unavailable' }], []),
    ]);
    const byRequest = result[0].calculations[0].aggregates;
    const group = (row) => Object.fromEntries((row.group ?? row.groups ?? []).map(entry => [entry.key, entry.value]));
    function sum(rows, matches) {
      return rows.reduce((total, row) => total + (matches(group(row)) ? Number(row.value) : 0), 0);
    }
    return {
      reads: sum(byRequest, g => g[method.value] === 'GET' && [200, 304].includes(Number(g[status.value]))),
      writes: sum(byRequest, g => g[method.value] === 'POST' && Number(g[status.value]) === 200),
      fiveHundreds: sum(result[1].calculations[0].aggregates, () => true),
      quotaTimeouts: sum(result[2].calculations[0].aggregates, () => true),
      abuseErrors: sum(result[3].calculations[0].aggregates, () => true),
    };
  }
  async function verify(start) {
    const get = (url, name) => readResponse(url, {
      headers: { 'User-Agent': 'TarkovTrackerLimiterOps/1.0' },
    }, name, 18000);
    const [api, site, profile, initialPagesVersion] = await Promise.all([
      get('https://api.tarkovtracker.org/health', 'API health'),
      get('https://tarkovtracker.org/', 'Pages health'),
      get('https://tarkovtracker.org/api/profile/70000000-0000-4000-8000-000000000016/pvp', 'Pages limiter'),
      verifyIdentity(),
    ]);
    await Promise.all([api.body?.cancel(), site.body?.cancel()]);
    if (api.status !== 200 || site.status !== 200 || profile.status !== 404 ||
        (await profile.json().catch(() => null))?.statusMessage !== 'Profile not found') {
      throw new Error('API or Pages smoke probe did not match the live baseline');
    }
    for (let attempt = 0; attempt < 7; attempt++) {
      const result = await counts(start);
      if (!result) {
        await wait(10000);
        continue;
      }
      if (result.fiveHundreds > 2 || result.quotaTimeouts > 2 || result.abuseErrors > 0) {
        throw new Error('Production telemetry showed elevated API or limiter failures');
      }
      if (result.reads > 0 && result.writes > 0) {
        const pagesVersion = await verifyIdentity();
        if (pagesVersion !== initialPagesVersion) throw new Error('Pages deployment changed during verification');
        return { ...result, api: api.status, pages: site.status, profile: profile.status, pagesVersion };
      }
      await wait(10000);
    }
    throw new Error('The 30-minute verification window did not contain authenticated API reads and writes');
  }
  function maintain({ mode, cursor, limit }) {
    const args = ['scripts/limiter-maintenance.mjs', '--account', account, '--namespace', namespace,
      '--version', version, '--limit', String(limit)];
    if (cursor !== null) args.push('--cursor', cursor);
    if (mode === 'apply') args.push('--apply');
    const result = execute(process.execPath, args, {
      cwd: repo, timeout: 180_000, encoding: 'utf8', windowsHide: true, maxBuffer: 64_000,
      env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token,
        WRANGLER_SEND_METRICS: 'false' },
    });
    let receipt = null;
    let malformedReceipt = false;
    try { if (result.stdout?.trim()) receipt = JSON.parse(result.stdout); } catch { malformedReceipt = true; }
    return { ok: result.status === 0 && receipt !== null, receipt, exit: result.status,
      timedOut: result.error?.code === 'ETIMEDOUT', signal: result.signal,
      spawnError: /^[A-Z0-9_]+$/.test(result.error?.code ?? '') ? result.error.code : null,
      stderrReported: Boolean(result.stderr?.trim()), malformedReceipt };
  }
  return { maintain, verify, verifyIdentity };
}
