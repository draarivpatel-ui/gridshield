import test from 'node:test';
import assert from 'node:assert/strict';
import { runSelfTests } from '../src/selftest.js';

const r = runSelfTests();

test('self-test runner passes every check', () => {
  assert.equal(r.fail, 0, r.checks.filter(x => !x.ok).map(x => `${x.name}: ${x.detail}`).join(' | '));
  assert.equal(r.ok, true);
});

test('self-test counts are consistent', () => {
  assert.equal(r.pass + r.fail, r.checks.length);
  assert.equal(r.pass, r.checks.filter(x => x.ok).length);
  assert.ok(r.checks.length >= 30, `expected at least 30 checks, got ${r.checks.length}`);
});

test('every check has a name, boolean ok, and detail string', () => {
  const names = new Set();
  for (const c of r.checks) {
    assert.equal(typeof c.name, 'string');
    assert.ok(c.name.length > 0);
    assert.equal(typeof c.ok, 'boolean');
    assert.equal(typeof c.detail, 'string');
    names.add(c.name);
  }
  assert.equal(names.size, r.checks.length, 'check names are unique');
});

test('self-tests cover the required invariant families', () => {
  const names = r.checks.map(c => c.name).join(' | ');
  for (const needle of ['SHA-256', 'conserv', 'SoC', 'N-1', 'N-2', 'CSV', 'tamper', 'bookmark', 'hardening']) {
    assert.match(names, new RegExp(needle, 'i'), `missing coverage for ${needle}`);
  }
});

test('each hazard has a monotonicity check', () => {
  const mono = r.checks.filter(c => /N-2|monotonic/i.test(c.name));
  assert.ok(mono.length >= 4, `expected >=4 monotonicity checks, got ${mono.length}`);
  assert.ok(mono.every(c => c.ok), mono.filter(c => !c.ok).map(c => c.name).join(' | '));
});

test('runner is deterministic across repeated runs', () => {
  const again = runSelfTests();
  assert.equal(again.ok, r.ok);
  assert.equal(again.checks.length, r.checks.length);
  assert.deepEqual(again.checks.map(c => [c.name, c.ok]), r.checks.map(c => [c.name, c.ok]));
});
