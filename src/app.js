import { scenarios, defaultOptions, evaluate } from './dispatch.js';
import { BALANCE_LIMIT } from './powerflow.js';
import { dispatchCSV, contingencyCSV, auditBundle, resilienceCSV, resilienceJSON,
  resilienceMarkdown, verifySignedText } from './exports.js';
import { CAPEX_NOTE, CUSTOMER_NOTE, HAZARDS, HAZARD_BY_ID, INTERVENTION_BY_ID, compareInvestments,
  hazardScenarioOf } from './resilience.js';
import { runSelfTests } from './selftest.js';
import { decodeHash, encodeHash } from './state.js';
let scenario = scenarios[0], options = defaultOptions(scenario), hour = scenario.focusHour, view = 'network';
// Re-evaluate only on options/hour changes, not from tab/selection-only moves.
let report = evaluate(scenario, options, hour);

// Resilience workbench state: hazard comparator selection, budget cap, and the
// intervention drawn on the survival timeline. Comparator results cache by
// hazard; affordability is a pure render-time flag on top.
let resHazard = 'heatwave', resBudget = 15, resIntervention = 'package';
const resCache = new Map();
let selftestResult = null;

const SVGNS = 'http://www.w3.org/2000/svg';
const VIEWBOX = { w: 800, h: 420 };
const TIER_NAMES = { 1: 'Critical', 2: 'Essential', 3: 'Residential' };

const $ = sel => document.querySelector(sel);
const boardEl = $('#board');
const insBody = $('#insBody');
const liveEl = $('#live');
const mapListEl = $('#mapList');
const mapButtons = new Map(); // sel:kind:id -> persistent list button

let selected = null; // { kind: 'line' | 'gen' | 'bus', id }
let caseSel = null; // { kind, id } N-1 case detail selection; never reorders the live network
let busById = new Map();
let lineById = new Map();
let genById = new Map();
let genPos = new Map(); // gen id -> {x, y}
let board = null; // { svg, edges: Map, buses: Map, gens: Map, chips: Map, ui }

const isNum = Number.isFinite;

/* ---------- focus tracking ---------- */

const FOCUS_SCOPES = '#mapList, #dispWrap, #traceStrip, #insBody, #resWrap, #socWrapTable, #hazardRow';

function focusedAction() {
  const a = document.activeElement;
  if (!(a instanceof HTMLElement) || !a.dataset?.action) return null;
  return { key: a.dataset.action, scope: a.closest(FOCUS_SCOPES)?.id ?? null };
}

function restoreFocus(prev) {
  if (!prev) return;
  const pick = root => Array.from(root.querySelectorAll('[data-action]'))
    .find(n => n.dataset.action === prev.key && n.getClientRects().length);
  const scope = prev.scope ? document.getElementById(prev.scope) : null;
  const node = (scope && pick(scope)) || pick(document);
  if (node) node.focus({ preventScroll: true });
}

/* ---------- small dom helpers (no innerHTML anywhere) ---------- */

function el(tag, attrs, text) {
  const n = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v);
  }
  if (text != null) n.textContent = text;
  return n;
}

function se(tag, attrs, text) {
  const n = document.createElementNS(SVGNS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    n.setAttribute(k, v);
  }
  if (text != null) n.textContent = text;
  return n;
}

function dl(pairs) {
  const d = el('dl', { class: 'kv' });
  for (const [k, v] of pairs) {
    d.append(el('dt', null, k));
    const dd = el('dd');
    if (v instanceof Node) dd.append(v); else dd.textContent = v;
    d.append(dd);
  }
  return d;
}

function chip(text, tone) {
  return el('span', { class: `chip ${tone}`, text });
}

/* ---------- formatting ---------- */

const hh = h => `${String(h).padStart(2, '0')}:00`;
const fmt1 = v => isNum(v) ? v.toFixed(1) : 'n/a';
const fmtMW = v => isNum(v) ? `${v.toFixed(1)} MW` : 'n/a';
const fmtMWh = v => isNum(v) ? `${v.toFixed(1)} MWh` : 'n/a';
const fmtFrac = f => isNum(f) ? `${(f * 100).toFixed(1)}%` : 'n/a';
const fmtPts = f => {
  if (!isNum(f)) return 'n/a';
  const p = f * 100;
  return `${p > 0 ? '+' : ''}${p.toFixed(1)} pts`;
};

// More digits near the 100% boundary; overloads are always named, never "PASS".
function loadingText(loading, overloaded) {
  if (!isNum(loading)) return 'no flow';
  const p = loading * 100;
  const near = p > 98 && p < 102;
  const s = `${p.toFixed(near ? 2 : 1)}%`;
  return overloaded ? `${s} OVER LIMIT` : s;
}

// Shared comparison captions: negative avoided energy reads as additional
// unserved, and a zero loading drop reads as unchanged rather than "up 0".
function avoidedText(v) {
  if (v < 0) return `${fmtMWh(-v)} additional unserved`;
  if (v === 0) return 'no change in unserved energy';
  return `${fmtMWh(v)} unserved avoided`;
}

function worstN1Text(drop) {
  if (drop === 0) return 'worst N-1 loading unchanged';
  return `worst N-1 loading ${drop > 0 ? 'down' : 'up'} ${Math.abs(drop * 100).toFixed(1)} pts`;
}

function announce(msg) {
  liveEl.textContent = '';
  setTimeout(() => { liveEl.textContent = msg; }, 20);
}

/* ---------- lookups ---------- */

function indexScenario() {
  busById = new Map(scenario.buses.map(b => [b.id, b]));
  lineById = new Map(scenario.lines.map(l => [l.id, l]));
  genById = new Map(scenario.generators.map(g => [g.id, g]));
  genPos = new Map();
  const perBus = new Map();
  for (const g of scenario.generators) {
    const list = perBus.get(g.bus) || [];
    list.push(g);
    perBus.set(g.bus, list);
  }
  for (const [busId, gens] of perBus) {
    const bus = busById.get(busId);
    if (!bus) continue;
    const above = bus.y > 90;
    const gy = above ? bus.y - 46 : bus.y + 46;
    gens.forEach((g, i) => {
      genPos.set(g.id, { x: bus.x + (i - (gens.length - 1) / 2) * 44, y: gy });
    });
  }
}

const busName = id => busById.get(id)?.name ?? id;
const lineName = id => lineById.get(id)?.name ?? id;
const genName = id => genById.get(id)?.name ?? id;
const kindLabel = kind => kind === 'lines' ? 'Line' : 'Generator';

function gridLine(id) { return report.grid?.lines?.find(l => l.id === id); }
function gridGen(id) { return report.grid?.generators?.find(g => g.id === id); }
function gridBus(id) { return report.grid?.buses?.find(b => b.id === id); }
function pointFlow(id) { return report.point?.flows?.find(f => f.id === id); }
function pointLoad(id) { return report.point?.loads?.find(l => l.id === id); }
function pointGen(id) { return report.point?.generation?.find(g => g.id === id); }

function lineOnline(id) { return gridLine(id)?.online !== false; }
function genOnline(id) { return gridGen(id)?.online !== false; }

function peakLoadingOf(point) {
  if (!point?.ok) return null;
  const on = point.flows.filter(f => f.online && isNum(f.loading));
  if (!on.length) return null;
  return on.reduce((a, b) => b.loading > a.loading ? b : a);
}

// plan.worstLoading is optional; rows carry the pre-cascade peak per hour.
function dayWorstLoading(plan) {
  if (isNum(plan?.worstLoading)) return plan.worstLoading;
  const peaks = (plan?.rows ?? []).map(r => r.peakLoading).filter(isNum);
  return peaks.length ? Math.max(...peaks) : null;
}

/* ---------- state changes ---------- */

function reevaluate() {
  report = evaluate(scenario, options, hour);
}

function commitHour(h, silent) {
  if (!isNum(h)) return;
  hour = Math.min(23, Math.max(0, Math.round(h)));
  reevaluate();
  renderAll();
  if (!silent) announce(`Hour ${hh(hour)}`);
}

function stepHour(delta) { commitHour(hour + delta); }

function setScenario(id) {
  const next = scenarios.find(s => String(s.id) === String(id));
  if (!next || next === scenario) return;
  scenario = next;
  options = defaultOptions(scenario);
  hour = scenario.focusHour;
  selected = null;
  caseSel = null;
  indexScenario();
  reevaluate();
  buildBoard();
  buildOverrides();
  renderAll();
  announce(`Scenario ${scenario.name}, hour ${hh(hour)}`);
}

function commitOptions(label) {
  reevaluate();
  renderAll();
  if (label) announce(label);
}

function select(kind, id, quiet) {
  const key = focusedAction();
  selected = selected && selected.kind === kind && selected.id === id ? null : { kind, id };
  renderBoardState();
  renderInspector();
  restoreFocus(key);
  if (!quiet && selected) {
    const name = kind === 'line' ? lineName(id) : kind === 'gen' ? genName(id) : busName(id);
    announce(`${name} selected`);
  }
}

// A direct map click trips or restores a line/generator and selects it.
function toggleAsset(kind, id) {
  const online = kind === 'line' ? lineOnline(id) : genOnline(id);
  const label = kind === 'line' ? lineName(id) : genName(id);
  if (kind === 'line' && !online && options.islandHospital && hour >= scenario.islandStart && hour < scenario.islandEnd) {
    const line = lineById.get(id);
    if (line?.from === 'hospital' || line?.to === 'hospital') {
      selected = { kind, id };
      renderBoardState();
      renderInspector();
      announce('Turn off hospital islanding to close this tie during the drill');
      return;
    }
  }
  const map = kind === 'line' ? options.lineOverrides : options.generatorOverrides;
  map[id] = !online;
  selected = { kind, id };
  commitOptions(`${label} ${online ? 'tripped' : 'restored'}`);
}

function resetControls() {
  options = defaultOptions(scenario);
  reevaluate();
  renderAll();
  announce('Controls reset to preset investments');
}

/* ---------- url-hash bookmarking ---------- */

function hashState() {
  const o = {
    weatherize: options.weatherize, islandHospital: options.islandHospital, demandResponse: options.demandResponse,
    batteryMW: options.batteryMW, batteryMWh: options.batteryMWh,
    loadEdits: options.loadEdits, lineOverrides: options.lineOverrides, generatorOverrides: options.generatorOverrides,
  };
  return { scenario: scenario.id, hour, view, options: o,
    hazard: resHazard, intervention: resIntervention, budget: resBudget };
}

function updateHash() {
  const next = `#${encodeHash(hashState())}`;
  if (next !== location.hash) history.replaceState(null, '', next);
}

// Returns true when the hash carried a usable bookmark.
function applyHash(hash) {
  const decoded = decodeHash(hash);
  if (!decoded.ok) return false;
  const st = decoded.state;
  if (st.scenario) {
    const found = scenarios.find(s => s.id === st.scenario);
    if (found) scenario = found;
  }
  options = defaultOptions(scenario);
  if (st.options) {
    const o = st.options;
    options.weatherize = o.weatherize === true;
    options.islandHospital = o.islandHospital === true;
    options.demandResponse = o.demandResponse === true;
    options.batteryMW = isNum(o.batteryMW) ? o.batteryMW : 0;
    options.batteryMWh = isNum(o.batteryMWh) ? o.batteryMWh : 0;
    options.loadEdits = o.loadEdits ?? {};
    options.lineOverrides = o.lineOverrides ?? {};
    options.generatorOverrides = o.generatorOverrides ?? {};
  }
  hour = Number.isInteger(st.hour) ? st.hour : scenario.focusHour;
  if (st.view) view = st.view;
  if (st.hazard && HAZARD_BY_ID.has(st.hazard)) resHazard = st.hazard;
  if (st.intervention && INTERVENTION_BY_ID.has(st.intervention)) resIntervention = st.intervention;
  if (isNum(st.budget)) resBudget = Math.min(15, Math.max(0, st.budget));
  return true;
}

function promoteDeck() {
  const stage = document.querySelector('.stage');
  const deck = $('#deck');
  if (view === 'network') stage.after(deck); else stage.before(deck);
}

