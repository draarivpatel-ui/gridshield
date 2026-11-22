import { BATTERY, batteryEnvelope, defaultOptions, operatingGrid, scenarios, simulateDay } from './dispatch.js';
import { sweep, sweep2 } from './contingency.js';
import { BALANCE_LIMIT } from './powerflow.js';

const inRange = (hour, start, end) => hour >= start && hour < end;
const sum = values => values.reduce((a, b) => a + b, 0);
const topo = scenarios[0];
const cloneList = list => list.map(item => ({ ...item }));

// Hazard scenarios share the six-bus topology but carry no built-in weather
// derates; their outages are applied by the hazard's own mutate hook instead.
function hazardScenario(id, name, focusHour, islandStart, islandEnd, extra = {}) {
  return {
    ...topo, id, name, focusHour, islandStart, islandEnd, ...extra,
    buses: cloneList(topo.buses), lines: cloneList(topo.lines), generators: cloneList(topo.generators),
  };
}

export const HAZARDS = [
  {
    id: 'heatwave', name: 'Extreme Heatwave', scenarioId: 'heat', mutate: null,
    windowText: 'transformer derate 13:00-21:59',
    description: 'Heat-dome cooling demand at 118% while the Civic Transformer is derated 42% through the evening peak.',
  },
  {
    id: 'freeze', name: 'Winter Freeze', scenarioId: 'freeze', mutate: null,
    windowText: 'North Tie out 04:00-11:59',
    description: 'Icing opens the North Tie 04:00-11:59 while gas derates and heating demand peaks 117%.',
  },
  {
    id: 'storm', name: 'Storm-Wind Front', mutate: stormMutate,
    windowText: 'feeders out 15:00-21:59',
    scenario: hazardScenario('storm', 'Storm-Wind Front', 17, 16, 20, {
      event: 'Front passage trips the East Tie and East Feeder 15:00-21:59; cloud cover halves solar from 12:00.',
      description: 'High wind trips overhead feeders and cloud cover cuts solar output.',
    }),
    description: 'The East Tie and East Feeder trip 15:00-21:59; cloud cover halves solar 12:00-21:59 and wind climbs 30%.',
  },
  {
    id: 'n2sub', name: 'N-2 Substation Fault', mutate: n2subMutate,
    windowText: 'double fault 09:00-15:59',
    scenario: hazardScenario('n2sub', 'N-2 Substation Fault', 12, 10, 14, {
      event: 'A double fault opens the Civic Transformer and the Medical Feeder 09:00-15:59.',
      description: 'Two simultaneous outages isolate the Civic Campus substation path to Mercy Hospital.',
    }),
    description: 'The Civic Transformer and Medical Feeder are both out 09:00-15:59, an N-2 event no single spare covers.',
  },
];

function stormMutate(grid, hour) {
  const front = inRange(hour, 15, 22), clouds = inRange(hour, 12, 22);
  if (!front && !clouds) return grid;
  return {
    ...grid,
    lines: grid.lines.map(l => front && (l.id === 'L2' || l.id === 'L7') ? { ...l, online: false } : l),
    generators: grid.generators.map(g => g.kind === 'solar' && clouds
      ? { ...g, availableMW: g.availableMW * 0.5 }
      : g.kind === 'wind' && front ? { ...g, availableMW: Math.min(g.capacityMW, g.availableMW * 1.3) } : g),
  };
}

function n2subMutate(grid, hour) {
  if (!inRange(hour, 9, 16)) return grid;
  return { ...grid, lines: grid.lines.map(l => (l.id === 'L5' || l.id === 'L6') ? { ...l, online: false } : l) };
}

const UNDERGROUNDED = ['L1', 'L6'];
const undergroundBoost = 1.35, recloserBoost = 1.15;

// Intervention grid adjustments run after weather and hazard outages, so an
// undergrounded branch is restored against the event. A branch held open for a
// scheduled hospital island is left open: islanding is the point of that window.
function undergrounded(grid, hour, { scenario, options }) {
  const islanded = options.islandHospital && inRange(hour, scenario.islandStart, scenario.islandEnd);
  return {
    ...grid,
    lines: grid.lines.map(l => {
      if (!UNDERGROUNDED.includes(l.id)) return l;
      if (islanded && (l.from === 'hospital' || l.to === 'hospital')) return l;
      return { ...l, online: true, limitMW: l.limitMW * undergroundBoost };
    }),
  };
}

