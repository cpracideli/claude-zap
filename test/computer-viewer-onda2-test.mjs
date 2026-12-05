// Onda 2 — viewer noVNC (bridge.mjs computerViewerHtml) postMessage contract:
// 74f17a connection state (computer-connecting / computer-connected / computer-disconnected / canvas-rect connected+fb)
// 8e05b2 clipboard validation + special keys / shortcuts (computer-key, computer-shortcut, acks)
// 1bbfa0 zoom (fit/100/in/out/set) + pointer modes (touch/pan/right) without breaking coordinate mapping
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const dir = path.dirname(new URL(import.meta.url).pathname);
const tmp = path.join(dir, 'tmp-viewer-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(tmp, { recursive: true });
process.env.BRIDGE_IMPORT_ONLY = '1';
process.env.DATA_DIR = path.join(tmp, 'data');
process.env.CLAUDE_WORKDIR = path.join(tmp, 'work');
const { computerViewerHtml } = await import(path.join(dir, '..', 'bridge', 'bridge.mjs'));

let passed = 0;
const check = (name, cond, detail) => {
  if (!cond) { console.error('FAIL:', name, detail !== undefined ? JSON.stringify(detail) : ''); process.exitCode = 1; return; }
  passed++; console.log('PASS:', name);
};

function makeViewer(viewOnly = false) {
  const html = computerViewerHtml('/admin/computer/ws', viewOnly);
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^\s*import RFB from [^;]+;\s*/, '');
  const els = new Map();
  const canvas = { width: 1280, height: 800, getBoundingClientRect: () => ({ left: 10, top: 20, width: 640, height: 400 }) };
  const element = (id) => {
    if (!els.has(id)) {
      const listeners = {};
      els.set(id, {
        id, hidden: false, value: '', style: {}, attributes: {}, listeners, textContent: '', clientWidth: 640, clientHeight: 400,
        addEventListener(type, handler) { (listeners[type] = listeners[type] || []).push(handler); },
        setAttribute(n, v) { this.attributes[n] = v; },
        focus() { this.focused = true; },
        querySelector: (sel) => (sel === 'canvas' && rfbs.length && rfbs.at(-1).hasCanvas ? canvas : null),
      });
    }
    return els.get(id);
  };
  const fire = (id, type, ev = {}) => {
    const e = { stopped: false, prevented: false, cancelable: true, stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; }, ...ev };
    for (const h of element(id).listeners[type] || []) h(e);
    return e;
  };
  const sent = [];
  const parentWindow = { postMessage(message, origin) { sent.push({ message, origin }); } };
  const winListeners = {};
  const win = { addEventListener(t, h) { winListeners[t] = h; }, parent: parentWindow, location: { origin: 'http://localhost' } };
  const timers = [];
  const rfbs = [];
  class FakeDisplay {
    constructor() { this._viewportLoc = { x: 0, y: 0, w: 1280, h: 800 }; this.scale = 0.5; this.posCalls = []; }
    viewportChangeSize(w, h) { this._viewportLoc.w = w; this._viewportLoc.h = h; }
    viewportChangePos(dx, dy) { this.posCalls.push([dx, dy]); const v = this._viewportLoc; v.x = Math.max(0, Math.min(1280 - v.w, v.x + Math.floor(dx))); v.y = Math.max(0, Math.min(800 - v.h, v.y + Math.floor(dy))); }
  }
  class FakeRfb {
    constructor(target, url) {
      this.url = url; this.listeners = {}; this.keys = []; this.mouse = []; this.viewOnly = false; this.focusCount = 0;
      this._fbWidth = 0; this._fbHeight = 0; this._display = new FakeDisplay(); this.hasCanvas = false; this._scaleViewport = false; this._clipViewport = false;
      rfbs.push(this);
    }
    set scaleViewport(v) { this._scaleViewport = v; if (v) this._display.scale = 0.5; else this._updateScale && this._updateScale(); }
    get scaleViewport() { return this._scaleViewport; }
    set clipViewport(v) { this._clipViewport = v; }
    get clipViewport() { return this._clipViewport; }
    _updateScale() { this._display.scale = this._scaleViewport ? 0.5 : 1; }
    addEventListener(t, h) { this.listeners[t] = h; }
    focus() { this.focusCount++; }
    sendKey(keysym, code, down) { this.keys.push([keysym, code === undefined ? null : code, down === undefined ? null : down]); }
    clipboardPasteFrom(t) { this.clip = t; }
    _sendMouse(x, y, mask) { this.mouse.push([x, y, mask]); }
    disconnect() { this.disconnected = true; }
    connectNow() { this._fbWidth = 1280; this._fbHeight = 800; this.hasCanvas = true; this.listeners.connect(); }
  }
  const ctx = {
    document: { getElementById: element }, window: win, parent: parentWindow, location: { protocol: 'http:', host: 'localhost', origin: 'http://localhost' },
    RFB: FakeRfb, setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout() {},
    requestAnimationFrame: (f) => f(), Math, Map, Number, String, Boolean, Array, JSON, isFinite, Object,
  };
  vm.runInNewContext(script, ctx);
  const post = (data, origin = 'http://localhost') => winListeners.message({ data, source: parentWindow, origin });
  const last = (type) => sent.filter((x) => x.message.type === type).at(-1)?.message;
  return { sent, post, last, rfbs, element, fire, timers, canvas };
}