function applyStateFromHash() {
  if (!applyHash(location.hash)) return;
  selected = null;
  caseSel = null;
  indexScenario();
  reevaluate();
  buildBoard();
  buildOverrides();
  promoteDeck();
  renderAll();
  announce(`Bookmark applied: ${scenario.name}, hour ${hh(hour)}`);
}

/* ---------- circuit board ---------- */

function edgePath(line) {
  const a = busById.get(line.from), b = busById.get(line.to);
  const dx = b.x - a.x, dy = b.y - a.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const mx = (a.x + b.x) / 2;
    return {
      d: `M ${a.x} ${a.y} L ${mx} ${a.y} L ${mx} ${b.y} L ${b.x} ${b.y}`,
      mid: { x: mx, y: (a.y + b.y) / 2 },
      // The mid segment is vertical unless the trace is actually straight.
      tangent: dy !== 0 ? { x: 0, y: Math.sign(dy) } : { x: Math.sign(dx) || 1, y: 0 }
    };
  }
  const my = (a.y + b.y) / 2;
  return {
    d: `M ${a.x} ${a.y} L ${a.x} ${my} L ${b.x} ${my} L ${b.x} ${b.y}`,
    mid: { x: (a.x + b.x) / 2, y: my },
    tangent: dx !== 0 ? { x: Math.sign(dx), y: 0 } : { x: 0, y: Math.sign(dy) || 1 }
  };
}

function buildBoard() {
  boardEl.textContent = '';
  mapListEl.replaceChildren();
  mapButtons.clear();
  board = { edges: new Map(), buses: new Map(), gens: new Map(), chips: new Map() };

  const svg = se('svg', {
    class: 'board-svg',
    viewBox: `0 0 ${VIEWBOX.w} ${VIEWBOX.h}`,
    role: 'img',
    'aria-label': `${scenario.name} single-line circuit map. Lines, buses and generators are also available as buttons.`
  });
  board.svg = svg;

  // Micro-grid and disciplined axes.
  const g = se('g', { 'aria-hidden': 'true' });
  for (let x = 20; x < VIEWBOX.w; x += 20) {
    g.append(se('line', { x1: x, y1: 18, x2: x, y2: VIEWBOX.h - 18, class: x % 100 === 0 ? 'grid-line-major' : 'grid-line-minor' }));
  }
  for (let y = 20; y < VIEWBOX.h; y += 20) {
    g.append(se('line', { x1: 18, y1: y, x2: VIEWBOX.w - 18, y2: y, class: y % 100 === 0 ? 'grid-line-major' : 'grid-line-minor' }));
  }
  g.append(se('rect', { x: 18, y: 18, width: VIEWBOX.w - 36, height: VIEWBOX.h - 36, class: 'grid-frame' }));
  for (let x = 0; x <= VIEWBOX.w; x += 100) {
    g.append(se('text', { x: Math.min(Math.max(x, 24), VIEWBOX.w - 24), y: 12, 'text-anchor': 'middle', class: 'axis-tick' }, String(x)));
  }
  for (let y = 60; y < VIEWBOX.h; y += 60) {
    g.append(se('text', { x: 8, y: y + 3, class: 'axis-tick' }, String(y)));
  }
  svg.append(g);

  // Edges: hit path, glow path, trace, flux dashes, direction arrow, incident marks.
  const edgesG = se('g', { 'aria-hidden': 'true' });
  for (const line of scenario.lines) {
    const { d, mid, tangent } = edgePath(line);
    const grp = se('g', { class: 'edge', 'data-id': line.id });
    const outer = se('path', { d, class: 'edge-outer' });
    const hit = se('path', { d, class: 'edge-hit' });
    hit.addEventListener('click', () => toggleAsset('line', line.id));
    const trace = se('path', { d, class: 'edge-trace' });
    const flux = se('path', { d, class: 'edge-flux', display: 'none' });
    const arrow = se('path', { class: 'edge-arrow', d: 'M 0 -4.5 L 8 0 L 0 4.5 Z', display: 'none' });
    const a = busById.get(line.from), b = busById.get(line.to);
    const inc = se('g', { class: 'edge-incident', display: 'none' });
    for (const p of [a, b]) {
      const mk = se('path', { class: 'incident-mark', d: 'M -5 -5 L 5 5 M 5 -5 L -5 5', transform: `translate(${p.x} ${p.y})` });
      inc.append(mk);
    }
    grp.append(outer, trace, flux, arrow, inc, hit);
    edgesG.append(grp);
    board.edges.set(line.id, { grp, trace, flux, arrow, inc, mid, tangent, hit });
  }
  svg.append(edgesG);

  // Generator stubs first so buses draw over them.
  const gensG = se('g', { 'aria-hidden': 'true' });
  for (const gen of scenario.generators) {
    const pos = genPos.get(gen.id), bus = busById.get(gen.bus);
    if (!pos || !bus) continue;
    const grp = se('g', { class: 'gen', 'data-id': gen.id });
    const stub = se('line', { x1: pos.x, y1: pos.y, x2: bus.x, y2: bus.y, class: 'gen-stub' });
    const ring = se('circle', { cx: pos.x, cy: pos.y, r: 10, class: 'gen-ring' });
    const spokes = se('path', {
      class: 'gen-spoke',
      d: `M ${pos.x - 10} ${pos.y} H ${pos.x + 10} M ${pos.x} ${pos.y - 10} V ${pos.y + 10}`
    });
    const core = se('circle', { cx: pos.x, cy: pos.y, r: 2.6, class: 'gen-core' });
    const hit = se('circle', { cx: pos.x, cy: pos.y, r: 16, class: 'pad-hit' });
    hit.addEventListener('click', () => toggleAsset('gen', gen.id));
    const off = se('path', { class: 'gen-off-mark', d: `M ${pos.x - 7} ${pos.y - 7} L ${pos.x + 7} ${pos.y + 7} M ${pos.x + 7} ${pos.y - 7} L ${pos.x - 7} ${pos.y + 7}`, display: 'none' });
    const right = pos.x < VIEWBOX.w - 110;
    const tx = right ? pos.x + 16 : pos.x - 16;
    const anchor = right ? 'start' : 'end';
    const label = se('text', { x: tx, y: pos.y - 2, 'text-anchor': anchor, class: 'gen-label' }, gen.name);
    const out = se('text', { x: tx, y: pos.y + 11, 'text-anchor': anchor, class: 'gen-out' });
    grp.append(stub, ring, spokes, core, off, label, out, hit);
    gensG.append(grp);
    board.gens.set(gen.id, { grp, off, out, hit });
  }
  svg.append(gensG);

  const busesG = se('g', { 'aria-hidden': 'true' });
  for (const bus of scenario.buses) {
    const grp = se('g', { class: 'bus', 'data-id': bus.id });
    const pad = se('rect', { x: bus.x - 15, y: bus.y - 9, width: 30, height: 18, rx: 3, class: 'bus-pad' });
    const hit = se('rect', { x: bus.x - 20, y: bus.y - 14, width: 40, height: 28, class: 'pad-hit' });
    hit.addEventListener('click', () => select('bus', bus.id));
    grp.append(pad);
    if (bus.tier === 1) {
      grp.append(se('path', { class: 'tier-badge', d: `M ${bus.x + 12} ${bus.y - 14} l 4 4 l -4 4 l -4 -4 Z` }));
    }
    const name = se('text', { x: bus.x, y: bus.y + 26, 'text-anchor': 'middle', class: 'bus-pad-label' }, bus.name);
    const sub = se('text', { x: bus.x, y: bus.y + 38, 'text-anchor': 'middle', class: 'bus-pad-sub' }, `T${bus.tier}`);
    grp.append(name, sub, hit);
    busesG.append(grp);
    board.buses.set(bus.id, { grp, pad, hit });
  }
  svg.append(busesG);
  boardEl.append(svg);

  // Native HTML controls layered over the board. Positions go through CSSOM only.
  const ui = el('div', { class: 'board-ui' });
  for (const line of scenario.lines) {
    const { mid, tangent } = edgePath(line);
    const btn = el('button', { type: 'button', class: 'edge-btn', 'data-action': `sel:line:${line.id}` });
    // Keep chip centers inside the board so the translated button can never
    // extend past the board edge and widen the document.
    const px = Math.min(735, Math.max(65, mid.x + (tangent.x === 0 ? 16 : 0)));
    const py = Math.min(392, Math.max(28, mid.y + (tangent.y === 0 ? -14 : 0)));
    btn.style.left = `${(px / VIEWBOX.w) * 100}%`;
    btn.style.top = `${(py / VIEWBOX.h) * 100}%`;
    btn.addEventListener('click', () => toggleAsset('line', line.id));
    ui.append(btn);
    board.chips.set(line.id, btn);
  }
  for (const gen of scenario.generators) {
    const pos = genPos.get(gen.id);
    if (!pos) continue;
    const btn = el('button', { type: 'button', class: 'gen-btn', 'data-action': `sel:gen:${gen.id}` });
    btn.style.left = `${(Math.min(750, Math.max(50, pos.x)) / VIEWBOX.w) * 100}%`;
    btn.style.top = `${(Math.min(392, Math.max(28, pos.y)) / VIEWBOX.h) * 100}%`;
    btn.addEventListener('click', () => toggleAsset('gen', gen.id));
    ui.append(btn);
    board.gens.get(gen.id).btn = btn;
  }
  for (const bus of scenario.buses) {
    const btn = el('button', { type: 'button', class: 'bus-btn', 'data-action': `sel:bus:${bus.id}` });
    btn.style.left = `${(Math.min(750, Math.max(50, bus.x)) / VIEWBOX.w) * 100}%`;
    btn.style.top = `${(Math.min(392, Math.max(28, bus.y)) / VIEWBOX.h) * 100}%`;
    btn.addEventListener('click', () => select('bus', bus.id));
    ui.append(btn);
    board.buses.get(bus.id).btn = btn;
  }
  boardEl.append(ui);
  board.ui = ui;
}

function islandBlocksLine(line) {
  return options.islandHospital && hour >= scenario.islandStart && hour < scenario.islandEnd
    && (line.from === 'hospital' || line.to === 'hospital');
}

function chipText(online, energized, flow) {
  if (!online) return 'open';
  if (!energized) return 'dark';
  if (flow?.overloaded) return '!';
  if (flow && isNum(flow.loading)) {
    const p = flow.loading * 100;
    return `${p > 98 && p < 102 ? p.toFixed(2) : Math.round(p)}%`;
  }
  return '-';
}

