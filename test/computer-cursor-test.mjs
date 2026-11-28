// Tests for Live Computer cursor telemetry SSE (/admin/computer/events), viewer geometry postMessage,
// CDP watcher (:9222), fill-login/open/cursor emission, and lazy CDP proxy (/computer/cdp/json*).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const tmp = path.join(dir, 'tmp-computer-cursor');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(path.join(tmp, 'bin'), { recursive: true });

const PORT = 3989;
const VNC_PORT = 15999;
const WS_PORT = 16080;
const CDP_PORT = 19222;
const TOKEN = 'tok-comp-cursor';

// Minimal fake Xvfb / x11vnc / websockify / fluxbox binaries so startComputer() works cleanly in CI.
const writeStub = (name, js) => {
  const p = path.join(tmp, 'bin', name);
  fs.writeFileSync(p, '#!' + process.execPath + '\n' + js, { mode: 0o755 });
};
writeStub('Xvfb', 'setInterval(() => {}, 60000); process.on("SIGTERM", () => process.exit(0));\n');
writeStub('fluxbox', 'setInterval(() => {}, 60000); process.on("SIGTERM", () => process.exit(0));\n');
writeStub('x11vnc', `import net from 'node:net'; const s = net.createServer(); s.listen(${VNC_PORT}, '127.0.0.1'); process.on('SIGTERM', () => { s.close(); process.exit(0); });\n`);
writeStub('websockify', `import net from 'node:net'; const s = net.createServer(); s.listen(${WS_PORT}, '127.0.0.1'); process.on('SIGTERM', () => { s.close(); process.exit(0); });\n`);

// Minimal RFC 6455 WebSocket server helper (zero npm deps) for mock CDP browser + page endpoints.
function upgradeWs(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  const sendText = (str) => {
    const payload = Buffer.from(str, 'utf8');
    let hdr;
    if (payload.length < 126) hdr = Buffer.from([0x81, payload.length]);
    else if (payload.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2); }
    else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(payload.length), 2); }
    try { socket.write(Buffer.concat([hdr, payload])); } catch {}
  };
  let buf = Buffer.alloc(0);
  const listeners = [];
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      buf = buf.subarray(off + maskLen + len);
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      if (op === 8) { try { socket.end(); } catch {} return; }
      if (op === 1) for (const fn of listeners) fn(data.toString('utf8'));
    }
  });
  return { send: sendText, onMessage: (fn) => listeners.push(fn), close: () => { try { socket.end(); } catch {} } };
}

const cdpCommands = [];
let browserWs = null;
let lastPageEvalExpr = '';
const mockCdp = http.createServer((req, res) => {
  if (req.url === '/json/version') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      Browser: 'Chrome/130.0.0.0',
      'Protocol-Version': '1.3',
      webSocketDebuggerUrl: `ws://127.0.0.1:${CDP_PORT}/devtools/browser/mock-1`,
    }));
  }
  if (req.url === '/json' || req.url === '/json/list') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify([{
      id: 'page-1',
      type: 'page',
      title: 'Login',
      url: 'https://app.example.com/login',
      webSocketDebuggerUrl: `ws://127.0.0.1:${CDP_PORT}/devtools/page/page-1`,
    }]));
  }
  if (req.url.startsWith('/json/new?')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: 'page-2', type: 'page', url: decodeURIComponent(req.url.slice(10)) }));
  }
  res.writeHead(404); res.end();
});

mockCdp.on('upgrade', (req, socket) => {
  const ws = upgradeWs(req, socket);
  if (req.url.startsWith('/devtools/browser/')) {
    browserWs = ws;
    ws.onMessage((txt) => {
      const m = JSON.parse(txt);
      cdpCommands.push(m);
      ws.send(JSON.stringify({ id: m.id, result: {} }));
      if (m.method === 'Target.setAutoAttach') {
        ws.send(JSON.stringify({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: 'sess-page-1',
            targetInfo: { targetId: 'page-1', type: 'page', url: 'https://app.example.com/login' },
          },
        }));
      }
    });
  } else if (req.url.startsWith('/devtools/page/')) {
    ws.onMessage((txt) => {
      const m = JSON.parse(txt);
      if (m.method === 'Runtime.evaluate') {
        lastPageEvalExpr = String(m.params?.expression || '');
        ws.send(JSON.stringify({
          id: m.id,
          result: {
            result: {
              value: {
                ok: true,
                filled: { username: true, password: true, totp: false },
                coords: { username: { x: 400, y: 310 }, password: { x: 400, y: 370 }, totp: null, submit: { x: 400, y: 440 } },
                submitted: true,
                url: 'https://app.example.com',
              },
            },
          },
        }));
      }
    });
  }
});

