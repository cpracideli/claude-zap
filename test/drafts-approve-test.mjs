// Onda 2 / 01c808 — Drafts + Action Inbox: 'Aprovar & Disparar' idempotente, log, cancel, recuperação de envio
// interrompido (uncertain) e push com deep link #/inbox?draft=ID (espelhado no ntfy pelo painel).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
const tmp = path.join(dir, 'tmp-drafts-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });
const DATA = path.join(tmp, '.bridge');
const PORT = 4192, WAHA_PORT = 4191, PANEL_PORT = 4193;
const TOKEN = 'drafts-tok';

const wahaAll = [];
// only messages to third parties (owner 5511999990000 receives decision notices)
const wahaSent = { filter: (f) => wahaAll.filter((m) => !m.chatId.startsWith('5511999990000')).filter(f), some: (f) => wahaAll.filter((m) => !m.chatId.startsWith('5511999990000')).some(f) };
let wahaDelayMs = 0;
const waha = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', async () => {
    if (req.url.startsWith('/api/contacts/check-exists')) {
      const phone = new URL(req.url, 'http://x').searchParams.get('phone');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ numberExists: true, chatId: phone + '@c.us' }));
    }
    if (req.url === '/api/sendText') { if (wahaDelayMs) await new Promise((r) => setTimeout(r, wahaDelayMs)); try { wahaAll.push(JSON.parse(b)); } catch {} }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
}).listen(WAHA_PORT);
const pushes = [];
const panel = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => { if (req.url === '/api/push/dispatch') { try { pushes.push(JSON.parse(b)); } catch {} } res.writeHead(200); res.end('{}'); });
}).listen(PANEL_PORT);