function reclosers(grid) {
  return { ...grid, lines: grid.lines.map(l => l.online === false ? l : { ...l, limitMW: l.limitMW * recloserBoost }) };
}

// Capex figures are disclosed planning-model unit rates for this synthetic
// six-bus community, not vendor quotes or utility telemetry.
export const CAPEX_NOTE = 'Illustrative planning-model capex in $M for the synthetic grid, not a vendor quote or utility estimate.';

// Customer-hours of outage avoided = critical MWh avoided x this illustrative
// coincidence rate (about 1.25 kW per customer), disclosed because the rate is
// a planning-model convention, not measured telemetry.
export const CUSTOMERS_PER_MW = 800;
export const CUSTOMER_NOTE = 'Customer-hours use 800 customers per MW of critical load (illustrative coincidence rate).';

export const INTERVENTIONS = [
  {
    id: 'baseline', name: 'Baseline Grid', capexMillions: 0, options: {}, adjust: null,
    description: 'Preset investments only: no storage, no islanding, no hardening.',
  },
  {
    id: 'microgrid', name: 'Hospital Microgrid + BESS', capexMillions: 4.8, adjust: null,
    options: { batteryMWh: 60, batteryMW: 16, islandHospital: true },
    description: 'A 16 MW / 60 MWh grid-forming battery at Mercy Hospital, discharge reserved for the scheduled islanding window.',
  },
  {
    id: 'underground', name: 'Undergrounding Critical Feeders', capexMillions: 6.2, options: {},
    adjust: undergrounded,
    description: 'Buries the North Tie and Medical Feeder: immune to weather and hazard trips, 35% thermal uprate.',
  },
  {
    id: 'recloser', name: 'Automated Sectionalizer Reclosers', capexMillions: 1.6, options: {},
    adjust: reclosers,
    description: 'Fast fault isolation modeled as a 15% short-time thermal rating on every energized branch.',
  },
  {
    id: 'dr', name: 'Demand-Response Smart Load Shedding', capexMillions: 0.7, adjust: null,
    options: { demandResponse: true },
    description: '15% of enrolled residential load curtails on command through the event day.',
  },
  {
    id: 'package', name: 'Combined Critical-Facility Resilience Package', capexMillions: 13.3,
    options: { batteryMWh: 60, batteryMW: 16, islandHospital: true, demandResponse: true },
    adjust(grid, hour, ctx) { return reclosers(undergrounded(grid, hour, ctx)); },
    description: 'All four measures together with the same discharge-reserve policy; capex is the sum of the four.',
  },
];

export const HAZARD_BY_ID = new Map(HAZARDS.map(h => [h.id, h]));
export const INTERVENTION_BY_ID = new Map(INTERVENTIONS.map(i => [i.id, i]));

export function hazardScenarioOf(hazard) {
  return hazard.scenario ?? scenarios.find(s => s.id === hazard.scenarioId);
}

function composeAdjust(hazard, intervention) {
  const steps = [hazard.mutate, intervention.adjust].filter(Boolean);
  if (!steps.length) return null;
  return (grid, hour, ctx) => steps.reduce((g, fn) => fn(g, hour, ctx) ?? g, grid);
}

// First hour the battery drains to its 10% reserve floor while still
// discharging, or null when the reserve holds all day (or there is no battery).
export function reserveExhaustionHour(rows, batteryMWh) {
  if (!(batteryMWh > 0)) return null;
  const floor = batteryMWh * BATTERY.reserve;
  const hit = rows.find(r => r.dischargeMW > 0 && r.socEndMWh <= floor + BALANCE_LIMIT);
  return hit ? hit.hour : null;
}

function dayMetrics(day, options) {
  const rows = day.rows;
  const peak = rows.reduce((m, r) => Math.max(m, r.peakLoading ?? 0), 0);
  return {
    unservedMWh: day.unservedMWh,
    criticalUptime: day.criticalUptime,
    criticalShedMWh: day.criticalShedMWh,
    criticalDemandMWh: day.criticalDemandMWh,
    peakLoading: peak,
    peakMargin: 1 - peak,
    cascadeTrips: sum(rows.map(r => r.cascadeTrips)),
    exhaustHour: reserveExhaustionHour(rows, options.batteryMWh),
  };
}

