// Onda 2 / 0cb331 — semáforo de confiabilidade: GET /admin/reliability (quiet, provider, token), cache curto e snooze.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
const tmp = path.join(dir, 'tmp-reliability-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });
const DATA = path.join(tmp, '.bridge');
fs.mkdirSync(DATA, { recursive: true });
const PORT = 4202, WAHA_PORT = 4201;
const TOKEN = 'rel-tok';

const waha = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }); }).listen(WAHA_PORT);

let bridge = null;
let logs = '';
function startBridge(extra = {}) {
  bridge = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env, PORT: String(PORT), HOME: tmp, DATA_DIR: DATA, CLAUDE_WORKDIR: path.join(tmp, 'workspace'),
      WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT, WAHA_API_KEY: 'k', WAHA_SESSION: 'S', ALLOWED_NUMBERS: '5511999990000',
      BRIDGE_ADMIN_TOKEN: TOKEN, STARTUP_NOTICE: 'false', AI_MEMORY_AUTO: 'false', AI_MEMORY: 'off', BRIDGE_AUTO_TITLE: 'off',
      CLAUDE_BIN: path.join(tmp, 'no-claude'), AGY_BIN: path.join(tmp, 'no-agy'), OPENCODE_BIN: path.join(tmp, 'no-oc'),
      RCLONE_CONFIG: '', ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stdout.on('data', (d) => { logs += d; });
  bridge.stderr.on('data', (d) => { logs += d; });
}
const stopBridge = () => new Promise((r) => { if (!bridge || bridge.exitCode !== null) return r(); bridge.once('exit', r); bridge.kill('SIGTERM'); });
const api = async (method, p, body) => {
  const r = await fetch('http://127.0.0.1:' + PORT + p, {
    method, headers: { Authorization: 'Bearer ' + TOKEN, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let parsed = txt; try { parsed = JSON.parse(txt); } catch {}
  return { status: r.status, body: parsed };
};
const until = async (fn, ms = 10000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
let passed = 0;
const check = (name, cond, detail) => {
  if (!cond) { console.error('FAIL:', name, detail !== undefined ? JSON.stringify(detail).slice(0, 1200) : ''); console.error(logs.slice(-1500)); process.exitCode = 1; throw new Error(name); }
  passed++; console.log('PASS:', name);
};
const healthy = () => until(async () => { try { return (await fetch('http://127.0.0.1:' + PORT + '/health')).status === 200; } catch { return false; } });
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const H = 3600000;
const ALERT_KEYS = ['id', 'category', 'severity', 'short', 'title', 'detail', 'since'];

try {
  // ---- 1) estado saudável: nada configurado -> healthy:true, alerts:[]
  startBridge();
  check('bridge up (healthy)', await healthy());
  check('unauthorized without token', (await fetch('http://127.0.0.1:' + PORT + '/admin/reliability')).status === 401);
  let r = await api('GET', '/admin/reliability');
  check('healthy shape', r.status === 200 && r.body.healthy === true && Array.isArray(r.body.alerts) && r.body.alerts.length === 0 && r.body.severity === 'ok', r.body);
  await stopBridge();

  // ---- 2) semear os 3 cenários
  fs.writeFileSync(path.join(DATA, 'schedules.json'), JSON.stringify([
    { id: 'q1', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'ms-rewards', prompt: 'x', quiet: true },
    { id: 'q2', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'quiet ok', prompt: 'x', quiet: true },
    { id: 'q3', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'quiet erro antigo', prompt: 'x', quiet: true },
    { id: 'q4', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'quiet pausada', prompt: 'x', quiet: true, paused: true },
    { id: 'n1', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'normal com erro', prompt: 'x' },
    { id: 'q5', chatId: '5511999990000@c.us', cron: '0 3 1 1 *', description: 'quiet 1 erro', prompt: 'x', nudge: true },
  ]));
  const run = (status, ago, text = '') => ({ id: crypto.randomBytes(4).toString('hex'), at: iso(ago + 60000), done: iso(ago), trigger: 'schedule', status, text });
  fs.writeFileSync(path.join(DATA, 'routine-runs.json'), JSON.stringify({
    q1: [run('ok', 50 * H), run('error', 24 * H, 'Error: ETIMEDOUT rewards'), run('error', 0.3 * H, 'Error: ETIMEDOUT rewards')],
    q2: [run('error', 10 * H), run('quiet', 1 * H)],
    q3: [run('error', 100 * H)],
    q4: [run('error', 1 * H), run('error', 0.5 * H)],
    n1: [run('error', 1 * H)],
    q5: [run('ok', 5 * H), run('error', 2 * H, 'boom'), { id: 'zz', at: iso(0), trigger: 'manual', status: 'running' }],
  }));
  fs.writeFileSync(path.join(DATA, 'audit.log'), [
    { at: iso(3 * H), action: 'provider-failover', chatId: 'c', from: 'opencode', to: 'claude', bot: 'default' },
    { at: iso(20 * 60000), action: 'provider-failover', chatId: 'c', from: 'claude', to: 'antigravity', bot: 'default' },
    { at: iso(10 * 60000), action: 'other' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
  fs.writeFileSync(path.join(DATA, 'credential-expiry.json'), JSON.stringify([
    { id: 'gdrive', label: 'Google Drive (gdrive:)', expiresAt: new Date(Date.now() + 14 * H).toISOString() },
    { id: 'far', label: 'Longe', expiresAt: new Date(Date.now() + 30 * 24 * H).toISOString() },
    { id: 'dead', label: 'Expirado', expiresAt: iso(2 * H), href: '/#/computer' },
  ]));
  const rcloneDir = path.join(tmp, '.config', 'rclone');
  fs.mkdirSync(rcloneDir, { recursive: true });
  const rcloneConf = path.join(rcloneDir, 'rclone.conf');
  const tok = (rt) => JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: rt, expiry: new Date().toISOString() });
  fs.writeFileSync(rcloneConf, '[gphotos]\ntype = google photos\ntoken = ' + tok('rt-1') + '\n\n[gdrive]\ntype = drive\ntoken = ' + tok('rt-2') + '\n');

  // TTL do modo Testando = 1 dia -> refresh token recém-visto vence em ~24h (< 48h de aviso)
  startBridge({ RCLONE_CONFIG: rcloneConf, RELIABILITY_TESTING_TTL_DAYS: '1', RELIABILITY_CACHE_MS: '60000' });
  check('bridge up (seeded)', await healthy());
  r = await api('GET', '/admin/reliability');
  check('unhealthy with alerts', r.status === 200 && r.body.healthy === false && r.body.alerts.length > 0, r.body);
  const A = Object.fromEntries(r.body.alerts.map((a) => [a.id, a]));
  check('every alert has the contract fields', r.body.alerts.every((a) => ALERT_KEYS.every((k) => typeof a[k] === 'string' && a[k]) && ['quiet', 'provider', 'token'].includes(a.category) && ['warn', 'err'].includes(a.severity) && a.action && a.action.label && a.action.type), r.body.alerts);
  check('worst severity is err', r.body.severity === 'err');
  check('errs sorted first', r.body.alerts.findIndex((a) => a.severity === 'warn') > r.body.alerts.findLastIndex((a) => a.severity === 'err'));

  // quiet
  check('quiet q1: 2 consecutive -> err', A['quiet:q1'] && A['quiet:q1'].severity === 'err' && A['quiet:q1'].count === 2 && /2x seguidas/.test(A['quiet:q1'].short) && /ETIMEDOUT/.test(A['quiet:q1'].log), A['quiet:q1']);
  check('quiet q1 action opens routine', A['quiet:q1'].action.href === '/#/schedules?id=q1' && A['quiet:q1'].action.type === 'open-routine' && A['quiet:q1'].action.targetId === 'q1');
  check('quiet q1 since = first failure of the streak', Math.abs(Date.parse(A['quiet:q1'].since) - (Date.now() - 24 * H)) < 5 * 60000, A['quiet:q1'].since);
  check('quiet q5 (nudge, running ignored): 1 error -> warn', A['quiet:q5'] && A['quiet:q5'].severity === 'warn' && A['quiet:q5'].count === 1, A['quiet:q5']);
  check('recovered/old/paused/non-quiet routines ignored', !A['quiet:q2'] && !A['quiet:q3'] && !A['quiet:q4'] && !A['quiet:n1']);

  // provider
  const fo = A['provider:failover:claude'];
  check('recent failover alert', fo && fo.category === 'provider' && fo.severity === 'warn' && fo.count === 1 && /Antigravity/.test(fo.short) && fo.action.href === '/#/providers' && fo.action.type === 'switch-provider', fo);
  check('old failover (>60 min) ignored', !A['provider:failover:opencode']);

  // token
  check('registry token near expiry -> warn', A['token:gdrive'] && A['token:gdrive'].severity === 'warn' && /expira em 14h/.test(A['token:gdrive'].short), A['token:gdrive']);
  check('registry token expired -> err', A['token:dead'] && A['token:dead'].severity === 'err' && A['token:dead'].action.href === '/#/computer' && A['token:dead'].action.type === 'renew-token');
  check('far token ignored', !A['token:far']);
  const gp = A['token:rclone:gphotos'];
  check('rclone testing-mode remote -> warn', gp && gp.severity === 'warn' && gp.action.targetId === 'rclone:gphotos' && /reconnect gphotos:/.test(gp.detail) && !/rt-1/.test(JSON.stringify(gp)), gp);
  check('rclone remote not in testing list ignored', !A['token:rclone:gdrive']);
  check('no refresh token leaked', !JSON.stringify(r.body).includes('rt-1') && !JSON.stringify(r.body).includes('rt-2'));

  // cache curto: nova falha não aparece até expirar o cache; ?fresh=1 força
  fs.appendFileSync(path.join(DATA, 'audit.log'), JSON.stringify({ at: iso(60000), action: 'provider-failover', from: 'claude', to: 'antigravity' }) + '\n');
  const r2 = await api('GET', '/admin/reliability');
  check('cached result reused', r2.body.checkedAt === r.body.checkedAt && r2.body.alerts.find((a) => a.id === 'provider:failover:claude').count === 1);
  const r3 = await api('GET', '/admin/reliability?fresh=1');
  check('fresh=1 recomputes', r3.body.checkedAt !== r.body.checkedAt && r3.body.alerts.find((a) => a.id === 'provider:failover:claude').count === 2);

  // snooze 6h
  let s = await api('POST', '/admin/reliability/snooze', { id: 'quiet:q1' });
  check('snooze default 6h', s.status === 200 && Math.abs(Date.parse(s.body.until) - Date.now() - 6 * H) < 60000, s.body);
  check('snoozed alert hidden and listed', !s.body.alerts.some((a) => a.id === 'quiet:q1') && s.body.snoozed.some((x) => x.id === 'quiet:q1'));
  check('snooze requires id', (await api('POST', '/admin/reliability/snooze', {})).status === 400);
  r = await api('GET', '/admin/reliability?all=1');
  check('all=1 includes snoozed alerts', r.body.all.some((a) => a.id === 'quiet:q1') && !r.body.alerts.some((a) => a.id === 'quiet:q1'));
  s = await api('DELETE', '/admin/reliability/snooze/quiet%3Aq1');
  check('unsnooze restores alert', s.status === 200 && s.body.alerts.some((a) => a.id === 'quiet:q1') && !s.body.snoozed.length);
  // snooze every alert -> healthy
  for (const a of r.body.all) await api('POST', '/admin/reliability/snooze', { id: a.id, hours: 1 });
  r = await api('GET', '/admin/reliability');
  check('all snoozed -> healthy:true, alerts:[]', r.body.healthy === true && r.body.alerts.length === 0 && r.body.snoozed.length > 0, r.body);
  // snooze persists across restart
  await stopBridge();
  startBridge({ RCLONE_CONFIG: rcloneConf, RELIABILITY_TESTING_TTL_DAYS: '1' });
  check('bridge up (restart)', await healthy());
  r = await api('GET', '/admin/reliability');
  check('snooze persisted after restart', r.body.healthy === true && r.body.snoozed.length > 0, r.body);
  s = await api('DELETE', '/admin/reliability/snooze/all');
  check('unsnooze all', s.body.healthy === false && s.body.snoozed.length === 0);
  // reauth: novo refresh token zera a contagem; com TTL 1 dia ainda alerta, mas o firstSeen muda
  const beforeSince = s.body.alerts.find((a) => a.id === 'token:rclone:gphotos').since;
  await new Promise((x) => setTimeout(x, 1100));
  fs.writeFileSync(rcloneConf, '[gphotos]\ntype = google photos\ntoken = ' + tok('rt-NEW') + '\n');
  r = await api('GET', '/admin/reliability?fresh=1');
  const after = r.body.alerts.find((a) => a.id === 'token:rclone:gphotos');
  check('reauthorized refresh token restarts the clock', after && Date.parse(after.since) > Date.parse(beforeSince), { beforeSince, after });
  check('unknown reliability route 404', (await api('GET', '/admin/reliability/nope')).status === 404);

  console.log('\nALL PASS (' + passed + ')');
} catch (e) {
  if (!process.exitCode) { console.error(e); process.exitCode = 1; }
} finally {
  await stopBridge();
  waha.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
