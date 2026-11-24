import { BALANCE_LIMIT, solveGrid } from './powerflow.js';
import { cascade, peakFlow, sweep } from './contingency.js';

const buses = [
  { id: 'north', name: 'North Switchyard', tier: 3, x: 116, y: 122, loadMW: 0 },
  { id: 'water', name: 'Water Works', tier: 2, x: 381, y: 104, loadMW: 11 },
  { id: 'homes', name: 'East Homes', tier: 3, x: 673, y: 131, loadMW: 23 },
  { id: 'warm', name: 'Relief Center', tier: 1, x: 227, y: 294, loadMW: 8 },
  { id: 'school', name: 'Civic Campus', tier: 2, x: 491, y: 278, loadMW: 13 },
  { id: 'hospital', name: 'Mercy Hospital', tier: 1, x: 681, y: 321, loadMW: 10 },
];
const lines = [
  { id: 'L1', name: 'North Tie', from: 'north', to: 'water', b: 140, limitMW: 30 },
  { id: 'L2', name: 'East Tie', from: 'water', to: 'homes', b: 112, limitMW: 22 },
  { id: 'L3', name: 'Relief Loop', from: 'north', to: 'warm', b: 102, limitMW: 26 },
  { id: 'L4', name: 'South Tie', from: 'warm', to: 'school', b: 125, limitMW: 22 },
  { id: 'L5', name: 'Civic Transformer', from: 'water', to: 'school', b: 145, limitMW: 22 },
  { id: 'L6', name: 'Medical Feeder', from: 'school', to: 'hospital', b: 95, limitMW: 13 },
  { id: 'L7', name: 'East Feeder', from: 'homes', to: 'hospital', b: 86, limitMW: 15 },
];
const generators = [
  { id: 'G1', name: 'North Gas', bus: 'north', kind: 'gas', capacityMW: 52 },
  { id: 'G2', name: 'Prairie Wind', bus: 'warm', kind: 'wind', capacityMW: 20 },
  { id: 'G3', name: 'Civic Gas', bus: 'school', kind: 'gas', capacityMW: 29 },
  { id: 'G4', name: 'East Solar', bus: 'homes', kind: 'solar', capacityMW: 31 },
];
const day = [
  0.79, 0.76, 0.74, 0.74, 0.78, 0.87, 0.98, 1.03, 1.00, 0.91, 0.86, 0.84,
  0.85, 0.84, 0.85, 0.88, 0.93, 1.01, 1.09, 1.10, 1.06, 0.99, 0.91, 0.84,
];
const sun = [
  0, 0, 0, 0, 0, 0, 0.04, 0.16, 0.34, 0.55, 0.73, 0.86,
  0.94, 1, 0.92, 0.80, 0.60, 0.36, 0.14, 0.03, 0, 0, 0, 0,
];
const wind = [
  0.48, 0.50, 0.53, 0.55, 0.57, 0.52, 0.46, 0.44, 0.40, 0.37, 0.36, 0.40,
  0.45, 0.51, 0.57, 0.62, 0.61, 0.57, 0.52, 0.47, 0.45, 0.46, 0.48, 0.50,
];

export const scenarios = [
  { id: 'freeze', name: 'Winter Freeze Emergency', focusHour: 6, islandStart: 4, islandEnd: 8, event: 'Icing opens the North Tie from 04:00 to 11:59.',
    description: 'Gas capacity falls as cold-weather demand rises.', batteryMWh: 0, batteryMW: 0 },
  { id: 'heat', name: 'Summer Heat-Dome Peak', focusHour: 18, islandStart: 17, islandEnd: 20, event: 'Civic Transformer rating falls from 13:00 to 21:59.',
    description: 'Evening solar output falls during sustained cooling demand.', batteryMWh: 0, batteryMW: 0 },
  { id: 'hardened', name: 'Hardened Microgrid Baseline', focusHour: 18, islandStart: 18, islandEnd: 20,
    event: 'During the 18:00 to 19:59 drill, the hospital opens both ties if islanding is enabled.',
    description: 'A grid-forming community battery gives the hospital a temporary independent supply.', batteryMWh: 48, batteryMW: 14 },
].map(s => ({
  ...s,
  buses: buses.map(b => ({ ...b })),
  lines: lines.map(l => ({ ...l, limitMW: l.limitMW * (s.id === 'hardened' ? 1.50 : 1) })),
  generators: generators.map(g => ({ ...g, capacityMW: s.id === 'hardened' && g.kind === 'solar' ? 53 : g.capacityMW })),
}));

export function defaultOptions(scenario) {
  return { batteryMWh: scenario.batteryMWh, batteryMW: scenario.batteryMW,
    weatherize: scenario.id === 'hardened', islandHospital: scenario.id === 'hardened', demandResponse: false,
    loadEdits: {}, lineOverrides: {}, generatorOverrides: {} };
}

