import test from 'node:test';
import assert from 'node:assert/strict';
import { gaussianSolve, solveDC, solveGrid, thermal } from '../src/powerflow.js';
import { cascade, sweep, withOutage } from '../src/contingency.js';
import { BATTERY, batteryEnvelope, defaultOptions, evaluate, operatingGrid, scenarios, simulateDay } from '../src/dispatch.js';

function near(actual, expected, delta = 1e-10) {
  assert.ok(Math.abs(actual - expected) < delta, `${actual} differs from ${expected} by at least ${delta}`);
}
const line = (id, from, to, b = 100, limitMW = 100) => ({ id, from, to, b, limitMW });
const bus = (id, loadMW = 0, tier = 3) => ({ id, loadMW, tier });
const gen = (id, bus, availableMW, gridForming = true) => ({ id, bus, availableMW, gridForming });
const total = (items, f) => items.reduce((sum, item) => sum + f(item), 0);

test('partial pivoting swaps a zero diagonal and does not mutate caller data', () => {
  const a = [[0, 2], [3, 1]], v = [4, 8];
  assert.deepEqual(gaussianSolve(a, v), [2, 2]);
  assert.deepEqual(a, [[0, 2], [3, 1]]);
  assert.deepEqual(v, [4, 8]);
});

test('Gaussian solver rejects a rank-deficient system and non-finite input', () => {
  assert.equal(gaussianSolve([[1, 2], [3, 6]], [3, 9]), null);
  assert.equal(gaussianSolve([[Infinity]], [1]), null);
  assert.equal(gaussianSolve([[1, 2]], [1]), null);
});

