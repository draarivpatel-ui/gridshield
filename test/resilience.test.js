import test from 'node:test';
import assert from 'node:assert/strict';
import { BALANCE_LIMIT, solveGrid } from '../src/powerflow.js';
import { sweep, sweep2, withOutage } from '../src/contingency.js';
import { BATTERY, batteryEnvelope, defaultOptions, operatingGrid } from '../src/dispatch.js';
import { CAPEX_NOTE, CUSTOMERS_PER_MW, HAZARDS, HAZARD_BY_ID, INTERVENTIONS, INTERVENTION_BY_ID,
  compareInvestments, hazardScenarioOf, reserveExhaustionHour } from '../src/resilience.js';

const EPS = BALANCE_LIMIT;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} differs from ${b}`);
const comparisons = new Map(HAZARDS.map(h => [h.id, compareInvestments(h)]));

test('hazard and intervention registries are complete and unique', () => {
  assert.equal(HAZARDS.length, 4);
  assert.equal(new Set(HAZARDS.map(h => h.id)).size, 4);
  for (const h of HAZARDS) {
    assert.equal(typeof h.name, 'string');
    assert.equal(typeof h.description, 'string');
    assert.equal(typeof h.windowText, 'string');
    assert.equal(HAZARD_BY_ID.get(h.id), h);
  }
  assert.equal(INTERVENTIONS.length, 6);
  assert.equal(new Set(INTERVENTIONS.map(i => i.id)).size, 6);
  assert.equal(INTERVENTIONS[0].id, 'baseline');
  assert.equal(INTERVENTIONS[0].capexMillions, 0);
  for (const i of INTERVENTIONS) {
    assert.equal(INTERVENTION_BY_ID.get(i.id), i);
    assert.ok(i.capexMillions >= 0);
    assert.equal(typeof i.description, 'string');
  }
  assert.ok(CAPEX_NOTE.includes('planning-model'));
});

test('package capex is the disclosed sum of its four component measures', () => {
  const sum = ['microgrid', 'underground', 'recloser', 'dr']
    .reduce((a, id) => a + INTERVENTION_BY_ID.get(id).capexMillions, 0);
  near(INTERVENTION_BY_ID.get('package').capexMillions, sum);
});

test('hazardScenarioOf resolves builtin and custom scenarios', () => {
  assert.equal(hazardScenarioOf(HAZARD_BY_ID.get('freeze')).id, 'freeze');
  assert.equal(hazardScenarioOf(HAZARD_BY_ID.get('storm')).id, 'storm');
  assert.equal(hazardScenarioOf(HAZARD_BY_ID.get('n2sub')).id, 'n2sub');
});

test('storm mutate trips the east feeders only inside the front window', () => {
  const hz = HAZARD_BY_ID.get('storm');
  const sc = hazardScenarioOf(hz), o = defaultOptions(sc);
  for (const [hour, expect] of [[14, true], [15, false], [21, false], [22, true]]) {
    const g = hz.mutate(operatingGrid(sc, o, hour), hour);
    assert.equal(g.lines.find(l => l.id === 'L2').online, expect, `L2 at ${hour}`);
    assert.equal(g.lines.find(l => l.id === 'L7').online, expect, `L7 at ${hour}`);
  }
});

test('storm mutate derates solar in the cloud window and caps wind boost at nameplate', () => {
  const hz = HAZARD_BY_ID.get('storm');
  const sc = hazardScenarioOf(hz), o = defaultOptions(sc);
  const base = operatingGrid(sc, o, 12);
  const g = hz.mutate(base, 12);
  const solar = g.generators.find(x => x.kind === 'solar');
  const baseSolar = base.generators.find(x => x.kind === 'solar');
  near(solar.availableMW, baseSolar.availableMW * 0.5);
  const windy = hz.mutate(operatingGrid(sc, o, 18), 18).generators.find(x => x.kind === 'wind');
  assert.ok(windy.availableMW <= windy.capacityMW);
  const early = hz.mutate(operatingGrid(sc, o, 10), 10).generators.find(x => x.kind === 'solar');
  const earlyBase = operatingGrid(sc, o, 10).generators.find(x => x.kind === 'solar');
  near(early.availableMW, earlyBase.availableMW);
});

test('N-2 substation fault opens only the named pair inside its window', () => {
  const hz = HAZARD_BY_ID.get('n2sub');
  const sc = hazardScenarioOf(hz), o = defaultOptions(sc);
  const inside = hz.mutate(operatingGrid(sc, o, 12), 12);
  assert.equal(inside.lines.find(l => l.id === 'L5').online, false);
  assert.equal(inside.lines.find(l => l.id === 'L6').online, false);
  assert.equal(inside.lines.every(l => ['L5', 'L6'].includes(l.id) || l.online !== false), true);
  const outside = hz.mutate(operatingGrid(sc, o, 17), 17);
  assert.equal(outside.lines.every(l => l.online !== false), true);
});

test('undergrounding restores weather-closed feeders but honors a scheduled island', () => {
  const hz = HAZARD_BY_ID.get('freeze');
  const sc = hazardScenarioOf(hz);
  const def = INTERVENTION_BY_ID.get('underground');
  const opts = { ...defaultOptions(sc), ...def.options };
  const ctx = { scenario: sc, options: opts, hazard: hz };
  const closed = def.adjust(operatingGrid(sc, opts, 6), 6, ctx);
  const l1 = closed.lines.find(l => l.id === 'L1');
  assert.equal(l1.online, true);
  near(l1.limitMW, sc.lines.find(l => l.id === 'L1').limitMW * 1.35);
  const withIsland = { ...opts, islandHospital: true };
  const islandCtx = { scenario: sc, options: withIsland, hazard: hz };
  const islanded = def.adjust(operatingGrid(sc, withIsland, 6), 6, islandCtx);
  assert.equal(islanded.lines.find(l => l.id === 'L6').online, false,
    'the hospital feeder stays open inside the scheduled islanding window');
});

test('undergrounding leaves a hospital tie open inside the islanding drill', () => {
  const sc = hazardScenarioOf(HAZARD_BY_ID.get('n2sub')); // island window 10-14
  const def = INTERVENTION_BY_ID.get('underground');
  const opts = { ...defaultOptions(sc), islandHospital: true };
  const ctx = { scenario: sc, options: opts, hazard: HAZARD_BY_ID.get('n2sub') };
  const g = def.adjust(operatingGrid(sc, opts, 12), 12, ctx);
  assert.equal(g.lines.find(l => l.id === 'L6').online, false, 'L6 stays open for the drill');
  assert.equal(g.lines.find(l => l.id === 'L1').online, true, 'L1 is still undergrounded');
});

test('reclosers raise energized ratings without reviving dead branches', () => {
  const def = INTERVENTION_BY_ID.get('recloser');
  const grid = {
    buses: [], lines: [
      { id: 'a', from: 'x', to: 'y', b: 1, limitMW: 10, online: true },
      { id: 'b', from: 'x', to: 'y', b: 1, limitMW: 10, online: false },
    ], generators: [],
  };
  const out = def.adjust(grid, 0, {});
  near(out.lines[0].limitMW, 11.5);
  assert.equal(out.lines[1].online, false);
  near(out.lines[1].limitMW, 10);
});

test('unknown hazard ids fail closed', () => {
  for (const bad of ['nope', '', null, 42]) {
    assert.equal(compareInvestments(bad).ok, false);
  }
});

test('battery reserve window defaults to the islanding window', () => {
  const cmp = comparisons.get('storm');
  const mg = cmp.runs.find(r => r.def.id === 'microgrid');
  assert.equal(mg.options.batteryReserveStart, mg.options.batteryReserveStart);
  assert.equal(mg.options.batteryReserveStart, hazardScenarioOf(HAZARD_BY_ID.get('storm')).islandStart);
  assert.equal(mg.options.batteryReserveEnd, hazardScenarioOf(HAZARD_BY_ID.get('storm')).islandEnd);
});

test('reserveExhaustionHour reports first floor hit or null', () => {
  assert.equal(reserveExhaustionHour([], 0), null);
  assert.equal(reserveExhaustionHour([], 60), null);
  const rows = [
    { hour: 0, dischargeMW: 0, socEndMWh: 48 },
    { hour: 1, dischargeMW: 5, socEndMWh: 42 },
    { hour: 2, dischargeMW: 0, socEndMWh: 6 },
    { hour: 3, dischargeMW: 5, socEndMWh: 6 },
  ];
  assert.equal(reserveExhaustionHour(rows, 60), 3,
    'only counts a floor hit while the battery is still discharging');
  rows[1].socEndMWh = 5.9;
  assert.equal(reserveExhaustionHour(rows, 60), 1, 'earlier floor hit wins');
});

for (const hazard of HAZARDS) {
  const cmp = comparisons.get(hazard.id);
  const scenario = hazardScenarioOf(hazard);

  test(`${hazard.id} comparator returns baseline plus five interventions in order`, () => {
    assert.equal(cmp.ok, true);
    assert.deepEqual(cmp.runs.map(r => r.def.id), INTERVENTIONS.map(i => i.id));
    assert.equal(cmp.runs[0].def.id, 'baseline');
    assert.equal(cmp.runs[0].delta, null);
    assert.equal(cmp.scenario, scenario);
  });

  test(`${hazard.id} delta math is internally consistent`, () => {
    const base = cmp.runs[0].metrics;
    for (const run of cmp.runs.slice(1)) {
      const d = run.delta, m = run.metrics;
      near(d.unservedReductionMWh, base.unservedMWh - m.unservedMWh);
      near(d.containment, base.cascadeTrips - m.cascadeTrips);
      near(d.criticalMWhAvoided, base.criticalShedMWh - m.criticalShedMWh);
      near(d.criticalCustomerHoursAvoided, d.criticalMWhAvoided * CUSTOMERS_PER_MW);
      near(d.savedPerMillion, d.criticalCustomerHoursAvoided / run.def.capexMillions);
      near(d.marginDeltaPts, m.peakMargin - base.peakMargin);
      if (base.criticalUptime !== null && m.criticalUptime !== null) {
        near(d.uptimeDelta, m.criticalUptime - base.criticalUptime);
      }
    }
  });

  for (const runId of ['underground', 'recloser', 'dr', 'package']) {
    test(`${hazard.id} ${runId} never worsens unserved energy`, () => {
      const base = cmp.runs[0].metrics;
      const m = cmp.runs.find(r => r.def.id === runId).metrics;
      assert.ok(m.unservedMWh <= base.unservedMWh + EPS,
        `${runId} unserved ${m.unservedMWh} > baseline ${base.unservedMWh}`);
    });
  }

  for (const runId of ['underground', 'recloser', 'dr']) {
    test(`${hazard.id} ${runId} never worsens critical shed`, () => {
      const base = cmp.runs[0].metrics;
      const m = cmp.runs.find(r => r.def.id === runId).metrics;
      assert.ok(m.criticalShedMWh <= base.criticalShedMWh + EPS,
        `${runId} critical shed ${m.criticalShedMWh} > baseline ${base.criticalShedMWh}`);
    });
  }

  test(`${hazard.id} N-2 summary counts are consistent with the pair space`, () => {
    for (const run of cmp.runs) {
      assert.ok(run.n2.ridesThrough + run.n2.criticalLoss <= run.n2.total);
      const online = countOnline(run, hazard, scenario);
      assert.equal(run.n2.total, online * (online - 1) / 2);
    }
  });

  function countOnline(run, hz, sc) {
    const hour = sc.focusHour;
    const base = operatingGrid(sc, run.options, hour);
    const steps = [hz.mutate, run.def.adjust].filter(Boolean);
    const grid = steps.reduce((g, fn) => fn(g, hour, { scenario: sc, options: run.options, hazard: hz }) ?? g, base);
    return [...grid.lines, ...grid.generators].filter(a => a.online !== false).length;
  }

  test(`${hazard.id} worst N-2 pair is at least as severe as the worst N-1`, () => {
    const opts = defaultOptions(scenario);
    let grid = operatingGrid(scenario, opts, scenario.focusHour);
    if (hazard.mutate) grid = hazard.mutate(grid, scenario.focusHour) ?? grid;
    const st = batteryEnvelope(opts, 0, scenario.focusHour);
    const n1 = sweep(grid, st), n2 = sweep2(grid, st);
    const worst1 = Math.max(...n1.cases.map(c => c.final.ok ? c.final.shedMW : Infinity));
    const worst2 = Math.max(...n2.cases.map(c => c.final.ok ? c.final.shedMW : Infinity));
    const crit1 = Math.max(...n1.cases.map(c => c.final.ok ? c.final.criticalShedMW : Infinity));
    const crit2 = Math.max(...n2.cases.map(c => c.final.ok ? c.final.criticalShedMW : Infinity));
    assert.ok(worst2 >= worst1 - EPS, `worst pair ${worst2} < worst single ${worst1}`);
    assert.ok(crit2 >= crit1 - EPS, `worst pair critical ${crit2} < worst single critical ${crit1}`);
  });

  for (const runId of ['baseline', 'package']) {
    for (let hour = 0; hour < 24; hour++) {
      test(`${hazard.id} ${runId} hour ${String(hour).padStart(2, '0')}:00 conserves energy and respects storage`, () => {
        const run = cmp.runs.find(r => r.def.id === runId);
        const r = run.day.rows[hour];
        near(r.servedMW + r.shedMW, r.demandMW);
        near(r.generationMW + r.dischargeMW - r.chargeMW, r.servedMW, 1e-9);
        near(r.gasMW + r.renewableMW, r.generationMW);
        assert.ok(r.renewableMW <= r.generationMW + EPS);
        assert.ok(r.dischargeMW >= 0 && r.chargeMW >= 0);
        assert.ok(!(r.dischargeMW > 0 && r.chargeMW > 0));
        const cap = run.options.batteryMWh;
        if (cap > 0) {
          assert.ok(r.socEndMWh >= cap * BATTERY.reserve - EPS);
          assert.ok(r.socEndMWh <= cap + EPS);
          assert.ok(r.dischargeMW <= run.options.batteryMW + EPS);
          near(r.socStartMWh + BATTERY.etaC * r.chargeMW - r.dischargeMW / BATTERY.etaD, r.socEndMWh);
          const [ws, we] = [run.options.batteryReserveStart, run.options.batteryReserveEnd];
          if (ws !== undefined && r.dischargeMW > EPS) {
            assert.ok(r.hour >= ws && r.hour < we, `discharge outside reserve window at ${r.hour}`);
          }
        } else {
          assert.equal(r.socEndMWh, 0);
          assert.equal(r.dischargeMW, 0);
          assert.equal(r.chargeMW, 0);
        }
      });
    }
  }

  test(`${hazard.id} comparator is deterministic`, () => {
    const again = compareInvestments(hazard.id);
    assert.equal(JSON.stringify(again.runs.map(r => r.metrics)),
      JSON.stringify(cmp.runs.map(r => r.metrics)));
  });
}

test('microgrid bounded tradeoff stays inside the disclosed band in every hazard', () => {
  for (const hazard of HAZARDS) {
    const cmp = comparisons.get(hazard.id);
    const base = cmp.runs[0].metrics;
    const mg = cmp.runs.find(r => r.def.id === 'microgrid').metrics;
    assert.ok(mg.unservedMWh <= base.unservedMWh + 0.25,
      `${hazard.id} microgrid unserved ${mg.unservedMWh} exceeds baseline ${base.unservedMWh} beyond 0.25`);
  }
});

test('budget flag marks only interventions above the cap', () => {
  const cmp = compareInvestments('freeze', { budgetMillions: 5 });
  const flags = Object.fromEntries(cmp.runs.map(r => [r.def.id, r.affordable]));
  assert.equal(flags.baseline, true);
  assert.equal(flags.microgrid, true);
  assert.equal(flags.dr, true);
  assert.equal(flags.underground, false);
  assert.equal(flags.package, false);
});
