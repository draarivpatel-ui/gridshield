import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHash, encodeHash } from '../src/state.js';

const full = {
  scenario: 'freeze', hour: 9, view: 'resilience',
  options: {
    weatherize: true, islandHospital: false, demandResponse: true,
    batteryMW: 12, batteryMWh: 48,
    loadEdits: { 'B3-critical': 4.5, 'B4': 0 },
    lineOverrides: { L1: false, L3: true },
    generatorOverrides: { G3: false },
  },
  hazard: 'freeze', intervention: 'package', budget: 13.5,
};

const rt = s => decodeHash(encodeHash(s));

test('encodeHash emits a compact base64url bookmark', () => {
  const h = encodeHash(full);
  assert.match(h, /^grid=[A-Za-z0-9_-]+$/);
  assert.ok(!h.includes('='.repeat(3)));
});

test('full state survives a round trip', () => {
  const { ok, state } = rt(full);
  assert.equal(ok, true);
  assert.equal(state.scenario, 'freeze');
  assert.equal(state.hour, 9);
  assert.equal(state.view, 'resilience');
  assert.equal(state.hazard, 'freeze');
  assert.equal(state.intervention, 'package');
  assert.equal(state.budget, 13.5);
  const o = state.options;
  assert.equal(o.weatherize, true);
  assert.equal(o.islandHospital, false);
  assert.equal(o.demandResponse, true);
  assert.equal(o.batteryMW, 12);
  assert.equal(o.batteryMWh, 48);
  assert.deepEqual(o.loadEdits, full.options.loadEdits);
  assert.deepEqual(o.lineOverrides, full.options.lineOverrides);
  assert.deepEqual(o.generatorOverrides, full.options.generatorOverrides);
});

test('minimal state round trips with default options', () => {
  const { ok, state } = rt({ scenario: 'freeze' });
  assert.equal(ok, true);
  assert.equal(state.scenario, 'freeze');
  assert.deepEqual(state.options, {
    weatherize: false, islandHospital: false, demandResponse: false,
    batteryMW: 0, batteryMWh: 0,
  });
  assert.equal(state.hour, undefined);
  assert.equal(state.view, undefined);
  assert.equal(state.budget, undefined);
});

test('a bookmark with no options field decodes options as null', () => {
  const b64 = 'grid=' + Buffer.from(JSON.stringify({ s: 'freeze' })).toString('base64url');
  const { ok, state } = decodeHash(b64);
  assert.equal(ok, true);
  assert.equal(state.options, null);
});

test('decode accepts a leading "#" like location.hash carries', () => {
  const h = `#${encodeHash(full)}`;
  const { ok, state } = decodeHash(h);
  assert.equal(ok, true);
  assert.equal(state.scenario, 'freeze');
});

for (const bad of ['', '#', 'grid=', '#grid=', 'grid=!!!', 'grid=AAAA!!!BBB',
  'other=abc', '#weather=abc', 42, null, undefined, {}]) {
  test(`rejects malformed bookmark ${JSON.stringify(bad)}`, () => {
    const v = decodeHash(bad);
    assert.equal(v.ok, false);
  });
}

test('rejects a syntactically valid payload that is not a state object', () => {
  const arr = encodeHash({}); // minimal valid object
  assert.equal(decodeHash(arr).ok, true); // empty object is a valid sparse state
  const b64 = s => 'grid=' + Buffer.from(JSON.stringify(s)).toString('base64url');
  assert.equal(decodeHash(b64([1, 2])).ok, false);
  assert.equal(decodeHash(b64(null)).ok, false);
  assert.equal(decodeHash(b64('str')).ok, false);
  assert.equal(decodeHash(b64(7)).ok, false);
});

test('rejects a payload that is not valid JSON', () => {
  const b64 = 'grid=' + Buffer.from('{not json').toString('base64url');
  assert.equal(decodeHash(b64).ok, false);
});

test('out-of-range hours are dropped, not trusted', () => {
  for (const h of [-1, 24, 100, 1.5, '6']) {
    const { state } = rt({ scenario: 's', hour: h });
    assert.equal(state.hour, undefined, `hour ${JSON.stringify(h)}`);
  }
  assert.equal(rt({ scenario: 's', hour: 0 }).state.hour, 0);
  assert.equal(rt({ scenario: 's', hour: 23 }).state.hour, 23);
});

