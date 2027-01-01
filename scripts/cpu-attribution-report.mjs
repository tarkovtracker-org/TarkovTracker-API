import { readFileSync } from 'node:fs';
const routes = new Set(['/progress', '/team/progress']);
const quotas = new Set(['counted', 'throttled', 'unavailable']);
const requestIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const callerPattern = /^key_[a-f0-9]{32}$/;
const utcMidnight = /^\d{4}-\d{2}-\d{2}T00:00:00Z$/;
const DAY_MS = 86400000;
const GATEWAY = 'api-gateway';
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const fraction = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
function requireValue(test, message) {
  if (!test) throw new Error(message);
}
function readObject(value, keys, path) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), path + ' must be an object');
  requireValue(
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
    path + ' has missing or unexpected fields'
  );
  return value;
}
function readRows(value, keys, path, process) {
  requireValue(Array.isArray(value), path + ' must be an array');
  value.forEach((row, index) => {
    const label = path + '[' + index + ']';
    process(readObject(row, keys, label), label);
  });
}
function readDay(value) {
  if (typeof value !== 'string' || !utcMidnight.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z')
    ? time
    : NaN;
}
function isCpu(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function sumCpu(left, right) {
  const total = left + right;
  requireValue(isCpu(total), 'CPU total is out of range');
  return total;
}
function readRequest(row, path) {
  requireValue(
    typeof row.requestId === 'string' && requestIdPattern.test(row.requestId),
    path + '.requestId is invalid'
  );
  requireValue(routes.has(row.route), path + '.route must be an exact supported route');
}
function newTotals() {
  return { requests: 0, cpuMs: 0, joined: 0, joinedCpuMs: 0, unchanged: 0, throttled: 0, quotaUnavailable: 0 };
}
function addObservation(totals, cpuMs, event) {
  totals.requests += 1;
  totals.cpuMs = sumCpu(totals.cpuMs, cpuMs);
  if (!event) return;
  totals.joined += 1;
  totals.joinedCpuMs = sumCpu(totals.joinedCpuMs, cpuMs);
  if (event.status === 304) totals.unchanged += 1;
  if (event.status === 429) totals.throttled += 1;
  if (event.quota === 'unavailable') totals.quotaUnavailable += 1;
}
function rank(items) {
  return [...items].sort((a, b) => b.cpuMs - a.cpuMs || a.name.localeCompare(b.name));
}
function readRouteAggregates(rows) {
  if (rows === null) return null;
  const seen = new Set();
  const counters = ['requests', 'cpuSamples', 'cpuMs', 'unchanged', 'throttled', 'serverErrors', 'edgeCacheHits', 'responseBytes'];
  readRows(rows, ['route', 'coverage', ...counters], 'routeAggregates', (row, path) => {
    requireValue(routes.has(row.route), path + '.route must be an exact supported route');
    requireValue(!seen.has(row.route), path + ' duplicates a route');
    seen.add(row.route);
    requireValue(['complete', 'sampled', 'unknown'].includes(row.coverage), path + '.coverage is invalid');
    for (const field of counters) {
      requireValue(isCpu(row[field]) || (field !== 'requests' && row[field] === null),
        path + '.' + field + ' must be a non-negative safe integer or unavailable (null for optional metrics)');
    }
    for (const field of ['cpuSamples', 'unchanged', 'throttled', 'serverErrors', 'edgeCacheHits']) {
      requireValue(row[field] === null || row[field] <= row.requests, path + '.' + field + ' exceeds requests');
    }
    requireValue((row.cpuSamples === null) === (row.cpuMs === null) &&
      (row.cpuSamples !== 0 || row.cpuMs === 0), path + ' has inconsistent CPU totals and sample size');
    requireValue((row.unchanged ?? 0) + (row.throttled ?? 0) + (row.serverErrors ?? 0) <= row.requests,
      path + ' has overlapping status counts');
  });
  return rows;
}
function summarize(input) {
  const keys = ['window', 'accountCpuMs', 'services', 'invocations', 'callerEvents'];
  if (input && Object.hasOwn(input, 'routeAggregates')) keys.push('routeAggregates');
  const { window, accountCpuMs, services, invocations, callerEvents, routeAggregates = null } = readObject(
    input, keys, 'input'
  );
  const { start, end } = readObject(window, ['start', 'end'], 'window');
  requireValue(readDay(end) - readDay(start) === DAY_MS, 'window must be one UTC calendar day, ending exclusively at the next midnight (no fractional seconds)');
  requireValue(accountCpuMs === null || isCpu(accountCpuMs), 'accountCpuMs must be null or a non-negative safe integer in milliseconds');
  const byService = new Map();
  let observedServiceCpu = 0;
  readRows(services, ['name', 'kind', 'cpuMs', 'coverage'], 'services', (row, path) => {
    requireValue(typeof row.name === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(row.name), path + '.name must be a service slug');
    requireValue(['worker', 'pages'].includes(row.kind), path + '.kind must be worker or pages');
    requireValue(isCpu(row.cpuMs), path + '.cpuMs must be a non-negative safe integer');
    requireValue(['complete', 'sampled', 'unknown'].includes(row.coverage), path + '.coverage is invalid');
    const key = row.kind + ':' + row.name;
    requireValue(!byService.has(key), path + ' duplicates a service');
    byService.set(key, row);
    observedServiceCpu = sumCpu(observedServiceCpu, row.cpuMs);
  });
  const eventByRequest = new Map();
  readRows(callerEvents === null ? [] : callerEvents, ['requestId', 'route', 'caller', 'status', 'quota'], 'callerEvents', (row, path) => {
    readRequest(row, path);
    requireValue(typeof row.caller === 'string' && callerPattern.test(row.caller), path + '.caller must be a pseudonymous key label');
    requireValue(Number.isInteger(row.status) && row.status >= 100 && row.status <= 599, path + '.status must be an HTTP status');
    requireValue(quotas.has(row.quota), path + '.quota is invalid');
    requireValue(!eventByRequest.has(row.requestId), path + ' duplicates a caller event');
    eventByRequest.set(row.requestId, row);
  });
  const byRoute = new Map([...routes].map((name) => [name, { name, ...newTotals(), callers: new Map() }]));
  const byCaller = new Map();
  const seenInvocations = new Set();
  const totals = newTotals();
  readRows(invocations === null ? [] : invocations, ['requestId', 'route', 'cpuMs'], 'invocations', (row, path) => {
    readRequest(row, path);
    requireValue(isCpu(row.cpuMs), path + '.cpuMs must be a non-negative safe integer');
    requireValue(!seenInvocations.has(row.requestId), path + ' duplicates an invocation');
    seenInvocations.add(row.requestId);
    const event = eventByRequest.get(row.requestId);
    requireValue(!event || event.route === row.route, path + ' has conflicting routes for a matched request');
    if (event) eventByRequest.delete(row.requestId);
    const route = byRoute.get(row.route);
    addObservation(totals, row.cpuMs, event);
    addObservation(route, row.cpuMs, event);
    if (!event) return;
    for (const group of [byCaller, route.callers]) {
      if (!group.has(event.caller)) group.set(event.caller, { name: event.caller, ...newTotals() });
      addObservation(group.get(event.caller), row.cpuMs, event);
    }
  });
  const completeServiceCpu = [...byService.values()]
    .filter((row) => row.coverage === 'complete')
    .reduce((total, row) => sumCpu(total, row.cpuMs), 0);
  return {
    start, end, accountCpuMs, observedServiceCpu, completeServiceCpu,
    services: rank(byService.values()), routes: rank(byRoute.values()),
    callers: rank(byCaller.values()), totals, eventsWithoutCpu: eventByRequest.size,
    routesAvailable: invocations !== null, callerEventsAvailable: callerEvents !== null,
    gateway: byService.get('worker:' + GATEWAY), routeAggregates: readRouteAggregates(routeAggregates),
  };
}
function escape(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function format(value) {
  return value === null ? 'Not available' : number.format(value);
}
function coverage(numerator, denominator) {
  return denominator === 0 ? 'Not available' : fraction.format(numerator / denominator);
}
function meter(value, max, label) {
  return { value, max: Math.max(max, 1), label };
}
function cellContent(cell) {
  if (typeof cell !== 'object') return escape(cell);
  return '<span class="metric"><meter min="0" max="' + escape(cell.max) + '" value="' +
    escape(cell.value) + '" aria-label="' + escape(cell.label) + '"></meter>' +
    '<span>' + escape(format(cell.value)) + '</span></span>';
}
function table(headings, rows) {
  if (rows.length === 0) return '<p class="muted">No observations supplied.</p>';
  return '<div class="table-wrap"><table><thead><tr>' +
    headings.map((heading) => '<th scope="col">' + escape(heading) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map((row) => '<tr>' + row.map((cell, i) =>
      (i === 0 ? '<th scope="row">' : '<td>') + cellContent(cell) + (i === 0 ? '</th>' : '</td>')
    ).join('') + '</tr>').join('') + '</tbody></table></div>';
}
function callerTable(callers) {
  return table(['Pseudonymous key', 'Joined CPU (ms)', 'Requests', '304 unchanged', '429 throttled', 'Quota unavailable', 'CPU/request (ms)'],
    rank(callers).map((row) => [row.name, format(row.cpuMs), format(row.requests), format(row.unchanged), format(row.throttled), format(row.quotaUnavailable), format(row.cpuMs / row.requests)]));
}
function card(label, value, note) {
  return '<div class="card"><h3>' + escape(label) + '</h3><strong>' + escape(value) + '</strong><p>' + escape(note) + '</p></div>';
}
function excludedCallerEvents(count) {
  return '<p class="muted">Caller events excluded for lack of a matching invocation CPU record: ' + format(count) + '.</p>';
}
function aggregateRouteTable(rows) {
  if (rows === null) return '';
  return '<h2>Gateway · aggregate GET route metrics</h2><p class="muted">Only supplied routes are shown. Counts are observed in the same scope. CPU is normalized by invocations with CPU, including recorded zeros. A 304 and an edge cache hit are distinct. Bytes reflect the supplied response metric.</p>' +
    table(['Route', 'Coverage', 'Requests', 'CPU samples', 'CPU (ms)', 'CPU ms / 1,000 CPU samples', '304', '429', '5xx', 'Edge cache hits', 'Response bytes'],
      rows.map((row) => [row.route, row.coverage, format(row.requests), format(row.cpuSamples), format(row.cpuMs),
        format(row.cpuSamples ? row.cpuMs / row.cpuSamples * 1000 : null), format(row.unchanged),
        format(row.throttled), format(row.serverErrors), format(row.edgeCacheHits), format(row.responseBytes)]));
}
function render(model) {
  const { start, end, accountCpuMs, observedServiceCpu, completeServiceCpu, services, routes: routeRows, callers, totals, eventsWithoutCpu, routesAvailable, callerEventsAvailable, gateway } = model;
  const gap = accountCpuMs !== null ? accountCpuMs - completeServiceCpu : null;
  const hasComparableService = services.some((row) => row.coverage === 'complete');
  const nonReconciling = gap !== null && gap < 0;
  const gapNote = accountCpuMs === null
    ? 'No same-window account meter supplied. The billing gap cannot be measured.'
    : nonReconciling
      ? 'Complete service totals exceed the account meter. Check time window, environment, scope and rounding before drawing conclusions.'
      : 'Account meter minus comparable complete service CPU. Sampled and unknown-coverage services are not subtracted.';
  const gapValue = accountCpuMs === null || nonReconciling ? 'Not available' : format(gap) + ' ms';
  const gatewayNote = !gateway
    ? 'No gateway service total was supplied; the route data cannot be compared with the full gateway day.'
    : gateway.coverage !== 'complete'
      ? 'Gateway service coverage is ' + gateway.coverage + '; do not interpret route observations as a share of its daily total.'
      : totals.cpuMs > gateway.cpuMs
        ? 'Route observations exceed the complete gateway total; reconcile scope and units before comparing.'
        : 'These two routes represent ' + coverage(totals.cpuMs, gateway.cpuMs) + ' of the comparable complete gateway CPU in the supplied observations; unobserved route CPU may remain.';
  const date = start.slice(0, 10);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
    '<title>CPU attribution | ' + escape(date) + '</title><style>' +
    ':root{color-scheme:dark;background:#15181c;color:#eff2f5;font:16px/1.55 system-ui,sans-serif}body{margin:0}main{max-width:76rem;margin:auto;padding:2rem 1.25rem 4rem}h1,h2,h3,p{margin:0}h1{font-size:clamp(1.9rem,4vw,3.2rem)}h2{font-size:1.35rem;margin:2rem 0 .5rem}h3{font-size:1rem}p+ p{margin-top:.55rem}.muted,.card p{color:#bec7d0}.eyebrow{color:#9ed9cb;font-weight:650}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:.75rem}.card,details{border:1px solid #3c454f;background:#21262c;border-radius:.7rem;padding:.85rem 1rem}.card strong{font-size:1.3rem;color:#a7e1d4;overflow-wrap:anywhere}.table-wrap{overflow:auto;margin:.65rem 0}table{border-collapse:collapse;width:100%;white-space:nowrap;font-variant-numeric:tabular-nums}th,td{padding:.45rem .65rem;border-bottom:1px solid #3c454f;text-align:left}td{text-align:right}thead{background:#272e36}details+details{margin-top:.5rem}summary{cursor:pointer;font-weight:650}summary:focus-visible{outline:2px solid #a7e1d4;outline-offset:.2rem}.metric{display:flex;align-items:center;justify-content:space-between;gap:.5rem}.metric meter{width:4rem;height:.8rem}</style></head><body><main>' +
    '<p class="eyebrow">TarkovTracker · operator report</p><h1>CPU attribution</h1><p class="muted">' +
    escape(start) + ' to ' + escape(end) + ' (end exclusive)</p>' +
    '<h2>Account and reconciliation</h2><div class="cards">' +
    card('Account CPU meter', accountCpuMs === null ? 'Not available' : format(accountCpuMs) + ' ms', 'Cloudflare account usage for this same UTC window; not invoice dollars.') +
    card('Complete service CPU', hasComparableService ? format(completeServiceCpu) + ' ms' : 'None supplied', 'Only comparable per-service totals marked complete.') +
    card('Not attributed to complete services', gapValue, gapNote) +
    '</div><h2>Services · observed runtime CPU</h2><p class="muted">Total supplied: ' + format(observedServiceCpu) +
    ' ms. Do not add this table to the account meter. Sampled or unknown coverage is reported as observed, not extrapolated.</p>' +
    table(['Service', 'Kind', 'Observed CPU (ms)', 'Coverage'], services.map((row) => [row.name, row.kind, meter(row.cpuMs, services[0].cpuMs, 'Observed CPU compared with the highest service'), row.coverage])) +
    aggregateRouteTable(model.routeAggregates) +
    '<h2>Gateway · progress invocation and caller detail</h2>' +
    (routesAvailable
      ? '<p class="muted">' + escape(gatewayNote) + '</p><div class="cards">' +
    card('Observed route CPU', format(totals.cpuMs) + ' ms', format(totals.requests) + ' invocation records across both routes.') +
    (callerEventsAvailable ? card('Joined caller CPU', format(totals.joinedCpuMs) + ' ms', coverage(totals.joined, totals.requests) + ' of observed invocations joined; ' + coverage(totals.joinedCpuMs, totals.cpuMs) + ' of observed CPU.') +
    card('No caller join', format(totals.cpuMs - totals.joinedCpuMs) + ' ms', 'Includes unsampled, not authenticated, or unmatched requests. Not evidence of abuse.') : '') +
    '</div>' + (callerEventsAvailable ? excludedCallerEvents(eventsWithoutCpu) : '') +
    table(['Route', 'Observed CPU (ms)', 'Requests', 'CPU ms / 1,000 requests', ...(callerEventsAvailable ? ['Joined CPU (ms)', 'Joined requests', 'CPU without caller (ms)'] : [])],
      routeRows.map((row) => [row.name, meter(row.cpuMs, routeRows[0].cpuMs, 'Observed CPU compared with the highest route'), format(row.requests),
        format(row.requests ? row.cpuMs / row.requests * 1000 : null),
        ...(callerEventsAvailable ? [format(row.joinedCpuMs), format(row.joined), format(row.cpuMs - row.joinedCpuMs)] : [])])) +
    (callerEventsAvailable ?
    '<h2>Callers · sampled, joined only</h2><p class="muted">Ranked by observed CPU, not total daily CPU. A key label is not a person. A 304 is an unchanged response, not proof of waste or abuse. CPU includes work for the full invocation, not just the handler.</p>' +
    '<details open><summary>Top 20 across both routes</summary>' + callerTable(callers.slice(0, 20)) + '</details>' +
    (callers.length > 20 ? '<details><summary>All ' + format(callers.length) + ' joined key labels</summary>' + callerTable(callers) + '</details>' : '') +
    routeRows.map((row) => '<details><summary>Top 20 for ' + escape(row.name) + '</summary>' + callerTable(rank(row.callers.values()).slice(0, 20)) + '</details>').join('')
      : '<h2>Callers</h2><p class="muted">Caller attribution unavailable. No caller-event data was supplied; this does not mean zero caller events.</p>')
      : '<p class="muted">Route CPU and caller attribution unavailable. No invocation data was supplied; this does not mean zero traffic.</p>' +
        (callerEventsAvailable ? excludedCallerEvents(eventsWithoutCpu) : '')) +
    '<p class="muted">Internal only. Generated locally with no external calls. Apply the same access and retention controls to the report as its source data.</p></main></body></html>\n';
}
try {
  const [path, ...extra] = process.argv.slice(2);
  if (!path || extra.length > 0) throw new Error('Usage: node scripts/cpu-attribution-report.mjs INPUT.json > cpu-report.html');
  const data = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error('Input must be valid JSON');
  }
  process.stdout.write(render(summarize(parsed)));
} catch (error) {
  process.stderr.write('CPU attribution report: ' + (error.code ? 'Unable to read input file' : error.message) + '\n');
  process.exitCode = 1;
}
