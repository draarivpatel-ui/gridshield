import test from 'node:test';
import assert from 'node:assert/strict';
import { cascade, sweep2, withOutage } from '../src/contingency.js';
import { batteryEnvelope, defaultOptions, operatingGrid, scenarios } from '../src/dispatch.js';
import { solveGrid } from '../src/powerflow.js';

const scenario = scenarios.find(s => s.id === 'freeze');
const options = defaultOptions(scenario);
const grid = operatingGrid(scenario, options, scenario.focusHour);
const storage = batteryEnvelope(options, 0);
const result = sweep2(grid, storage);
const online = [...grid.lines, ...grid.generators].filter(a => a.online !== false);

test('sweep2 evaluates every unordered pair of online assets once', () => {
  const expected = online.length * (online.length - 1) / 2;
  assert.equal(result.cases.length, expected);
  const seen = new Set(result.cases.map(c => [...c.ids].sort().join('+')));
  assert.equal(seen.size, expected, 'no duplicate pairs');
});

test('every pair lists two distinct online constituents', () => {
  const ids = new Set(online.map(a => a.id));
  for (const c of result.cases) {
    assert.equal(c.ids.length, 2);
    assert.notEqual(c.ids[0], c.ids[1]);
    for (const id of c.ids) assert.ok(ids.has(id), `${id} was online`);
  }
});

test('offline assets are excluded from pairs', () => {
  const target = grid.lines.find(l => l.online !== false);
  const g = withOutage(grid, 'lines', target.id);
  const r = sweep2(g, storage);
  assert.equal(r.cases.some(c => c.ids.includes(target.id)), false);
  const n = online.length - 1;
  assert.equal(r.cases.length, n * (n - 1) / 2);
});

test('sweep2 case results match a direct double-outage cascade', () => {
  const c = result.cases[0];
  const stressed = withOutage(withOutage(grid, c.kinds[0], c.ids[0]), c.kinds[1], c.ids[1]);
  const first = solveGrid(stressed, storage);
  const direct = cascade(stressed, storage, first);
  assert.equal(c.final.ok, direct.final.ok);
  assert.equal(c.final.shedMW, direct.final.shedMW);
  assert.equal(c.final.criticalShedMW, direct.final.criticalShedMW);
  assert.equal(c.stages.length, direct.stages.length);
});

test('cases are sorted worst consequence first', () => {
  for (let i = 1; i < result.cases.length; i++) {
    const a = result.cases[i - 1], b = result.cases[i];
    const score = c => [c.final.ok ? c.final.criticalShedMW : Infinity,
      c.final.ok ? c.final.shedMW : Infinity];
    const [ac, as] = score(a), [bc, bs] = score(b);
    assert.ok(ac > bc || (ac === bc && as >= bs - 1e-9),
      `case ${i} outranks a worse case before it`);
  }
});

test('worst and thermalWorst are consistent members', () => {
  assert.equal(result.worst, result.cases[0]);
  if (result.thermalWorst) {
    assert.ok(result.cases.includes(result.thermalWorst));
    for (const c of result.cases) {
      if (!c.peak) continue;
      assert.ok(c.peak.loading <= result.thermalWorst.peak.loading + 1e-9);
    }
  }
  assert.equal(typeof result.complete, 'boolean');
});

test('sweep2 result shape carries ids, kinds, names, first and peak', () => {
  for (const c of result.cases.slice(0, 10)) {
    assert.equal(c.kinds.length, 2);
    assert.equal(c.names.length, 2);
    assert.ok('first' in c);
    assert.ok('final' in c);
    assert.ok(Array.isArray(c.stages));
  }
});

test('a grid with fewer than two online assets returns empty cases', () => {
  const tiny = { buses: grid.buses, lines: [], generators: [grid.generators[0]] };
  const r = sweep2(tiny, null);
  assert.equal(r.cases.length, 0);
  assert.equal(r.worst, null);
});

test('sweep2 handles a null storage envelope', () => {
  const r = sweep2(grid, null);
  assert.equal(r.cases.length, result.cases.length);
});