test('unknown views are dropped, not trusted', () => {
  assert.equal(rt({ scenario: 's', view: 'admin' }).state.view, undefined);
  for (const v of ['network', 'n1', 'dispatch', 'resilience']) {
    assert.equal(rt({ scenario: 's', view: v }).state.view, v);
  }
});

test('battery sizes clamp to safe bounds', () => {
  const o = rt({ scenario: 's', options: { batteryMW: 10_000, batteryMWh: -5 } }).state.options;
  assert.equal(o.batteryMW, 500);
  assert.equal(o.batteryMWh, 0);
});

test('load edit values must be finite numbers', () => {
  const bad = rt({ scenario: 's', options: { loadEdits: { B1: 'lots' } } });
  assert.equal(bad.ok, false);
  const neg = rt({ scenario: 's', options: { loadEdits: { B1: -3 } } });
  assert.equal(neg.ok, true);
  assert.equal(neg.state.options.loadEdits.B1, 0, 'clamped to zero');
  const over = rt({ scenario: 's', options: { loadEdits: { B1: 9999 } } });
  assert.equal(over.state.options.loadEdits.B1, 500);
});

test('load edit keys are length-bounded strings', () => {
  const { ok } = rt({ scenario: 's', options: { loadEdits: { ['x'.repeat(41)]: 1 } } });
  assert.equal(ok, false);
  const okCase = rt({ scenario: 's', options: { loadEdits: { 'Ω bus': 2 } } });
  assert.equal(okCase.ok, true);
  assert.equal(okCase.state.options.loadEdits['Ω bus'], 2);
});

test('malformed override maps reject the bookmark', () => {
  const raw = payload => 'grid=' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  for (const bad of [
    { s: 's', o: [0, 0, 0], lo: 'yes' },
    { s: 's', o: [0, 0, 0], go: { G1: 'maybe' } },
    { s: 's', o: [0, 0, 0], lo: null },
    { s: 's', o: [0, 0, 0], lo: [true] },
  ]) {
    assert.equal(decodeHash(raw(bad)).ok, false, JSON.stringify(bad));
  }
  const good = decodeHash(raw({ s: 's', o: [0, 0, 0], lo: { L1: false } }));
  assert.equal(good.ok, true);
  assert.equal(good.state.options.lineOverrides.L1, false);
});

test('malformed option flags and battery values reject the bookmark', () => {
  const raw = payload => 'grid=' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  for (const bad of [
    { s: 's', o: [2, 0, 0] },
    { s: 's', o: [0, 'yes', 0] },
    { s: 's', o: [0, 0, 0, 'lots'] },
    { s: 's', o: [0, 0, 0, 10, 'big'] },
  ]) {
    assert.equal(decodeHash(raw(bad)).ok, false, JSON.stringify(bad));
  }
});

test('budget clamps and rejects non-numbers', () => {
  assert.equal(rt({ scenario: 's', budget: 7.5 }).state.budget, 7.5);
  assert.equal(rt({ scenario: 's', budget: -4 }).state.budget, 0);
  assert.equal(rt({ scenario: 's', budget: 99999 }).state.budget, 1000);
  assert.equal(rt({ scenario: 's', budget: 'big' }).ok, false);
});

test('hazard and intervention pass through as strings for the app to validate', () => {
  const { state } = rt({ scenario: 's', hazard: 'storm', intervention: 'microgrid' });
  assert.equal(state.hazard, 'storm');
  assert.equal(state.intervention, 'microgrid');
  const bogus = rt({ scenario: 's', hazard: 'laser', intervention: 5 });
  assert.equal(bogus.state.hazard, 'laser');
  assert.equal(bogus.state.intervention, undefined);
});

test('oversized bookmarks are rejected', () => {
  const big = 'grid=' + 'A'.repeat(9000);
  assert.equal(decodeHash(big).ok, false);
});

test('decoding never throws on adversarial input', () => {
  for (const bad of ['grid=\x00\x01', 'grid=' + Buffer.from('{"le":{"a":1}}'.repeat(900)).toString('base64url')]) {
    try { decodeHash(bad); } catch (e) { assert.fail(`threw: ${e}`); }
  }
});

test('encode/decode is stable across repeated trips', () => {
  const once = rt(full).state;
  const twice = decodeHash(encodeHash(once)).state;
  assert.deepEqual(twice, once);
});