function deltas(base, m, capexMillions) {
  const criticalMWhAvoided = base.criticalShedMWh - m.criticalShedMWh;
  const criticalCustomerHoursAvoided = criticalMWhAvoided * CUSTOMERS_PER_MW;
  return {
    unservedReductionMWh: base.unservedMWh - m.unservedMWh,
    uptimeDelta: base.criticalUptime === null || m.criticalUptime === null ? null : m.criticalUptime - base.criticalUptime,
    marginDeltaPts: m.peakMargin - base.peakMargin,
    containment: base.cascadeTrips - m.cascadeTrips,
    criticalMWhAvoided,
    criticalCustomerHoursAvoided,
    savedPerMillion: capexMillions > 0 ? criticalCustomerHoursAvoided / capexMillions : null,
  };
}

// N-2 at the hazard's focus hour: every pair of surviving assets out together.
// The paradox count flags pairs whose combined shedding is below the worse of
// their two constituent singles (the second fault can island load and
// generation together); it is disclosed, not hidden.
function n2Summary(scenario, options, adjust, hour, socStartMWh) {
  const base = operatingGrid(scenario, options, hour);
  const grid = adjust ? (adjust(base, hour, { scenario, options }) ?? base) : base;
  const st = batteryEnvelope(options, socStartMWh, hour);
  const n1 = sweep(grid, st);
  const singleShed = new Map(n1.cases.map(c => [c.id, c.final.ok ? c.final.shedMW : Infinity]));
  const n2 = sweep2(grid, st);
  const paradox = n2.cases.filter(c => c.final.ok
    && c.final.shedMW < Math.max(singleShed.get(c.ids[0]) ?? Infinity, singleShed.get(c.ids[1]) ?? Infinity) - BALANCE_LIMIT).length;
  return {
    total: n2.cases.length,
    ridesThrough: n2.cases.filter(c => c.final.ok && c.final.shedMW < BALANCE_LIMIT).length,
    criticalLoss: n2.cases.filter(c => !c.final.ok || c.final.criticalShedMW >= BALANCE_LIMIT).length,
    paradox,
    worst: n2.worst ?? null,
    complete: n2.complete,
  };
}

// Runs the baseline plus each intervention under one hazard and returns
// comparable metrics. Baseline is always the first run.
export function compareInvestments(hazardOrId, { budgetMillions = Infinity } = {}) {
  const hazard = typeof hazardOrId === 'string' ? HAZARD_BY_ID.get(hazardOrId)
    : HAZARDS.includes(hazardOrId) ? hazardOrId : undefined;
  if (!hazard) return { ok: false, reason: 'Unknown hazard' };
  const scenario = hazardScenarioOf(hazard);
  const focusHour = scenario.focusHour;
  const budget = Number.isFinite(budgetMillions) && budgetMillions >= 0 ? budgetMillions : Infinity;
  const runs = INTERVENTIONS.map(def => {
    const options = { ...defaultOptions(scenario), ...def.options };
    // A battery paired with islanding reserves discharge for the drill window.
    if (options.islandHospital && options.batteryReserveStart === undefined) {
      options.batteryReserveStart = scenario.islandStart;
      options.batteryReserveEnd = scenario.islandEnd;
    }
    const adjust = composeAdjust(hazard, def);
    const day = simulateDay(scenario, options, adjust && ((g, h) => adjust(g, h, { scenario, options, hazard })));
    if (!day.ok) return { def, options, day, metrics: null, delta: null, n2: null, affordable: def.capexMillions <= budget };
    const ctx = { scenario, options, hazard };
    const n2 = n2Summary(scenario, options,
      adjust && ((g, h) => adjust(g, h, ctx)), focusHour, day.rows[focusHour].socStartMWh);
    return { def, options, day, metrics: dayMetrics(day, options), delta: null, n2, affordable: def.capexMillions <= budget };
  });
  const baseline = runs[0];
  for (const run of runs.slice(1)) {
    if (baseline.metrics && run.metrics) run.delta = deltas(baseline.metrics, run.metrics, run.def.capexMillions);
  }
  return { ok: runs.every(r => r.day.ok), hazard, scenario, runs };
}
