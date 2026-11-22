// URL-hash bookmarking. The full workbench state rides in a compact base64url
// JSON object after '#grid=' so a shared link replays the same scenario, hour,
// controls, and resilience view. Decoding is fail-closed: any malformed field
// rejects the whole bookmark.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64REV = new Map([...B64].map((c, i) => [c, i]));

function b64urlEncode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    out += B64[a >> 2] + B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += B64[c & 63];
  }
  return out;
}

function b64urlDecode(text) {
  if (typeof text !== 'string' || !text.length || text.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const out = [];
  for (let i = 0; i < text.length; i += 4) {
    const c = [0, 1, 2, 3].map(k => B64REV.get(text[i + k]));
    if (c[0] === undefined || c[1] === undefined) return null;
    out.push((c[0] << 2) | (c[1] >> 4));
    if (text[i + 2] !== undefined && c[2] !== undefined) out.push(((c[1] & 15) << 4) | (c[2] >> 2));
    if (text[i + 3] !== undefined && c[3] !== undefined) out.push(((c[2] & 3) << 6) | c[3]);
  }
  return Uint8Array.from(out);
}

const VIEWS = new Set(['network', 'n1', 'dispatch', 'resilience']);
const isBool = v => typeof v === 'boolean';
const clampNum = (v, max) => Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : null;
const boolMap = obj => {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof k !== 'string' || !k.length || k.length > 40 || !isBool(v)) return null;
    out[k] = v;
  }
  return out;
};

// state: { scenario, hour, view, options, hazard, intervention, budget }
export function encodeHash(state) {
  const o = state.options ?? {};
  const packed = {
    s: state.scenario, h: state.hour, v: state.view,
    o: [o.weatherize ? 1 : 0, o.islandHospital ? 1 : 0, o.demandResponse ? 1 : 0, o.batteryMW, o.batteryMWh],
    le: o.loadEdits, lo: o.lineOverrides, go: o.generatorOverrides,
    hz: state.hazard, iv: state.intervention, bg: state.budget,
  };
  for (const k of Object.keys(packed)) if (packed[k] === undefined) delete packed[k];
  return `grid=${b64urlEncode(new TextEncoder().encode(JSON.stringify(packed)))}`;
}

export function decodeHash(hash) {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw.startsWith('grid=')) return { ok: false, reason: 'not a gridshield bookmark' };
  const bytes = b64urlDecode(raw.slice(5));
  if (!bytes) return { ok: false, reason: 'malformed bookmark encoding' };
  let p;
  try { p = JSON.parse(new TextDecoder().decode(bytes)); } catch { return { ok: false, reason: 'malformed bookmark payload' }; }
  if (p === null || typeof p !== 'object' || Array.isArray(p)) return { ok: false, reason: 'malformed bookmark payload' };
  const [w, i, dr, mw, mwh] = Array.isArray(p.o) ? p.o : [];
  // Malformed fields fail closed rather than silently resetting to defaults.
  for (const f of [w, i, dr]) if (f !== undefined && f !== 0 && f !== 1) return { ok: false, reason: 'malformed option flag' };
  const batteryMW = clampNum(mw ?? 0, 500), batteryMWh = clampNum(mwh ?? 0, 1000);
  if ((mw != null && batteryMW === null) || (mwh != null && batteryMWh === null)) {
    return { ok: false, reason: 'malformed battery value' };
  }
  const loadEdits = p.le === null || typeof p.le !== 'object' || Array.isArray(p.le) ? null : {};
  if (p.le !== undefined && loadEdits === null) return { ok: false, reason: 'malformed load edit' };
  if (loadEdits) {
    for (const [k, v] of Object.entries(p.le)) {
      const n = clampNum(v, 500);
      if (typeof k !== 'string' || !k.length || k.length > 40 || n === null) return { ok: false, reason: 'malformed load edit' };
      loadEdits[k] = n;
    }
  }
  const lineOverrides = p.lo === undefined ? null : boolMap(p.lo);
  const generatorOverrides = p.go === undefined ? null : boolMap(p.go);
  if ((p.lo !== undefined && lineOverrides === null) || (p.go !== undefined && generatorOverrides === null)) {
    return { ok: false, reason: 'malformed asset override' };
  }
  const budget = p.bg === undefined ? undefined : clampNum(p.bg, 1000);
  if (p.bg !== undefined && budget === null) return { ok: false, reason: 'malformed budget' };
  return {
    ok: true,
    state: {
      scenario: typeof p.s === 'string' ? p.s : undefined,
      hour: Number.isInteger(p.h) && p.h >= 0 && p.h <= 23 ? p.h : undefined,
      view: VIEWS.has(p.v) ? p.v : undefined,
      options: w === undefined && i === undefined ? null : {
        weatherize: w === 1, islandHospital: i === 1, demandResponse: dr === 1,
        batteryMW, batteryMWh,
        ...(loadEdits ? { loadEdits } : {}),
        ...(lineOverrides ? { lineOverrides } : {}),
        ...(generatorOverrides ? { generatorOverrides } : {}),
      },
      hazard: typeof p.hz === 'string' ? p.hz : undefined,
      intervention: typeof p.iv === 'string' ? p.iv : undefined,
      budget,
    },
  };
}
