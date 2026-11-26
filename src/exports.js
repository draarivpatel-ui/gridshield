import { BATTERY } from './dispatch.js';
import { CAPEX_NOTE, CUSTOMER_NOTE, CUSTOMERS_PER_MW } from './resilience.js';
import { sha256Hex } from './sha256.js';

const quote = JSON.stringify;

function unbox(value) {
  for (const proto of [Number.prototype, String.prototype, Boolean.prototype, BigInt.prototype]) {
    let primitive;
    try { primitive = proto.valueOf.call(value); } catch { continue; }
    if (proto === Number.prototype) return +value;
    if (proto === String.prototype) return String(value);
    return primitive;
  }
  return value;
}

// JSON.stringify value semantics, with object member names sorted by UTF-16 code units.
export function canonicalJSON(value) {
  const seen = new Set();
  function encode(holder, key) {
    let item = holder[key];
    if (item !== null && ['object', 'function', 'bigint'].includes(typeof item)) {
      const toJSON = item.toJSON;
      if (typeof toJSON === 'function') item = Reflect.apply(toJSON, item, [key]);
    }
    if (item !== null && typeof item === 'object') item = unbox(item);
    if (item === null || ['string', 'number', 'boolean', 'bigint'].includes(typeof item)) return quote(item);
    if (typeof item !== 'object') return undefined;
    if (seen.has(item)) throw new TypeError('Cannot serialize a circular value');
    seen.add(item);
    const parts = [];
    if (Array.isArray(item)) {
      const length = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(+item.length) || 0));
      for (let i = 0; i < length; i++) parts.push(encode(item, String(i)) ?? 'null');
    } else {
      for (const member of Object.keys(item).sort()) {
        const encoded = encode(item, member);
        if (encoded !== undefined) parts.push(`${quote(member)}:${encoded}`);
      }
    }
    seen.delete(item);
    return Array.isArray(item) ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
  }
  return encode({ '': value }, '');
}

// A signed bundle wraps a payload with the SHA-256 of its canonical bytes.
// The digest is a reproducibility checksum computed by the pure-JS FIPS 180-4
// implementation in sha256.js, identical to crypto.subtle output but usable on
// any origin. It is not a signature, an HMAC or an attestation.
export function signPayload(payload) {
  const sha256 = sha256Hex(new TextEncoder().encode(canonicalJSON(payload)));
  return canonicalJSON({ algorithm: 'SHA-256', serialization: 'sorted-keys-ecmascript-json', payload, sha256 });
}

// Recomputes the digest in-page and compares it with the stored one. Accepts
// the JSON text of a bundle produced by signPayload or auditBundle.
export function verifyBundle(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty input' };
  let bundle;
  try { bundle = JSON.parse(text); } catch { return { ok: false, reason: 'not valid JSON' }; }
  if (bundle === null || typeof bundle !== 'object' || Array.isArray(bundle)
    || bundle.payload === undefined || typeof bundle.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(bundle.sha256)) {
    return { ok: false, reason: 'not a GridShield signed bundle' };
  }
  let recomputed;
  try { recomputed = sha256Hex(new TextEncoder().encode(canonicalJSON(bundle.payload))); }
  catch { return { ok: false, reason: 'payload is not serializable' }; }
  return recomputed === bundle.sha256
    ? { ok: true, payload: bundle.payload, sha256: bundle.sha256, recomputed }
    : { ok: false, reason: 'modified', sha256: bundle.sha256, recomputed };
}

export function auditBundle(scenario, options, report) {
  return signPayload({
    schema: 'gridshield.audit.v1', classification: 'synthetic educational model, not utility EMS',
    model: { version: 'gridshield-dc.v1', battery: BATTERY }, scenario, options, report,
  });
}

