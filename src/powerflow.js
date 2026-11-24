export const BALANCE_LIMIT = 1e-9;
const sum = values => values.reduce((a, b) => a + b, 0);
const fail = reason => ({ ok: false, reason });
const magnitude = value => Number.isFinite(value) && value >= 0;
const validIds = ids => ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length;
const unique = items => validIds(items.map(item => item.id));
const isObject = v => v !== null && typeof v === 'object';

export function gaussianSolve(matrix, vector) {
  const n = vector.length;
  if (matrix.length !== n || !matrix.every(row => row.length === n && row.every(Number.isFinite))
    || !vector.every(Number.isFinite)) return null;
  if (!n) return [];
  const a = matrix.map((row, i) => [...row, vector[i]]);
  const scale = Math.max(...matrix.flat().map(Math.abs));
  const floor = scale * Number.EPSILON * n * 8;
  for (let k = 0; k < n; k++) {
    let pivot = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(a[i][k]) > Math.abs(a[pivot][k])) pivot = i;
    if (!Number.isFinite(a[pivot][k]) || Math.abs(a[pivot][k]) <= floor) return null;
    [a[k], a[pivot]] = [a[pivot], a[k]];
    for (let i = k + 1; i < n; i++) {
      const factor = a[i][k] / a[k][k];
      for (let j = k + 1; j <= n; j++) a[i][j] -= factor * a[k][j];
      a[i][k] = 0;
    }
  }
  const x = Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let v = a[i][n];
    for (let j = i + 1; j < n; j++) v -= a[i][j] * x[j];
    x[i] = v / a[i][i];
  }
  return x.every(Number.isFinite) ? x : null;
}

export function components(ids, lines) {
  const edges = new Map(ids.map(id => [id, []]));
  for (const line of lines) if (line.online !== false) {
    edges.get(line.from).push(line.to);
    edges.get(line.to).push(line.from);
  }
  const seen = new Set();
  const groups = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const group = [id];
    seen.add(id);
    for (const bus of group) for (const peer of edges.get(bus)) {
      if (!seen.has(peer)) { seen.add(peer); group.push(peer); }
    }
    groups.push(group);
  }
  return groups;
}

export function thermal(flowMW, limitMW) {
  return { loading: Math.abs(flowMW) / limitMW, overloaded: Math.abs(flowMW) > limitMW };
}

function validLines(ids, lines) {
  return unique(lines) && lines.every(l => ids.includes(l.from) && ids.includes(l.to)
    && l.from !== l.to && Number.isFinite(l.b) && l.b > 0 && Number.isFinite(l.limitMW) && l.limitMW > 0);
}

export function solveDC(input) {
  const { ids, lines, injection, slack = ids?.[0] } = input ?? {};
  if (!Array.isArray(ids) || !Array.isArray(lines) || !isObject(injection) || !ids.length
    || !validIds(ids) || !ids.includes(slack) || !validLines(ids, lines)
    || !ids.every(id => Object.hasOwn(injection, id) && Number.isFinite(injection[id]))) {
    return fail('Invalid bus, branch, or injection data');
  }
  if (components(ids, lines).length !== 1) return fail('Disconnected network requires one reference per island');
  if (Math.abs(sum(ids.map(id => injection[id]))) >= BALANCE_LIMIT) return fail('Injections do not balance');
  const indices = new Map(ids.map((id, i) => [id, i]));
  const active = lines.filter(line => line.online !== false);
  const B = ids.map(() => ids.map(() => 0));
  for (const { from, to, b } of active) {
    const i = indices.get(from), j = indices.get(to);
    B[i][i] += b; B[j][j] += b;
    B[i][j] -= b; B[j][i] -= b;
  }
  const free = ids.map((_, i) => i).filter(i => ids[i] !== slack);
  const x = gaussianSolve(free.map(i => free.map(j => B[i][j])), free.map(i => injection[ids[i]]));
  if (!x) return fail('Singular or ill-conditioned susceptance matrix');
  const theta = Object.fromEntries([[slack, 0], ...free.map((i, j) => [ids[i], x[j]])]);
  const flows = active.map(l => {
    const flowMW = l.b * (theta[l.from] - theta[l.to]);
    return { id: l.id, flowMW, ...thermal(flowMW, l.limitMW) };
  });
  const net = new Map(ids.map(id => [id, 0]));
  active.forEach((l, i) => {
    net.set(l.from, net.get(l.from) + flows[i].flowMW);
    net.set(l.to, net.get(l.to) - flows[i].flowMW);
  });
  const maxResidualMW = Math.max(...ids.map(id => Math.abs(net.get(id) - injection[id])));
  if (!Number.isFinite(maxResidualMW) || maxResidualMW >= BALANCE_LIMIT) return fail('Nodal residual exceeds the balance limit');
  return { ok: true, slack, theta, B, flows, maxResidualMW };
}