function renderBoardState() {
  if (!board) return;
  const pointOk = report.point?.ok === true;
  for (const line of scenario.lines) {
    const e = board.edges.get(line.id);
    const btn = board.chips.get(line.id);
    const online = lineOnline(line.id);
    const flow = pointFlow(line.id);
    const over = online && flow?.overloaded === true;
    const energized = report.point?.islands?.some(i => i.energized && i.buses.includes(line.from)) === true;
    const dark = online && pointOk && !energized;
    const cls = !online ? 'is-open' : dark ? 'is-dark' : over ? 'is-over' : 'is-energized';
    e.grp.setAttribute('class', `edge ${cls}${selected?.kind === 'line' && selected.id === line.id ? ' is-selected' : ''}`);
    e.inc.setAttribute('display', online ? 'none' : 'inline');
    const moving = online && energized && pointOk && isNum(flow?.flowMW) && Math.abs(flow.flowMW) > 0.005;
    e.flux.setAttribute('display', moving ? 'inline' : 'none');
    e.flux.setAttribute('class', `edge-flux${flow && flow.flowMW < 0 ? ' rev' : ''}`);
    if (moving) {
      const deg = Math.atan2(e.tangent.y, e.tangent.x) * 180 / Math.PI + (flow.flowMW < 0 ? 180 : 0);
      e.arrow.setAttribute('display', 'inline');
      e.arrow.setAttribute('transform', `translate(${e.mid.x} ${e.mid.y}) rotate(${deg})`);
    } else {
      e.arrow.setAttribute('display', 'none');
    }
    const bcls = !online ? 'is-open' : dark ? 'is-open' : over ? 'is-over' : '';
    btn.setAttribute('class', `edge-btn${bcls ? ' ' + bcls : ''}${selected?.kind === 'line' && selected.id === line.id ? ' is-selected' : ''}`);
    btn.textContent = chipText(online, energized || !pointOk, flow);
    const limit = gridLine(line.id)?.limitMW ?? line.limitMW;
    const desc = !online
      ? `${lineName(line.id)} is open`
      : dark ? `${lineName(line.id)} is in a dark island, no supply`
      : flow ? `${lineName(line.id)} at ${loadingText(flow.loading, over)}, ${fmt1(Math.abs(flow.flowMW))} of ${fmt1(limit)} MW` : `${lineName(line.id)}, no flow solution`;
    const action = !online && islandBlocksLine(line) ? 'Activate to inspect scheduled islanding' : 'Activate to trip/restore';
    btn.setAttribute('aria-label', `${desc}. ${action}.`);
    btn.setAttribute('title', desc);
  }
  for (const bus of scenario.buses) {
    const b = board.buses.get(bus.id);
    const load = pointLoad(bus.id);
    const shed = load && load.shedMW >= BALANCE_LIMIT;
    b.grp.setAttribute('class', `bus${shed ? ' is-shed' : ''}${selected?.kind === 'bus' && selected.id === bus.id ? ' is-selected' : ''}`);
    const demand = gridBus(bus.id)?.loadMW ?? bus.loadMW;
    b.btn.setAttribute('aria-label', `Bus ${bus.name}, tier ${bus.tier} ${TIER_NAMES[bus.tier] ?? ''}, demand ${fmt1(demand)} MW${shed ? `, shedding ${fmt1(load.shedMW)} MW` : ''}. Activate to inspect.`);
  }
  for (const gen of scenario.generators) {
    const g = board.gens.get(gen.id);
    const on = genOnline(gen.id);
    const pg = pointGen(gen.id);
    const avail = gridGen(gen.id)?.availableMW;
    g.grp.setAttribute('class', `gen${on ? '' : ' is-off'}${selected?.kind === 'gen' && selected.id === gen.id ? ' is-selected' : ''}`);
    g.off.setAttribute('display', on ? 'none' : 'inline');
    g.out.textContent = on && pg ? `${fmt1(pg.outputMW)} of ${fmt1(avail ?? gen.capacityMW)} MW` : 'off';
    g.btn.setAttribute('aria-label', `Generator ${gen.name}${on ? `, output ${fmt1(pg?.outputMW)} of ${fmt1(avail ?? gen.capacityMW)} MW available` : ', offline'}. Activate to trip/restore.`);
  }
  renderMapList();
}

function renderMapList() {
  // Buttons persist across option/hour commits: a number edit blurs and
  // commits mid-click, and deleting the pressed button swallows the release.
  const pointOk = report.point?.ok === true;
  const addItem = (kind, id, name, stat, cls, action) => {
    const key = `sel:${kind}:${id}`;
    let btn = mapButtons.get(key);
    if (!btn) {
      const li = el('li');
      btn = el('button', { type: 'button', 'data-action': key });
      btn.append(el('span'), el('span', { class: 'mv' }), el('span', { class: 'act' }));
      btn.addEventListener('click', () => kind === 'bus' ? select('bus', id) : toggleAsset(kind, id));
      li.append(btn);
      mapListEl.append(li);
      mapButtons.set(key, btn);
    }
    btn.setAttribute('aria-label', `${name}: ${stat}. Activate to ${action.toLowerCase()}.`);
    btn.className = `${cls ? cls + ' ' : ''}${selected?.kind === kind && selected.id === id ? 'is-selected' : ''}`.trim();
    const kids = btn.children;
    if (kids[0].textContent !== name) kids[0].textContent = name;
    if (kids[1].textContent !== stat) kids[1].textContent = stat;
    if (kids[2].textContent !== action) kids[2].textContent = action;
  };
  for (const line of scenario.lines) {
    const online = lineOnline(line.id);
    const flow = pointFlow(line.id);
    const energized = report.point?.islands?.some(i => i.energized && i.buses.includes(line.from)) === true;
    const stat = chipText(online, energized || !pointOk, flow);
    const cls = !online ? 'is-open' : stat === 'dark' ? 'is-open' : flow?.overloaded ? 'is-over' : '';
    const action = !online && islandBlocksLine(line) ? 'Inspect' : online ? 'Trip' : 'Restore';
    addItem('line', line.id, `${lineName(line.id)}: ${busName(line.from)} to ${busName(line.to)}`, stat, cls, action);
  }
  for (const gen of scenario.generators) {
    const on = genOnline(gen.id);
    const pg = pointGen(gen.id);
    addItem('gen', gen.id, `${genName(gen.id)} at ${busName(gen.bus)}`, on && pg ? `${fmt1(pg.outputMW)} MW` : 'off', on ? '' : 'is-open', on ? 'Trip' : 'Restore');
  }
  for (const bus of scenario.buses) {
    const l = pointLoad(bus.id);
    const stat = !l ? 'no solve' : l.shedMW >= BALANCE_LIMIT ? `shed ${fmt1(l.shedMW)} MW` : `${fmt1(l.servedMW)} MW served`;
    addItem('bus', bus.id, `${bus.name} (${TIER_NAMES[bus.tier] ?? `tier ${bus.tier}`})`, stat, '', 'Inspect');
  }
}

/* ---------- inspector ---------- */

function stateControl(kind, id) {
  // kind: 'line' -> lineOverrides, 'gen' -> generatorOverrides
  const map = kind === 'line' ? options.lineOverrides : options.generatorOverrides;
  const row = el('div', { class: 'state-row' });
  const sel = el('select', { 'data-action': `${kind}:${id}`, 'aria-label': `Operating state for ${kind === 'line' ? lineName(id) : genName(id)}` });
  for (const [v, t] of [['', 'Scheduled'], ['off', 'Tripped'], ['on', 'Restored']]) {
    sel.append(el('option', { value: v }, t));
  }
  const cur = map[id];
  sel.value = cur === true ? 'on' : cur === false ? 'off' : '';
  sel.addEventListener('change', () => {
    if (sel.value === '') delete map[id];
    else map[id] = sel.value === 'on';
    const name = kind === 'line' ? lineName(id) : genName(id);
    commitOptions(`${name} ${sel.value === '' ? 'returned to schedule' : sel.value === 'off' ? 'tripped' : 'restored'}`);
  });
  row.append(el('span', null, 'State'), sel);
  if (cur !== undefined) row.append(el('span', { class: 'flag' }, 'Manual'));
  return row;
}

// Blank returns the bus to schedule; out-of-range clamps to 0..500 MW and the
// normalized value is written back into the input rather than disabling results.
function commitLoadEdit(bus, input) {
  const raw = input.value.trim();
  if (raw === '') {
    delete options.loadEdits[bus.id];
    commitOptions(`${bus.name} load back to schedule`);
    return;
  }
  const n = Number(raw);
  if (!isNum(n)) { input.reportValidity(); return; }
  const v = Math.min(500, Math.max(0, n));
  if (v !== n) input.value = String(v);
  options.loadEdits[bus.id] = v;
  commitOptions(`${bus.name} load set to ${fmt1(v)} MW`);
}

function loadEditControl(bus) {
  const row = el('div', { class: 'state-row' });
  const input = el('input', {
    type: 'number', min: '0', max: '500', step: '0.5', inputmode: 'decimal',
    'data-action': `load:${bus.id}`,
    'aria-label': `Load edit for ${bus.name}, scheduled ${fmt1(bus.loadMW)} MW`,
    placeholder: fmt1(bus.loadMW)
  });
  input.style.width = '5rem';
  const cur = options.loadEdits[bus.id];
  if (isNum(cur)) input.value = String(cur);
  input.addEventListener('change', () => commitLoadEdit(bus, input));
  row.append(el('span', null, 'Load MW'), input);
  if (isNum(cur)) row.append(el('span', { class: 'flag' }, 'Edited'));
  return row;
}

function lineInspector(line) {
  const wrap = el('section', { class: 'ins-sec' });
  wrap.append(el('h3', null, 'Selected line'));
  wrap.append(el('p', { class: 'ins-name' }, lineName(line.id)));
  wrap.append(el('p', { class: 'ins-route' }, `${busName(line.from)} to ${busName(line.to)}`));
  const online = lineOnline(line.id);
  const flow = pointFlow(line.id);
  const over = online && flow?.overloaded === true;
  const energized = report.point?.ok === true
    ? report.point.islands?.some(i => i.energized && i.buses.includes(line.from)) === true
    : true;
  const status = !online ? chip('Open', 'mut') : !energized ? chip('Dark', 'mut') : over ? chip('Over limit', 'warn') : chip('Energized', 'ok');
  const dir = flow && isNum(flow.flowMW) && Math.abs(flow.flowMW) > 0.005
    ? ` toward ${busName(flow.flowMW > 0 ? line.to : line.from)}` : '';
  wrap.append(dl([
    ['Status', status],
    ['Flow', online && !energized ? 'none (dark island)' : online && flow ? `${fmt1(flow.flowMW)} MW${dir}` : 'none'],
    ['Limit', fmtMW(gridLine(line.id)?.limitMW ?? line.limitMW)],
    ['Loading', online && flow ? loadingText(flow.loading, over) : 'n/a'],
    ['Susceptance', fmt1(line.b)]
  ]));
  const stageIdx = report.cascade?.stages?.findIndex(s => s.id === line.id) ?? -1;
  if (stageIdx >= 0) {
    wrap.append(el('p', { class: 'ins-route' }, `Opens in cascade stage ${stageIdx + 1}.`));
  }
  const ov = options.lineOverrides[line.id];
  if (!online) {
    wrap.append(el('p', { class: 'ins-route' },
      ov === false ? 'Tripped manually.'
        : ov === true ? 'Restore has no effect inside the scheduled islanding window.'
          : 'Out this hour on the event or islanding schedule.'));
  } else if (ov === true) {
    wrap.append(el('p', { class: 'ins-route' }, 'Restored manually.'));
  }
  wrap.append(stateControl('line', line.id));
  return wrap;
}

function genInspector(gen) {
  const wrap = el('section', { class: 'ins-sec' });
  wrap.append(el('h3', null, 'Selected generator'));
  wrap.append(el('p', { class: 'ins-name' }, genName(gen.id)));
  wrap.append(el('p', { class: 'ins-route' }, `At ${busName(gen.bus)}, ${gen.kind}`));
  const on = genOnline(gen.id);
  const pg = pointGen(gen.id);
  const avail = gridGen(gen.id)?.availableMW;
  const status = on ? chip('Online', 'ok') : chip('Offline', 'mut');
  wrap.append(dl([
    ['Status', status],
    ['Capacity', fmtMW(gen.capacityMW)],
    ['Available now', fmtMW(avail)],
    ['Output now', on && pg ? fmtMW(pg.outputMW) : '0.0 MW']
  ]));
  const ov = options.generatorOverrides[gen.id];
  if (!on) wrap.append(el('p', { class: 'ins-route' }, ov === false ? 'Tripped manually.' : 'Out on weather derate.'));
  else if (ov === true) wrap.append(el('p', { class: 'ins-route' }, 'Restored manually.'));
  wrap.append(stateControl('gen', gen.id));
  return wrap;
}

function busInspector(bus) {
  const wrap = el('section', { class: 'ins-sec' });
  wrap.append(el('h3', null, 'Selected bus'));
  wrap.append(el('p', { class: 'ins-name' }, bus.name));
  wrap.append(el('p', { class: 'ins-route' }, `Tier ${bus.tier} ${TIER_NAMES[bus.tier] ?? ''}`));
  const load = pointLoad(bus.id);
  const demand = gridBus(bus.id)?.loadMW ?? bus.loadMW;
  wrap.append(dl([
    ['Demand', fmtMW(demand)],
    ['Served', load ? fmtMW(load.servedMW) : 'n/a'],
    ['Shed', load ? fmtMW(load.shedMW) : 'n/a']
  ]));
  wrap.append(loadEditControl(bus));
  return wrap;
}

