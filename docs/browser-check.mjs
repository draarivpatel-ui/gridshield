#!/usr/bin/env node
// Dependency-free smoke check for GridShield. Requires Node 22+ (global
// WebSocket) and Google Chrome. Boots src/serve.js on a scratch port, drives
// headless Chrome with a disposable profile inside this repo, runs DOM, input,
// layout, print and download assertions over CDP, and exits nonzero on any
// failure. Usage: node docs/browser-check.mjs   (CHECK_PORT to move the port)

import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.CHECK_PORT) || 4417;
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = `http://127.0.0.1:${PORT}/`;

if (typeof WebSocket === 'undefined') {
  console.error('browser-check needs Node 22+ (global WebSocket).');
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`);
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Ready means our own child printed its banner, so a port collision can never
// validate some other process answering on the same port.
function waitForServer(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const done = fn => { clearTimeout(timer); proc.stdout?.off('data', onData); proc.off('error', onErr); proc.off('exit', onExit); fn(); };
    const onData = c => { buf += c; if (buf.includes('GridShield dev server')) done(resolve); };
    const onErr = e => done(() => reject(new Error(`server spawn failed: ${e.message}`)));
    const onExit = code => done(() => reject(new Error(`server exited with code ${code}: ${buf.slice(-300)}`)));
    const timer = setTimeout(() => done(() => reject(new Error('server banner not seen within 10s'))), 10000);
    proc.stdout?.on('data', onData);
    proc.on('error', onErr);
    proc.on('exit', onExit);
  });
}

function waitWsUrl(proc) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const done = fn => { clearTimeout(timer); proc.stderr.off('data', onData); proc.off('error', onErr); proc.off('exit', onExit); fn(); };
    const onData = chunk => {
      buf += chunk;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) done(() => resolve(m[1]));
    };
    const onErr = e => done(() => reject(new Error(`chrome spawn failed: ${e.message}`)));
    const onExit = code => done(() => reject(new Error(`chrome exited with code ${code}; stderr: ${buf.slice(-400)}`)));
    const timer = setTimeout(() => done(() => reject(new Error('no DevTools ws url within 15s'))), 15000);
    proc.stderr.on('data', onData);
    proc.on('error', onErr);
    proc.on('exit', onExit);
  });
}

const waitExit = proc => proc.exitCode !== null ? Promise.resolve() : new Promise(r => proc.once('exit', r));

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    this.requests = [];
    this.docHeaders = null;
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('devtools websocket failed'));
    });
    this.ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result);
      } else if (msg.method) {
        const p = msg.params ?? {};
        if (msg.method === 'Runtime.exceptionThrown') {
          this.errors.push(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? 'page exception');
        }
        if (msg.method === 'Runtime.consoleAPICalled' && p.type === 'error') {
          this.errors.push((p.args ?? []).map(a => a.value ?? a.description ?? '').join(' '));
        }
        if (msg.method === 'Log.entryAdded' && p.entry?.level === 'error') {
          this.errors.push(`${p.entry.text ?? ''} ${p.entry.url ?? ''}`.trim());
        }
        if (msg.method === 'Network.requestWillBeSent') {
          this.requests.push(p.request?.url ?? '');
        }
        if (msg.method === 'Network.responseReceived' && p.type === 'Document') {
          this.docHeaders = p.response?.headers ?? null;
        }
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

let server = null, chrome = null, cdp = null, profile = null;

try {
  profile = await mkdtemp(join(ROOT, '.browser-check-'));

  server = spawn(process.execPath, [join(ROOT, 'src/serve.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  await waitForServer(server);
  check(`server ready on ${BASE}`, true);

  chrome = spawn(CHROME, [
    '--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await waitWsUrl(chrome);

  cdp = new CDP(wsUrl);
  await cdp.ready;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  const evalValue = async expression => {
    const { result, exceptionDetails } = await cdp.send(
      'Runtime.evaluate', { expression, returnByValue: true }, sessionId);
    if (exceptionDetails) {
      throw new Error(`page eval failed: ${exceptionDetails.text} ${exceptionDetails.exception?.description ?? ''}`);
    }
    return result?.value;
  };
  const waitFor = async (expr, label, tries = 100) => {
    for (let i = 0; i < tries; i++) {
      if (await evalValue(expr)) return;
      await sleep(100);
    }
    throw new Error(`timeout waiting for ${label}`);
  };
  // Real pointer input at the element center, per the lesson that synthetic
  // el.click() is swallowed when a control rebuilds during press/release.
  const realClick = async (sel, index = 0) => {
    const pt = await evalValue(`(() => {
      const n = document.querySelectorAll(${JSON.stringify(sel)})[${index}];
      if (!n) return null;
      n.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = n.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!pt) throw new Error(`no element for ${sel}`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId);
    }
    await sleep(60);
  };
  const keySpec = key => ({
    ']': { code: 'BracketRight', windowsVirtualKeyCode: 221 },
    '[': { code: 'BracketLeft', windowsVirtualKeyCode: 219 },
    'Tab': { code: 'Tab', windowsVirtualKeyCode: 9 }
  }[key] ?? { code: key, windowsVirtualKeyCode: 0 });
  const pressKey = async key => {
    const spec = keySpec(key);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, ...spec }, sessionId);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, ...spec }, sessionId);
    await sleep(80);
  };
  const shot = async (file) => {
    const s = await cdp.send('Page.captureScreenshot', {
      format: 'png', captureBeyondViewport: false, fromSurface: true
    }, sessionId);
    await writeFile(join(ROOT, 'docs', file), Buffer.from(s.data, 'base64'));
  };

  for (const domain of ['Runtime', 'Page', 'Log', 'Network']) {
    await cdp.send(`${domain}.enable`, {}, sessionId);
  }
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send('Page.navigate', { url: BASE }, sessionId);
  await waitFor(`!!document.querySelector('#board svg.board-svg')`, 'circuit board after load');

  // ---- 1280x800 layout ----
  const desk = await evalValue(`(() => {
    const q = s => document.querySelector(s);
    const r = {};
    r.title = document.title;
    r.overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
    const b = q('#board svg').getBoundingClientRect();
    r.boardInFirstView = b.top < innerHeight && b.bottom > 0;
    r.edgeButtons = document.querySelectorAll('.edge-btn').length;
    r.genButtons = document.querySelectorAll('.gen-btn').length;
    r.busButtons = document.querySelectorAll('.bus-btn').length;
    r.mapListRows = document.querySelectorAll('#mapList button').length;
    r.scenarioOptions = document.querySelectorAll('#scenarioSel option').length;
    r.traceCols = document.querySelectorAll('#traceStrip .tcol').length;
    r.shortcutBox = !!q('#hourKeys');
    r.shortcutChecked = q('#hourKeys')?.checked ?? null;
    r.inlineHandlers = document.querySelectorAll('[onclick],[onload],[onerror],[oninput],[onchange]').length;
    r.innerScripts = document.querySelectorAll('script:not([src])').length;
    r.styleTags = document.querySelectorAll('style').length;
    r.printTitle = q('#print-brief h1')?.textContent ?? '';
    r.printTables = document.querySelectorAll('#print-brief table').length;
    r.reportRows = document.querySelectorAll('#reportBody tbody tr').length;
    r.mapHint = q('.map-hint')?.textContent ?? '';
    return r;
  })()`);
  check('page title', desk.title === 'GridShield', desk.title);
  check('no body overflow at 1280', desk.overflow === false);
  check('board visible in first viewport 1280', desk.boardInFirstView === true);
  check('line overlay buttons', desk.edgeButtons > 0, `${desk.edgeButtons}`);
  check('generator overlay buttons', desk.genButtons > 0, `${desk.genButtons}`);
  check('bus overlay buttons', desk.busButtons > 0, `${desk.busButtons}`);
  check('mobile asset list covers lines gens buses',
    desk.mapListRows === desk.edgeButtons + desk.genButtons + desk.busButtons, `${desk.mapListRows}`);
  check('three scenarios', desk.scenarioOptions === 3, `${desk.scenarioOptions}`);
  check('trace columns 24', desk.traceCols === 24, `${desk.traceCols}`);
  check('map instruction text', desk.mapHint.includes('trip or restore'), desk.mapHint);
  check('shortcut checkbox present and off', desk.shortcutBox === true && desk.shortcutChecked === false);
  check('no inline handlers, scripts, style tags',
    desk.inlineHandlers === 0 && desk.innerScripts === 0 && desk.styleTags === 0,
    `${desk.inlineHandlers}/${desk.innerScripts}/${desk.styleTags}`);
  check('print brief title', desk.printTitle === 'GridShield resilience brief', desk.printTitle);
  check('print brief tables', desk.printTables >= 2, `${desk.printTables}`);
  check('hour report rows', desk.reportRows > 0, `${desk.reportRows}`);
  await shot('desktop.png');
  check('desktop screenshot written', true, 'docs/desktop.png');

  // ---- pointer: a line click trips, a second restores ----
  const pick = await evalValue(`(() => {
    const btns = Array.from(document.querySelectorAll('.edge-btn'));
    const i = btns.findIndex(b => b.textContent !== 'open' && b.textContent !== 'dark');
    return { i, text: i >= 0 ? btns[i].textContent : null };
  })()`);
  check('an online line exists to trip', pick.i >= 0, `index ${pick.i}`);
  if (pick.i >= 0) {
    await realClick('.edge-btn', pick.i);
    const tripped = await evalValue(`(() => {
      const b = document.querySelectorAll('.edge-btn')[${pick.i}];
      const ins = document.querySelector('#insBody').textContent;
      return { text: b.textContent, selected: ins.includes('Selected line'), note: ins };
    })()`);
    check('line click trips and selects', tripped.text === 'open' && tripped.selected === true, tripped.text);
    await realClick('.edge-btn', pick.i);
    const restored = await evalValue(`(() => {
      const b = document.querySelectorAll('.edge-btn')[${pick.i}];
      return { text: b.textContent };
    })()`);
    check('second line click restores', restored.text !== 'open', restored.text);
  }
  await realClick('#resetBtn'); // return the manual override to schedule

  // ---- opt-in shortcuts: off by default, on when checked, guarded in fields ----
  const h0 = await evalValue(`document.querySelector('#hourNum').value`);
  await pressKey(']');
  const h1 = await evalValue(`document.querySelector('#hourNum').value`);
  check('] ignored while shortcuts disabled', h1 === h0, `${h0} -> ${h1}`);
  await realClick('#hourKeys');
  // The checkbox keeps focus and is itself a guarded input; blur to body.
  await evalValue(`document.activeElement?.blur(); true`);
  await pressKey(']');
  const h2 = await evalValue(`document.querySelector('#hourNum').value`);
  check('] steps hour when enabled', h2 !== h0, `${h0} -> ${h2}`);
  await evalValue(`document.querySelector('#scenarioSel').focus(); true`);
  await pressKey(']');
  const h3 = await evalValue(`document.querySelector('#hourNum').value`);
  check('] ignored while a field is focused', h3 === h2, `${h2} -> ${h3}`);
  await evalValue(`document.activeElement?.blur(); true`);
  await pressKey('[');
  const h4 = await evalValue(`document.querySelector('#hourNum').value`);
  check('[ steps back when enabled', h4 !== h3, `${h3} -> ${h4}`);
  await realClick('#hourKeys'); // leave shortcuts off for later clicks

  // ---- N-1 view via real click, deck promoted above the map ----
  await realClick('[data-view="n1"]');
  await waitFor(`!!document.querySelector('#n1Wrap tbody tr')`, 'N-1 table');
  const n1 = await evalValue(`(() => {
    const deck = document.querySelector('#deck');
    const stage = document.querySelector('.stage');
    return {
      pressed: document.querySelector('[data-view="n1"]').getAttribute('aria-pressed'),
      rows: document.querySelectorAll('#n1Wrap tbody tr').length,
      deckFirst: !!(deck.compareDocumentPosition(stage) & Node.DOCUMENT_POSITION_FOLLOWING),
      focused: document.activeElement?.dataset?.view ?? null
    };
  })()`);
  check('n1 button pressed and focus kept', n1.pressed === 'true' && n1.focused === 'n1', `${n1.focused}`);
  check('n1 deck promoted above map', n1.deckFirst === true);
  check('n1 table rows', n1.rows > 0, `${n1.rows}`);
  await realClick('#n1Wrap .row-btn', 0);
  const caseDetail = await evalValue(`(() => ({
    filled: document.querySelectorAll('#caseDetail .case-cols').length > 0,
    name: document.querySelector('#caseDetail .case-name')?.textContent ?? '',
    focus: document.activeElement?.classList?.contains('row-btn') ?? false
  }))()`);
  check('n1 case detail renders and keeps row focus',
    caseDetail.filled === true && caseDetail.focus === true, caseDetail.name);
  await shot('contingency.png');
  check('contingency screenshot written', true, 'docs/contingency.png');

  // ---- dispatch view ----
  await realClick('[data-view="dispatch"]');
  await waitFor(`!!document.querySelector('#chartWrap svg')`, 'dispatch chart');
  check('dispatch chart svg', true);
  await realClick('[data-view="network"]');

  // ---- print: single page ----
  const pdf = await cdp.send('Page.printToPDF', { printBackground: true, preferCSSPageSize: true }, sessionId);
  const pages = [...Buffer.from(pdf.data, 'base64').toString('latin1').matchAll(/\/Type\s*\/Page\b/g)].length;
  check('print brief is one page', pages === 1, `${pages} page(s)`);

  // ---- exports: blob downloads land in the temp profile ----
  await cdp.send('Page.setDownloadBehavior',
    { behavior: 'allow', downloadPath: profile, eventsEnabled: false }, sessionId);
  const findFile = async (suffix, tries = 50) => {
    for (let i = 0; i < tries; i++) {
      const names = await readdir(profile).catch(() => []);
      const hit = names.find(n => n.endsWith(suffix) && !n.endsWith('.crdownload'));
      if (hit) return hit;
      await sleep(100);
    }
    return null;
  };
  await realClick('#csvDispatch');
  const csvFile = await findFile('-dispatch.csv');
  check('dispatch csv download', csvFile !== null, csvFile ?? 'none');
  await realClick('#auditBtn');
  const jsonFile = await findFile('-audit.json');
  check('audit json download', jsonFile !== null, jsonFile ?? 'none');

  // ---- 390x844 mobile ----
  await cdp.send('Emulation.setDeviceMetricsOverride',
    { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId);
  await waitFor(`!!document.querySelector('#board svg.board-svg')`, 'board at 390');
  // A real Tab press establishes keyboard modality so :focus-visible applies
  // to the elements we focus next.
  await pressKey('Tab');
  const mob = await evalValue(`(() => {
    const b = document.querySelector('#board svg').getBoundingClientRect();
    const vbtns = Array.from(document.querySelectorAll('.view-switch button'));
    const cw = document.documentElement.clientWidth;
    const v = document.querySelector('[data-view="network"]');
    v.focus();
    const vFocus = document.activeElement === v;
    const vRing = v.matches(':focus-visible')
      || getComputedStyle(v).outlineStyle !== 'none';
    const asset = document.querySelector('.edge-btn');
    asset.focus();
    const aFocus = document.activeElement === asset;
    const aRing = asset.matches(':focus-visible')
      || getComputedStyle(asset).outlineStyle !== 'none';
    const overflowers = [];
    for (const n of document.querySelectorAll('body *')) {
      const r = n.getBoundingClientRect();
      if (r.right > cw + 1 || r.left < -1) {
        const cls = typeof n.className === 'string' ? n.className : (n.className?.baseVal ?? '');
        overflowers.push(n.tagName.toLowerCase() + '.' + cls + ' R' + Math.round(r.right) + ' L' + Math.round(r.left));
      }
      if (overflowers.length >= 5) break;
    }
    return {
      overflow: document.documentElement.scrollWidth > cw + 1,
      overflowers,
      boardTop: b.top, boardInFirstView: b.top < innerHeight && b.bottom > 0,
      viewButtonsFit: vbtns.every(x => x.getBoundingClientRect().right <= cw + 1),
      vFocus, vRing, aFocus, aRing
    };
  })()`);
  check('no body overflow at 390', mob.overflow === false, (mob.overflowers ?? []).join(' | '));
  check('board visible in first viewport 390', mob.boardInFirstView === true, `top ${Math.round(mob.boardTop)}px`);
  check('view buttons fit 390 width', mob.viewButtonsFit === true);
  check('visible focus on view tab and asset',
    mob.vFocus === true && mob.aFocus === true && mob.vRing === true && mob.aRing === true,
    `focus ${mob.vFocus}/${mob.aFocus} ring ${mob.vRing}/${mob.aRing}`);

  await realClick('[data-view="network"]');
  await evalValue(`window.scrollTo(0, 0); true`);
  if (process.env.CHECK_MOBILE_IMAGE === '1') await shot('.mobile-check.png');

  // ---- mobile pointer regression: a field commit blurs mid-click ----
  // Selecting a bus, typing a load edit, then clicking a line exercises the
  // path where blur -> change -> commitOptions rebuilds list rows between
  // pointer press and release. The map-list button must survive that gap.
  await realClick('#mapList [data-action="sel:bus:homes"]');
  await evalValue(`(() => { const n = document.querySelector('#insBody input'); n.focus(); n.select(); return true; })()`);
  await cdp.send('Input.insertText', { text: '21' }, sessionId);
  await realClick('#mapList [data-action="sel:line:L2"]');
  const mobReg = await evalValue(`(() => ({
    l2: document.querySelector('.edge-btn[data-action="sel:line:L2"]')?.textContent,
    ins: document.querySelector('#insBody').textContent.includes('Selected line'),
    ov: document.querySelector('#ovCount').textContent
  }))()`);
  check('mobile line click survives blur-commit rerender',
    mobReg.l2 === 'open' && mobReg.ins === true, `L2 ${mobReg.l2}, ${mobReg.ov}`);
  check('two active overrides after edit and trip',
    /\(2 active\)/.test(mobReg.ov), mobReg.ov);

  // ---- the other two scenarios render ----
  const setScenario = async id => {
    await evalValue(`(() => {
      const s = document.querySelector('#scenarioSel');
      s.value = ${JSON.stringify(id)};
      s.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(`!!document.querySelector('#board svg.board-svg')`, 'board after ' + id);
  };
  const dlValue = sel => `Array.from(document.querySelectorAll('#insBody dt')).find(d => d.textContent === ${sel})?.nextElementSibling?.textContent ?? ''`;

  await setScenario('heat');
  await realClick('#mapList [data-action="sel:line:L5"]');
  const heatLimit = await evalValue(dlValue(`'Limit'`));
  check('heat L5 shows derated 12.8 not nameplate 22', heatLimit === '12.8 MW', heatLimit);

  await setScenario('hardened');
  const hard = await evalValue(`(() => ({
    l6: document.querySelector('.edge-btn[data-action="sel:line:L6"]')?.textContent,
    l7: document.querySelector('.edge-btn[data-action="sel:line:L7"]')?.textContent,
    hour: document.querySelector('#hourOut').textContent
  }))()`);
  check('hardened hospital ties open at 18', hard.l6 === 'open' && hard.l7 === 'open' && hard.hour === '18:00',
    `${hard.l6}/${hard.l7} at ${hard.hour}`);
  await realClick('#mapList [data-action="sel:bus:hospital"]');
  const hospServed = await evalValue(dlValue(`'Served'`));
  check('hospital island served by battery', parseFloat(hospServed) > 0, hospServed);

  // ---- wire-level assertions ----
  const external = cdp.requests.filter(u =>
    !u.startsWith(BASE) && !u.startsWith('about:') && !u.startsWith('devtools:')
    && !u.startsWith('chrome:') && !u.startsWith('data:') && !u.startsWith('blob:'));
  check('no external network requests', external.length === 0, external[0] ?? '');
  const csp = cdp.docHeaders?.['content-security-policy'] ?? cdp.docHeaders?.['Content-Security-Policy'] ?? '';
  check('document response carries CSP', csp.includes("default-src 'none'"), csp ? 'present' : 'missing');
  check('no console errors or page exceptions', cdp.errors.length === 0, cdp.errors[0] ?? '');
} catch (err) {
  check('harness completed', false, err.message);
} finally {
  cdp?.close();
  if (chrome && chrome.exitCode === null) chrome.kill('SIGKILL');
  if (chrome) await Promise.race([waitExit(chrome), sleep(4000)]);
  if (server && server.exitCode === null) server.kill('SIGKILL');
  if (profile) await rm(profile, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter(x => !x.ok).length;
console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
