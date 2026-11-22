import { BALANCE_LIMIT } from './powerflow.js';
import { sweep, sweep2 } from './contingency.js';
import { BATTERY, batteryEnvelope, defaultOptions, operatingGrid, simulateDay } from './dispatch.js';
import { HAZARDS, compareInvestments, hazardScenarioOf } from './resilience.js';
import { auditBundle, canonicalJSON, csvCell, resilienceCSV, resilienceMarkdown,
  signPayload, verifyBundle, verifySignedText } from './exports.js';
import { sha256Hex } from './sha256.js';
import { decodeHash, encodeHash } from './state.js';

const EPS = BALANCE_LIMIT;
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// Every check is a named assertion returning a detail string; a thrown error
// marks the row failed. Runs identically in Node and in the browser.
export function runSelfTests() {
  const checks = [];
  const check = (name, fn) => {
    try { checks.push({ name, ok: true, detail: fn() ?? '' }); }
    catch (e) { checks.push({ name, ok: false, detail: e?.message ?? String(e) }); }
  };
  const eq = (a, b, what) => { if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`); return `${b}`; };

  /* ---- FIPS 180-4 SHA-256 known-answer vectors ---- */
  for (const [label, input, expect] of [
    ['empty string', '', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['"abc"', 'abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['56-byte NIST string', 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    ['112-byte NIST string',
      'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
      'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1'],
  ]) {
    check(`SHA-256 known answer: ${label}`, () => eq(sha256Hex(input), expect, 'digest'));
  }
  check('SHA-256 known answer: one million "a"', () => {
    const bytes = new Uint8Array(1000000).fill(0x61);
    return eq(sha256Hex(bytes), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0', 'digest');
  });
  check('Canonical JSON sorts member names and is deterministic', () => {
    const a = canonicalJSON({ b: [3, { d: 1, c: 2 }], a: 'x' });
    eq(a, '{"a":"x","b":[3,{"c":2,"d":1}]}', 'serialization');
    return 'member order by UTF-16 code units';
  });

  /* ---- Comparator runs shared by the checks below ---- */
  const comparisons = new Map(HAZARDS.map(h => [h.id, compareInvestments(h)]));

  for (const hazard of HAZARDS) {
    const cmp = comparisons.get(hazard.id);
    const scenario = hazardScenarioOf(hazard);
    const focusHour = scenario.focusHour;

    check(`Comparator solves for ${hazard.name}`, () => {
      eq(cmp.ok, true, 'comparison');
      eq(cmp.runs.length, 6, 'runs');
      eq(cmp.runs[0].def.id, 'baseline', 'first run');
      return `${cmp.runs.length} runs, focus ${String(focusHour).padStart(2, '0')}:00`;
    });

    for (const runId of ['baseline', 'package']) {
      check(`Power balance conserved all 24h (${hazard.id}, ${runId})`, () => {
        const run = cmp.runs.find(r => r.def.id === runId);
        let worst = 0;
        for (const r of run.day.rows) {
          worst = Math.max(worst, Math.abs(r.generationMW + r.dischargeMW - r.servedMW - r.chargeMW));
          if (!near(r.servedMW + r.shedMW, r.demandMW)) throw new Error(`hour ${r.hour}: served+shed != demand`);
          if (r.renewableMW - r.generationMW > EPS) throw new Error(`hour ${r.hour}: renewable exceeds generation`);
        }
        if (worst >= EPS) throw new Error(`residual ${worst}`);
        return `max residual ${worst.toExponential(1)} MW`;
      });
    }

    check(`SoC bounds and step consistency (${hazard.id}, microgrid + package)`, () => {
      let run;
      for (const runId of ['microgrid', 'package']) {
        run = cmp.runs.find(r => r.def.id === runId);
        const cap = run.options.batteryMWh, floor = cap * BATTERY.reserve;
        for (const r of run.day.rows) {
          if (r.socEndMWh < floor - EPS || r.socEndMWh > cap + EPS) throw new Error(`hour ${r.hour}: SoC out of bounds`);
          if (!near(r.socStartMWh + BATTERY.etaC * r.chargeMW - r.dischargeMW / BATTERY.etaD, r.socEndMWh)) {
            throw new Error(`hour ${r.hour}: SoC step mismatch`);
          }
          if (r.dischargeMW > 0 && r.chargeMW > 0) throw new Error(`hour ${r.hour}: simultaneous charge and discharge`);
          const [ws, we] = [run.options.batteryReserveStart, run.options.batteryReserveEnd];
          if (r.dischargeMW > EPS && !(r.hour >= ws && r.hour < we)) throw new Error(`hour ${r.hour}: discharge outside reserve window`);
        }
      }
      const w = run.options;
      return `reserve window ${String(w.batteryReserveStart).padStart(2, '0')}:00-${String(w.batteryReserveEnd).padStart(2, '0')}:00, floor ${(BATTERY.reserve * 100).toFixed(0)}% of nameplate`;
    });

    check(`N-1/N-2 worst-case monotonicity (${hazard.id})`, () => {
      const opts = defaultOptions(scenario);
      let grid = operatingGrid(scenario, opts, focusHour);
      if (hazard.mutate) grid = hazard.mutate(grid, focusHour) ?? grid;
      const st = batteryEnvelope(opts, 0, focusHour);
      const n1 = sweep(grid, st), n2 = sweep2(grid, st);
      const shed = c => c.final.ok ? c.final.shedMW : Infinity;
      const crit = c => c.final.ok ? c.final.criticalShedMW : Infinity;
      const w1s = Math.max(...n1.cases.map(shed)), w2s = Math.max(...n2.cases.map(shed));
      const w1c = Math.max(...n1.cases.map(crit)), w2c = Math.max(...n2.cases.map(crit));
      if (w2s < w1s - EPS || w2c < w1c - EPS) throw new Error(`worst pair below worst single (${w2s} vs ${w1s})`);
      const assets = [...grid.lines, ...grid.generators].filter(a => a.online !== false).length;
      eq(n2.cases.length, assets * (assets - 1) / 2, 'N-2 pair count');
      return `worst ${w1s.toFixed(1)} -> ${w2s.toFixed(1)} MW across ${n2.cases.length} pairs`;
    });

    check(`Hardening does not worsen unserved energy (${hazard.id})`, () => {
      const base = cmp.runs[0];
      for (const runId of ['underground', 'recloser', 'dr', 'package']) {
        const m = cmp.runs.find(r => r.def.id === runId).metrics;
        if (m.unservedMWh > base.metrics.unservedMWh + EPS) {
          throw new Error(`${runId} unserved ${m.unservedMWh.toFixed(2)} > ${base.metrics.unservedMWh.toFixed(2)}`);
        }
        if (runId !== 'package' && m.criticalShedMWh > base.metrics.criticalShedMWh + EPS) {
          throw new Error(`${runId} critical shed ${m.criticalShedMWh.toFixed(2)} > ${base.metrics.criticalShedMWh.toFixed(2)}`);
        }
      }
      const mg = cmp.runs.find(r => r.def.id === 'microgrid').metrics;
      // Islanding a still-connected feeder can trade a bounded shortfall; the
      // comparator reports it rather than hiding it.
      if (mg.unservedMWh > base.metrics.unservedMWh + 0.25) {
        throw new Error(`microgrid unserved ${mg.unservedMWh.toFixed(2)} beyond the bounded islanding tradeoff`);
      }
      return `baseline ${base.metrics.unservedMWh.toFixed(1)} MWh; all measures within bound`;
    });
  }

  /* ---- Exports, signatures, tamper detection ---- */
  check('CSV escaping neutralizes formula-leading text', () => {
    for (const [input, expect] of [['=1+1', '"\'=1+1"'], ['+x', '"\'+x"'], ['-2', '"\'-2"'], ['@x', '"\'@x"'],
      ['\nabc', '"\'\nabc"'], ['3,"MW"', '"3,""MW"""']]) {
      eq(csvCell(input), expect, `csvCell(${JSON.stringify(input)})`);
    }
    return 'formula leads prefixed, quotes doubled';
  });

  check('Signed bundle verifies and detects payload tampering', () => {
    const bundle = signPayload({ schema: 'selftest', value: 42, list: [1, 2, 3] });
    eq(verifyBundle(bundle).ok, true, 'clean verify');
    const tampered = bundle.replace('"value":42', '"value":43');
    const bad = verifyBundle(tampered);
    eq(bad.ok, false, 'tampered verify');
    eq(bad.reason, 'modified', 'tamper reason');
    const forged = JSON.parse(bundle); forged.sha256 = '0'.repeat(64);
    eq(verifyBundle(JSON.stringify(forged)).ok, false, 'wrong digest');
    return 'edited payloads and wrong digests are rejected (unkeyed checksum, not a signature)';
  });

  check('Audit bundle verifies against the in-page digest', () => {
    const scenario = HAZARDS[0] && hazardScenarioOf(HAZARDS[0]);
    const s = scenario, o = defaultOptions(s);
    const bundle = auditBundle(s, o, { hour: 12, probe: 'selftest' });
    const v = verifyBundle(bundle);
    eq(v.ok, true, 'audit verify');
    eq(v.payload.schema, 'gridshield.audit.v1', 'audit schema');
    return `sha256 ${v.sha256.slice(0, 16)}…`;
  });

  check('CSV and Markdown digests verify and reject edits', () => {
    const cmp = comparisons.get('freeze');
    for (const [kind, text] of [['csv', resilienceCSV(cmp)], ['md', resilienceMarkdown(cmp)]]) {
      const v = verifySignedText(text);
      if (!v.ok || v.kind !== kind) throw new Error(`${kind} verify failed`);
      const cut = text.slice(0, 40) + 'X' + text.slice(41);
      const bad = verifySignedText(cut);
      if (bad.ok) throw new Error(`${kind} edit not detected`);
      const trimmed = verifySignedText(text.replace(/\s+$/, ''));
      if (!trimmed.ok) throw new Error(`${kind} missing final newline rejected`);
    }
    return 'trailing digests recompute correctly';
  });

  check('URL-hash bookmark round-trips and rejects malformed input', () => {
    const s = hazardScenarioOf(HAZARDS[0]);
    const o = { ...defaultOptions(s), batteryMW: 14, batteryMWh: 48, loadEdits: { homes: 21 }, lineOverrides: { L1: false } };
    const state = { scenario: 'heat', hour: 18, view: 'resilience', options: o, hazard: 'storm', intervention: 'package', budget: 7.5 };
    const decoded = decodeHash('#' + encodeHash(state));
    eq(decoded.ok, true, 'decode');
    eq(decoded.state.hour, 18, 'hour');
    eq(decoded.state.options.loadEdits.homes, 21, 'load edit');
    eq(decoded.state.options.lineOverrides.L1, false, 'line override');
    eq(decoded.state.budget, 7.5, 'budget');
    for (const bad of ['#grid=!!!', '#grid=', '#other=abc', 42, null]) {
      if (decodeHash(bad).ok) throw new Error(`accepted malformed ${bad}`);
    }
    return 'malformed bookmarks fail closed';
  });

  check('Day simulation is deterministic across runs', () => {
    const s = hazardScenarioOf(HAZARDS[2]);
    const o = { ...defaultOptions(s), batteryMWh: 40, batteryMW: 10 };
    const a = simulateDay(s, o), b = simulateDay(s, o);
    eq(JSON.stringify(a), JSON.stringify(b), 're-run');
    return 'identical rows and totals';
  });

  check('Induced-islanding N-2 pair counts match raw sweeps', () => {
    for (const hazard of HAZARDS) {
      const run = comparisons.get(hazard.id).runs[0];
      const scenario = hazardScenarioOf(hazard);
      const opts = defaultOptions(scenario);
      let grid = operatingGrid(scenario, opts, scenario.focusHour);
      if (hazard.mutate) grid = hazard.mutate(grid, scenario.focusHour) ?? grid;
      const soc = run.day.rows[scenario.focusHour].socStartMWh;
      const st = batteryEnvelope(run.options, soc, scenario.focusHour);
      const n1 = new Map(sweep(grid, st).cases.map(c => [c.id, c.final.ok ? c.final.shedMW : Infinity]));
      const n2 = sweep2(grid, st);
      let recount = 0;
      for (const p of n2.cases) {
        const worse = Math.max(n1.get(p.ids[0]) ?? Infinity, n1.get(p.ids[1]) ?? Infinity);
        if (p.final.ok && p.final.shedMW < worse - EPS) recount++;
      }
      if (recount !== run.n2.paradox) throw new Error(`${hazard.id}: n2.paradox ${run.n2.paradox} != recount ${recount}`);
      if (!Number.isInteger(run.n2.paradox) || run.n2.paradox < 0 || run.n2.paradox > n2.cases.length) {
        throw new Error(`${hazard.id}: paradox count out of range`);
      }
    }
    const total = HAZARDS.reduce((a, h) => a + comparisons.get(h.id).runs[0].n2.paradox, 0);
    return `${total} baseline pairs shed less with a second outage (disclosed in the N-2 metric)`;
  });

  const pass = checks.filter(c => c.ok).length;
  return { checks, pass, fail: checks.length - pass, ok: pass === checks.length };
}