function renderInspector() {
  insBody.textContent = '';

  // Selection block.
  if (!selected) {
    const s = el('section', { class: 'ins-sec' });
    s.append(el('h3', null, 'Selection'));
    s.append(el('p', { class: 'ins-empty' }, 'Select a line, bus, or generator on the map. Every symbol is also a button.'));
    insBody.append(s);
  } else if (selected.kind === 'line' && lineById.has(selected.id)) {
    insBody.append(lineInspector(lineById.get(selected.id)));
  } else if (selected.kind === 'gen' && genById.has(selected.id)) {
    insBody.append(genInspector(genById.get(selected.id)));
  } else if (selected.kind === 'bus' && busById.has(selected.id)) {
    insBody.append(busInspector(busById.get(selected.id)));
  }

  // This hour, pre-protection.
  const cur = el('section', { class: 'ins-sec' });
  cur.append(el('h3', null, `This hour, pre-protection (${hh(hour)})`));
  const p = report.point;
  if (report.ok && p?.ok) {
    const peak = peakLoadingOf(p);
    const energized = p.islands.filter(i => i.energized).length;
    cur.append(dl([
      ['Demand', `${fmt1(p.servedMW)} of ${fmt1(p.demandMW)} MW`],
      ['Load shed', fmtMW(p.shedMW)],
      ['Critical shed', fmtMW(p.criticalShedMW)],
      ['Generation', fmtMW(p.generationMW)],
      ['Battery', `${fmt1(p.chargeMW)} chg / ${fmt1(p.dischargeMW)} dis`],
      ['Peak branch', peak ? `${lineName(peak.id)} ${loadingText(peak.loading, peak.overloaded)}` : 'none'],
      ['Islands', `${energized} of ${p.islands.length} energized`]
    ]));
  } else {
    cur.append(el('p', { class: 'ins-empty' }, `No power-flow solution this hour. ${report.reason ?? p?.reason ?? ''}`));
  }
  insBody.append(cur);

  // After cascading trips.
  const casc = el('section', { class: 'ins-sec' });
  casc.append(el('h3', null, 'After cascading trips'));
  const c = report.cascade;
  if (!c) {
    casc.append(el('p', { class: 'ins-empty' }, 'Not evaluated.'));
  } else if (!report.point?.ok) {
    casc.append(el('p', { class: 'ins-empty' }, 'No solved state to cascade from.'));
  } else if (!c.stages.length) {
    casc.append(el('p', { class: 'ins-empty' }, 'No cascading trips. Protection holds at this hour.'));
  } else {
    const ol = el('ol', { class: 'stages' });
    c.stages.forEach((s, i) => {
      const li = el('li');
      li.append(
        document.createTextNode(`${lineName(s.id)} opens at `),
        el('span', { class: 'mv' }, loadingText(s.loading, true)),
        document.createTextNode(`, shed before ${fmt1(s.beforeShedMW)} MW`)
      );
      li.setAttribute('aria-label', `Stage ${i + 1}: ${lineName(s.id)} opens`);
      ol.append(li);
    });
    casc.append(ol);
    const f = c.final;
    if (f?.ok) {
      casc.append(dl([
        ['Final shed', fmtMW(f.shedMW)],
        ['Critical shed', fmtMW(f.criticalShedMW)],
        ['Islands', `${f.islands.filter(i => i.energized).length} of ${f.islands.length} energized`]
      ]));
    } else {
      casc.append(el('p', { class: 'ins-empty' }, `Final solve failed. ${f?.reason ?? ''}`));
    }
  }
  insBody.append(casc);
}

/* ---------- deck: network view ---------- */

function renderReport() {
  const body = $('#reportBody');
  const note = $('#reportNote');
  body.textContent = '';
  note.textContent = scenario.event ? `Event: ${scenario.event}` : '';
  const ev = el('p', { class: 'ev-note' });
  const strong = el('strong', null, scenario.name);
  ev.append(strong, document.createTextNode(`. ${scenario.description ?? ''}`));
  body.append(ev);

  const p = report.point;
  const f = report.cascade?.final;
  const table = el('table', { class: 'data' });
  table.append(el('caption', null, 'Second column applies protective trips to overloaded branches.'));
  const thead = el('thead');
  const htr = el('tr');
  for (const h of ['Measure', 'This dispatch', 'After cascading trips']) htr.append(el('th', { scope: 'col' }, h));
  thead.append(htr);
  table.append(thead);
  const tbody = el('tbody');
  const row = (label, a, b) => {
    const tr = el('tr');
    tr.append(el('td', null, label));
    const tda = el('td', { class: 'num' });
    if (a instanceof Node) tda.append(a); else tda.textContent = a;
    const tdb = el('td', { class: 'num' });
    if (b instanceof Node) tdb.append(b); else tdb.textContent = b;
    tr.append(tda, tdb);
    tbody.append(tr);
  };
  if (report.ok && p?.ok) {
    const pk = peakLoadingOf(p);
    const fk = peakLoadingOf(f);
    const trips = report.cascade?.stages?.length ?? 0;
    row('Load served', fmtMW(p.servedMW), f?.ok ? fmtMW(f.servedMW) : 'solve failed');
    row('Load shed', fmtMW(p.shedMW), f?.ok ? fmtMW(f.shedMW) : 'solve failed');
    row('Critical shed', fmtMW(p.criticalShedMW), f?.ok ? fmtMW(f.criticalShedMW) : 'solve failed');
    row('Peak branch', pk ? `${lineName(pk.id)} ${loadingText(pk.loading, pk.overloaded)}` : 'none',
      fk ? `${lineName(fk.id)} ${loadingText(fk.loading, fk.overloaded)}` : 'none');
    row('Islands energized', `${p.islands.filter(i => i.energized).length} of ${p.islands.length}`,
      f?.ok ? `${f.islands.filter(i => i.energized).length} of ${f.islands.length}` : 'n/a');
    row('Cascading trips', String(trips), trips ? `${trips} branch${trips === 1 ? '' : 'es'} opened` : 'none');
  } else {
    const tr = el('tr');
    const td = el('td', { colspan: '3' }, `No solution this hour. ${report.reason ?? p?.reason ?? ''}`);
    tr.append(td);
    tbody.append(tr);
  }
  table.append(tbody);
  const scroll = el('div', { class: 'table-wrap' });
  scroll.append(table);
  body.append(scroll);
}

function renderTrace() {
  const strip = $('#traceStrip');
  const stats = $('#traceStats');
  strip.textContent = '';
  stats.textContent = '';
  const rows = report.plan?.rows ?? [];
  const maxMW = Math.max(1e-6, ...rows.map(r => r.demandMW ?? 0));
  rows.forEach(r => {
    const col = el('button', {
      type: 'button',
      class: `tcol${r.hour === hour ? ' is-now' : ''}`,
      'data-action': `hour:${r.hour}`,
      'aria-label': `Hour ${hh(r.hour)}: served ${fmt1(r.servedMW)} MW, shed ${fmt1(r.shedMW)} MW`
    });
    col.setAttribute('title', `${hh(r.hour)}  served ${fmt1(r.servedMW)}  shed ${fmt1(r.shedMW)}`);
    const fill = el('span', { class: 'fill', 'aria-hidden': 'true' });
    fill.style.setProperty('--h', `${(r.servedMW / maxMW) * 100}%`);
    const shed = el('span', { class: 'shed', 'aria-hidden': 'true' });
    shed.style.setProperty('--s', `${(r.shedMW / maxMW) * 100}%`);
    col.append(fill, shed); // flex-end stack: served at bottom, shed on top
    col.addEventListener('click', () => commitHour(r.hour));
    strip.append(col);
  });

  const plan = report.plan, cmp = report.comparison;
  if (!plan) return;
  const demandMWh = rows.reduce((a, r) => a + (r.demandMW ?? 0), 0);
  const servedMWh = demandMWh - (plan.unservedMWh ?? 0);
  const grid = el('div', { class: 'stats' });
  const stat = (k, v, d) => {
    const s = el('div', { class: 'stat' });
    s.append(el('div', { class: 'k' }, k), el('div', { class: 'v' }, v));
    if (d) s.append(el('div', { class: 'd' }, d));
    return s;
  };
  grid.append(
    stat('Served', fmtMWh(servedMWh), `of ${fmtMWh(demandMWh)} demanded`),
    stat('Unserved', fmtMWh(plan.unservedMWh)),
    stat('Critical uptime', fmtFrac(plan.criticalUptime)),
    stat('Critical service', fmtFrac(plan.criticalService)),
    stat('Daily pre-trip peak', isNum(dayWorstLoading(plan)) ? loadingText(dayWorstLoading(plan), dayWorstLoading(plan) > 1) : 'n/a')
  );
  stats.append(grid);
  if (cmp) {
    const cap = el('p', { class: 'delta-cap' });
    cap.append(document.createTextNode('Against preset investments: '));
    const parts = [];
    if (isNum(cmp.avoidedMWh)) parts.push(avoidedText(cmp.avoidedMWh));
    if (isNum(cmp.uptimeDelta)) parts.push(`critical uptime ${fmtPts(cmp.uptimeDelta)}`);
    if (isNum(cmp.worstLoadingDrop)) parts.push(worstN1Text(cmp.worstLoadingDrop));
    cap.append(document.createTextNode(parts.length ? parts.join('; ') : 'no measurable difference'));
    stats.append(cap);
  }
}

/* ---------- deck: N-1 view ---------- */