export function csvCell(value) {
  if (value == null) return '""';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  let text = String(value);
  if (/^[\p{White_Space}\p{Cc}\p{Cf}\p{M}]*[=+@\-\uff1d\uff0b\uff0d\uff20]/u.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

const csv = rows => `${rows.map(row => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

export function dispatchCSV(report) {
  if (report?.ok !== true) throw new TypeError('Cannot export dispatch without a successful evaluation');
  const keys = ['hour', 'demandMW', 'servedMW', 'shedMW', 'criticalDemandMW', 'criticalShedMW',
    'chargeMW', 'dischargeMW', 'socStartMWh', 'socEndMWh', 'cascadeTrips', 'peakLoading'];
  return csv([['series', ...keys], ...['baseline', 'plan'].flatMap(series => report[series].rows
    .map(row => [series, ...keys.map(k => row[k])]))]);
}

export function contingencyCSV(report) {
  if (report?.ok !== true) throw new TypeError('Cannot export contingency cases without a successful evaluation');
  const keys = ['rank', 'assetType', 'outageId', 'name', 'firstIslands', 'firstBlackouts', 'firstShedMW', 'peakBranch',
    'peakLoadingFraction', 'firstOverloaded', 'cascadeTripIds', 'finalIslands', 'finalBlackouts', 'finalShedMW',
    'finalCriticalShedMW', 'error'];
  return csv([keys, ...(report.n1?.cases ?? []).map((c, i) => [
    i + 1, c.kind, c.id, c.name, c.first?.islands?.length, c.first?.islands?.filter(s => !s.energized).length,
    c.first?.shedMW, c.peak?.id, c.peak?.loading, c.peak?.overloaded,
    (c.stages ?? []).map(s => s.id).join(';'), c.final?.islands?.length, c.final?.islands?.filter(s => !s.energized).length,
    c.final?.shedMW, c.final?.criticalShedMW, c.final?.reason,
  ])]);
}

/* ---------- signed resilience exports ---------- */

const compactRow = r => ({ hour: r.hour, demandMW: r.demandMW, servedMW: r.servedMW, shedMW: r.shedMW,
  criticalShedMW: r.criticalShedMW, generationMW: r.generationMW, renewableMW: r.renewableMW,
  chargeMW: r.chargeMW, dischargeMW: r.dischargeMW, socEndMWh: r.socEndMWh, cascadeTrips: r.cascadeTrips });

// comparison is the result of compareInvestments from resilience.js.
export function resiliencePayload(comparison) {
  if (comparison?.ok !== true) throw new TypeError('Cannot export resilience metrics without a successful comparison');
  return {
    schema: 'gridshield.resilience.v1',
    classification: 'synthetic educational model, not utility EMS',
    model: { version: 'gridshield-dc.v1', battery: BATTERY },
    hazard: { id: comparison.hazard.id, name: comparison.hazard.name, window: comparison.hazard.windowText },
    capexNote: CAPEX_NOTE,
    customerEquivalentPerMW: CUSTOMERS_PER_MW,
    customerNote: CUSTOMER_NOTE,
    runs: comparison.runs.map(r => ({
      intervention: r.def.id, name: r.def.name, capexMillions: r.def.capexMillions,
      options: r.options, metrics: r.metrics, delta: r.delta, n2: r.n2 && {
        total: r.n2.total, ridesThrough: r.n2.ridesThrough, criticalLoss: r.n2.criticalLoss,
        paradox: r.n2.paradox, complete: r.n2.complete,
      },
      hours: r.day.rows.map(compactRow),
    })),
  };
}

export function resilienceJSON(comparison) {
  return signPayload(resiliencePayload(comparison));
}

const RES_KEYS = ['intervention', 'name', 'capexMillions', 'unservedMWh', 'unservedReductionMWh',
  'criticalUptime', 'criticalShedMWh', 'criticalMWhAvoided', 'criticalCustomerHrsAvoided',
  'customerHrsAvoidedPer1M', 'peakLoading', 'peakMarginFraction', 'cascadeTrips', 'cascadeTripsContained',
  'n2Pairs', 'n2CriticalLoss', 'n2InducedIslandPairs', 'reserveExhaustHour'];

export function resilienceCSV(comparison) {
  const payload = resiliencePayload(comparison);
  const head = [['schema', payload.schema], ['hazard', payload.hazard.name],
    ['window', payload.hazard.window], ['classification', payload.classification]];
  // LF line endings: a pasted export is line-ending-normalized by the textarea,
  // so the digest must cover the LF form or in-page verification can never match.
  const lf = rows => `${rows.map(row => row.map(csvCell).join(',')).join('\n')}\n`;
  const body = lf([...head, RES_KEYS, ...payload.runs.map(r => [
    r.intervention, r.name, r.capexMillions, r.metrics?.unservedMWh, r.delta?.unservedReductionMWh,
    r.metrics?.criticalUptime, r.metrics?.criticalShedMWh, r.delta?.criticalMWhAvoided,
    r.delta?.criticalCustomerHoursAvoided, r.delta?.savedPerMillion, r.metrics?.peakLoading,
    r.metrics?.peakMargin, r.metrics?.cascadeTrips, r.delta?.containment,
    r.n2?.total, r.n2?.criticalLoss, r.n2?.paradox, r.metrics?.exhaustHour,
  ])]);
  // Trailing digest row stamps every preceding byte of the file.
  return `${body}"sha256","${sha256Hex(new TextEncoder().encode(body))}"\n`;
}

export function resilienceMarkdown(comparison) {
  const p = resiliencePayload(comparison);
  const lines = [
    `# GridShield resilience report: ${p.hazard.name}`, '',
    `${p.classification}. ${p.capexNote}`, '',
    `Hazard window: ${p.hazard.window}.`, '',
    '| Intervention | Capex $M | Unserved MWh | Unserved avoided | Critical uptime | Critical MWh avoided | Cust-hrs avoided | Cust-hrs/$1M | Peak margin % | Cascade trips contained | N-2 crit pairs | N-2 iso pairs |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of p.runs) {
    const m = r.metrics ?? {}, d = r.delta ?? {};
    const f = (v, n = 2) => Number.isFinite(v) ? v.toFixed(n) : 'n/a';
    const pct = v => Number.isFinite(v) ? (v * 100).toFixed(1) : 'n/a';
    lines.push(`| ${r.name} | ${f(r.capexMillions, 1)} | ${f(m.unservedMWh, 1)} | ${f(d.unservedReductionMWh, 1)}`
      + ` | ${pct(m.criticalUptime)} | ${f(d.criticalMWhAvoided, 1)} | ${f(d.criticalCustomerHoursAvoided, 0)}`
      + ` | ${f(d.savedPerMillion, 2)} | ${pct(m.peakMargin)} | ${d.containment ?? 'n/a'}`
      + ` | ${r.n2 ? `${r.n2.criticalLoss}/${r.n2.total}` : 'n/a'} | ${r.n2?.paradox ?? 'n/a'} |`);
  }
  lines.push('', 'Metrics come from a deterministic DC power-flow cascade model on a synthetic six-bus grid.',
    CUSTOMER_NOTE,
    'Negative savings mean the measure performs worse than the baseline under this hazard.',
    'Do not use this report for real switching, emergency planning or reliability compliance.', '');
  const body = lines.join('\n');
  // Digest covers the report plus the blank line before the signature row.
  return `${body}\nsha256: ${sha256Hex(new TextEncoder().encode(`${body}\n`))}\n`;
}

