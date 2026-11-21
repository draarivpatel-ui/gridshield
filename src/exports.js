import { BATTERY } from './dispatch.js';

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

export async function auditBundle(scenario, options, report) {
  const payload = {
    schema: 'gridshield.audit.v1', classification: 'synthetic educational model, not utility EMS',
    model: { version: 'gridshield-dc.v1', battery: BATTERY }, scenario, options, report,
  };
  const bytes = new TextEncoder().encode(canonicalJSON(payload));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return canonicalJSON({ algorithm: 'SHA-256', serialization: 'sorted-keys-ecmascript-json', payload, sha256 });
}

export function csvCell(value) {
  if (value == null) return '""';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  let text = String(value);
  if (/^[\s\u0000-\u001f\u007f-\u009f]*[=+@\-\uff1d\uff0b\uff0d\uff20]/u.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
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
