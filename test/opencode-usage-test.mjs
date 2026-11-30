// Unit & integration tests for OpenCode usage tracking, 24h per-model quota estimation,
// incremental opencode.log parsing, canonical opencode.db fusion, /auto pressure, and hang recovery.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const dir = path.dirname(new URL(import.meta.url).pathname);
const tmp = path.join(dir, 'tmp-oc-usage');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });

const ocDataDir = path.join(tmp, '.local', 'share', 'opencode');
const ocLogDir = path.join(ocDataDir, 'log');
fs.mkdirSync(ocLogDir, { recursive: true });
const dbPath = path.join(ocDataDir, 'opencode.db');
const logPath = path.join(ocLogDir, 'opencode.log');
const bridgeDir = path.join(tmp, '.bridge');
fs.mkdirSync(bridgeDir, { recursive: true });

const NOW = Date.now();
const H = 3600000;
const D = 86400000;

// Seed opencode.db:
// - 45 days ago: 1 paid message (should NOT make plan='paid' because >30d ago)
// - Episode 1 (deepseek-v4.1-flash-free, ~6 days ago): 8 DB msgs + 2 title calls = 10 calls before limit hit
// - Episode 2 (deepseek-v4.1-flash-free, ~3 days ago): 18 DB msgs + 2 title calls = 20 calls before limit hit
//   -> Even sample count [10, 20] => real median = 15!
// - Today:
//   * deepseek-v4.1-flash-free: NO calls in last 24h (used=0), BUT hit limit 2 hours ago (>30 min!)
//     -> tests rateLimited=true with used=0 => percent MUST be 100 and freesAt=null, pressure=100!
//   * nemotron-3.5-lightning-free: 1 valid session with 3 user turns and 6 assistant msgs today (2h..1h ago)
//     -> tests canonical fusion (runs=3, msgs=6, sessions=1) and model isolation (nemotron healthy while deepseek limited)!
//   * 1 failed session with 1 user msg and 0 valid assistant msgs (should NOT count in turns/sessions!)
// - Also seed usage.jsonl today with 1 bogus/partial opencode run to verify canonical DB wins (no Math.max distortion).
const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE message (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    time_created INTEGER NOT NULL,
    time_updated INTEGER NOT NULL,
    data TEXT NOT NULL
  );