// Verifies any signed export: JSON bundles, and CSV/Markdown files carrying a
// trailing sha256 of every preceding byte. Line endings are normalized first:
// textareas and some editors rewrite CRLF as LF, and digests are computed over
// the LF form.
export function verifySignedText(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty input' };
  if (text.trimStart().startsWith('{')) {
    return { ...verifyBundle(text), kind: 'json' };
  }
  // Strip trailing whitespace, then restore exactly one LF so a paste missing
  // its final newline (or carrying a stray blank line) still verifies; the
  // digest only covers bytes before the signature row.
  const normalized = text.replace(/\r\n/g, '\n').replace(/\s+$/, '') + '\n';
  const csvMatch = normalized.match(/"sha256","([0-9a-f]{64})"\n$/);
  if (csvMatch) {
    const body = normalized.slice(0, normalized.length - csvMatch[0].length);
    const recomputed = sha256Hex(new TextEncoder().encode(body));
    return recomputed === csvMatch[1]
      ? { ok: true, kind: 'csv', sha256: csvMatch[1], recomputed }
      : { ok: false, kind: 'csv', reason: 'modified', sha256: csvMatch[1], recomputed };
  }
  const mdMatch = normalized.match(/\nsha256: ([0-9a-f]{64})\n$/);
  if (mdMatch) {
    // Keep the newline the digest was computed over.
    const body = normalized.slice(0, mdMatch.index + 1);
    const recomputed = sha256Hex(new TextEncoder().encode(body));
    return recomputed === mdMatch[1]
      ? { ok: true, kind: 'md', sha256: mdMatch[1], recomputed }
      : { ok: false, kind: 'md', reason: 'modified', sha256: mdMatch[1], recomputed };
  }
  return { ok: false, reason: 'no digest found' };
}