await new Promise((r) => mockCdp.listen(CDP_PORT, '127.0.0.1', r));

const bridge = spawn(process.execPath, [path.join(dir, '..', 'bridge', 'bridge.mjs')], {
  env: {
    ...process.env,
    PATH: path.join(tmp, 'bin') + ':' + process.env.PATH,
    PORT: String(PORT),
    COMPUTER_DISPLAY: ':98',
    COMPUTER_VNC_PORT: String(VNC_PORT),
    COMPUTER_WS_PORT: String(WS_PORT),
    COMPUTER_CDP_PORT: String(CDP_PORT),
    HOME: tmp,
    XDG_CONFIG_HOME: path.join(tmp, '.config'),
    CLAUDE_BIN: path.join(tmp, 'no-claude'),
    AGY_BIN: path.join(tmp, 'no-agy'),
    COPILOT_BIN: path.join(tmp, 'no-copilot'),
    OPENCODE_BIN: path.join(tmp, 'no-opencode'),
    BRIDGE_ADMIN_TOKEN: TOKEN,
    WORKDIR: path.join(tmp, 'ws'),
    ALLOWED_NUMBERS: '5511999990000',
    WAHA_URL: 'http://127.0.0.1:1',
    STARTUP_NOTICE: 'false',
    BRIDGE_AUTO_TITLE: 'off',
    AI_MEMORY: 'off',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
bridge.stdout.on('data', (d) => { logs += d; });
bridge.stderr.on('data', (d) => { logs += d; });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, extra) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + JSON.stringify(extra)));
  if (!ok) failed++;
};
const admin = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/admin${p}`, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const local = async (method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
function openSse() {
  const events = [];
  const req = http.get(`http://127.0.0.1:${PORT}/admin/computer/events`, { headers: { Authorization: 'Bearer ' + TOKEN } }, (res) => {
    let buf = '';
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith('data: ')) events.push(JSON.parse(chunk.slice(6)));
      }
    });
  });
  return { events, close: () => req.destroy() };
}
const waitFor = async (pred, timeout = 3000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (pred()) return true;
    await wait(30);
  }
  return false;
};