function renderN1() {
  const wrap = $('#n1Wrap');
  const note = $('#n1Note');
  wrap.textContent = '';
  const n1 = report.n1;
  const cases = n1?.cases ?? [];
  note.textContent = `${cases.length} cases at ${hh(hour)}, each removes one online asset, sorted by consequence. ${n1?.complete ? 'Every case solves.' : 'Some cases fail to solve.'}`;

  const table = el('table', { class: 'data' });
  const thead = el('thead');
  const htr = el('tr');
  for (const h of ['Case', 'Kind', 'First peak', 'Trips', 'Final shed', 'Critical shed', 'Outcome']) {
    htr.append(el('th', { scope: 'col' }, h));
  }
  thead.append(htr);
  table.append(thead);
  const tbody = el('tbody');

  const peakText = c => {
    if (!c.first?.ok) return 'solve failed';
    if (!c.peak) return 'No online branch';
    return `${lineName(c.peak.id)} ${loadingText(c.peak.loading, c.peak.overloaded)}`;
  };
  const outcomeFor = c => {
    if (!c.first?.ok) return chip('Unsolvable', 'warn');
    if (!c.final?.ok) return chip('Cascade fails', 'warn');
    if (c.final.criticalShedMW >= BALANCE_LIMIT) return chip('Critical shed', 'warn');
    if (c.final.shedMW >= BALANCE_LIMIT) return chip('Load shed', 'mut');
    if (c.stages?.length > 0) return chip('Cascaded', 'warn');
    return chip('Rides through', 'ok');
  };

  for (const c of cases) {
    const tr = el('tr');
    if (n1.worst === c) tr.classList.add('is-worst');
    const nameTd = el('td');
    const btn = el('button', { type: 'button', class: 'row-btn', 'data-action': `case:${c.kind}:${c.id}` }, c.name);
    if (caseSel && caseSel.kind === c.kind && caseSel.id === c.id) btn.classList.add('is-sel');
    btn.addEventListener('click', () => {
      // Case detail expands below the table; the live network is not reordered.
      caseSel = { kind: c.kind, id: c.id };
      document.querySelectorAll('#n1Wrap .row-btn.is-sel').forEach(x => x.classList.remove('is-sel'));
      btn.classList.add('is-sel');
      renderCaseDetail();
      announce(`${c.name} case selected`);
    });
    nameTd.append(btn);
    if (n1.worst === c) nameTd.append(el('span', { class: 'mark worst' }, 'Worst'));
    if (n1.thermalWorst === c && c !== n1.worst) nameTd.append(el('span', { class: 'mark peak' }, 'Peak thermal'));
    tr.append(nameTd);
    tr.append(el('td', { class: 'num' }, kindLabel(c.kind)));
    tr.append(el('td', { class: 'num' }, peakText(c)));
    tr.append(el('td', { class: 'num' }, String(c.stages?.length ?? 0)));
    tr.append(el('td', { class: 'num' }, c.final?.ok ? fmt1(c.final.shedMW) : 'n/a'));
    tr.append(el('td', { class: 'num' }, c.final?.ok ? fmt1(c.final.criticalShedMW) : 'n/a'));
    const oc = el('td');
    oc.append(outcomeFor(c));
    tr.append(oc);
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  renderCaseDetail();
}

function renderCaseDetail() {
  const box = $('#caseDetail');
  if (!box) return;
  box.textContent = '';
  if (!caseSel) return;
  const c = report.n1?.cases?.find(x => x.kind === caseSel.kind && x.id === caseSel.id);
  if (!c) { caseSel = null; return; }
  box.append(el('h3', null, 'Selected case'));
  box.append(el('p', { class: 'case-name' }, `${c.name} outage`));
  const cols = el('div', { class: 'case-cols' });
  const blk = (title, pairs) => {
    const d = el('div');
    d.append(el('h4', null, title));
    d.append(dl(pairs));
    return d;
  };
  const islandText = p => p?.ok
    ? `${p.islands.filter(i => i.energized).length} of ${p.islands.length} energized` : 'no solve';
  const blackouts = p => p?.ok ? String(p.islands.filter(i => !i.energized).length) : 'n/a';
  const f = c.first, fin = c.final;
  cols.append(blk('Before protection', [
    ['Islands', islandText(f)],
    ['Dark islands', blackouts(f)],
    ['Shed', fmtMW(f?.shedMW)],
    ['Critical shed', fmtMW(f?.criticalShedMW)]
  ]));
  const seq = el('div');
  seq.append(el('h4', null, 'Trip sequence'));
  if (c.stages?.length) {
    const ol = el('ol', { class: 'stages' });
    for (const s of c.stages) {
      const li = el('li');
      const id = typeof s === 'string' ? s : s?.id;
      li.append(document.createTextNode(`${lineById.has(id) ? lineName(id) : (genById.get(id)?.name ?? id)} opens`));
      if (s && typeof s === 'object' && isNum(s.loading)) {
        li.append(document.createTextNode(` at ${loadingText(s.loading, true)}`));
      }
      ol.append(li);
    }
    seq.append(ol);
  } else {
    seq.append(el('p', { class: 'ins-empty' }, 'No further trips after the case.'));
  }
  cols.append(seq);
  cols.append(blk('After cascading trips', [
    ['Islands', islandText(fin)],
    ['Dark islands', blackouts(fin)],
    ['Shed', fmtMW(fin?.shedMW)],
    ['Critical shed', fmtMW(fin?.criticalShedMW)]
  ]));
  box.append(cols);
}

/* ---------- deck: 24-hour dispatch view ---------- */

function chartPoint(x, y) { return `${x.toFixed(2)} ${y.toFixed(2)}`; }

function renderDispatch() {
  const wrap = $('#chartWrap');
  const stats = $('#dispStats');
  const tableWrap = $('#dispWrap');
  wrap.textContent = '';
  stats.textContent = '';
  tableWrap.textContent = '';

  const rows = report.plan?.rows ?? [];
  const baseRows = report.baseline?.rows ?? [];
  const W = 720, H = 210, ML = 46, MR = 10, MT = 12, MB = 26;
  const iw = W - ML - MR, ih = H - MT - MB;
  const maxMW = Math.max(1e-6, ...rows.map(r => Math.max(r.demandMW ?? 0, r.servedMW ?? 0)),
    ...baseRows.map(r => r.demandMW ?? 0));
  const niceSteps = [5, 10, 20, 25, 50, 100, 200, 400];
  const step = niceSteps.find(s => maxMW / s <= 5) ?? 500;
  const yMax = Math.ceil(maxMW * 1.06 / step) * step;
  const X = h => ML + (h / 23) * iw;
  const Y = v => MT + ih - (v / yMax) * ih;

  const svg = se('svg', {
    viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `24-hour dispatch chart. Unserved energy ${fmtMWh(report.plan?.unservedMWh)}. Full data is in the hourly table.`
  });
  const g = se('g');
  for (let v = 0; v <= yMax; v += step) {
    g.append(se('line', { x1: ML, y1: Y(v), x2: W - MR, y2: Y(v), class: v === 0 ? 'chart-axis' : 'chart-grid' }));
    g.append(se('text', { x: ML - 6, y: Y(v) + 3, 'text-anchor': 'end', class: 'chart-tick' }, String(v)));
  }
  for (const h of [0, 6, 12, 18, 23]) {
    g.append(se('text', { x: X(h), y: H - 10, 'text-anchor': 'middle', class: 'chart-tick' }, `${h}:00`));
  }
  g.append(se('text', { x: 8, y: MT - 2, class: 'chart-tick' }, 'MW'));

  if (rows.length) {
    const demandPts = rows.map(r => chartPoint(X(r.hour), Y(r.demandMW))).join(' ');
    const servedPts = rows.map(r => chartPoint(X(r.hour), Y(r.servedMW))).join(' ');
    g.append(se('polygon', { class: 'chart-shedband', points: `${demandPts} ${[...rows].reverse().map(r => chartPoint(X(r.hour), Y(r.servedMW))).join(' ')}` }));
    g.append(se('polyline', { class: 'chart-demand', points: demandPts }));
    g.append(se('polygon', { class: 'chart-served', points: `${servedPts} ${X(23).toFixed(2)} ${Y(0).toFixed(2)} ${X(0).toFixed(2)} ${Y(0).toFixed(2)}` }));
    const disPts = rows.map(r => chartPoint(X(r.hour), Y(r.dischargeMW ?? 0))).join(' ');
    g.append(se('polyline', { class: 'chart-discharge', points: disPts }));
    if (baseRows.length === rows.length) {
      const basePts = baseRows.map(r => chartPoint(X(r.hour), Y(r.servedMW))).join(' ');
      g.append(se('polyline', { class: 'chart-base', points: basePts }));
    }
    g.append(se('line', { class: 'chart-now', x1: X(hour), y1: MT, x2: X(hour), y2: MT + ih }));
  }
  svg.append(g);
  wrap.append(svg);

  const legend = el('div', { class: 'chart-legend' });
  const item = (cls, label) => {
    const s = el('span');
    s.append(el('i', { class: `lsw ${cls}`, 'aria-hidden': 'true' }), document.createTextNode(label));
    return s;
  };
  legend.append(
    item('lsw-demand', 'Demand'),
    item('lsw-served', 'Served'),
    item('lsw-shed', 'Shed band'),
    item('lsw-dis', 'Battery discharge'),
    item('lsw-base', 'Preset served')
  );
  wrap.append(legend);

  // Stat cards.
  const plan = report.plan, base = report.baseline, cmp = report.comparison;
  const grid = el('div', { class: 'stats' });
  const stat = (k, v, d) => {
    const s = el('div', { class: 'stat' });
    s.append(el('div', { class: 'k' }, k), el('div', { class: 'v' }, v));
    if (d) s.append(el('div', { class: 'd' }, d));
    return s;
  };
  if (plan) {
    const deltaNote = isNum(cmp?.avoidedMWh)
      ? `preset ${fmtMWh((plan.unservedMWh ?? 0) + cmp.avoidedMWh)}` : (base ? `preset ${fmtMWh(base.unservedMWh)}` : null);
    grid.append(
      stat('Unserved energy', fmtMWh(plan.unservedMWh), deltaNote),
      stat('Critical uptime', fmtFrac(plan.criticalUptime), base ? `preset ${fmtFrac(base.criticalUptime)}` : null),
      stat('Critical service', fmtFrac(plan.criticalService), base ? `preset ${fmtFrac(base.criticalService)}` : null),
      stat('Daily pre-trip peak', isNum(dayWorstLoading(plan)) ? loadingText(dayWorstLoading(plan), dayWorstLoading(plan) > 1) : 'n/a')
    );
  }
  stats.append(grid);
  if (cmp) {
    const cap = el('p', { class: 'delta-cap' });
    cap.append(document.createTextNode('Against preset investments: '));
    const parts = [];
    if (isNum(cmp.avoidedMWh)) {
      const s = el('span', { class: cmp.avoidedMWh > 0 ? 'pos' : cmp.avoidedMWh < 0 ? 'neg' : '' }, avoidedText(cmp.avoidedMWh));
      cap.append(s);
      parts.push(1);
    }
    if (isNum(cmp.uptimeDelta)) cap.append(document.createTextNode(`${parts.length ? '; ' : ''}critical uptime ${fmtPts(cmp.uptimeDelta)}`));
    if (isNum(cmp.worstLoadingDrop)) cap.append(document.createTextNode(`${cmp.uptimeDelta != null || parts.length ? '; ' : ''}${worstN1Text(cmp.worstLoadingDrop)}`));
    if (!cap.childNodes.length || cap.textContent.endsWith(': ')) cap.append(document.createTextNode('no measurable difference'));
    stats.append(cap);
  }

  // Hourly table (keyboard and AT equivalent of the chart).
  const table = el('table', { class: 'data' });
  const thead = el('thead');
  const htr = el('tr');
  for (const h of ['Hour', 'Demand MW', 'Served MW', 'Shed MW', 'Crit shed MW', 'Chg MW', 'Dis MW', 'SoC end MWh', 'Trips', 'Pre-trip peak']) {
    htr.append(el('th', { scope: 'col' }, h));
  }
  thead.append(htr);
  table.append(thead);
  const tbody = el('tbody');
  for (const r of rows) {
    const tr = el('tr');
    if (r.hour === hour) tr.classList.add('is-sel');
    const htd = el('td');
    const hb = el('button', { type: 'button', class: 'hour-btn', 'data-action': `hour:${r.hour}` }, hh(r.hour));
    hb.setAttribute('aria-label', `Jump to hour ${hh(r.hour)}`);
    hb.addEventListener('click', () => commitHour(r.hour));
    htd.append(hb);
    tr.append(htd);
    tr.append(el('td', { class: 'num' }, fmt1(r.demandMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.servedMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.shedMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.criticalShedMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.chargeMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.dischargeMW)));
    tr.append(el('td', { class: 'num' }, fmt1(r.socEndMWh)));
    tr.append(el('td', { class: 'num' }, String(r.cascadeTrips ?? 0)));
    tr.append(el('td', { class: 'num' }, isNum(r.peakLoading) ? loadingText(r.peakLoading, r.peakLoading > 1) : 'No online branch'));
    tbody.append(tr);
  }
  table.append(tbody);
  tableWrap.append(table);
}

/* ---------- deck: resilience view ---------- */

function resCompute() {
  if (!resCache.has(resHazard)) resCache.set(resHazard, compareInvestments(resHazard));
  return resCache.get(resHazard);
}

const fmtPct = v => isNum(v) ? `${(v * 100).toFixed(1)}%` : 'n/a';
const fmtSigned = (v, digits = 1) => isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(digits)}` : 'n/a';

function deltaCell(v, digits = 1, unit = '') {
  if (!isNum(v)) return el('span', null, 'n/a');
  const s = el('span', { class: v > 0 ? 'pos' : v < 0 ? 'neg' : '' }, `${fmtSigned(v, digits)}${unit}`);
  return s;
}

function buildHazardRow() {
  const row = $('#hazardRow');
  row.textContent = '';
  for (const hz of HAZARDS) {
    const b = el('button', {
      type: 'button', 'data-action': `hazard:${hz.id}`,
      'aria-pressed': String(hz.id === resHazard), title: hz.description,
    }, hz.name);
    b.addEventListener('click', () => {
      if (resHazard === hz.id) return;
      resHazard = hz.id;
      renderResilience();
      updateHash();
      announce(`Hazard ${hz.name}`);
    });
    row.append(b);
  }
}

function renderComparator(cmp) {
  const wrap = $('#resWrap');
  const note = $('#resNote');
  wrap.textContent = '';
  const affordable = def => def.capexMillions <= resBudget;

  const table = el('table', { class: 'data' });
  table.append(el('caption', null,
    `${cmp.hazard.name} · ${cmp.hazard.windowText}. Deltas compare each intervention with the baseline grid at the same load and weather.`));
  const thead = el('thead');
  const htr = el('tr');
  for (const h of ['Intervention', 'Capex', 'Unserved MWh', 'Avoided MWh', 'Crit uptime', 'Crit MWh avoided',
    'Cust-hrs avoided', 'Cust-hrs/$1M', 'Peak margin', 'Cascade trips', 'N-2 crit pairs']) {
    htr.append(el('th', { scope: 'col' }, h));
  }
  thead.append(htr);
  table.append(thead);
  const tbody = el('tbody');

  for (const run of cmp.runs) {
    const m = run.metrics, d = run.delta, isBase = run.def.id === 'baseline';
    const tr = el('tr');
    if (!affordable(run.def)) tr.classList.add('is-unaffordable');
    const nameTd = el('td');
    const btn = el('button', {
      type: 'button', class: `iv-btn${resIntervention === run.def.id ? ' is-sel' : ''}`,
      'data-action': `iv:${run.def.id}`, 'aria-pressed': String(resIntervention === run.def.id),
      title: `${run.def.description} Select to draw this run on the survival timeline.`,
    });
    btn.append(el('span', { class: 'iv-dot', 'aria-hidden': 'true' }), document.createTextNode(run.def.name));
    btn.addEventListener('click', () => {
      resIntervention = run.def.id;
      renderResilience();
      updateHash();
      announce(`${run.def.name} drawn on the survival timeline`);
    });
    nameTd.append(btn);
    if (!affordable(run.def)) nameTd.append(el('span', { class: 'mark peak' }, 'over cap'));
    tr.append(nameTd);

    const capex = el('td', { class: 'num' });
    capex.append(el('span', { class: 'capex-badge' }, run.def.capexMillions ? `$${run.def.capexMillions.toFixed(1)}M` : '$0.0M'));
    tr.append(capex);
    tr.append(el('td', { class: 'num' }, m ? fmt1(m.unservedMWh) : 'fail'));
    const tdAvoid = el('td', { class: 'num' });
    tdAvoid.append(isBase ? el('span', null, 'base') : deltaCell(d?.unservedReductionMWh, 1, ''));
    tr.append(tdAvoid);
    const tdUp = el('td', { class: 'num' });
    tdUp.append(document.createTextNode(m ? fmtPct(m.criticalUptime) : 'n/a'));
    if (!isBase && isNum(d?.uptimeDelta)) tdUp.append(el('span', { class: d.uptimeDelta > 0 ? ' pos' : d.uptimeDelta < 0 ? ' neg' : '' }, ` ${fmtPts(d.uptimeDelta)}`));
    tr.append(tdUp);
    const tdMwh = el('td', { class: 'num' });
    tdMwh.append(isBase ? el('span', null, 'base') : deltaCell(d?.criticalMWhAvoided, 1));
    tr.append(tdMwh);
    const tdHrs = el('td', { class: 'num' });
    tdHrs.append(isBase ? el('span', null, 'base') : deltaCell(d?.criticalCustomerHoursAvoided, 0));
    tr.append(tdHrs);
    tr.append(el('td', { class: 'num' }, isBase ? 'base' : isNum(d?.savedPerMillion) ? d.savedPerMillion.toFixed(2) : 'n/a'));
    const tdMar = el('td', { class: 'num' });
    tdMar.append(document.createTextNode(m ? fmtPct(m.peakMargin) : 'n/a'));
    if (!isBase && isNum(d?.marginDeltaPts)) tdMar.append(el('span', { class: d.marginDeltaPts > 0 ? ' pos' : d.marginDeltaPts < 0 ? ' neg' : '' }, ` ${fmtPts(d.marginDeltaPts)}`));
    tr.append(tdMar);
    tr.append(el('td', { class: 'num' }, m ? `${m.cascadeTrips}${!isBase && d ? ` (${d.containment} contained)` : ''}` : 'n/a'));
    const tdN2 = el('td', { class: 'num' }, run.n2 ? `${run.n2.criticalLoss}/${run.n2.total}` : 'n/a');
    if (run.n2?.paradox) {
      tdN2.title = `${run.n2.paradox} induced-islanding pair(s): a second fault sheds less than the worse of its two single faults`;
      tdN2.append(el('span', { class: 'lim-note' }, ` (${run.n2.paradox} iso)`));
    }
    tr.append(tdN2);
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);

  note.textContent = '';
  note.append(document.createTextNode(
    `${cmp.hazard.description} N-2 pairs are evaluated at ${hh(cmp.scenario.focusHour)}; `
    + '"critical pairs" lose tier-1 demand. Pair totals differ between interventions because islanding and undergrounding change the in-service asset count. '
    + '"iso" marks pairs where a second fault sheds less than the worse of its two single faults (induced islanding). '));
  note.append(el('span', { class: 'lim-note' }, `${CAPEX_NOTE} ${CUSTOMER_NOTE}`));
}

function renderSocTimeline(cmp) {
  const wrap = $('#socWrap');
  const stats = $('#socStats');
  const tableWrap = $('#socWrapTable');
  wrap.textContent = '';
  stats.textContent = '';
  tableWrap.textContent = '';

  const base = cmp.runs[0];
  const pick = cmp.runs.find(r => r.def.id === resIntervention) ?? base;
  const sel = pick.day?.rows?.length ? pick : base;
  const rowsB = base.day.rows, rowsS = sel.day.rows;
  const capB = base.options.batteryMWh || 0, capS = sel.options.batteryMWh || 0;

  const W = 720, H = 252, ML = 46, MR = 46, MT = 14, MB = 26;
  const iw = W - ML - MR, ih = H - MT - MB;
  const maxMW = Math.max(1e-6,
    ...rowsB.map(r => Math.max(r.demandMW, r.generationMW ?? 0)),
    ...rowsS.map(r => Math.max(r.demandMW, r.generationMW ?? 0, r.dischargeMW)));
  const niceSteps = [5, 10, 20, 25, 50, 100, 200, 400];
  const step = niceSteps.find(s => maxMW / s <= 5) ?? 500;
  const yMax = Math.ceil(maxMW * 1.06 / step) * step;
  const X = h => ML + ((h + 0.5) / 24) * iw;
  const X0 = h => ML + (h / 24) * iw;
  const Y = v => MT + ih - (v / yMax) * ih;
  const Yp = f => MT + ih - f * ih;

  const svg = se('svg', {
    viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': `24-hour survival timeline under ${cmp.hazard.name}. Baseline grid compared with ${sel.def.name}.`,
  });
  const g = se('g');
  for (let v = 0; v <= yMax; v += step) {
    g.append(se('line', { x1: ML, y1: Y(v), x2: W - MR, y2: Y(v), class: v === 0 ? 'chart-axis' : 'chart-grid' }));
    g.append(se('text', { x: ML - 6, y: Y(v) + 3, 'text-anchor': 'end', class: 'chart-tick' }, String(v)));
  }
  for (const p of [0, 25, 50, 75, 100]) {
    g.append(se('text', { x: W - MR + 8, y: Yp(p / 100) + 3, 'text-anchor': 'start', class: 'chart-tick-soc' }, `${p}%`));
  }
  for (const h of [0, 6, 12, 18, 23]) {
    g.append(se('text', { x: X0(h), y: H - 10, 'text-anchor': 'middle', class: 'chart-tick' }, `${h}:00`));
  }
  g.append(se('text', { x: 8, y: MT - 2, class: 'chart-tick' }, 'MW'));
  g.append(se('text', { x: W - 40, y: MT - 2, class: 'chart-tick-soc' }, 'SoC'));
  if (capB || capS) {
    g.append(se('line', { class: 'soc-floor', x1: ML, y1: Yp(0.10), x2: W - MR, y2: Yp(0.10) }));
    g.append(se('text', { x: ML + 4, y: Yp(0.10) - 4, class: 'soc-tag' }, '10% reserve floor'));
  }

  const pts = (rows, f, mapX = X, mapY = Y) => rows.map(r => chartPoint(mapX(r.hour), mapY(f(r)))).join(' ');
  g.append(se('polyline', { class: 'soc-demand-base', points: pts(rowsB, r => r.demandMW) }));
  g.append(se('polyline', { class: 'soc-gen-base', points: pts(rowsB, r => r.generationMW ?? 0) }));
  const genPts = pts(rowsS, r => r.generationMW ?? 0);
  g.append(se('polygon', { class: 'soc-gen', points: `${genPts} ${X(23).toFixed(2)} ${Y(0).toFixed(2)} ${X(0).toFixed(2)} ${Y(0).toFixed(2)}` }));
  g.append(se('polyline', { class: 'soc-demand', points: pts(rowsS, r => r.demandMW) }));
  g.append(se('polygon', { class: 'soc-shed',
    points: `${pts(rowsS, r => r.demandMW)} ${[...rowsS].reverse().map(r => chartPoint(X(r.hour), Y(r.servedMW))).join(' ')}` }));
  g.append(se('polyline', { class: 'soc-ren', points: pts(rowsS, r => r.renewableMW ?? 0) }));
  g.append(se('polyline', { class: 'soc-dis', points: pts(rowsS, r => r.dischargeMW) }));
  if (capB) g.append(se('polyline', { class: 'soc-soc-base', points: pts(rowsB, r => r.socEndMWh / capB, X, Yp) }));
  if (capS) g.append(se('polyline', { class: 'soc-soc', points: pts(rowsS, r => r.socEndMWh / capS, X, Yp) }));

  for (const [rows, cap, cls, tag] of [[rowsB, capB, 'soc-exh', 'baseline'], [rowsS, capS, 'soc-exh', sel.def.id]]) {
    if (!cap) continue;
    const m = (rows === rowsB ? base : sel).metrics;
    if (m?.exhaustHour === null || m?.exhaustHour === undefined) continue;
    g.append(se('rect', { class: 'soc-exh-fill', x: X0(m.exhaustHour), y: MT, width: X0(24) - X0(m.exhaustHour), height: ih }));
    g.append(se('line', { class: cls, x1: X0(m.exhaustHour), y1: MT, x2: X0(m.exhaustHour), y2: MT + ih }));
    g.append(se('text', { x: Math.min(X0(m.exhaustHour) + 4, W - MR - 70), y: MT + ih - 6, class: 'soc-tag' },
      `${tag === 'baseline' ? 'Baseline' : 'Selected'} reserve floor ${hh(m.exhaustHour)}`));
  }
  g.append(se('line', { class: 'soc-now', x1: X(hour), y1: MT, x2: X(hour), y2: MT + ih }));
  svg.append(g);
  wrap.append(svg);

  const ui = el('div', { class: 'soc-ui' });
  for (let h = 0; h < 24; h++) {
    const b = el('button', {
      type: 'button', class: 'soc-hour-btn', 'data-action': `hour:${h}`,
      'aria-label': `Hour ${hh(h)}: baseline shed ${fmt1(rowsB[h]?.shedMW)} MW${capB ? `, baseline SoC ${fmtPct(rowsB[h]?.socEndMWh / capB)}` : ''}; selected shed ${fmt1(rowsS[h]?.shedMW)} MW${capS ? `, selected SoC ${fmtPct(rowsS[h]?.socEndMWh / capS)}` : ''}`,
    });
    b.style.left = `${(X(h) / W) * 100}%`;
    b.style.width = `${(iw / 24 / W) * 100}%`;
    b.title = `${hh(h)}, jump to this hour`;
    b.addEventListener('click', () => commitHour(h));
    ui.append(b);
  }
  wrap.append(ui);

  const legend = el('div', { class: 'chart-legend' });
  const item = (cls, label) => {
    const s = el('span');
    s.append(el('i', { class: `lsw ${cls}`, 'aria-hidden': 'true' }), document.createTextNode(label));
    return s;
  };
  legend.append(
    item('lsw-demand', 'Demand (selected)'),
    item('lsw-gen', 'Generation (selected)'),
    item('lsw-ren', 'Renewables (selected)'),
    item('lsw-dis', 'Battery discharge (selected)'),
    item('lsw-shed', 'Shed band'),
    item('lsw-soc', `SoC (${sel.def.id})`),
    item('lsw-socbase', 'Baseline series'),
    item('lsw-exh', 'Reserve floor hit')
  );
  wrap.append(legend);

  const stat = (k, v, d) => {
    const s = el('div', { class: 'stat' });
    s.append(el('div', { class: 'k' }, k), el('div', { class: 'v' }, v));
    if (d) s.append(el('div', { class: 'd' }, d));
    return s;
  };
  const exh = (run, cap) => !cap ? 'no storage'
    : run.metrics?.exhaustHour === null || run.metrics?.exhaustHour === undefined ? 'reserve holds 24h'
      : `floor hit ${hh(run.metrics.exhaustHour)}`;
  const grid = el('div', { class: 'stats' });
  grid.append(
    stat('Baseline reserve', exh(base, capB), capB ? `${fmt1(capB)} MWh nameplate` : 'baseline carries no battery'),
    stat(`${sel.def.name} reserve`, exh(sel, capS), capS ? `${fmt1(capS)} MWh nameplate` : 'no battery in this measure'),
    stat('Unserved energy', fmtMWh(sel.metrics?.unservedMWh), `baseline ${fmtMWh(base.metrics?.unservedMWh)}`),
    stat('Critical uptime', fmtPct(sel.metrics?.criticalUptime), `baseline ${fmtPct(base.metrics?.criticalUptime)}`)
  );
  stats.append(grid);

  const table = el('table', { class: 'data' });
  const thead = el('thead');
  const htr = el('tr');
  for (const h of ['Hour', 'Base shed MW', 'Base SoC', 'Sel shed MW', 'Sel dis MW', 'Sel SoC', 'Sel SoC %']) {
    htr.append(el('th', { scope: 'col' }, h));
  }
  thead.append(htr);
  table.append(thead);
  const tbody = el('tbody');
  for (let h = 0; h < 24; h++) {
    const tr = el('tr');
    if (h === hour) tr.classList.add('is-sel');
    tr.append(el('td', null, hh(h)));
    tr.append(el('td', { class: 'num' }, fmt1(rowsB[h]?.shedMW)));
    tr.append(el('td', { class: 'num' }, capB ? fmtPct(rowsB[h]?.socEndMWh / capB) : 'n/a'));
    tr.append(el('td', { class: 'num' }, fmt1(rowsS[h]?.shedMW)));
    tr.append(el('td', { class: 'num' }, fmt1(rowsS[h]?.dischargeMW)));
    tr.append(el('td', { class: 'num' }, capS ? fmt1(rowsS[h]?.socEndMWh) : 'n/a'));
    tr.append(el('td', { class: 'num' }, capS ? fmtPct(rowsS[h]?.socEndMWh / capS) : 'n/a'));
    tbody.append(tr);
  }
  table.append(tbody);
  tableWrap.append(table);
}

function renderSelfTests() {
  const list = $('#selftestList');
  const sum = $('#selftestSum');
  list.textContent = '';
  if (!selftestResult) {
    sum.textContent = 'Not run yet';
    sum.removeAttribute('class');
    return;
  }
  const r = selftestResult;
  sum.textContent = r.ok ? `${r.pass} of ${r.checks.length} checks pass` : `${r.fail} of ${r.checks.length} checks failing`;
  sum.className = r.ok ? 'ok' : 'bad';
  for (const c of r.checks) {
    const li = el('li', { class: c.ok ? '' : 'is-fail' });
    li.append(el('span', { class: `st-tag ${c.ok ? 'st-pass' : 'st-fail'}` }, c.ok ? 'PASS' : 'FAIL'));
    const body = el('span');
    body.append(document.createTextNode(c.name));
    if (c.detail) body.append(el('div', { class: 'st-detail' }, c.detail));
    li.append(body);
    list.append(li);
  }
}

let selftestScheduled = false;

function renderResilience() {
  const cmp = resCompute();
  if (!selftestResult && !selftestScheduled) {
    selftestScheduled = true;
    setTimeout(() => {
      selftestResult = runSelfTests();
      if (view === 'resilience') renderSelfTests();
    }, 50);
  }
  for (const b of document.querySelectorAll('#hazardRow button[data-action]')) {
    b.setAttribute('aria-pressed', String(b.dataset.action === `hazard:${resHazard}`));
  }
  $('#budgetOut').textContent = `$${resBudget.toFixed(1)}M`;
  const range = $('#budgetRange');
  if (document.activeElement !== range) range.value = String(resBudget);
  if (!cmp.ok || !cmp.runs.length || !cmp.runs[0].day?.rows?.length) {
    $('#resWrap').textContent = '';
    $('#resWrap').append(el('p', { class: 'res-note' }, `Comparison failed: ${cmp.reason ?? 'a run did not solve'}`));
    $('#resNote').textContent = '';
    $('#socWrap').textContent = '';
    $('#socStats').textContent = '';
    $('#socWrapTable').textContent = '';
    renderSelfTests();
    return;
  }
  renderComparator(cmp);
  renderSocTimeline(cmp);
  renderSelfTests();
}

/* ---------- controls ---------- */

function buildOverrides() {
  const groups = $('#ovGroups');
  groups.textContent = '';

  const loadG = el('div', { class: 'ov-group' });
  loadG.append(el('h3', null, 'Bus loads, reference MW'));
  const loadRow = el('div', { class: 'ov-row' });
  for (const bus of scenario.buses) {
    const item = el('label', { class: 'ov-item' });
    item.append(el('span', null, bus.name));
    const input = el('input', {
      type: 'number', min: '0', max: '500', step: '0.5', inputmode: 'decimal',
      'data-action': `load:${bus.id}`,
      'aria-label': `Load edit for ${bus.name}, scheduled ${fmt1(bus.loadMW)} MW`,
      placeholder: fmt1(bus.loadMW)
    });
    input.addEventListener('change', () => commitLoadEdit(bus, input));
    const flag = el('span', { class: 'edited', 'data-flag': `load:${bus.id}` }, '');
    item.append(input, flag);
    loadRow.append(item);
  }
  loadG.append(loadRow);
  groups.append(loadG);

  const mkSelectGroup = (title, items, mapKey, labelOf) => {
    const g = el('div', { class: 'ov-group' });
    g.append(el('h3', null, title));
    const row = el('div', { class: 'ov-row' });
    for (const it of items) {
      const item = el('label', { class: 'ov-item' });
      item.append(el('span', null, labelOf(it)));
      const sel = el('select', { 'data-action': `ov:${it.id}`, 'aria-label': `Override for ${labelOf(it)}` });
      for (const [v, t] of [['', 'Scheduled'], ['off', 'Tripped'], ['on', 'Restored']]) {
        sel.append(el('option', { value: v }, t));
      }
      sel.addEventListener('change', () => {
        // Read the map off the live options object; reset/scenario changes replace it.
        const map = options[mapKey];
        if (sel.value === '') delete map[it.id];
        else map[it.id] = sel.value === 'on';
        commitOptions(`${labelOf(it)} ${sel.value === '' ? 'returned to schedule' : sel.value === 'off' ? 'tripped' : 'restored'}`);
      });
      item.append(sel);
      row.append(item);
    }
    g.append(row);
    return g;
  };
  groups.append(mkSelectGroup('Lines', scenario.lines, 'lineOverrides', l => l.name ?? l.id));
  groups.append(mkSelectGroup('Generators', scenario.generators, 'generatorOverrides', g2 => g2.name ?? g2.id));
}

function syncControls() {
  const set = (input, val) => { if (document.activeElement !== input) input.value = val; };
  const sel = $('#scenarioSel');
  if (sel.value !== String(scenario.id)) sel.value = String(scenario.id);
  $('#scenarioDesc').textContent = scenario.description ?? '';
  set($('#hourRange'), String(hour));
  set($('#hourNum'), String(hour));
  $('#hourOut').textContent = hh(hour);
  $('#optWeatherize').checked = options.weatherize === true;
  $('#optIsland').checked = options.islandHospital === true;
  $('#optDR').checked = options.demandResponse === true;
  set($('#optBattMW'), isNum(options.batteryMW) ? String(options.batteryMW) : '');
  set($('#optBattMWh'), isNum(options.batteryMWh) ? String(options.batteryMWh) : '');
  $('#csvDispatch').disabled = $('#csvN1').disabled = $('#auditBtn').disabled = !report.ok;

  // Overrides drawer sync.
  for (const bus of scenario.buses) {
    const input = $(`#ovGroups [data-action="load:${bus.id}"]`);
    if (input) {
      const cur = options.loadEdits[bus.id];
      if (document.activeElement !== input) input.value = isNum(cur) ? String(cur) : '';
      const flag = $(`#ovGroups [data-flag="load:${bus.id}"]`);
      if (flag) flag.textContent = isNum(cur) ? 'edited' : '';
    }
  }
  for (const l of scenario.lines) {
    const s = $(`#ovGroups [data-action="ov:${l.id}"]`);
    if (s) { const v = options.lineOverrides[l.id]; s.value = v === true ? 'on' : v === false ? 'off' : ''; }
  }
  for (const g of scenario.generators) {
    const s = $(`#ovGroups [data-action="ov:${g.id}"]`);
    if (s) { const v = options.generatorOverrides[g.id]; s.value = v === true ? 'on' : v === false ? 'off' : ''; }
  }
  const n = Object.keys(options.loadEdits ?? {}).length
    + Object.keys(options.lineOverrides ?? {}).length
    + Object.keys(options.generatorOverrides ?? {}).length;
  $('#ovCount').textContent = n ? `(${n} active)` : '';

  for (const b of document.querySelectorAll('.view-switch [data-view]')) {
    b.setAttribute('aria-pressed', b.dataset.view === view ? 'true' : 'false');
  }
  $('#view-network').hidden = view !== 'network';
  $('#view-n1').hidden = view !== 'n1';
  $('#view-dispatch').hidden = view !== 'dispatch';
  $('#view-resilience').hidden = view !== 'resilience';
}