export const BATTERY = Object.freeze({ etaC: 0.92, etaD: 0.92, reserve: 0.10, initial: 0.80, dt: 1 });
const inRange = (hour, start, end) => hour >= start && hour < end;
const ownValue = (obj, key, fallback) => Object.hasOwn(obj, key) ? obj[key] : fallback;
const validNumber = (n, max) => Number.isFinite(n) && n >= 0 && n <= max;
const isObject = v => v !== null && typeof v === 'object';

function validScenario(s) {
  return isObject(s) && ['buses', 'lines', 'generators'].every(k => Array.isArray(s[k]) && s[k].every(isObject));
}

function validOptions(options) {
  const reserve = options?.batteryReserveStart === undefined && options?.batteryReserveEnd === undefined ? true
    : validNumber(options?.batteryReserveStart, 24) && validNumber(options?.batteryReserveEnd, 24)
      && options.batteryReserveStart < options.batteryReserveEnd;
  return isObject(options) && validNumber(options.batteryMWh, 1000) && validNumber(options.batteryMW, 500)
    && reserve
    && ['weatherize', 'islandHospital', 'demandResponse'].every(k => typeof options[k] === 'boolean')
    && ['loadEdits', 'lineOverrides', 'generatorOverrides'].every(k => options[k] && typeof options[k] === 'object'
      && Object.values(options[k]).every(v => k === 'loadEdits' ? validNumber(v, 500) : typeof v === 'boolean'));
}

export function operatingGrid(scenario, options, hour) {
  const freeze = scenario.id === 'freeze';
  const heat = scenario.id === 'heat';
  const island = options.islandHospital && inRange(hour, scenario.islandStart, scenario.islandEnd);
  const gasRate = freeze ? (options.weatherize ? 0.94 : inRange(hour, 3, 11) ? 0.49 : 0.67)
    : heat ? (options.weatherize ? 0.98 : 0.89) : 1;
  const demand = day[hour] * (freeze ? (inRange(hour, 4, 10) ? 1.17 : 1.06) : heat ? 1.18 : 0.94);
  return {
    buses: scenario.buses.map(b => ({
      ...b,
      loadMW: ownValue(options.loadEdits, b.id, b.loadMW) * demand
        * (options.demandResponse && b.tier === 3 ? 0.85 : 1),
    })),
    lines: scenario.lines.map(l => ({
      ...l,
      limitMW: l.limitMW * (heat && l.id === 'L5' && inRange(hour, 13, 22) ? 0.58 : 1),
      online: !(island && (l.from === 'hospital' || l.to === 'hospital'))
        && ownValue(options.lineOverrides, l.id, !(freeze && l.id === 'L1' && inRange(hour, 4, 12))),
    })),
    generators: scenario.generators.map(g => ({
      ...g,
      online: ownValue(options.generatorOverrides, g.id, true),
      renewable: g.kind !== 'gas',
      gridForming: g.kind === 'gas',
      availableMW: g.capacityMW * (g.kind === 'gas' ? gasRate
        : g.kind === 'solar' ? sun[hour] * (freeze ? 0.48 : heat ? 0.88 : 1)
          : wind[hour] * (freeze ? 0.75 : heat ? 0.67 : 1)),
    })),
  };
}

// An optional reserve window forbids discharge outside [start, end); storage
// still charges any hour. Interventions set it to the scheduled islanding
// window so a naive greedy dispatch cannot drain the reserve before the drill.
export function batteryEnvelope({ batteryMWh, batteryMW, batteryReserveStart, batteryReserveEnd }, socMWh, hour = null) {
  const reserved = batteryReserveStart !== undefined && batteryReserveEnd !== undefined && hour !== null
    && !(hour >= batteryReserveStart && hour < batteryReserveEnd);
  return {
    bus: 'hospital',
    formingLimitMW: batteryMW,
    chargeLimitMW: Math.min(batteryMW, Math.max(0, batteryMWh - socMWh) / (BATTERY.etaC * BATTERY.dt)),
    dischargeLimitMW: reserved ? 0
      : Math.min(batteryMW, Math.max(0, socMWh - batteryMWh * BATTERY.reserve) * BATTERY.etaD / BATTERY.dt),
  };
}

