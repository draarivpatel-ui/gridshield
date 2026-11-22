import { solveGrid } from './powerflow.js';

export function withOutage(grid, kind, id) {
  return { ...grid, [kind]: grid[kind].map(item => item.id === id ? { ...item, online: false } : item) };
}

export function peakFlow(point) {
  return point.flows.reduce((worst, f) => f.online && (!worst || f.loading > worst.loading) ? f : worst, null);
}

export function cascade(grid, storage, first = solveGrid(grid, storage)) {
  const stages = [];
  let final = first;
  let current = grid;
  while (final.ok) {
    const worst = peakFlow(final);
    if (!worst?.overloaded) break;
    stages.push({ id: worst.id, loading: worst.loading, flowMW: worst.flowMW, beforeShedMW: final.shedMW });
    current = withOutage(current, 'lines', worst.id);
    final = solveGrid(current, storage);
  }
  return { stages, final };
}

export function sweep(grid, storage) {
  const cases = [];
  for (const kind of ['lines', 'generators']) for (const asset of grid[kind]) {
    if (asset.online === false) continue;
    const stressed = withOutage(grid, kind, asset.id);
    const first = solveGrid(stressed, storage);
    const result = cascade(stressed, storage, first);
    cases.push({ kind, id: asset.id, name: asset.name ?? asset.id, first, peak: first.ok ? peakFlow(first) : null, ...result });
  }
  // Rank consequence before stress. A dark island has no useful loading percentage.
  cases.sort((a, b) => Number(a.final.ok) - Number(b.final.ok)
    || (b.final.criticalShedMW ?? 0) - (a.final.criticalShedMW ?? 0)
    || (b.final.shedMW ?? 0) - (a.final.shedMW ?? 0)
    || (b.peak?.loading ?? 0) - (a.peak?.loading ?? 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const thermalWorst = cases.filter(c => c.peak).reduce((a, b) => !a || b.peak.loading > a.peak.loading ? b : a, null);
  return { cases, worst: cases[0] ?? null, thermalWorst, complete: cases.every(c => c.first.ok && c.final.ok) };
}

const byConsequence = (a, b) => Number(a.final.ok) - Number(b.final.ok)
  || (b.final.criticalShedMW ?? 0) - (a.final.criticalShedMW ?? 0)
  || (b.final.shedMW ?? 0) - (a.final.shedMW ?? 0)
  || (b.peak?.loading ?? 0) - (a.peak?.loading ?? 0)
  || (a.ids[0] < b.ids[0] ? -1 : a.ids[0] > b.ids[0] ? 1 : a.ids[1] < b.ids[1] ? -1 : a.ids[1] > b.ids[1] ? 1 : 0);

// N-2: every unordered pair of in-service assets out together, ranked like sweep.
export function sweep2(grid, storage) {
  const assets = [];
  for (const kind of ['lines', 'generators']) for (const asset of grid[kind]) {
    if (asset.online !== false) assets.push({ kind, id: asset.id, name: asset.name ?? asset.id });
  }
  const cases = [];
  for (let i = 0; i < assets.length; i++) {
    for (let j = i + 1; j < assets.length; j++) {
      const stressed = withOutage(withOutage(grid, assets[i].kind, assets[i].id), assets[j].kind, assets[j].id);
      const first = solveGrid(stressed, storage);
      const result = cascade(stressed, storage, first);
      cases.push({ ids: [assets[i].id, assets[j].id], kinds: [assets[i].kind, assets[j].kind],
        names: [assets[i].name, assets[j].name], first, peak: first.ok ? peakFlow(first) : null, ...result });
    }
  }
  cases.sort(byConsequence);
  const thermalWorst = cases.filter(c => c.peak).reduce((a, b) => !a || b.peak.loading > a.peak.loading ? b : a, null);
  return { cases, worst: cases[0] ?? null, thermalWorst, complete: cases.every(c => c.first.ok && c.final.ok) };
}