/* ---------- print brief ---------- */

function renderPrint() {
  const root = $('#print-brief');
  root.textContent = '';
  root.append(el('h1', null, 'GridShield resilience brief'));
  const stamp = new Date();
  root.append(el('p', { class: 'meta' }, `${scenario.name} · hour ${hh(hour)} · generated ${stamp.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })} · synthetic grid`));

  root.append(el('h2', null, 'Scenario'));
  root.append(el('p', null, scenario.description ?? ''));
  if (scenario.event) root.append(el('p', null, `Event: ${scenario.event}`));

  root.append(el('h2', null, 'Operating controls'));
  const ul = el('ul');
  const li = t => ul.append(el('li', null, t));
  li(`Weatherize gas units: ${options.weatherize ? 'on' : 'off'}`);
  li(`Island hospital feeder: ${options.islandHospital ? 'on' : 'off'}`);
  li(`Demand response: ${options.demandResponse ? 'on' : 'off'}`);
  li(`Battery: ${fmt1(options.batteryMW)} MW / ${fmt1(options.batteryMWh)} MWh`);
  const trips = [
    ...Object.entries(options.lineOverrides ?? {}).map(([id, v]) => `${lineName(id)} ${v ? 'restored' : 'tripped'}`),
    ...Object.entries(options.generatorOverrides ?? {}).map(([id, v]) => `${genName(id)} ${v ? 'restored' : 'tripped'}`)
  ];
  li(`Manual line/generator overrides: ${trips.length ? trips.join(', ') : 'none'}`);
  const edits = Object.entries(options.loadEdits ?? {}).map(([id, v]) => `${busName(id)} ${fmt1(v)} MW`);
  li(`Bus load edits: ${edits.length ? edits.join(', ') : 'none'}`);
  root.append(ul);

  const p = report.point, f = report.cascade?.final;
  root.append(el('h2', null, `This hour, pre-protection vs after cascading trips`));
  const t1 = el('table');
  const tr1 = el('tr');
  for (const h of ['Measure', 'This dispatch', 'After cascading trips']) tr1.append(el('th', null, h));
  t1.append(tr1);
  const prow = (label, a, b) => {
    const tr = el('tr');
    tr.append(el('td', null, label), el('td', null, a), el('td', null, b));
    t1.append(tr);
  };
  const pk = peakLoadingOf(p), fk = peakLoadingOf(f);
  prow('Load served', p?.ok ? fmtMW(p.servedMW) : 'no solution', f?.ok ? fmtMW(f.servedMW) : 'n/a');
  prow('Load shed', p?.ok ? fmtMW(p.shedMW) : 'n/a', f?.ok ? fmtMW(f.shedMW) : 'n/a');
  prow('Critical shed', p?.ok ? fmtMW(p.criticalShedMW) : 'n/a', f?.ok ? fmtMW(f.criticalShedMW) : 'n/a');
  prow('Peak branch', pk ? `${lineName(pk.id)} ${loadingText(pk.loading, pk.overloaded)}` : 'none', fk ? `${lineName(fk.id)} ${loadingText(fk.loading, fk.overloaded)}` : 'none');
  prow('Cascading trips', String(report.cascade?.stages?.length ?? 0), report.cascade?.stages?.map(s => lineName(s.id)).join(', ') || 'none');
  root.append(t1);

  const plan = report.plan, cmp = report.comparison;
  root.append(el('h2', null, 'Day ledger'));
  if (plan) {
    const rows = plan.rows ?? [];
    const demandMWh = rows.reduce((a, r) => a + (r.demandMW ?? 0), 0);
    root.append(el('p', null, `Served ${fmtMWh(demandMWh - (plan.unservedMWh ?? 0))} of ${fmtMWh(demandMWh)}; unserved ${fmtMWh(plan.unservedMWh)}.`));
    root.append(el('p', null, `Critical uptime ${fmtFrac(plan.criticalUptime)}; critical service ${fmtFrac(plan.criticalService)}${isNum(dayWorstLoading(plan)) ? `; daily pre-trip peak ${loadingText(dayWorstLoading(plan), dayWorstLoading(plan) > 1)}` : ''}.`));
  }
  if (cmp) {
    const parts = [];
    if (isNum(cmp.avoidedMWh)) parts.push(avoidedText(cmp.avoidedMWh));
    if (isNum(cmp.uptimeDelta)) parts.push(`critical uptime ${fmtPts(cmp.uptimeDelta)}`);
    if (isNum(cmp.worstLoadingDrop)) parts.push(worstN1Text(cmp.worstLoadingDrop));
    root.append(el('p', null, `Against preset investments: ${parts.length ? parts.join('; ') : 'no measurable difference'}.`));
  }

  const cases = report.n1?.cases ?? [];
  root.append(el('h2', null, `Top N-1 cases at ${hh(hour)}`));
  if (cases.length) {
    const t2 = el('table');
    const hr = el('tr');
    for (const h of ['Case', 'Kind', 'First peak', 'Trips', 'Final shed MW', 'Critical shed MW']) hr.append(el('th', null, h));
    t2.append(hr);
    for (const c of cases.slice(0, 5)) {
      const tr = el('tr');
      tr.append(el('td', null, c.name), el('td', null, kindLabel(c.kind)),
        el('td', null, !c.first?.ok ? 'solve failed' : c.peak ? `${lineName(c.peak.id)} ${loadingText(c.peak.loading, c.peak.overloaded)}` : 'No online branch'),
        el('td', null, String(c.stages?.length ?? 0)),
        el('td', null, c.final?.ok ? fmt1(c.final.shedMW) : 'n/a'),
        el('td', null, c.final?.ok ? fmt1(c.final.criticalShedMW) : 'n/a'));
      t2.append(tr);
    }
    root.append(t2);
  } else {
    root.append(el('p', null, 'No cases evaluated.'));
  }

  root.append(el('h2', null, 'Limitations'));
  root.append(el('p', { class: 'lim' },
    `Synthetic ${scenario.buses.length}-bus feeder for practice and teaching. DC power-flow approximation, deterministic weather derates, and a simplified protection cascade. Not an engineering study of a real utility.`));
}