`);
const ins = db.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
let seq = 0;
const addAsst = (sid, ts, model, inp, out, reas, cr, cost = 0) => {
  const id = 'msg_a_' + (++seq);
  ins.run(id, sid, ts, ts + 200, JSON.stringify({
    role: 'assistant',
    modelID: model,
    providerID: 'opencode',
    cost,
    finish: 'stop',
    time: { created: ts, completed: ts + 200 },
    tokens: { total: inp + out + reas + cr, input: inp, output: out, reasoning: reas, cache: { read: cr, write: 0 } },
  }));
};
const addUser = (sid, ts) => {
  const id = 'msg_u_' + (++seq);
  ins.run(id, sid, ts, ts, JSON.stringify({ role: 'user', time: { created: ts } }));
};

// 1) Old paid message (45 days ago) -> outside 30-day window
addAsst('ses_old_paid', NOW - 45 * D, 'deepseek-v4.1-flash-free', 100, 20, 0, 0, 0.5);

// 2) Episode 1 for deepseek (~6 days ago): 8 assistant msgs + 2 title calls = 10
const ep1Hit = NOW - 6 * D;
for (let i = 0; i < 8; i++) {
  addAsst('ses_ep1', ep1Hit - (10 - i) * 60000, 'deepseek-v4.1-flash-free', 100, 10, 5, 50, 0);
}
addUser('ses_ep1', ep1Hit - 11 * 60000);

// 3) Episode 2 for deepseek (~3 days ago): 18 assistant msgs + 2 title calls = 20
const ep2Hit = NOW - 3 * D;
for (let i = 0; i < 18; i++) {
  addAsst('ses_ep2', ep2Hit - (20 - i) * 60000, 'deepseek-v4.1-flash-free', 100, 10, 5, 50, 0);
}
addUser('ses_ep2', ep2Hit - 21 * 60000);

// 4) Today: nemotron-3.5-lightning-free has 1 valid session, 3 user turns, 6 assistant steps (in last 2h)
const nemStart = NOW - 2 * H;
addUser('ses_nem_today', nemStart);
addAsst('ses_nem_today', nemStart + 1000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);
addAsst('ses_nem_today', nemStart + 2000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);
addUser('ses_nem_today', nemStart + 10 * 60000);
addAsst('ses_nem_today', nemStart + 10 * 60000 + 1000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);
addAsst('ses_nem_today', nemStart + 10 * 60000 + 2000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);
addUser('ses_nem_today', nemStart + 20 * 60000);
addAsst('ses_nem_today', nemStart + 20 * 60000 + 1000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);
addAsst('ses_nem_today', nemStart + 20 * 60000 + 2000, 'nemotron-3.5-lightning-free', 500, 50, 25, 1000, 0);

// 5) Failed session today (1 user msg + 1 empty assistant msg with 0 tokens and no finish) -> ignored
addUser('ses_failed', NOW - H);
ins.run('msg_zero_fail', 'ses_failed', NOW - H + 500, NOW - H + 500, JSON.stringify({
  role: 'assistant', modelID: 'deepseek-v4.1-flash-free', providerID: 'opencode', cost: 0,
  time: { created: NOW - H + 500 }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}));
db.close();

// Seed opencode.log with >70 KB of noise AFTER the limit hits (proving no 64 KB cap!)
const logLines = [];
const iso = (t) => new Date(t).toISOString();
// Ep1 title calls (2) + duplicate hits in same episode (must count as 1 episode!)
logLines.push(`timestamp=${iso(ep1Hit - 12 * 60000)} level=INFO run=r1 message=stream providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep1 small=true agent=title mode=primary`);
logLines.push(`timestamp=${iso(ep1Hit - 5 * 60000)} level=INFO run=r1 message=stream providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep1 small=true agent=title mode=primary`);
logLines.push(`timestamp=${iso(ep1Hit)} level=ERROR run=r1 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep1 small=false agent=build error.error="AI_APICallError: Free usage limit reached."`);
logLines.push(`timestamp=${iso(ep1Hit + 60000)} level=ERROR run=r1 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep1 small=false agent=build error.error="AI_APICallError: Free usage limit reached."`);
// Ep2 title calls (2) + hit
logLines.push(`timestamp=${iso(ep2Hit - 22 * 60000)} level=INFO run=r2 message=stream providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep2 small=true agent=title mode=primary`);
logLines.push(`timestamp=${iso(ep2Hit - 15 * 60000)} level=INFO run=r2 message=stream providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep2 small=true agent=title mode=primary`);
logLines.push(`timestamp=${iso(ep2Hit)} level=ERROR run=r2 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_ep2 small=false agent=build error.error="AI_APICallError: Free usage limit reached."`);
// Recent limit hit for deepseek 2 hours ago (0 usage in last 24h, >30 min old!)
const recentDsHit = NOW - 2 * H;
logLines.push(`timestamp=${iso(recentDsHit)} level=ERROR run=r3 message="stream error" providerID=opencode modelID=deepseek-v4.1-flash-free session.id=ses_failed small=false agent=build error.error="AI_APICallError: Free usage limit reached."`);
// Pad with >80 KB of INFO lines after the hit so a 64KB tail reader would miss it completely!
for (let i = 0; i < 900; i++) {
  logLines.push(`timestamp=${iso(NOW - 30000 + i)} level=INFO run=noise message="loading config and checking models padding line ${i} xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"`);
}
fs.writeFileSync(logPath, logLines.join('\n') + '\n');

// Seed usage.jsonl with a larger bogus run count today (e.g. 5 lines) to confirm canonical DB turns (3) wins
const bogusUsage = [];
for (let i = 0; i < 5; i++) {
  bogusUsage.push(JSON.stringify({ at: iso(NOW - 10 * 60000 + i * 1000), provider: 'opencode', web: true, cost: 0, ms: 500, model: 'opencode/nemotron-3.5-lightning-free', in: 10, out: 5, cacheRead: 10 }));
}
fs.writeFileSync(path.join(bridgeDir, 'usage.jsonl'), bogusUsage.join('\n') + '\n');

// Fake opencode CLI: supports normal run AND a "HANG_LIMIT" mode that emits step_finish, writes limit to opencode.log, and hangs!
const fakeOc = path.join(tmp, 'opencode.mjs');
fs.writeFileSync(fakeOc, `
import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('1.19.6'); process.exit(0); }
if (a[0] === 'models') { console.log('opencode/nemotron-3.5-lightning-free\\nopencode/deepseek-v4.1-flash-free'); process.exit(0); }
const get = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : '';
const prompt = a[a.indexOf('--') + 1] || '';
const model = get('-m') || 'opencode/deepseek-v4.1-flash-free';
const normModel = model.replace(/^opencode\\//, '');
if (prompt.includes('HANG_LIMIT')) {
  const sid = 'ses_hang_999';
  console.log(JSON.stringify({ type: 'step_start', sessionID: sid, part: { type: 'step-start' } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: sid, part: { type: 'step-finish', cost: 0, tokens: { input: 123, output: 10, reasoning: 5, cache: { read: 200, write: 0 } } } }));
  // Write Free usage limit reached to opencode.log and hang without exiting!
  fs.appendFileSync(${JSON.stringify(logPath)}, 'timestamp=' + new Date().toISOString() + ' level=ERROR run=hang message="stream error" providerID=opencode modelID=' + normModel + ' session.id=' + sid + ' small=false agent=build error.error="AI_APICallError: Free usage limit reached."\\n');
  setInterval(() => {}, 60000);
} else {
  const sid = get('-s') || 'ses_ok_1';
  console.log(JSON.stringify({ type: 'text', sessionID: sid, part: { type: 'text', text: 'OK ' + normModel } }));
  console.log(JSON.stringify({ type: 'step_finish', sessionID: sid, part: { type: 'step-finish', cost: 0, tokens: { input: 20, output: 5, reasoning: 2, cache: { read: 40, write: 0 } } } }));
  process.exit(0);
}
`);
const fakeOcBin = path.join(tmp, 'opencode');
fs.writeFileSync(fakeOcBin, '#!/bin/sh\nexec ' + process.execPath + ' ' + fakeOc + ' "$@"\n', { mode: 0o755 });

const waha = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"id":"m1"}'); }); }).listen(4061);
const PORT = 4062, TOKEN = 'tok-oc-usage';
const bridge = spawn(process.execPath, [path.join(dir, '..', 'bridge', 'bridge.mjs')], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOME: tmp,
    XDG_DATA_HOME: path.join(tmp, '.local', 'share'),
    CLAUDE_BIN: path.join(tmp, 'no-claude'),
    AGY_BIN: path.join(tmp, 'no-agy'),
    COPILOT_BIN: path.join(tmp, 'no-cp'),
    OPENCODE_BIN: fakeOcBin,
    OPENCODE_STALL_CHECK_MS: '300',
    BRIDGE_ADMIN_TOKEN: TOKEN,
    ALLOWED_NUMBERS: '5511999990000',
    WAHA_URL: 'http://127.0.0.1:4061',
    WAHA_SESSION: 'S',
    STARTUP_NOTICE: 'false',
    BRIDGE_AUTO_TITLE: 'off',
    AI_MEMORY: 'off',
    SCHEDULER_TICK_MS: '500',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = ''; bridge.stdout.on('data', (d) => { logs += d; }); bridge.stderr.on('data', (d) => { logs += d; });
const base = 'http://127.0.0.1:' + PORT;
const api = async (method, p, body) => {
  const r = await fetch(base + '/admin' + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(100); } return null; };
let failed = 0;
const check = (name, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + JSON.stringify(extra))); if (!ok) failed++; };

try {
  await wait(800);

  // 1) Initial usage check from seeded DB + >80KB padded log (proves incremental parser > 64KB, 24h median, used=0 & percent=100, model isolation, canonical fusion, hasPaidRecent=false)
  const u1 = (await api('GET', '/usage?days=14')).body;
  const oc = u1.opencode;
  const ds = oc?.models?.['deepseek-v4.1-flash-free'];
  const nem = oc?.models?.['nemotron-3.5-lightning-free'];

  check('log parser finds limit hit beyond 64KB tail (>80KB padding)', Boolean(ds && ds.rateLimited === true && ds.limitHitAt), ds);
  check('24h per-model even median [10, 20] => 15 (includes titleCalls, ignores duplicate hits)', Boolean(ds?.estimate && ds.estimate.windowHours === 24 && ds.estimate.limit === 15 && ds.estimate.samples === 2), ds?.estimate);
  check('percent=100 even when used=0 during active rateLimited, freesAt=null', Boolean(ds?.estimate && ds.estimate.used === 0 && ds.estimate.percent === 100 && ds.estimate.freesAt === null), ds?.estimate);
  check('nemotron isolated from deepseek limit (rateLimited=false, freesAt set)', Boolean(nem && nem.rateLimited === false && nem.estimate && nem.estimate.used === 6 && nem.estimate.freesAt), nem);
  check('summary sets rateLimited=true (lightModel deepseek blocked) + partialRateLimited=true + limitedModels', Boolean(oc.rateLimited === true && oc.partialRateLimited === true && JSON.stringify(oc.limitedModels) === JSON.stringify(['deepseek-v4.1-flash-free'])), { r: oc.rateLimited, p: oc.partialRateLimited, l: oc.limitedModels });
  check('limits array exposed for providerLimits.js compatibility', Boolean(Array.isArray(oc.limits) && oc.limits.some((l) => l.kind === 'model' && l.label === 'deepseek-v4.1-flash-free' && l.percent === 100 && l.rateLimited === true)), oc.limits);
  check('old paid usage (>30d ago) does not force plan=paid', oc.plan === 'free' && oc.planLabel === 'Gratuito', { plan: oc.plan, label: oc.planLabel });

  // Canonical DB fusion check for today: 1 valid session, 3 user turns, 6 assistant msgs, 3450 non-cache tok, 6000 cr, cost=0
  const today = u1.days[u1.days.length - 1];
  check('canonical DB fusion today: runs=turns(3), msgs=6, tokens=3450, cacheRead=6000 (ignores 5 bogus usage.jsonl runs)', Boolean(
    today?.opencode?.runs === 3 && today?.opencode?.msgs === 6 && today?.opencode?.tokens === 3450 && today?.opencode?.cacheRead === 6000
  ), today?.opencode);
  check('telemetry.cost is false when opencode cost is 0', today?.providers?.opencode?.telemetry?.cost === false && u1.providers?.opencode?.telemetry?.cost === false, today?.providers?.opencode?.telemetry);

  // 2) /auto providerPressure('opencode') via /admin/settings routingStatus:
  // deepseek hit limit 2 hours ago (>30 min!) and bridge just started -> pressure MUST be 100!
  const st1 = (await api('GET', '/settings')).body;
  check('providerPressure(opencode) = 100 after >30 min and across bridge restart', st1?.routingStatus?.providers?.opencode?.pressure === 100, st1?.routingStatus?.providers?.opencode);

  // 3) Odd median check + incremental log append: add a 3rd episode for deepseek (30 calls -> samples [10, 20, 30] => median 20)
  // First add an OK event for nemotron (must NOT clear deepseek limit!), then add 30 DB events + limit hit for a new episode or test clearing on deepseek OK!
  const cNem = (await api('POST', '/web', { provider: 'opencode', model: 'opencode/nemotron-3.5-lightning-free' })).body;
  await api('PATCH', '/chats/' + cNem.id, { provider: 'opencode', model: 'opencode/nemotron-3.5-lightning-free' });
  await api('POST', '/web/' + cNem.id.slice(4) + '/messages', { text: 'hello nemotron' });
  await until(async () => {
    const ms = (await api('GET', '/web/' + cNem.id.slice(4) + '/messages')).body.messages;
    return ms.some((m) => m.role === 'assistant' && m.text.includes('OK nemotron-3.5-lightning-free'));
  });
  const uAfterNem = (await api('GET', '/usage?days=14')).body;
  check('nemotron OK run does NOT clear deepseek rateLimited', Boolean(uAfterNem.opencode.models['deepseek-v4.1-flash-free']?.rateLimited === true && uAfterNem.opencode.rateLimited === true), uAfterNem.opencode.models);

  // Now run deepseek successfully -> MUST clear deepseek rateLimited and drop pressure below 100!
  const cDs = (await api('POST', '/web', { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' })).body;
  await api('PATCH', '/chats/' + cDs.id, { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' });
  await api('POST', '/web/' + cDs.id.slice(4) + '/messages', { text: 'hello deepseek' });
  await until(async () => {
    const ms = (await api('GET', '/web/' + cDs.id.slice(4) + '/messages')).body.messages;
    return ms.some((m) => m.role === 'assistant' && m.text.includes('OK deepseek-v4.1-flash-free'));
  });
  const uAfterDsOk = (await api('GET', '/usage?days=14')).body;
  const stAfterDsOk = (await api('GET', '/settings')).body;
  check('deepseek OK run clears deepseek rateLimited', Boolean(uAfterDsOk.opencode.models['deepseek-v4.1-flash-free']?.rateLimited === false && uAfterDsOk.opencode.rateLimited === false), uAfterDsOk.opencode.models['deepseek-v4.1-flash-free']);
  check('providerPressure(opencode) drops to 0 after deepseek OK (0/15 in 24h)', stAfterDsOk?.routingStatus?.providers?.opencode?.pressure === 0, stAfterDsOk?.routingStatus?.providers?.opencode);

  // 4) Test hang recovery: run HANG_LIMIT on deepseek -> fake CLI hangs after logging limit -> bridge kills it quickly (<3s)!
  const tHangStart = Date.now();
  await api('POST', '/web/' + cDs.id.slice(4) + '/messages', { text: 'HANG_LIMIT please' });
  const hangDone = await until(async () => {
    const ms = (await api('GET', '/web/' + cDs.id.slice(4) + '/messages')).body.messages;
    return ms.filter((m) => m.role === 'assistant').length >= 2 ? ms.filter((m) => m.role === 'assistant').at(-1) : null;
  }, 5000);
  const hangElapsed = Date.now() - tHangStart;
  check('hung opencode process killed fast on log limit detection (<4s instead of 30m)', Boolean(hangDone && hangDone.error && /Free usage limit/i.test(hangDone.text) && hangElapsed < 4000), { hangElapsed, hangDone });
  const stAfterHang = (await api('GET', '/settings')).body;
  check('providerPressure(opencode) immediately returns 100 after hang-limit kill', stAfterHang?.routingStatus?.providers?.opencode?.pressure === 100, stAfterHang?.routingStatus?.providers?.opencode);

  // 5) Test odd sample count median + incremental append + log truncation/rotation reset + monthlySpendSummary paid DB cost
  // Add 10 events + 30 calls for a 3rd episode on a fresh model 'odd-model' (samples [6, 10, 20] -> odd median = 10)
  // AND add a paid message in opencode.db for current month (cost=1.25) -> verify monthlySpendSummary includes it!
  const db2 = new DatabaseSync(dbPath);
  const ins2 = db2.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
  const mkOdd = (baseTs, count, sid) => {
    for (let i = 0; i < count; i++) {
      const ts = baseTs - (count - i) * 10000;
      ins2.run('msg_odd_' + sid + '_' + i, sid, ts, ts + 100, JSON.stringify({
        role: 'assistant', modelID: 'odd-model', providerID: 'opencode', cost: 0, finish: 'stop',
        time: { created: ts, completed: ts + 100 }, tokens: { total: 100, input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      }));
    }
  };
  const o1 = NOW - 10 * D, o2 = NOW - 7 * D, o3 = NOW - 4 * D;
  mkOdd(o1, 6, 'ses_o1');
  mkOdd(o2, 10, 'ses_o2');
  mkOdd(o3, 20, 'ses_o3');
  // Paid DB message today (not in usage.jsonl) -> spending.monthSpendUsd must include 1.25!
  ins2.run('msg_paid_now', 'ses_paid_now', NOW - 5 * 60000, NOW - 5 * 60000 + 100, JSON.stringify({
    role: 'assistant', modelID: 'nemotron-3.5-lightning-free', providerID: 'opencode', cost: 1.25, finish: 'stop',
    time: { created: NOW - 5 * 60000, completed: NOW - 5 * 60000 + 100 }, tokens: { total: 200, input: 150, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
  }));
  db2.close();

  // Append odd-model hits incrementally (without touching earlier lines)
  fs.appendFileSync(logPath, [
    `timestamp=${iso(o1)} level=ERROR run=o1 message="stream error" providerID=opencode modelID=odd-model session.id=ses_o1 error.error="Free usage limit reached"`,
    `timestamp=${iso(o2)} level=ERROR run=o2 message="stream error" providerID=opencode modelID=odd-model session.id=ses_o2 error.error="Free usage limit reached"`,
    `timestamp=${iso(o3)} level=ERROR run=o3 message="stream error" providerID=opencode modelID=odd-model session.id=ses_o3 error.error="Free usage limit reached"`,
  ].join('\n') + '\n');
  const uOdd = (await api('GET', '/usage?days=14')).body;
  check('incremental log append + odd median [6, 10, 20] => 10', Boolean(uOdd.opencode.models['odd-model']?.estimate?.limit === 10 && uOdd.opencode.models['odd-model']?.estimate?.samples === 3), uOdd.opencode.models['odd-model']);
  check('monthlySpendSummary includes paid opencode.db cost from current month', Number(uOdd.spending?.monthSpendUsd) >= 1.25 && uOdd.opencode.plan === 'paid', { spending: uOdd.spending, plan: uOdd.opencode.plan });

  // Truncate/rotate opencode.log -> incremental parser must reset cleanly (odd-model samples drop to 0)
  fs.writeFileSync(logPath, `timestamp=${iso(NOW)} level=INFO run=rot message="rotated log"\n`);
  const uRot = (await api('GET', '/usage?days=14')).body;
  check('log truncation/rotation resets incremental parser cleanly', Boolean(uRot.opencode.models['odd-model']?.estimate?.samples === 0), uRot.opencode.models['odd-model']);
} catch (e) {
  check('no exception', false, e.stack);
} finally {
  bridge.kill('SIGTERM');
  waha.close();
  console.log(failed ? failed + ' FAILED' : 'ALL OK');
  if (failed) console.log(logs.slice(-3000));
  process.exit(failed ? 1 : 0);
}
