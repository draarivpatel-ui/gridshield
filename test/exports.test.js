import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { auditBundle, canonicalJSON, contingencyCSV, csvCell, dispatchCSV } from '../src/exports.js';
import { defaultOptions, evaluate, scenarios } from '../src/dispatch.js';

for (const [name, input, expect] of [
  ['negative zero', -0, '0'],
  ['non-finite number', NaN, 'null'],
  ['numeric object keys', { 3: 3, 12: 12, 1: 1 }, '{"1":1,"12":12,"3":3}'],
  ['UTF-16 member order', { '\uffff': 1, '\u{1f4a1}': 2 }, '{"\u{1f4a1}":2,"\uffff":1}'],
  ['lone surrogate well-formed JSON', '\ud800', '"\\ud800"'],
  ['object elision', { a: undefined, b() {}, c: Symbol(), d: null }, '{"d":null}'],
  ['array substitution', [undefined, () => {}, Symbol(), , Infinity], '[null,null,null,null,null]'],
  ['unrecognized top-level value', Symbol(), undefined],
  ['top-level toJSON elision', { toJSON: () => undefined }, undefined],
  ['nested toJSON elision', { a: { toJSON: () => undefined }, z: 2 }, '{"z":2}'],
  ['array toJSON elision', [{ toJSON: () => undefined }], '[null]'],
  ['key-sensitive toJSON', { a: { toJSON: key => key }, b: [{ toJSON: key => key }] }, '{"a":"a","b":["0"]}'],
  ['no second toJSON call', { toJSON: () => ({ toJSON: () => 'wrong', value: 1 }) }, '{"value":1}'],
  ['cross-realm primitive wrappers', runInNewContext('[new String("abc"), new Number(2), new Boolean(false)]'), '["abc",2,false]'],
  ['built-in Date toJSON', new Date('2020-01-01T00:00:00Z'), '"2020-01-01T00:00:00.000Z"'],
  ['nonenumerable and symbol keys', Object.defineProperty({ [Symbol()]: 4, b: 2 }, 'a', { value: 1 }), '{"b":2}'],
]) {
  test(`canonical JSON handles ${name}`, () => assert.equal(canonicalJSON(input), expect));
}

test('toJSON lookup is performed once and receives the right this', () => {
  let reads = 0;
  const item = {
    number: 6,
    get toJSON() { reads++; return function (key) { return `${this.number}:${key}`; }; },
  };
  assert.equal(canonicalJSON({ item }), '{"item":"6:item"}');
  assert.equal(reads, 1);
});

test('rejects BigInt and cycles, but repeated object references are legal', () => {
  const cycle = [];
  cycle.push(cycle);
  assert.throws(() => canonicalJSON(cycle), TypeError);
  assert.throws(() => canonicalJSON({ value: 1n }), TypeError);
  const shared = { a: 1 };
  assert.equal(canonicalJSON({ right: shared, left: shared }), '{"left":{"a":1},"right":{"a":1}}');
});

for (const [input, output] of [
  ['=1+1', '"\'=1+1"'], ['+x', '"\'+x"'], ['-2', '"\'-2"'], ['@x', '"\'@x"'],
  [' \t\u0000=2', '"\' \t\u0000=2"'], ['\ufeff+x', '"\'\ufeff+x"'], ['\uff1d2', '"\'\uff1d2"'],
  ['\nabc', '"\'\nabc"'], ['3,"MW"', '"3,""MW"""'], [-2, '-2'], [null, '""'],
  ['\u0085=1+1', '"\'\u0085=1+1"'], ['\u0080-2', '"\'\u0080-2"'], ['\u009f@x', '"\'\u009f@x"'],
  [' \u0085+x', '"\' \u0085+x"'],
]) {
  test(`CSV safely encodes ${JSON.stringify(input)}`, () => assert.equal(csvCell(input), output));
}

test('audit digest matches independent Node implementation and changes when payload changes', async () => {
  const s = scenarios[1], o = defaultOptions(s), r = evaluate(s, o, 18);
  const body = await auditBundle(s, o, r);
  const audit = JSON.parse(body);
  const digest = createHash('sha256').update(canonicalJSON(audit.payload)).digest('hex');
  assert.equal(audit.sha256, digest);
  assert.equal(audit.algorithm, 'SHA-256');
  assert.equal(audit.payload.report.hour, 18);
  assert.equal(audit.payload.model.version, 'gridshield-dc.v1');
  assert.equal(await auditBundle(s, o, r), body);
  assert.notEqual(JSON.parse(await auditBundle(s, o, evaluate(s, o, 19))).sha256, digest);
});

test('CSV exports throw a documented error on a failed or missing report', () => {
  const failed = { ok: false, reason: 'Invalid storage or operating inputs' };
  for (const report of [failed, null, undefined]) {
    assert.throws(() => dispatchCSV(report), TypeError);
    assert.throws(() => contingencyCSV(report), TypeError);
  }
});

test('contingency CSV tolerates a case with missing nested fields', () => {
  const out = contingencyCSV({ ok: true, n1: { cases: [{ kind: 'lines', id: 'L1', name: 'North Tie' }] } });
  assert.equal(out.trimEnd().split('\r\n').length, 2);
});

test('dispatch CSV preserves both 24-hour series and numeric precision', () => {
  const s = scenarios[0], report = evaluate(s, defaultOptions(s), 6);
  const records = dispatchCSV(report).trimEnd().split('\r\n');
  assert.equal(records.length, 49);
  assert.match(records[1], /^"baseline",0,/);
  assert.match(records[48], /^"plan",23,/);
  assert.equal(Number(records[31].split(',')[4]), report.plan.rows[6].shedMW);
});

test('contingency CSV encodes exact peak, separately from status, cascade and loss', () => {
  const s = scenarios[0], report = evaluate(s, defaultOptions(s), 6);
  const records = contingencyCSV(report).trimEnd().split('\r\n');
  assert.equal(records.length, report.n1.cases.length + 1);
  const cells = records[1].split(',');
  assert.equal(cells[2], `"${report.n1.worst.id}"`);
  assert.equal(Number(cells[8]), report.n1.worst.peak.loading);
  assert.equal(cells[9], `"${report.n1.worst.peak.overloaded}"`);
  assert.equal(Number(cells[14]), report.n1.worst.final.criticalShedMW);
});

test('csvCell neutralizes formulas behind Unicode format characters', () => {
  for (const input of ['\u200b=1+1', '\u061c+2', '\u2060@sum', '\ufeff=cmd']) {
    assert.equal(csvCell(input).charAt(1), "'", input);
  }
  assert.equal(csvCell(-2), '-2');
});