/* ---------- render root ---------- */

function renderAll() {
  // Rebuilt controls keep focus by stable data-action key.
  const prev = focusedAction();
  syncControls();
  renderBoardState();
  renderInspector();
  renderReport();
  renderTrace();
  if (view === 'n1') renderN1();
  if (view === 'dispatch') renderDispatch();
  if (view === 'resilience') renderResilience();
  renderPrint();
  restoreFocus(prev);
  updateHash();
}

/* ---------- exports ---------- */

function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function baseName() {
  return `gridshield-${scenario.id}-h${String(hour).padStart(2, '0')}`;
}

/* ---------- wiring ---------- */

function init() {
  applyHash(location.hash);
  indexScenario();
  reevaluate();

  const sel = $('#scenarioSel');
  for (const s of scenarios) sel.append(el('option', { value: String(s.id) }, s.name));
  sel.value = String(scenario.id);
  sel.addEventListener('change', () => setScenario(sel.value));

  const range = $('#hourRange'), num = $('#hourNum');
  range.addEventListener('input', () => commitHour(Number(range.value), true));
  range.addEventListener('change', () => announce(`Hour ${hh(hour)}`));
  // Typed hours are normalized in the box itself, so the field never shows a
  // value the dispatch is not using. A blank field restores the current hour.
  num.addEventListener('change', () => {
    const raw = num.value.trim();
    if (raw === '' || !isNum(Number(raw))) {
      num.value = String(hour);
      return;
    }
    const next = Math.min(23, Math.max(0, Math.round(Number(raw))));
    num.value = String(next);
    commitHour(next);
  });
  $('#prevHour').addEventListener('click', () => stepHour(-1));
  $('#nextHour').addEventListener('click', () => stepHour(1));

  for (const b of document.querySelectorAll('.view-switch [data-view]')) {
    b.addEventListener('click', () => {
      if (b.dataset.view === view) return;
      view = b.dataset.view;
      // N-1 and dispatch surface their table directly under the rail; the
      // network view keeps the deck after the map.
      promoteDeck();
      if (view === 'n1') renderN1();
      if (view === 'dispatch') renderDispatch();
      if (view === 'resilience') renderResilience();
      syncControls();
      updateHash();
      announce(`View: ${b.textContent}`);
    });
  }

  $('#optWeatherize').addEventListener('change', e => {
    options.weatherize = e.target.checked;
    commitOptions(`Weatherize gas units ${options.weatherize ? 'on' : 'off'}`);
  });
  $('#optIsland').addEventListener('change', e => {
    options.islandHospital = e.target.checked;
    commitOptions(`Island hospital feeder ${options.islandHospital ? 'on' : 'off'}`);
  });
  $('#optDR').addEventListener('change', e => {
    options.demandResponse = e.target.checked;
    commitOptions(`Demand response ${options.demandResponse ? 'on' : 'off'}`);
  });
  // Blank reads as zero; out-of-range clamps and writes the value back.
  $('#optBattMW').addEventListener('change', e => {
    const raw = e.target.value.trim();
    const n = raw === '' ? 0 : Number(raw);
    const v = isNum(n) ? Math.min(500, Math.max(0, n)) : 0;
    if (raw !== '' && v !== n) e.target.value = String(v);
    options.batteryMW = v;
    commitOptions(`Battery power ${fmt1(v)} MW`);
  });
  $('#optBattMWh').addEventListener('change', e => {
    const raw = e.target.value.trim();
    const n = raw === '' ? 0 : Number(raw);
    const v = isNum(n) ? Math.min(1000, Math.max(0, n)) : 0;
    if (raw !== '' && v !== n) e.target.value = String(v);
    options.batteryMWh = v;
    commitOptions(`Battery energy ${fmt1(v)} MWh`);
  });
  $('#resetBtn').addEventListener('click', resetControls);

  // On touch the hour strips are narrow, so the strip itself is the target:
  // a tap anywhere maps its x position to that hour. Each column stays a
  // keyboard stop, and clicks on one keep using its own handler.
  const strip = $('#traceStrip');
  strip.addEventListener('click', event => {
    if (event.target.closest('.tcol')) return;
    const rect = strip.getBoundingClientRect();
    if (!rect.width) return;
    commitHour(Math.min(23, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * 24))));
  });
  const socWrap = $('#socWrap');
  socWrap.addEventListener('click', event => {
    if (event.target.closest('.soc-hour-btn')) return;
    const buttons = [...socWrap.querySelectorAll('.soc-hour-btn')];
    if (!buttons.length) return;
    let best = buttons[0];
    let bestDistance = Infinity;
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      const distance = Math.abs(rect.left + rect.width / 2 - event.clientX);
      if (distance < bestDistance) { bestDistance = distance; best = button; }
    }
    best.click();
  });

  $('#csvDispatch').addEventListener('click', () => {
    download(`${baseName()}-dispatch.csv`, dispatchCSV(report), 'text/csv;charset=utf-8');
    announce('Dispatch CSV downloaded');
  });
  $('#csvN1').addEventListener('click', () => {
    download(`${baseName()}-n1.csv`, contingencyCSV(report), 'text/csv;charset=utf-8');
    announce('N-1 cases CSV downloaded');
  });
  $('#auditBtn').addEventListener('click', async () => {
    const name = baseName(); // capture before the await; scenario/hour may move on
    try {
      const json = await auditBundle(scenario, options, report);
      download(`${name}-audit.json`, json, 'application/json;charset=utf-8');
      announce('Audit bundle downloaded');
    } catch {
      announce('Audit bundle failed');
    }
  });
  $('#briefBtn').addEventListener('click', () => window.print());
  window.addEventListener('beforeprint', renderPrint);

  /* ---- resilience workbench wiring ---- */
  buildHazardRow();
  $('#budgetRange').addEventListener('input', e => {
    const n = Number(e.target.value);
    if (!isNum(n)) return;
    resBudget = Math.min(15, Math.max(0, n));
    $('#budgetOut').textContent = `$${resBudget.toFixed(1)}M`;
    renderComparator(resCompute());
    updateHash();
  });
  $('#resJsonBtn').addEventListener('click', () => {
    download(`gridshield-resilience-${resHazard}.json`, resilienceJSON(resCompute()), 'application/json;charset=utf-8');
    announce('Checksummed resilience JSON downloaded');
  });
  $('#resCsvBtn').addEventListener('click', () => {
    download(`gridshield-resilience-${resHazard}.csv`, resilienceCSV(resCompute()), 'text/csv;charset=utf-8');
    announce('Checksummed resilience CSV downloaded');
  });
  $('#resMdBtn').addEventListener('click', () => {
    download(`gridshield-resilience-${resHazard}.md`, resilienceMarkdown(resCompute()), 'text/markdown;charset=utf-8');
    announce('Checksummed Markdown report downloaded');
  });
  $('#verifyBtn').addEventListener('click', () => {
    const out = $('#verifyOut');
    const v = verifySignedText($('#verifyText').value);
    out.textContent = '';
    out.className = v.ok ? 'ok' : 'bad';
    if (v.ok) {
      out.append(document.createTextNode(`DIGEST OK · ${v.kind} export · sha256 `),
        el('span', { class: 'digest' }, `${v.sha256.slice(0, 24)}…`));
      announce('Export digest matches its contents');
    } else if (v.reason === 'modified') {
      out.append(document.createTextNode('DIGEST MISMATCH · stored '),
        el('span', { class: 'digest' }, `${v.sha256.slice(0, 16)}…`),
        document.createTextNode(' recomputed '),
        el('span', { class: 'digest' }, `${v.recomputed.slice(0, 16)}…`));
      announce('Export digest does not match: contents were modified');
    } else {
      out.textContent = `Cannot check digest: ${v.reason}`;
      announce('Digest check failed');
    }
  });
  $('#selftestBtn').addEventListener('click', () => {
    selftestResult = runSelfTests();
    renderSelfTests();
    announce(`Self-tests: ${selftestResult.pass} of ${selftestResult.checks.length} pass`);
  });
  window.addEventListener('hashchange', applyStateFromHash);

  // Opt-in hour stepping: [ and ], enabled by the checkbox in the rail.
  document.addEventListener('keydown', event => {
    if (!$('#hourKeys').checked || event.defaultPrevented || event.repeat || event.isComposing ||
        event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const t = event.target;
    if (t instanceof Element &&
        t.closest('input, select, textarea, button, a, summary, [contenteditable], [role=button]')) return;
    if (event.key === '[') { stepHour(-1); event.preventDefault(); }
    else if (event.key === ']') { stepHour(1); event.preventDefault(); }
  });

  buildBoard();
  buildOverrides();
  promoteDeck();
  renderAll();
}

init();