// adjust(grid, hour) is an optional deterministic mutation applied after the
// weather and manual rules build the operating point; resilience hazards and
// hardening interventions use it. It must return a grid (a fresh copy is fine).
export function simulateDay(scenario, options, adjust = null) {
  if (!validScenario(scenario)) return { ok: false, reason: 'Invalid scenario data' };
  if (!validOptions(options)) return { ok: false, reason: 'Invalid storage or operating inputs' };
  if (adjust !== null && typeof adjust !== 'function') return { ok: false, reason: 'Invalid storage or operating inputs' };
  let socMWh = options.batteryMWh * BATTERY.initial;
  let unservedMWh = 0, criticalHours = 0, criticalFullHours = 0, criticalDemandMWh = 0, criticalShedMWh = 0;
  const rows = [];
  for (let hour = 0; hour < 24; hour++) {
    const base = operatingGrid(scenario, options, hour);
    const grid = adjust ? (adjust(base, hour) ?? base) : base;
    const storage = batteryEnvelope(options, socMWh, hour);
    const point = solveGrid(grid, storage);
    const protection = cascade(grid, storage, point);
    if (!protection.final.ok) return { ok: false, reason: `Hour ${hour}: ${protection.final.reason}` };
    const settled = protection.final;
    const socStartMWh = socMWh;
    const { chargeMW, dischargeMW, demandMW, servedMW, shedMW } = settled;
    socMWh += (BATTERY.etaC * chargeMW - dischargeMW / BATTERY.etaD) * BATTERY.dt;
    const floor = options.batteryMWh * BATTERY.reserve;
    if (!Number.isFinite(socMWh) || socMWh < floor - BALANCE_LIMIT || socMWh > options.batteryMWh + BALANCE_LIMIT) {
      return { ok: false, reason: `Hour ${hour}: battery exceeded its energy bounds` };
    }
    // Clamp only roundoff from reaching the exact reserve or full boundary.
    socMWh = Math.min(options.batteryMWh, Math.max(floor, socMWh));
    const criticalDemandMW = settled.loads.filter(l => l.tier === 1).reduce((a, l) => a + l.demandMW, 0);
    if (criticalDemandMW > 0) {
      criticalHours++;
      if (settled.criticalShedMW < BALANCE_LIMIT) criticalFullHours++;
    }
    criticalDemandMWh += criticalDemandMW * BATTERY.dt;
    criticalShedMWh += settled.criticalShedMW * BATTERY.dt;
    unservedMWh += shedMW * BATTERY.dt;
    const output = new Map(settled.generation.map(g => [g.id, g.outputMW]));
    const renewableMW = grid.generators.reduce((a, g) => a + (g.renewable ? output.get(g.id) ?? 0 : 0), 0);
    rows.push({ hour, demandMW, servedMW, shedMW, criticalDemandMW, criticalShedMW: settled.criticalShedMW,
      generationMW: settled.generationMW, renewableMW, gasMW: settled.generationMW - renewableMW,
      chargeMW, dischargeMW, socStartMWh, socEndMWh: socMWh, cascadeTrips: protection.stages.length,
      peakLoading: peakFlow(point)?.loading ?? null });
  }
  return { ok: true, rows, unservedMWh, criticalUptime: criticalHours ? criticalFullHours / criticalHours : null,
    criticalService: criticalDemandMWh ? (criticalDemandMWh - criticalShedMWh) / criticalDemandMWh : null,
    demandMWh: rows.reduce((a, r) => a + r.demandMW, 0) * BATTERY.dt,
    criticalDemandMWh, criticalShedMWh };
}

export function evaluate(scenario, options, hour) {
  if (!Number.isInteger(hour) || !inRange(hour, 0, 24)) return { ok: false, reason: 'Select an hour from 0 through 23' };
  const plan = simulateDay(scenario, options);
  if (!plan.ok) return plan;
  const baselineOptions = { ...defaultOptions(scenario), loadEdits: options.loadEdits,
    lineOverrides: options.lineOverrides, generatorOverrides: options.generatorOverrides };
  const baseline = simulateDay(scenario, baselineOptions);
  if (!baseline.ok) return baseline;
  function atHour(settings, dayResult) {
    const grid = operatingGrid(scenario, settings, hour);
    const storage = batteryEnvelope(settings, dayResult.rows[hour].socStartMWh, hour);
    const point = solveGrid(grid, storage);
    return { grid, point, storage };
  }
  const { grid, point, storage } = atHour(options, plan);
  const basePoint = atHour(baselineOptions, baseline);
  const n1 = sweep(grid, storage);
  const baseN1 = sweep(basePoint.grid, basePoint.storage);
  const baseLoading = baseN1.thermalWorst?.peak.loading;
  const planLoading = n1.thermalWorst?.peak.loading;
  const comparison = {
    avoidedMWh: baseline.unservedMWh - plan.unservedMWh,
    criticalUptime: plan.criticalUptime,
    uptimeDelta: plan.criticalUptime === null || baseline.criticalUptime === null
      ? null : plan.criticalUptime - baseline.criticalUptime,
    worstLoadingDrop: n1.complete && baseN1.complete && baseLoading !== undefined && planLoading !== undefined
      ? baseLoading - planLoading : null,
  };
  return { ok: true, grid, point, cascade: cascade(grid, storage, point), n1, baseline, plan, comparison, hour };
}