try {
  // ---- 74f17a connection lifecycle ----
  const v = makeViewer(false);
  const c1 = v.last('computer-connecting');
  check('emits computer-connecting on first connect', c1 && c1.attempt === 1 && c1.reconnect === false, c1);
  check('postMessage targets same origin only', v.sent.every((x) => x.origin === 'http://localhost'));
  v.rfbs[0].connectNow();
  const conn = v.last('computer-connected');
  check('computer-connected carries real framebuffer size', conn && conn.fb.w === 1280 && conn.fb.h === 800, conn);
  const rect = v.last('computer-canvas-rect');
  check('canvas-rect connected:true with fb + rect + viewport + scale', rect && rect.connected === true && rect.fb.w === 1280 && rect.rect && rect.rect.width === 640 && rect.viewport && typeof rect.scale === 'number', rect);
  v.rfbs[0].listeners.disconnect({ detail: { clean: false } });
  const disc = v.last('computer-disconnected');
  const rectOff = v.last('computer-canvas-rect');
  check('disconnect emits computer-disconnected + canvas-rect connected:false', disc && disc.clean === false && disc.reconnectInMs === 2000 && rectOff.connected === false && rectOff.rect === null, { disc, rectOff });
  v.timers.at(-1).f();
  const c2 = v.last('computer-connecting');
  check('auto-reconnect emits computer-connecting with reconnect:true', c2 && c2.attempt === 2 && c2.reconnect === true && v.rfbs.length === 2, c2);
  v.rfbs[1].connectNow();
  v.post({ type: 'computer-reconnect' });
  check('computer-reconnect forces a fresh RFB connection', v.rfbs.length === 3 && v.rfbs[1].disconnected === true && v.last('computer-connecting').attempt === 3);
  v.rfbs[2].connectNow();
  const rfb = v.rfbs[2];
  v.post({ type: 'computer-state-request' });
  const st = v.last('computer-view-state');
  check('computer-state-request returns full view state', st && st.connected === true && st.zoom.mode === 'fit' && st.pointerMode === 'touch' && st.fb.w === 1280, st);
  v.post({ type: 'viewOnly', value: false });

  // ---- 8e05b2 keys + clipboard ----
  rfb.keys.length = 0;
  v.post({ type: 'computer-key', key: 'Escape', id: 'k1' });
  let ack = v.last('computer-key-ack');
  check('Esc sends XK_Escape down/up and acks', ack.ok && ack.id === 'k1' && JSON.stringify(rfb.keys) === JSON.stringify([[0xff1b, 'Escape', true], [0xff1b, 'Escape', false]]), rfb.keys);
  const expectKeys = { Tab: 0xff09, Enter: 0xff0d, Backspace: 0xff08, ArrowUp: 0xff52, ArrowDown: 0xff54, ArrowLeft: 0xff51, ArrowRight: 0xff53 };
  let allOk = true;
  for (const [k, sym] of Object.entries(expectKeys)) {
    rfb.keys.length = 0;
    v.post({ type: 'computer-key', key: k });
    if (!(v.last('computer-key-ack').ok && rfb.keys[0][0] === sym && rfb.keys.length === 2)) allOk = false;
  }
  check('Tab/Enter/Backspace/arrows map to X11 keysyms', allOk);
  for (const combo of ['ctrl+a', 'cmd+c', 'Ctrl+V']) {
    rfb.keys.length = 0;
    v.post({ type: 'computer-shortcut', combo });
    const letter = combo.slice(-1).toLowerCase().charCodeAt(0);
    check('shortcut ' + combo + ' = Control down, key, Control up', v.last('computer-key-ack').ok && JSON.stringify(rfb.keys.map((x) => [x[0], x[2]])) === JSON.stringify([[0xffe3, true], [letter, true], [letter, false], [0xffe3, false]]), rfb.keys);
  }
  v.post({ type: 'computer-key', key: 'Bogus' });
  check('unknown key is rejected with error ack', v.last('computer-key-ack').ok === false && v.last('computer-key-ack').error === 'unknown_key');
  v.post({ type: 'clipboard', text: 'olá mundo', id: 'c1' });
  let cack = v.last('computer-clipboard-ack');
  check('clipboard paste sets remote clipboard and acks', cack.ok && cack.id === 'c1' && cack.chars === 9 && rfb.clip === 'olá mundo', cack);
  rfb.keys.length = 0;
  v.post({ type: 'clipboard', text: 'abc', paste: true });
  check('clipboard paste:true also sends Ctrl+V', v.last('computer-clipboard-ack').pasted === true && rfb.keys.some((k) => k[0] === 0x76));
  v.post({ type: 'clipboard', text: '' });
  check('empty clipboard is rejected', v.last('computer-clipboard-ack').ok === false && v.last('computer-clipboard-ack').error === 'empty');
  v.post({ type: 'clipboard', text: 42 });
  check('non-string clipboard is rejected', v.last('computer-clipboard-ack').error === 'invalid_text');
  v.post({ type: 'clipboard', text: 'x'.repeat(20001) });
  check('oversized clipboard is rejected', v.last('computer-clipboard-ack').error === 'too_long');
  rfb.keys.length = 0;
  v.post({ type: 'clipboard', text: 'é😀', mode: 'type' });
  check('clipboard mode:type types Unicode keysyms', v.last('computer-clipboard-ack').mode === 'type' && rfb.keys.map((k) => k[0]).join(',') === [0xe9, 0x0101f600].join(','));
  v.post({ type: 'viewOnly', value: true });
  v.post({ type: 'clipboard', text: 'blocked' });
  v.post({ type: 'computer-key', key: 'Enter' });
  check('read-only mode blocks clipboard and keys', v.last('computer-clipboard-ack').error === 'readonly' && v.last('computer-key-ack').error === 'readonly' && rfb.clip !== 'blocked');
  v.post({ type: 'clipboard', text: 'evil' }, 'https://evil.example');
  check('foreign-origin messages are ignored', rfb.clip !== 'evil');
  v.post({ type: 'viewOnly', value: false });

  // ---- 1bbfa0 zoom + pointer modes ----
  v.post({ type: 'computer-zoom', action: '100' });
  let vs = v.last('computer-view-state');
  check('zoom 100% switches to clipped viewport at scale 1', vs.zoom.mode === 'scale' && vs.zoom.scale === 1 && rfb.clipViewport === true && rfb.scaleViewport === false && rfb._display.scale === 1 && rfb._display._viewportLoc.w === 640, { vs, vp: rfb._display._viewportLoc });
  v.post({ type: 'computer-zoom', action: 'in' });
  vs = v.last('computer-view-state');
  check('zoom in multiplies scale by 1.25 and shrinks viewport (fb px = container/scale)', vs.zoom.scale === 1.25 && rfb._display.scale === 1.25 && rfb._display._viewportLoc.w === 512, { vs, vp: rfb._display._viewportLoc });
  v.post({ type: 'computer-zoom', action: 'set', scale: 99 });
  check('zoom set is clamped to max 4', v.last('computer-view-state').zoom.scale === 4);
  rfb._updateScale();
  check('noVNC internal rescale keeps the chosen zoom', rfb._display.scale === 4);
  v.post({ type: 'computer-zoom', action: 'fit' });
  vs = v.last('computer-view-state');
  check('fit restores scaleViewport', vs.zoom.mode === 'fit' && rfb.scaleViewport === true && rfb.clipViewport === false, vs);
  v.post({ type: 'computer-zoom', action: 'out' });
  check('zoom out below fit stays in fit', v.last('computer-view-state').zoom.mode === 'fit');

  // right click one-shot
  v.post({ type: 'computer-pointer-mode', mode: 'right' });
  check('pointer mode right reported', v.last('computer-view-state').pointerMode === 'right');
  rfb.mouse.length = 0;
  const pd = v.fire('screen', 'pointerdown', { clientX: 110, clientY: 70, pointerId: 1 });
  check('right mode: tap sends right button (mask 4) at canvas coords', JSON.stringify(rfb.mouse) === JSON.stringify([[100, 50, 0], [100, 50, 4], [100, 50, 0]]) && pd.stopped, rfb.mouse);
  check('right mode is one-shot (back to touch)', v.last('computer-view-state').pointerMode === 'touch' && v.last('computer-pointer-ack').action === 'right-click');
  const td = v.fire('screen', 'touchstart', {});
  check('touch mode does not swallow events (noVNC handles taps)', td.stopped === false);

  // pan mode with zoom
  v.post({ type: 'computer-zoom', action: '100' });
  v.post({ type: 'computer-pointer-mode', mode: 'pan' });
  const md = v.fire('screen', 'mousedown', {});
  check('pan mode swallows mouse/touch so no remote click happens', md.stopped && md.prevented);
  rfb.mouse.length = 0;
  v.fire('screen', 'pointerdown', { clientX: 300, clientY: 200, pointerId: 7 });
  v.fire('screen', 'pointermove', { clientX: 200, clientY: 150, pointerId: 7 });
  v.fire('screen', 'pointerup', { clientX: 200, clientY: 150, pointerId: 7 });
  check('pan drag moves the viewport (delta / scale) and never clicks', rfb._display.posCalls.some((p) => p[0] === 100 && p[1] === 50) && rfb.mouse.length === 0, rfb._display.posCalls);
  // pinch
  v.fire('screen', 'pointerdown', { clientX: 100, clientY: 100, pointerId: 1 });
  v.fire('screen', 'pointerdown', { clientX: 200, clientY: 100, pointerId: 2 });
  v.fire('screen', 'pointermove', { clientX: 300, clientY: 100, pointerId: 2 });
  check('pinch in pan mode zooms (distance ratio x2)', v.last('computer-view-state').zoom.scale === 2 && rfb._display.scale === 2, v.last('computer-view-state').zoom);
  v.fire('screen', 'pointerup', { pointerId: 1 });
  v.fire('screen', 'pointerup', { pointerId: 2 });
  v.post({ type: 'computer-pointer-mode', mode: 'touch' });
  check('back to touch mode', v.last('computer-view-state').pointerMode === 'touch');

  // read-only viewer still reports state
  const ro = makeViewer(true);
  ro.rfbs[0].connectNow();
  ro.post({ type: 'computer-state-request' });
  check('read-only viewer reports viewOnly in view state', ro.last('computer-view-state').viewOnly === true);
  console.log('\nVIEWER ONDA2: ' + passed + ' passed' + (process.exitCode ? ' (with failures)' : ''));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
