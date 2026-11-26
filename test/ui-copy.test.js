import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

test('user-facing copy contains no em or en dashes', () => {
  for (const [name, text] of [['app', app], ['index', html]]) {
    assert.equal(text.includes('\u2014'), false, `${name} contains an em dash`);
    assert.equal(text.includes('\u2013'), false, `${name} contains an en dash`);
  }
});


test('mobile controls keep visible boundaries and 44px touch targets', () => {
  assert.match(css, /--rule: #8f8060/);
  assert.match(css, /--hair: #8f8060/);
  assert.match(css, /input\[type="number"\]:disabled \{ color: var\(--ink\); -webkit-text-fill-color: var\(--ink\); opacity: 1; \}/);
  assert.match(css, /\.edge-btn\.is-open \{ color: var\(--board-ink\)/);
  assert.match(css, /width: 44px; height: 44px; min-height: 0/);
  assert.match(css, /\.bus-btn \{ border-radius: 6px; width: 44px; height: 44px; \}/);
  assert.match(css, /min-height: 44px;\s+min-width: 44px;\s+display: inline-flex/);
  assert.match(css, /\.hour-controls input\[type="range"\], \.budget-row input\[type="range"\] \{ min-height: 44px; \}/);
  assert.match(css, /\.overrides summary, \.rows-details summary, \.verify-box summary, \.shortcut-toggle \{ min-height: 44px; \}/);
  assert.match(css, /input::placeholder, textarea::placeholder \{ color: var\(--ink\); opacity: 1; \}/);
  assert.match(css, /\.chk \{ font-size: 0\.8rem; min-height: 44px; \}/);
});
