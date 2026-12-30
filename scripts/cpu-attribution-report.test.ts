import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { describe, expect, it } from 'vitest';
const cli = fileURLToPath(new URL('./cpu-attribution-report.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/cpu-attribution.example.json', import.meta.url));
function input() {
  return JSON.parse(readFileSync(fixture, 'utf8'));
}
const aggregate = {
  route: '/progress', coverage: 'sampled', requests: 100, cpuSamples: 50, cpuMs: 20,
  unchanged: 10, throttled: 2, serverErrors: 1, edgeCacheHits: null, responseBytes: null,
};
function run(change: (data: ReturnType<typeof input>) => void = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'cpu-report-test-'));
  try {
    const path = join(directory, 'input.json');
    const data = input();
    change(data);
    writeFileSync(path, JSON.stringify(data));
    return spawnSync(process.execPath, [cli, path], { encoding: 'utf8' });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
describe('CPU attribution report CLI', () => {
  it('shows aggregate-only coverage and uses the count of invocations with CPU', () => {
    const result = run((data) => {
      data.invocations = null;
      data.callerEvents = null;
      data.routeAggregates = [aggregate, {
        ...aggregate, route: '/team/progress', coverage: 'complete', requests: 0, cpuSamples: 0,
        cpuMs: 0, unchanged: 0, throttled: 0, serverErrors: 0,
      }];
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('CPU ms / 1,000 CPU samples');
    expect(result.stdout).toContain('/progress</th><td>sampled</td><td>100</td><td>50</td><td>20</td><td>400</td><td>10</td>');
    expect(result.stdout).toContain('/team/progress</th><td>complete</td><td>0</td><td>0</td><td>0</td><td>Not available</td>');
    expect(result.stdout).not.toMatch(/NaN|Infinity|key_000/);
  });
  it('rejects incompatible aggregates and unexpected identifiers', () => {
    const cases = [
      [{ ...aggregate, cpuSamples: 101 }, 'cpuSamples exceeds requests'],
      [{ ...aggregate, cpuMs: null }, 'inconsistent CPU totals and sample size'],
      [{ ...aggregate, unchanged: 100 }, 'overlapping status counts'],
      [{ ...aggregate, rawIp: 'never-print-this-value' }, 'unexpected fields'],
    ] as const;
    for (const [row, error] of cases) {
      const result = run((data) => { data.routeAggregates = [row]; });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(error);
      expect(result.stderr).not.toContain('never-print-this-value');
      expect(result.stdout).toBe('');
    }
  });
  it('reconciles complete services only and joins measured invocation CPU once', () => {
    const result = run((data) => { delete data.routeAggregates; });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('1,400 ms');
    expect(result.stdout).toContain('Complete service CPU</h3><strong>1,000 ms');
    expect(result.stdout).toContain('Not attributed to complete services</h3><strong>400 ms');
    expect(result.stdout).toContain('sampled');
    expect(result.stdout).toContain('Observed route CPU</h3><strong>475 ms');
    expect(result.stdout).toContain('Joined caller CPU</h3><strong>425 ms');
    expect(result.stdout).toContain('75% of observed invocations joined; 89.5% of observed CPU.');
    expect(result.stdout).toContain('No caller join</h3><strong>50 ms');
    expect(result.stdout).toContain('Caller events excluded for lack of a matching invocation CPU record: 1.');
    expect(result.stdout).toContain('<meter min="0" max="1000" value="120"');
    expect(result.stdout).toContain('CPU/request (ms)');
    expect(result.stdout).toContain('key_00000000000000000000000000000001</th><td>400</td><td>2</td><td>1</td><td>0</td><td>0</td><td>200</td>');
    expect(result.stdout).not.toMatch(/demo[1-5]|key_00000000000000000000000000000003|<script/i);
  });
  it('distinguishes an absent account meter and inconsistent totals from zero', () => {
    const missing = run((data) => { data.accountCpuMs = null; });
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('No same-window account meter supplied');
    const inconsistent = run((data) => { data.accountCpuMs = 900; });
    expect(inconsistent.status).toBe(0);
    expect(inconsistent.stdout).toContain('Complete service totals exceed the account meter');
    expect(inconsistent.stdout).not.toContain('-100 ms');
  });
  it('does not render unavailable route telemetry as zero traffic', () => {
    const missing = run((data) => { data.invocations = null; });
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('1,400 ms');
    expect(missing.stdout).toContain('Route CPU and caller attribution unavailable');
    expect(missing.stdout).toContain('Caller events excluded for lack of a matching invocation CPU record: 4.');
    expect(missing.stdout).not.toContain('Observed route CPU');
    expect(missing.stdout).not.toContain('These two routes represent');
    expect(missing.stdout).not.toContain('key_00000000000000000000000000000001');
    const empty = run((data) => { data.invocations = []; data.callerEvents = []; });
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain('Observed route CPU</h3><strong>0 ms');
    expect(empty.stdout).not.toContain('Route CPU and caller attribution unavailable');
  });
  it('keeps route totals when caller telemetry is unavailable, without inventing zero caller CPU', () => {
    const missing = run((data) => { data.callerEvents = null; });
    expect(missing.status).toBe(0);
    expect(missing.stdout).toContain('Observed route CPU</h3><strong>475 ms');
    expect(missing.stdout).toContain('4 invocation records across both routes.');
    expect(missing.stdout).toContain('Caller attribution unavailable.');
    expect(missing.stdout).not.toMatch(/Joined caller CPU|No caller join|Caller events excluded|CPU without caller/);
    const empty = run((data) => { data.callerEvents = []; });
    expect(empty.status).toBe(0);
    expect(empty.stdout).toContain('Joined caller CPU</h3><strong>0 ms');
    expect(empty.stdout).toContain('No caller join</h3><strong>475 ms');
    expect(empty.stdout).not.toContain('Caller attribution unavailable.');
    const neither = run((data) => { data.invocations = null; data.callerEvents = null; });
    expect(neither.status).toBe(0);
    expect(neither.stdout).toContain('Route CPU and caller attribution unavailable');
    expect(neither.stdout).not.toContain('Caller events excluded');
  });
  it('rejects duplicate, mismatched and overshared log rows without echoing values', () => {
    const cases: Array<[(data: ReturnType<typeof input>) => void, string]> = [
      [(data) => { data.invocations.push(data.invocations[0]); }, 'duplicates an invocation'],
      [(data) => { data.callerEvents.push(data.callerEvents[0]); }, 'duplicates a caller event'],
      [(data) => { data.callerEvents[0].route = '/team/progress'; }, 'conflicting routes'],
      [(data) => { data.callerEvents[0].headers = { authorization: 'dont-leak-me' }; }, 'unexpected fields'],
      [(data) => { data.callerEvents[0].caller = 'dont-leak-me'; }, 'pseudonymous key label'],
      [(data) => { data.window.end = '2026-12-20T01:00:00Z'; }, 'UTC calendar day'],
      [(data) => { data.invocations[0].cpuMs = -1; }, 'non-negative safe integer'],
    ];
    for (const [change, expected] of cases) {
      const result = run(change);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(expected);
      expect(result.stderr).not.toContain('dont-leak-me');
      expect(result.stdout).toBe('');
    }
  });
});
