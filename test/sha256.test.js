import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Bytes, sha256Hex } from '../src/sha256.js';
import { auditBundle, canonicalJSON, resilienceCSV, resilienceJSON, resilienceMarkdown,
  resiliencePayload, signPayload, verifyBundle, verifySignedText } from '../src/exports.js';
import { compareInvestments } from '../src/resilience.js';

const enc = new TextEncoder();
const ref = s => createHash('sha256').update(s).digest('hex');

test('FIPS 180-4: empty string', () => {
  assert.equal(sha256Hex(enc.encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('FIPS 180-4: "abc"', () => {
  assert.equal(sha256Hex(enc.encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('FIPS 180-4: 56-byte multi-block vector', () => {
  const s = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq';
  assert.equal(s.length, 56);
  assert.equal(sha256Hex(enc.encode(s)), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
});

test('FIPS 180-4: 112-byte multi-block vector', () => {
  const s = 'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu';
  assert.equal(s.length, 112);
  assert.equal(sha256Hex(enc.encode(s)), 'cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1');
});

test('FIPS 180-4: one million "a" characters', () => {
  assert.equal(sha256Hex(enc.encode('a'.repeat(1_000_000))),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
});

for (const n of [1, 2, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 255, 256, 511, 512, 1000, 4096]) {
  test(`sha256Hex matches node:crypto at length ${n}`, () => {
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = (i * 31 + 7) & 0xff;
    assert.equal(sha256Hex(bytes), createHash('sha256').update(bytes).digest('hex'));
  });
}

test('sha256Bytes returns 32 bytes consistent with sha256Hex', () => {
  const bytes = sha256Bytes(enc.encode('gridshield'));
  assert.equal(bytes.length, 32);
  assert.equal([...bytes].map(b => b.toString(16).padStart(2, '0')).join(''),
    sha256Hex(enc.encode('gridshield')));
});

test('sha256Hex handles non-ASCII UTF-8 bytes', () => {
  const s = 'GridShield ⚡ μgrid · café';
  assert.equal(sha256Hex(enc.encode(s)), ref(s));
});

test('signPayload emits a verifiable canonical bundle', () => {
  const payload = { b: 2, a: { d: [1, 2], c: 'x' } };
  const json = signPayload(payload);
  const bundle = JSON.parse(json);
  assert.equal(bundle.algorithm, 'SHA-256');
  assert.equal(bundle.serialization, 'sorted-keys-ecmascript-json');
  assert.equal(bundle.sha256, ref(canonicalJSON(payload)));
  assert.deepEqual(bundle.payload, payload);
  assert.equal(verifyBundle(json).ok, true);
});

test('verifyBundle rejects tampered payloads and forged digests', () => {
  const json = signPayload({ a: 1, label: 'ok' });
  const bundle = JSON.parse(json);
  bundle.payload.a = 2;
  const v = verifyBundle(JSON.stringify(bundle));
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'modified');
  bundle.payload.a = 1;
  bundle.sha256 = '0'.repeat(64);
  assert.equal(verifyBundle(JSON.stringify(bundle)).reason, 'modified');
});

test('verifyBundle rejects malformed input without throwing', () => {
  for (const bad of ['', 'not json', '42', '[]', '{}', '{"payload":1}',
    '{"payload":1,"sha256":"XYZ"}', '{"payload":1,"sha256":"abc"}',
    '{"payload":1,"sha256":"' + 'A'.repeat(64) + '"}']) {
    const v = verifyBundle(bad);
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.notEqual(v.reason, 'modified');
  }
});

test('auditBundle is a signed bundle verified by verifyBundle', () => {
  const json = auditBundle({ id: 'heat', name: 'Day-ahead peak' }, { batteryMW: 0 }, { ok: true });
  assert.equal(verifyBundle(json).ok, true);
  const b = JSON.parse(json);
  assert.equal(b.sha256, createHash('sha256').update(canonicalJSON(b.payload)).digest('hex'));
});

test('auditBundle sha256 matches node:crypto digest of payload', () => {
  const json = auditBundle({ id: 'freeze' }, {}, {});
  const b = JSON.parse(json);
  assert.equal(b.sha256, createHash('sha256').update(canonicalJSON(b.payload)).digest('hex'));
  assert.equal(typeof b.payload.schema, 'string');
  assert.equal(b.payload.classification, 'synthetic educational model, not utility EMS');
});

const cmp = compareInvestments('freeze');

test('resilienceJSON verifies and detects tampering', () => {
  const json = resilienceJSON(cmp);
  assert.equal(verifySignedText(json).ok, true);
  const bundle = JSON.parse(json);
  bundle.payload.runs[0].metrics.unservedMWh = 0;
  const v = verifySignedText(JSON.stringify(bundle));
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'modified');
});

test('resilienceCSV verifies and detects tampering', () => {
  const csv = resilienceCSV(cmp);
  const v = verifySignedText(csv);
  assert.equal(v.ok, true);
  assert.equal(v.kind, 'csv');
  const lines = csv.trim().split('\n');
  assert.equal(lines.at(-1).startsWith('"sha256",'), true);
  const tampered = csv.replace('"baseline",', '"xaseline",');
  const tv = verifySignedText(tampered);
  assert.equal(tv.ok, false);
  assert.equal(tv.reason, 'modified');
});

test('resilienceMarkdown verifies and detects tampering', () => {
  const md = resilienceMarkdown(cmp);
  const v = verifySignedText(md);
  assert.equal(v.ok, true);
  assert.equal(v.kind, 'md');
  assert.match(md, /\nsha256: [0-9a-f]{64}\n$/);
  const tv = verifySignedText(md.replace('| Baseline Grid |', '| Xaseline Grid |'));
  assert.equal(tv.ok, false);
  assert.equal(tv.reason, 'modified');
});

test('verifySignedText rejects junk without throwing', () => {
  for (const bad of ['', '   ', 'hello', '{"a":1}', 'a,b\n1,2', '# md\nno digest']) {
    const v = verifySignedText(bad);
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.notEqual(v.reason, 'modified');
  }
});

test('resiliencePayload fails closed on an unsolved comparison', () => {
  assert.throws(() => resiliencePayload({ ok: false }), /comparison/i);
  assert.throws(() => resilienceJSON({ ok: false }));
  assert.throws(() => resilienceCSV({ ok: false }));
  assert.throws(() => resilienceMarkdown({ ok: false }));
});

test('resilience payload carries hazard, runs, deltas and N-2 summary', () => {
  const p = resiliencePayload(cmp);
  assert.equal(p.hazard.id, 'freeze');
  assert.equal(p.runs.length, 6);
  assert.equal(p.runs[0].intervention, 'baseline');
  assert.ok('savedPerMillion' in p.runs.at(-1).delta);
  for (const r of p.runs) {
    assert.ok('criticalLoss' in r.n2 && 'total' in r.n2);
    assert.equal(r.hours.length, 24);
  }
  assert.equal(p.schema, 'gridshield.resilience.v1');
});