let bridge = null;
let logs = '';
function startBridge() {
  bridge = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env, PORT: String(PORT), HOME: tmp, DATA_DIR: DATA, CLAUDE_WORKDIR: path.join(tmp, 'workspace'),
      WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT, WAHA_API_KEY: 'k', WAHA_SESSION: 'S', ALLOWED_NUMBERS: '5511999990000',
      WHATSAPP_ALLOW_THIRD_PARTY: 'true', BRIDGE_ADMIN_TOKEN: TOKEN, STARTUP_NOTICE: 'false', SCHEDULER_TICK_MS: '300',
      AI_MEMORY_AUTO: 'false', AI_MEMORY: 'off', BRIDGE_AUTO_TITLE: 'off', PANEL_INTERNAL_URL: 'http://127.0.0.1:' + PANEL_PORT,
      CLAUDE_BIN: path.join(tmp, 'no-claude'), AGY_BIN: path.join(tmp, 'no-agy'), OPENCODE_BIN: path.join(tmp, 'no-oc'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stdout.on('data', (d) => { logs += d; });
  bridge.stderr.on('data', (d) => { logs += d; });
}
const stopBridge = () => new Promise((r) => { if (!bridge || bridge.exitCode !== null) return r(); bridge.once('exit', r); bridge.kill('SIGTERM'); });
const api = async (method, p, body, headers = {}) => {
  const r = await fetch('http://127.0.0.1:' + PORT + p, {
    method, headers: { ...(p.startsWith('/admin') ? { Authorization: 'Bearer ' + TOKEN } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let parsed = txt; try { parsed = JSON.parse(txt); } catch {}
  return { status: r.status, body: parsed };
};
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
let passed = 0;
const check = (name, cond, detail) => {
  if (!cond) { console.error('FAIL:', name, detail !== undefined ? JSON.stringify(detail).slice(0, 800) : ''); console.error(logs.slice(-1500)); process.exitCode = 1; throw new Error(name); }
  passed++; console.log('PASS:', name);
};
const healthy = () => until(async () => { try { return (await api('GET', '/health')).status === 200; } catch { return false; } });

try {
  startBridge();
  check('bridge up', await healthy());
  const src = fs.readFileSync(bridgePath, 'utf8');
  check('bot instructions route third-party previews to /drafts', src.includes('SEMPRE que for mostrar uma PRÉVIA de mensagem para terceiros') && src.includes('Aprovar & Disparar'));

  const d = (await api('POST', '/drafts', { channel: 'whatsapp', to: '5511988887777', body: 'Oi João, confirmo amanhã 10h.', note: 'confirmação' })).body;
  check('agent creates pending draft with log + kind', d.id && d.status === 'draft' && d.kind === 'third-party' && d.log[0].event === 'created', d);
  const push = await until(() => pushes.find((p) => p.tag === 'draft-' + d.id));
  check('push/ntfy payload deep-links to #/inbox?draft=ID', push && push.url === '/#/inbox?draft=' + d.id && push.draftId === d.id, push);
  const inbox = (await api('GET', '/admin/inbox')).body;
  check('Action Inbox lists draft', inbox.drafts.some((x) => x.id === d.id));
  const one = await api('GET', '/admin/drafts/' + d.id);
  check('GET /admin/drafts/:id', one.status === 200 && one.body.id === d.id);
  check('local GET /drafts/:id', (await api('GET', '/drafts/' + d.id)).body.id === d.id);

  // approve with last-second edit; two concurrent clicks -> exactly one WhatsApp message
  wahaDelayMs = 400;
  const [a1, a2] = await Promise.all([
    api('POST', '/admin/drafts/' + d.id + '/approve', { body: 'Oi João, confirmo amanhã às 10h!', idempotencyKey: 'tap-1' }),
    new Promise((r) => setTimeout(r, 80)).then(() => api('POST', '/admin/drafts/' + d.id + '/approve', { idempotencyKey: 'tap-2' })),
  ]);
  wahaDelayMs = 0;
  const sentTexts = wahaSent.filter((m) => m.text.includes('confirmo amanhã'));
  check('approve sends edited text once', a1.status === 200 && a1.body.status === 'sent' && sentTexts.length === 1 && sentTexts[0].text.includes('às 10h!'), { sentTexts, a2 });
  check('concurrent approve gets 409 in_progress', a2.status === 409 && a2.body.code === 'in_progress', a2);
  const again = await api('POST', '/admin/drafts/' + d.id + '/approve', { idempotencyKey: 'tap-1' });
  check('re-approve after sent returns alreadySent without resending', again.status === 200 && again.body.alreadySent === true && wahaSent.filter((m) => m.text.includes('confirmo amanhã')).length === 1, again);
  const sendAgain = await api('POST', '/admin/drafts/' + d.id + '/send');
  check('legacy /send is idempotent too', sendAgain.body.alreadySent === true && wahaSent.filter((m) => m.text.includes('confirmo amanhã')).length === 1);
  const after = (await api('GET', '/admin/drafts/' + d.id)).body;
  const evs = after.log.map((x) => x.event);
  check('log records approved/sending/sent/duplicate-blocked + delivery', ['created', 'edited', 'approved', 'sending', 'sent', 'duplicate-blocked'].every((e) => evs.includes(e)) && after.sentAt && after.approvedAt && after.delivery.chatId === '5511988887777@c.us' && after.attempts === 1, after.log);
  check('audit has draft-approve + draft-send', /draft-approve/.test(fs.readFileSync(path.join(DATA, 'audit.log'), 'utf8')) && /draft-send/.test(fs.readFileSync(path.join(DATA, 'audit.log'), 'utf8')));
  check('sent draft leaves the inbox', !(await api('GET', '/admin/inbox')).body.drafts.some((x) => x.id === d.id));

  // cancel
  const c = (await api('POST', '/drafts', { channel: 'whatsapp', to: '5511977776666', body: 'não enviar' })).body;
  const can = await api('POST', '/drafts/' + c.id + '/cancel', { reason: 'desisti' });
  check('agent can cancel draft (kept with log)', can.body.status === 'cancelled' && can.body.log.at(-1).event === 'cancelled');
  const canSend = await api('POST', '/admin/drafts/' + c.id + '/approve', {});
  check('cancelled draft cannot be approved', canSend.status === 409 && canSend.body.code === 'cancelled' && !wahaSent.some((m) => m.text === 'não enviar'));
  check('agents cannot approve via local route', (await api('POST', '/drafts/' + c.id + '/approve', {})).status === 400);

  // interrupted send -> uncertain after restart, needs confirmResend
  const u = (await api('POST', '/drafts', { channel: 'whatsapp', to: '5511966665555', body: 'mensagem incerta' })).body;
  await stopBridge();
  // simulate a crash mid-send: persisted status 'sending' (state lives in state.db kv; patch via sqlite)
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(DATA, 'state.db'));
  const row = db.prepare("SELECT value FROM kv_store WHERE key = 'drafts'").get();
  const arr = JSON.parse(row.value);
  arr.find((x) => x.id === u.id).status = 'sending';
  db.prepare("UPDATE kv_store SET value = ? WHERE key = 'drafts'").run(JSON.stringify(arr));
  db.close();
  startBridge();
  check('bridge restarted', await healthy());
  const ur = (await api('GET', '/admin/drafts/' + u.id)).body;
  check('interrupted send becomes error + uncertain on boot', ur.status === 'error' && ur.uncertain === true && ur.log.at(-1).event === 'interrupted', ur);
  const blocked = await api('POST', '/admin/drafts/' + u.id + '/approve', {});
  check('uncertain draft requires confirmResend', blocked.status === 409 && blocked.body.code === 'uncertain' && !wahaSent.some((m) => m.text === 'mensagem incerta'), blocked);
  const forced = await api('POST', '/admin/drafts/' + u.id + '/approve', { confirmResend: true });
  check('confirmResend sends once and clears uncertain', forced.body.status === 'sent' && !forced.body.uncertain && wahaSent.filter((m) => m.text === 'mensagem incerta').length === 1, forced.body);

  // failure path keeps draft actionable + push with deep link
  const e = (await api('POST', '/drafts', { channel: 'email', to: 'x@y.z', subject: 'oi', body: 'corpo' })).body;
  const ef = await api('POST', '/admin/drafts/' + e.id + '/approve', {});
  const efd = (await api('GET', '/admin/drafts/' + e.id)).body;
  check('failed send -> error status, logged, still in inbox', ef.status === 400 && efd.status === 'error' && efd.log.some((x) => x.event === 'error') && (await api('GET', '/admin/inbox')).body.drafts.some((x) => x.id === e.id), efd);
  check('failure push links to the draft', Boolean(await until(() => pushes.find((p) => p.title === 'Falha ao enviar rascunho' && p.url === '/#/inbox?draft=' + e.id))));
  console.log('\nDRAFTS APPROVE: ' + passed + ' passed');
} catch (err) {
  if (!process.exitCode) { console.error(err); process.exitCode = 1; }
} finally {
  await stopBridge();
  waha.close(); panel.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