test('2-bus analytical slack, signed flow and full nodal Laplacian', () => {
  const result = solveDC({ ids: ['a', 'b'], lines: [line('ab', 'a', 'b', 40)], injection: { a: 10, b: -10 } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.B, [[40, -40], [-40, 40]]);
  assert.deepEqual(result.theta, { a: 0, b: -0.25 });
  assert.equal(result.flows[0].flowMW, 10);
});

test('3-bus radial DC flow is independent of branch strength except for angles', () => {
  const result = solveDC({ ids: ['a', 'b', 'c'], lines: [line('ab', 'a', 'b', 60), line('bc', 'b', 'c', 20)],
    injection: { a: 30, b: -20, c: -10 } });
  assert.equal(result.ok, true);
  assert.deepEqual(result.theta, { a: 0, b: -0.5, c: -1 });
  assert.deepEqual(result.flows.map(x => x.flowMW), [30, 10]);
});

test('equal triangle splits 30 MW into 20 MW direct and 10 MW through two edges', () => {
  const lines = [line('ab', 'a', 'b'), line('bc', 'b', 'c'), line('ac', 'a', 'c')];
  const result = solveDC({ ids: ['a', 'b', 'c'], slack: 'b', lines, injection: { a: 30, b: 0, c: -30 } });
  assert.equal(result.ok, true);
  near(result.theta.a, 0.1);
  assert.equal(result.theta.b, 0);
  near(result.theta.c, -0.1);
  [10, 10, 20].forEach((f, i) => near(result.flows[i].flowMW, f));
  for (const [i, expected] of [30, 0, -30].entries()) {
    near(result.B[i].reduce((p, b, j) => p + b * result.theta[['a', 'b', 'c'][j]], 0), expected);
  }
});

test('parallel branches carry power in proportion to susceptance', () => {
  const result = solveDC({ ids: ['a', 'b'], lines: [line('one', 'a', 'b', 25), line('two', 'a', 'b', 75)],
    injection: { a: -20, b: 20 } });
  assert.deepEqual(result.flows.map(f => f.flowMW), [-5, -15]);
});

test('raw solve fails closed for disconnected, imbalanced, and ill-conditioned networks', () => {
  const ids = ['a', 'b', 'c'], injection = { a: 1, b: -1, c: 0 };
  assert.equal(solveDC({ ids, lines: [line('ab', 'a', 'b')], injection }).ok, false);
  const lines = [line('ab', 'a', 'b'), line('bc', 'b', 'c')];
  assert.equal(solveDC({ ids, lines, injection: { ...injection, c: 0.01 } }).ok, false);
  assert.equal(solveDC({ ids, lines: [lines[0], { ...lines[1], b: 1e-20 }], injection }).ok, false);
  assert.equal(solveDC({ ids, lines: [lines[0], { ...lines[1], limitMW: 0 }], injection }).ok, false);
});

test('bus IDs must be nonempty strings and prototype-looking IDs are ordinary buses', () => {
  const ids = ['__proto__', 'constructor'], injection = Object.fromEntries(ids.map((id, n) => [id, n ? -5 : 5]));
  const result = solveDC({ ids, injection, lines: [line('ab', ...ids, 10)] });
  assert.equal(result.ok, true);
  assert.equal(result.theta.__proto__, 0);
  assert.equal(result.theta.constructor, -0.5);
  assert.equal(solveDC({ ids: [1], injection: { 1: 0 }, lines: [] }).ok, false);
});

for (const [flow, overloaded] of [[99.99, false], [100, false], [100.01, true], [-99.99, false], [-100, false], [-100.01, true],
  [100 + Number.EPSILON * 100, true], [100 - Number.EPSILON * 100, false]]) {
  test(`strict unrounded thermal classification for ${flow} MW`, () => {
    assert.equal(thermal(flow, 100).overloaded, overloaded);
    const result = solveDC({ ids: ['a', 'b'], lines: [line('ab', 'a', 'b', 1, 100)], injection: { a: flow, b: -flow } });
    assert.equal(result.flows[0].overloaded, overloaded);
  });
}

test('priority allocation is proportional inside the partially served critical tier', () => {
  const buses = [bus('a', 0), bus('b', 4, 1), bus('c', 8, 1), bus('d', 1, 2), bus('e', 5)];
  const point = solveGrid({
    buses, generators: [gen('G', 'a', 9)], lines: buses.slice(1).map(x => line(x.id, 'a', x.id)),
  });
  assert.equal(point.ok, true);
  assert.deepEqual(point.loads.map(l => l.servedMW), [0, 3, 6, 0, 0]);
  assert.equal(point.criticalShedMW, 3);
  assert.equal(point.shedMW, 9);
});

test('tier 2 finishes before any tier 3 supply', () => {
  const point = solveGrid({ buses: [bus('a', 5), bus('b', 3, 1), bus('c', 7, 2)],
    lines: [line('ab', 'a', 'b'), line('ac', 'a', 'c')], generators: [gen('G', 'a', 8)] });
  assert.deepEqual(point.loads.map(l => l.servedMW), [0, 3, 5]);
});

test('split islands get separate references and a dark island is not energized by grid-following generation', () => {
  const grid = { buses: [bus('a', 3, 1), bus('b', 10, 1)], lines: [], generators: [gen('G', 'a', 9), gen('R', 'b', 20, false)] };
  const point = solveGrid(grid);
  assert.deepEqual(point.islands, [{ buses: ['a'], energized: true, slack: 'a' }, { buses: ['b'], energized: false, slack: null }]);
  assert.deepEqual(point.loads.map(l => l.theta), [0, null]);
  assert.equal(point.criticalShedMW, 10);
  const withBattery = solveGrid(grid, { bus: 'b', chargeLimitMW: 0, dischargeLimitMW: 2 });
  assert.equal(withBattery.islands[1].energized, true);
  assert.equal(withBattery.loads[1].servedMW, 10);
});

test('a two-branch cascade trips only the worst first and redispatches after each trip', () => {
  const grid = { buses: [bus('a'), bus('b', 20, 1)],
    lines: [line('small', 'a', 'b', 1, 5), line('large', 'a', 'b', 1, 8)],
    generators: [gen('G', 'a', 30)] };
  const result = cascade(grid);
  assert.deepEqual(result.stages.map(x => [x.id, x.loading]), [['small', 2], ['large', 2.5]]);
  assert.equal(result.final.islands.length, 2);
  assert.equal(result.final.criticalShedMW, 20);
  assert.equal(grid.lines.every(l => l.online !== false), true);
});

test('N-1 ranks dark critical feeder above a high-loading feeder, retains thermal worst, and skips open equipment', () => {
  const grid = { buses: [bus('a'), bus('b', 10, 1), bus('c', 8)],
    lines: [line('hospital', 'a', 'b'), line('parallel', 'a', 'c', 1, 6), line('other', 'a', 'c', 1, 6),
      { ...line('inactive', 'b', 'c'), online: false }], generators: [gen('G', 'a', 30), gen('Backup', 'a', 30)] };
  const result = sweep(grid);
  assert.equal(result.cases.length, 5);
  assert.equal(result.worst.id, 'hospital');
  assert.equal(result.worst.final.criticalShedMW, 10);
  assert.equal(result.thermalWorst.peak.loading, 8 / 6);
  assert.equal(result.cases.some(c => c.id === 'inactive'), false);
  assert.equal(withOutage(grid, 'generators', 'G').generators[1], grid.generators[1]);
  assert.equal(grid.generators[0].online, undefined);
});

test('weather windows begin and end at the stated hours', () => {
  let s = scenarios[0], o = defaultOptions(s);
  assert.deepEqual([3, 4, 11, 12].map(h => operatingGrid(s, o, h).lines[0].online), [true, false, false, true]);
  s = scenarios[1]; o = defaultOptions(s);
  [22, 22 * 0.58, 22 * 0.58, 22].forEach((rating, i) => {
    assert.equal(operatingGrid(s, o, [12, 13, 21, 22][i]).lines.find(l => l.id === 'L5').limitMW, rating);
  });
});

test('manual restoration overrides icing but cannot close an actively islanded hospital tie', () => {
  const s = scenarios[0], o = { ...defaultOptions(s), islandHospital: true, lineOverrides: { L1: true, L6: true } };
  const grid = operatingGrid(s, o, 6);
  assert.equal(grid.lines.find(l => l.id === 'L1').online, true);
  assert.equal(grid.lines.find(l => l.id === 'L6').online, false);
  assert.equal(operatingGrid(s, o, 8).lines.find(l => l.id === 'L6').online, true);
});

test('battery round trip loses energy and reserve forbids further discharge', () => {
  const options = { batteryMWh: 20, batteryMW: 100 };
  const empty = 2;
  const charging = batteryEnvelope(options, empty).chargeLimitMW;
  const discharging = batteryEnvelope(options, 20).dischargeLimitMW;
  near(discharging / charging, 0.8464);
  assert.equal(batteryEnvelope(options, empty).dischargeLimitMW, 0);
  assert.equal(batteryEnvelope(options, 20).chargeLimitMW, 0);
});

test('standalone hospital: raising storage cannot increase unserved energy with no network constraints', () => {
  const s = { ...scenarios[2], buses: [bus('hospital', 10, 1)], lines: [], generators: [] };
  const base = { ...defaultOptions(s), batteryMW: 20 };
  const cases = [0, 15, 35, 1000].map(batteryMWh => simulateDay(s, { ...base, batteryMWh }));
  cases.forEach(c => assert.equal(c.ok, true));
  assert.equal(cases.at(-1).unservedMWh, 0);
  assert.equal(cases.at(-1).criticalUptime, 1);
  cases.slice(1).forEach((c, i) => assert.ok(c.unservedMWh < cases[i].unservedMWh));
});

test('hardened preset actually charges and carries fully served hospital through both isolated hours', () => {
  const s = scenarios[2], o = defaultOptions(s);
  const day = simulateDay(s, o);
  assert.ok(day.rows.slice(0, 18).some(r => r.chargeMW > 0));
  for (const hour of [18, 19]) {
    const r = evaluate(s, o, hour);
    assert.deepEqual(r.point.islands.find(i => i.buses.includes('hospital')), { buses: ['hospital'], energized: true, slack: 'hospital' });
    const hospital = r.point.loads.find(b => b.id === 'hospital');
    assert.equal(hospital.shedMW, 0);
    near(day.rows[hour].dischargeMW, hospital.demandMW);
  }
});

test('comparison keeps experimental context fixed, only resets investments', () => {
  const s = scenarios[1], o = { ...defaultOptions(s), loadEdits: { homes: 17 }, generatorOverrides: { G4: false } };
  const same = evaluate(s, o, 18);
  assert.deepEqual(same.baseline.rows, same.plan.rows);
  assert.equal(same.comparison.avoidedMWh, 0);
  const invested = evaluate(s, { ...o, weatherize: true, batteryMWh: 48, batteryMW: 14 }, 18);
  assert.deepEqual(invested.baseline.rows, same.plan.rows);
  assert.notDeepEqual(invested.baseline.rows, invested.plan.rows);
  near(invested.comparison.avoidedMWh, same.plan.unservedMWh - invested.plan.unservedMWh);
});

test('invalid time, storage and load edits fail without producing an audit result', () => {
  const s = scenarios[0], o = defaultOptions(s);
  for (const hour of [-1, 24, NaN, 1.5, '06']) assert.equal(evaluate(s, o, hour).ok, false);
  for (const patch of [{ batteryMWh: -1 }, { batteryMW: Infinity }, { loadEdits: { homes: NaN } }]) {
    assert.equal(evaluate(s, { ...o, ...patch }, 6).ok, false);
  }
});

test('null, missing and non-object inputs fail closed instead of throwing', () => {
  const s = scenarios[0], o = defaultOptions(s);
  for (const options of [null, undefined, 'x', 5]) assert.equal(simulateDay(s, options).ok, false);
  assert.equal(evaluate(s, null, 6).ok, false);
  for (const scenario of [null, undefined, 'x', {}, { buses: 'x' },
    { buses: [null], lines: [], generators: [] }]) {
    assert.equal(simulateDay(scenario, o).ok, false);
    assert.equal(evaluate(scenario, o, 6).ok, false);
  }
  for (const grid of [null, undefined, 'x', {}, { buses: null },
    { buses: [null], lines: [], generators: [] }]) {
    assert.equal(solveGrid(grid).ok, false);
  }
  for (const input of [null, undefined, {}, { ids: null }, { ids: [], lines: [], injection: {} },
    { ids: ['a'], lines: null, injection: { a: 0 } }, { ids: ['a'], lines: [], injection: null }]) {
    assert.equal(solveDC(input).ok, false);
  }
});

for (const scenario of scenarios) {
  const plan = { ...defaultOptions(scenario), batteryMWh: 62, batteryMW: 17, weatherize: true, islandHospital: true };
  const day = simulateDay(scenario, plan);
  for (let hour = 0; hour < 24; hour++) {
    const label = `${scenario.id} ${String(hour).padStart(2, '0')}:00`;
    test(`${label} lossless nodal balance independent of reported residual`, () => {
      const g = operatingGrid(scenario, plan, hour);
      const storage = batteryEnvelope(plan, day.rows[hour].socStartMWh);
      const point = solveGrid(g, storage);
      assert.equal(point.ok, true);
      for (const b of point.loads) {
        const supplies = total(g.generators.filter(x => x.bus === b.id), x => point.generation.find(y => y.id === x.id).outputMW);
        const charge = b.id === 'hospital' ? point.chargeMW : 0;
        const discharge = b.id === 'hospital' ? point.dischargeMW : 0;
        const out = total(g.lines, l => (Number(l.from === b.id) - Number(l.to === b.id)) * point.flows.find(f => f.id === l.id).flowMW);
        near(out, supplies + discharge - b.servedMW - charge);
        near(b.demandMW, b.servedMW + b.shedMW);
        if (b.theta === null) assert.equal(b.servedMW, 0);
      }
      near(point.generationMW + point.dischargeMW, point.demandMW - point.shedMW + point.chargeMW);
    });

    test(`${label} storage conserves MWh after cascade and respects power and reserve`, () => {
      const r = day.rows[hour];
      assert.ok(r.socEndMWh >= plan.batteryMWh * BATTERY.reserve && r.socEndMWh <= plan.batteryMWh);
      assert.ok(r.dischargeMW >= 0 && r.chargeMW >= 0 && r.dischargeMW <= plan.batteryMW && r.chargeMW <= plan.batteryMW);
      assert.ok(!(r.dischargeMW > 0 && r.chargeMW > 0));
      near(r.socStartMWh, hour ? day.rows[hour - 1].socEndMWh : plan.batteryMWh * BATTERY.initial);
      near(r.socStartMWh + 0.92 * r.chargeMW - r.dischargeMW / 0.92, r.socEndMWh);
    });

    test(`${label} every in-service outage is evaluated alone before any cascade`, () => {
      const g = operatingGrid(scenario, plan, hour);
      const storage = batteryEnvelope(plan, day.rows[hour].socStartMWh);
      const n1 = sweep(g, storage);
      const online = [...g.lines, ...g.generators].filter(x => x.online);
      assert.deepEqual(n1.cases.map(c => c.id).sort(), online.map(x => x.id).sort());
      assert.equal(n1.complete, true);
      for (const c of n1.cases) {
        assert.deepEqual(c.first, solveGrid(withOutage(g, c.kind, c.id), storage));
        const explicitlyTripped = c.kind === 'lines' ? c.first.flows : c.first.generation;
        assert.deepEqual(explicitlyTripped.filter(x => !x.online).map(x => x.id).sort(),
          [...g[c.kind].filter(x => !x.online).map(x => x.id), c.id].sort());
        assert.ok(c.final.flows.every(x => !x.overloaded));
        assert.equal(new Set(c.stages.map(x => x.id)).size, c.stages.length);
      }
    });
  }
}

test('grid-forming battery inverter supports a renewable island without usable discharge energy', () => {
  const grid = {
    buses: [bus('hospital', 5, 1), bus('solarfield', 0, 3)],
    lines: [line('feed', 'solarfield', 'hospital')],
    generators: [{ id: 'PV', bus: 'solarfield', availableMW: 8, renewable: true, gridForming: false }],
  };
  const storage = { bus: 'hospital', chargeLimitMW: 10, dischargeLimitMW: 0, formingLimitMW: 10 };
  const point = solveGrid(grid, storage);
  assert.equal(point.ok, true);
  assert.equal(point.islands[0].energized, true);
  assert.equal(point.loads.find(l => l.id === 'hospital').servedMW, 5);
  assert.equal(point.generation.find(g => g.id === 'PV').outputMW, 8);
  assert.equal(point.chargeMW, 3);
});

test('batteryEnvelope advertises inverter forming capability separately from energy headroom', () => {
  const envelope = batteryEnvelope({ batteryMWh: 20, batteryMW: 7 }, 2, 4);
  assert.equal(envelope.formingLimitMW, 7);
  assert.equal(envelope.dischargeLimitMW, 0);
  assert.ok(envelope.chargeLimitMW > 0);
});