let sse1 = null, sse2 = null, sse3 = null;
try {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/health`); break; } catch { await wait(100); }
  }

  // 1) Auth check on SSE
  const unauth = await fetch(`http://127.0.0.1:${PORT}/admin/computer/events`);
  check('SSE requires admin auth', unauth.status === 401, unauth.status);

  // 2) Viewer HTML geometry postMessage contract
  const viewerRes = await fetch(`http://127.0.0.1:${PORT}/admin/computer/viewer`, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const viewerHtml = await viewerRes.text();
  check('viewer HTML includes canvas-rect postMessage + observers + rect-request',
    viewerRes.status === 200
    && viewerHtml.includes('computer-canvas-rect')
    && viewerHtml.includes('computer-rect-request')
    && viewerHtml.includes('ResizeObserver')
    && viewerHtml.includes('MutationObserver')
    && viewerHtml.includes('requestAnimationFrame'),
    { status: viewerRes.status });

  // 3) SSE hello on connect
  sse1 = openSse();
  await waitFor(() => sse1.events.length >= 1);
  const hello1 = sse1.events[0];
  check('SSE hello has status/control/screen/lastCursor=null',
    hello1 && hello1.type === 'hello' && hello1.status === 'stopped' && hello1.control === 'bot'
    && hello1.screen?.w === 1280 && hello1.screen?.h === 800 && hello1.lastCursor === null,
    hello1);

  // 4) POST /computer/cursor: clamp, truncate, sensitive masking, botMeta, throttle
  const c1 = await local('POST', '/computer/cursor', {
    kind: 'click',
    x: -50,
    y: 9999,
    button: 'left',
    label: 'A'.repeat(60),
    text: 'B'.repeat(60),
    sensitive: false,
  });
  check('cursor clamp + truncate + botMeta',
    c1.status === 200 && c1.body.x === 0 && c1.body.y === 800 && c1.body.label.length === 40
    && c1.body.text.length === 32 && c1.body.botId === 'default' && Boolean(c1.body.botName) && c1.body.source === 'api',
    c1.body);

  const cSens = await local('POST', '/computer/cursor', {
    kind: 'type',
    x: 320,
    y: 240,
    label: '999888',
    text: 'super-secret-value',
    sensitive: true,
  });
  check('sensitive=true forces masked text and clears label when kind !== fill_login',
    cSens.status === 200 && cSens.body.sensitive === true && cSens.body.text === '••••••' && cSens.body.label === '',
    cSens.body);

  // Move throttle (50ms)
  const m1 = await local('POST', '/computer/cursor', { kind: 'move', x: 100, y: 100 });
  const m2 = await local('POST', '/computer/cursor', { kind: 'move', x: 110, y: 110 });
  check('move throttled within 50ms', m1.body.kind === 'move' && m2.body.suppressed === true, { m1: m1.body, m2: m2.body });

  // Scroll throttle (120ms)
  const sc1 = await local('POST', '/computer/cursor', { kind: 'scroll', x: 200, y: 200, deltaY: 120 });
  const sc2 = await local('POST', '/computer/cursor', { kind: 'scroll', x: 200, y: 200, deltaY: 120 });
  check('scroll throttled within 120ms', sc1.body.kind === 'scroll' && sc2.body.suppressed === true, { sc1: sc1.body, sc2: sc2.body });

  // 5) New SSE client receives recent lastCursor (<5s) when control === bot
  sse2 = openSse();
  await waitFor(() => sse2.events.length >= 1);
  check('SSE hello includes recent lastCursor in bot mode',
    sse2.events[0]?.type === 'hello' && sse2.events[0]?.lastCursor?.kind === 'scroll',
    sse2.events[0]);

  // 6) Switch control to human -> emits hide + suppresses cursor + clears lastCursor
  const prevLen = sse1.events.length;
  await admin('POST', '/computer/control', { mode: 'human' });
  await waitFor(() => sse1.events.slice(prevLen).some((e) => e.type === 'computer_state' && e.control === 'human'));
  const sliceHuman = sse1.events.slice(prevLen);
  check('switching to human emits hide cursor + computer_state',
    sliceHuman.some((e) => e.type === 'computer_cursor' && e.kind === 'hide' && e.x === 0 && e.y === 0)
    && sliceHuman.some((e) => e.type === 'computer_state' && e.control === 'human'),
    sliceHuman);
  const suppressedInHuman = await local('POST', '/computer/cursor', { kind: 'click', x: 500, y: 500 });
  check('cursor suppressed while control=human', suppressedInHuman.body.suppressed === true, suppressedInHuman.body);
  sse3 = openSse();
  await waitFor(() => sse3.events.length >= 1);
  check('SSE hello has lastCursor=null when control=human', sse3.events[0]?.lastCursor === null, sse3.events[0]);

  // Switch back to bot
  await admin('POST', '/computer/control', { mode: 'bot' });

  // 7) Lazy CDP proxy (/computer/cdp/json/version, trailing slash, /json, /json/list) starts computer + attaches watcher
  const v1 = await local('GET', '/computer/cdp/json/version/');
  check('GET /computer/cdp/json/version/ lazy-starts computer and returns CDP version',
    v1.status === 200 && v1.body && String(v1.body.webSocketDebuggerUrl).includes('19222'),
    v1);
  const v2 = await local('GET', '/computer/cdp/json/version');
  check('GET /computer/cdp/json/version (no slash) works', v2.status === 200 && v2.body.Browser === 'Chrome/130.0.0.0', v2);
  const jList = await local('GET', '/computer/cdp/json/list/');
  check('GET /computer/cdp/json/list/ returns tabs', jList.status === 200 && Array.isArray(jList.body) && jList.body.length === 1, jList);
  const jRoot = await local('GET', '/computer/cdp/json');
  check('GET /computer/cdp/json returns tabs', jRoot.status === 200 && Array.isArray(jRoot.body) && jRoot.body.length === 1, jRoot);

  // 8) CDP watcher setup & telemetry events
  await waitFor(() => cdpCommands.some((c) => c.method === 'Runtime.addBinding'));
  const methods = cdpCommands.map((c) => c.method);
  check('CDP watcher sends DiscoverTargets, AutoAttach, Page.enable, Runtime.enable, addBinding, addScript, evaluate',
    methods.includes('Target.setDiscoverTargets')
    && methods.includes('Target.setAutoAttach')
    && methods.includes('Page.enable')
    && methods.includes('Runtime.enable')
    && methods.includes('Runtime.addBinding')
    && methods.includes('Page.addScriptToEvaluateOnNewDocument')
    && methods.includes('Runtime.evaluate'),
    methods);

  // Simulate bindingCalled from page
  const preCdp = sse1.events.length;
  browserWs.send(JSON.stringify({
    method: 'Runtime.bindingCalled',
    sessionId: 'sess-page-1',
    params: { name: '__acpCursorReport', payload: JSON.stringify({ kind: 'click', x: 612, y: 345, button: 'left', label: 'Submit' }) },
  }));
  browserWs.send(JSON.stringify({
    method: 'Runtime.bindingCalled',
    sessionId: 'sess-page-1',
    params: { name: '__acpCursorReport', payload: JSON.stringify({ kind: 'type', x: 612, y: 300, label: 'Senha', text: '', sensitive: true }) },
  }));
  browserWs.send(JSON.stringify({
    method: 'Page.frameNavigated',
    sessionId: 'sess-page-1',
    params: { frame: { id: 'f1', url: 'https://dashboard.example.com/home' } },
  }));
  await waitFor(() => sse1.events.slice(preCdp).filter((e) => e.type === 'computer_cursor').length >= 3);
  const cdpEvs = sse1.events.slice(preCdp);
  check('CDP click forwarded via SSE with source=cdp',
    cdpEvs.some((e) => e.type === 'computer_cursor' && e.kind === 'click' && e.x === 612 && e.y === 345 && e.source === 'cdp' && e.label === 'Submit'),
    cdpEvs);
  check('CDP sensitive type masked to bullets via SSE',
    cdpEvs.some((e) => e.type === 'computer_cursor' && e.kind === 'type' && e.sensitive === true && e.text === '••••••' && e.source === 'cdp'),
    cdpEvs);
  check('CDP Page.frameNavigated updates state + emits navigate cursor',
    cdpEvs.some((e) => e.type === 'computer_state' && e.currentUrl === 'https://dashboard.example.com/home')
    && cdpEvs.some((e) => e.type === 'computer_cursor' && e.kind === 'navigate' && e.x === 640 && e.y === 56 && e.label === 'dashboard.example.com' && e.source === 'cdp'),
    cdpEvs);

  // 9) POST /computer/open emits navigate cursor (source=open) with host-only label (no query string) + state
  const preOpen = sse1.events.length;
  await local('POST', '/computer/open', { url: 'https://docs.example.com/guide?token=secret123&otp=999' });
  await waitFor(() => sse1.events.slice(preOpen).some((e) => e.type === 'computer_cursor' && e.source === 'open'));
  const openEvs = sse1.events.slice(preOpen);
  check('openComputerUrl emits navigate cursor (source=open) with host-only label and state',
    openEvs.some((e) => e.type === 'computer_cursor' && e.kind === 'navigate' && e.source === 'open' && e.label === 'docs.example.com')
    && openEvs.some((e) => e.type === 'computer_state' && e.currentUrl === 'https://docs.example.com/guide?token=secret123&otp=999'),
    openEvs);

  // 10) fillComputerLogin emits masked fill_login + click on submit, and suppresses CDP telemetry in try/finally
  await admin('POST', '/secrets', { name: 'demo_login', username: 'caio@example.com', value: 'my-secret-pw', domain: 'https://app.example.com' });
  const preFill = sse1.events.length;
  const fillRes = await local('POST', '/computer/fill-login', { name: 'demo_login', submit: true });
  await waitFor(() => sse1.events.slice(preFill).some((e) => e.type === 'computer_cursor' && e.source === 'fill-login' && e.kind === 'click'));
  const fillEvs = sse1.events.slice(preFill);
  check('fillComputerLogin returns ok and emits masked fill_login (keeping safe labels) + submit click',
    fillRes.status === 200 && fillRes.body.ok === true
    && fillEvs.filter((e) => e.type === 'computer_cursor' && e.kind === 'fill_login' && e.sensitive === true && e.text === '••••••' && Boolean(e.label) && e.source === 'fill-login').length === 2
    && fillEvs.some((e) => e.type === 'computer_cursor' && e.kind === 'click' && e.x === 400 && e.y === 440 && e.source === 'fill-login'),
    { fillRes, fillEvs });
  check('fillComputerLogin cdpEval wraps fill in __acpSuppressTelemetry try/finally',
    lastPageEvalExpr.includes('window.__acpSuppressTelemetry = true; try {')
    && lastPageEvalExpr.includes('} finally { window.__acpSuppressTelemetry = false; }'),
    lastPageEvalExpr.slice(0, 120));

  // 11) VM regression tests on real COMPUTER_TELEMETRY_SCRIPT (sensitive fields, contenteditable leak, suppression)
  const addScriptCmd = cdpCommands.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  const telemetrySource = addScriptCmd?.params?.source || '';
  let fakeNow = 10000;
  const vmReported = [];
  const vmListeners = {};
  const vmCtx = {
    window: null,
    document: { activeElement: null },
    Date: { now: () => fakeNow },
    Math, Number, String, Boolean, JSON, Set,
  };
  vmCtx.window = {
    outerWidth: 1280, outerHeight: 800, innerWidth: 1280, innerHeight: 712, screenX: 0, screenY: 0,
    __acpCursorReport: (s) => vmReported.push(JSON.parse(s)),
    addEventListener: (t, fn) => { vmListeners[t] = fn; },
  };
  vm.runInNewContext(telemetrySource, vmCtx);
  const sensCases = [
    { desc: 'otp_code', name: 'otp_code', id: '' },
    { desc: 'totpCode', name: 'totpCode', id: '' },
    { desc: 'card_cvv', name: 'card_cvv', id: '' },
    { desc: 'pin_code', name: 'pin_code', id: '' },
    { desc: 'api_token', name: 'api_token', id: '' },
    { desc: 'passphrase', name: 'passphrase', id: '' },
    { desc: 'password', name: 'password', id: '' },
    { desc: 'numeric maxlength=6', name: 'x', id: 'f', inputMode: 'numeric', maxLength: 6 },
  ];
  let leakedAny = false;
  for (const tc of sensCases) {
    fakeNow += 500;
    let valueRead = false;
    const el = {
      nodeType: 1, type: 'text', name: tc.name, id: tc.id,
      inputMode: tc.inputMode || '', maxLength: tc.maxLength || -1,
      get value() { valueRead = true; return 'SECRET_999888'; },
      getAttribute: (k) => (k === 'inputmode' ? (tc.inputMode || '') : k === 'maxlength' ? (tc.maxLength ? String(tc.maxLength) : '') : ''),
      getBoundingClientRect: () => ({ left: 100, top: 100, width: 120, height: 30 }),
    };
    const before = vmReported.length;
    vmListeners.input({ target: el });
    const ev = vmReported[before];
    if (valueRead || !ev || ev.sensitive !== true || ev.text !== '' || ev.label !== '') {
      leakedAny = true;
      check('sensitive field ' + tc.desc + ' masked without reading .value', false, { tc, valueRead, ev });
    }
  }
  check('all sensitive field variants (otp_code, totpCode, card_cvv, pin_code, api_token, passphrase, password, numeric maxlength=6) detected without reading .value', !leakedAny);

  // Contenteditable sensitive element must not leak innerText via labelOf or textContent
  fakeNow += 500;
  const ceEl = {
    nodeType: 1, id: 'otp', name: '', isContentEditable: true,
    innerText: '999888', textContent: '999888',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ left: 200, top: 200, width: 120, height: 30 }),
  };
  const preCe = vmReported.length;
  vmListeners.input({ target: ceEl });
  vmCtx.document.activeElement = ceEl;
  vmListeners.keydown({ key: 'Enter', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: ceEl });
  vmListeners.pointerdown({ type: 'pointerdown', clientX: 220, clientY: 210, button: 0, target: ceEl });
  const ceEvs = vmReported.slice(preCe);
  check('contenteditable #otp leaks neither text nor label on input/keydown/click',
    ceEvs.length === 3
    && ceEvs.every((e) => e.sensitive === true && (e.text === '' || e.text === undefined) && e.label === ''),
    ceEvs);

  // __acpSuppressTelemetry suppresses input, keydown and pointerdown, and fillComputerLogin clears it in finally
  fakeNow += 500;
  vmCtx.window.__acpSuppressTelemetry = true;
  const preSup = vmReported.length;
  const plainEl = {
    nodeType: 1, type: 'text', name: 'username', id: 'u1', value: 'caio@example.com',
    getAttribute: () => '',
    getBoundingClientRect: () => ({ left: 50, top: 50, width: 100, height: 24 }),
  };
  vmCtx.document.activeElement = plainEl;
  vmListeners.input({ target: plainEl });
  vmListeners.keydown({ key: 'Enter', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: plainEl });
  vmListeners.pointerdown({ type: 'pointerdown', clientX: 60, clientY: 60, button: 0, target: plainEl });
  const supCount = vmReported.length - preSup;
  vmCtx.window.__acpSuppressTelemetry = false;
  fakeNow += 500;
  vmListeners.input({ target: plainEl });
  check('__acpSuppressTelemetry suppresses input/keydown/click and resumes when cleared',
    supCount === 0 && vmReported.length === preSup + 1 && vmReported.at(-1).text === 'caio@example.com',
    { supCount, last: vmReported.at(-1) });

  // Execute the real fillComputerLogin cdpEval expression in a fake DOM to confirm flag is true during dispatchEvent and false after
  let flagDuringInput = null;
  const mkInput = (type, name) => ({
    type, name, offsetParent: {}, disabled: false, value: '',
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 20 }),
    dispatchEvent: (e) => { if (e.type === 'input') flagDuringInput = fillCtx.window.__acpSuppressTelemetry; },
    closest: () => null,
  });
  const fakePass = mkInput('password', 'password');
  const fakeUser = mkInput('email', 'email');
  const fillCtx = {
    window: { outerWidth: 1280, outerHeight: 800, innerWidth: 1280, innerHeight: 712, screenX: 0, screenY: 0, __acpSuppressTelemetry: false },
    document: { querySelectorAll: (sel) => (sel.includes('password') ? [fakePass] : sel.includes('email') ? [fakeUser] : []) },
    HTMLInputElement: { prototype: {} },
    Event: function (t) { this.type = t; },
    location: { origin: 'https://app.example.com' },
    Math, Object, Boolean,
  };
  const evalOut = vm.runInNewContext(lastPageEvalExpr, fillCtx);
  check('fillComputerLogin sets __acpSuppressTelemetry=true during input dispatch and resets to false in finally',
    evalOut.ok === true && flagDuringInput === true && fillCtx.window.__acpSuppressTelemetry === false,
    { evalOut, flagDuringInput, after: fillCtx.window.__acpSuppressTelemetry });

  // 12) stopComputer emits stopped state
  const preStop = sse1.events.length;
  await local('POST', '/computer/stop');
  await waitFor(() => sse1.events.slice(preStop).some((e) => e.type === 'computer_state' && e.status === 'stopped'));
  check('stopComputer emits computer_state stopped',
    sse1.events.slice(preStop).some((e) => e.type === 'computer_state' && e.status === 'stopped'),
    sse1.events.slice(preStop));
} catch (e) {
  console.error(e);
  failed++;
} finally {
  if (sse1) sse1.close();
  if (sse2) sse2.close();
  if (sse3) sse3.close();
  bridge.kill();
  mockCdp.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(logs.slice(-2500));
  process.exit(1);
}
console.log('COMPUTER CURSOR TELEMETRY + CDP PROXY OK');