export function solveGrid(grid, storage = null) {
  const { buses, lines, generators } = grid ?? {};
  if (![buses, lines, generators].every(a => Array.isArray(a) && a.every(isObject))) {
    return fail('Invalid operating-point data');
  }
  const ids = buses.map(b => b.id);
  if (!ids.length || !unique(buses) || !unique(generators) || !validLines(ids, lines)
    || !buses.every(b => magnitude(b.loadMW) && [1, 2, 3].includes(b.tier))
    || !generators.every(g => ids.includes(g.bus) && magnitude(g.availableMW))
    || (storage && (!ids.includes(storage.bus) || !magnitude(storage.chargeLimitMW)
      || !magnitude(storage.dischargeLimitMW) || !magnitude(storage.formingLimitMW ?? 0)))) {
    return fail('Invalid operating-point data');
  }
  const dispatch = new Map(generators.map(g => [g.id, 0]));
  const served = new Map(ids.map(id => [id, 0]));
  const allFlows = new Map();
  const angles = new Map();
  let chargeMW = 0, dischargeMW = 0, maxResidualMW = 0;
  const islands = [];
  for (const idGroup of components(ids, lines)) {
    const members = new Set(idGroup);
    const loads = buses.filter(b => members.has(b.id));
    const gens = generators.filter(g => members.has(g.bus) && g.online !== false && g.availableMW > 0);
    const hasBattery = storage && members.has(storage.bus);
    const demand = sum(loads.map(b => b.loadMW));
    const available = sum(gens.map(g => g.availableMW));
    const canForm = gens.some(g => g.gridForming !== false)
      || (hasBattery && (storage.dischargeLimitMW > 0 || storage.chargeLimitMW > 0 || (storage.formingLimitMW ?? 0) > 0));
    const renewable = sum(gens.filter(g => g.renewable).map(g => g.availableMW));
    const discharge = canForm && hasBattery ? Math.min(storage.dischargeLimitMW, Math.max(0, demand - available)) : 0;
    const charge = canForm && hasBattery ? Math.min(storage.chargeLimitMW, Math.max(0, renewable - demand)) : 0;
    const fullySupplied = canForm && available + discharge >= demand;
    let remaining = canForm ? Math.min(demand, available + discharge) : 0;
    // Share shortfalls within each tier; finish the higher tier before serving the next.
    for (const tier of [1, 2, 3]) {
      const peers = loads.filter(b => b.tier === tier);
      const tierDemand = sum(peers.map(b => b.loadMW));
      const fraction = fullySupplied ? 1 : tierDemand ? Math.min(1, remaining / tierDemand) : 0;
      for (const b of peers) served.set(b.id, b.loadMW * fraction);
      remaining = Math.max(0, remaining - tierDemand);
    }
    let toGenerate = Math.max(0, sum(loads.map(b => served.get(b.id))) + charge - discharge);
    for (const g of [...gens.filter(g => g.renewable), ...gens.filter(g => !g.renewable)]) {
      const output = Math.min(toGenerate, g.availableMW);
      dispatch.set(g.id, output);
      toGenerate -= output;
    }
    const injection = Object.fromEntries(loads.map(b => [b.id, -served.get(b.id)]));
    for (const g of gens) injection[g.bus] += dispatch.get(g.id);
    if (hasBattery) injection[storage.bus] += discharge - charge;
    const slack = gens.find(g => g.gridForming !== false)?.bus ?? (hasBattery && canForm ? storage.bus : idGroup[0]);
    const solved = solveDC({ ids: idGroup, lines: lines.filter(l => members.has(l.from) && members.has(l.to)), injection, slack });
    if (!solved.ok) return solved;
    for (const [id, theta] of Object.entries(solved.theta)) angles.set(id, canForm ? theta : null);
    for (const flow of solved.flows) allFlows.set(flow.id, flow);
    chargeMW += charge;
    dischargeMW += discharge;
    maxResidualMW = Math.max(maxResidualMW, solved.maxResidualMW);
    islands.push({ buses: idGroup, energized: Boolean(canForm), slack: canForm ? slack : null });
  }
  const loads = buses.map(b => ({ id: b.id, tier: b.tier, demandMW: b.loadMW, servedMW: served.get(b.id),
    shedMW: b.loadMW - served.get(b.id), theta: angles.get(b.id) }));
  const generation = generators.map(g => ({ id: g.id, online: g.online !== false, outputMW: dispatch.get(g.id) }));
  const flows = lines.map(l => ({ id: l.id, limitMW: l.limitMW, online: l.online !== false,
    ...(allFlows.get(l.id) ?? { flowMW: 0, loading: 0, overloaded: false }) }));
  const demandMW = sum(loads.map(b => b.demandMW));
  const servedMW = sum(loads.map(b => b.servedMW));
  const shedMW = sum(loads.map(b => b.shedMW));
  const generationMW = sum(generation.map(g => g.outputMW));
  const balanceMW = generationMW + dischargeMW - servedMW - chargeMW;
  if (!Number.isFinite(balanceMW) || Math.abs(balanceMW) >= BALANCE_LIMIT) return fail('System balance exceeds the balance limit');
  return { ok: true, loads, generation, flows, islands, demandMW, servedMW, shedMW, generationMW,
    chargeMW, dischargeMW, balanceMW, maxResidualMW, criticalShedMW: sum(loads.filter(b => b.tier === 1).map(b => b.shedMW)) };
}
