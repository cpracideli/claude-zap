// DeepSeek provider (Claude Code instance pointed at api.deepseek.com/anthropic):
// - Unit: estimateDeepSeekCost (peak/off-peak, flash/pro, cache_creation as input miss), isDeepSeekPeak, deepseekEnv, sessionKey
// - Integration: fake claude reports a wrong total_cost_usd; the bridge must log the DeepSeek estimate under provider 'deepseek',
//   isolate the env, keep dsSession, expose deepseek in /providers and deepseekBalance + deepseek days in /usage.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
let failed = 0;
const check = (name, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + JSON.stringify(extra).slice(0, 1500))); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => Math.abs(a - b) < 1e-9;

const tmp = path.join(dir, 'tmp-deepseek-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(tmp, { recursive: true });

// ---------- Unit ----------
process.env.BRIDGE_IMPORT_ONLY = '1';
process.env.DATA_DIR = path.join(tmp, 'unit-data');
process.env.CLAUDE_WORKDIR = path.join(tmp, 'unit-work');
const mod = await import(bridgePath);
const { estimateDeepSeekCost, isDeepSeekPeak, deepseekEnv, sessionKey, PROVIDERS, DEEPSEEK_MODELS, DEEPSEEK_EFFORTS } = mod;

check('bridge.mjs has zero dollar signs', !fs.readFileSync(bridgePath, 'utf8').includes('$'));
check('PROVIDERS.deepseek label', PROVIDERS.deepseek === 'DeepSeek (Claude Code)', PROVIDERS);
check('openai_compat kept', Boolean(PROVIDERS.openai_compat), PROVIDERS);
check('models', DEEPSEEK_MODELS.map((m) => m.id).join(',') === 'deepseek-flash,deepseek-v4-pro', DEEPSEEK_MODELS);
check('efforts', DEEPSEEK_EFFORTS.join(',') === 'low,high,max', DEEPSEEK_EFFORTS);
check('sessionKey deepseek', sessionKey('deepseek') === 'dsSession');
check('sessionKey others untouched', sessionKey('claude') === 'session' && sessionKey('openai_compat') === 'compatSession' && sessionKey('ollama') === 'olSession');

// 2026-11-30 is a Monday; 2026-11-28 is a Saturday.
const monPeak1 = new Date('2026-11-30T02:30:00Z'), monPeak2 = new Date('2026-11-30T09:59:00Z');
const monOff = new Date('2026-11-30T04:00:00Z'), monOff2 = new Date('2026-11-30T10:00:00Z'), monOff3 = new Date('2026-11-30T00:59:00Z');
const satPeakHour = new Date('2026-11-28T02:30:00Z');
check('peak windows', isDeepSeekPeak(monPeak1) && isDeepSeekPeak(monPeak2));
check('off-peak hours', !isDeepSeekPeak(monOff) && !isDeepSeekPeak(monOff2) && !isDeepSeekPeak(monOff3));
check('weekend off-peak', !isDeepSeekPeak(satPeakHour));

const M = 1000000;
const u1 = { input_tokens: M, output_tokens: M, cache_read_input_tokens: M };
check('flash off-peak', near(estimateDeepSeekCost('deepseek-flash', u1, monOff), 0.15 + 0.60 + 0.003), estimateDeepSeekCost('deepseek-flash', u1, monOff));
check('flash peak', near(estimateDeepSeekCost('deepseek-flash', u1, monPeak1), 0.30 + 1.20 + 0.006), estimateDeepSeekCost('deepseek-flash', u1, monPeak1));
check('pro off-peak', near(estimateDeepSeekCost('deepseek-v4-pro', u1, satPeakHour), 0.66 + 1.98 + 0.022), estimateDeepSeekCost('deepseek-v4-pro', u1, satPeakHour));
check('pro peak', near(estimateDeepSeekCost('deepseek-v4-pro', u1, monPeak2), 1.32 + 3.96 + 0.044), estimateDeepSeekCost('deepseek-v4-pro', u1, monPeak2));
check('cache_creation billed as input miss', near(estimateDeepSeekCost('deepseek-flash', { input_tokens: 400000, cache_creation_input_tokens: 600000 }, monOff), 0.15));
check('empty usage = 0', estimateDeepSeekCost('deepseek-flash', null, monOff) === 0 && estimateDeepSeekCost('deepseek-flash', {}, monOff) === 0);
check('unknown model falls back to flash', near(estimateDeepSeekCost('xyz', { output_tokens: M }, monOff), 0.60));

const e = deepseekEnv('deepseek-v4-pro', 'sk-test');
check('deepseekEnv contract', e.ANTHROPIC_BASE_URL === 'https://api.deepseek.com/anthropic' && e.ANTHROPIC_AUTH_TOKEN === 'sk-test' && e.ANTHROPIC_API_KEY === ''
  && e.ANTHROPIC_MODEL === 'deepseek-v4-pro' && e.ANTHROPIC_DEFAULT_OPUS_MODEL === 'deepseek-v4-pro' && e.ANTHROPIC_DEFAULT_SONNET_MODEL === 'deepseek-v4-pro'
  && e.ANTHROPIC_DEFAULT_HAIKU_MODEL === 'deepseek-v4-pro' && e.CLAUDE_CODE_SUBAGENT_MODEL === 'deepseek-v4-pro'
  && e.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === '1' && e.API_TIMEOUT_MS === '600000', e);
check('deepseekEnv default model', deepseekEnv('', 'k').ANTHROPIC_MODEL === 'deepseek-flash');

// ---------- Integration ----------
const fakeClaude = path.join(tmp, 'claude.mjs');
const envDump = path.join(tmp, 'env-dump.jsonl');
fs.writeFileSync(fakeClaude, `
import fs from 'node:fs';
const a = process.argv.slice(2);
const get = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : null;
if (a[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
const p = (a.includes('--input-format') ? await new Promise((res) => { let b = ''; process.stdin.on('data', (d) => { b += d; const i = b.indexOf('\\n'); if (i >= 0) { process.stdin.destroy(); try { res(JSON.parse(b.slice(0, i)).message.content.map((x) => x.text || '').join('')); } catch { res(''); } } }); process.stdin.on('end', () => res('')); }) : get('-p')) || '';
fs.appendFileSync(${JSON.stringify(envDump)}, JSON.stringify({ base: process.env.ANTHROPIC_BASE_URL || '', token: process.env.ANTHROPIC_AUTH_TOKEN || '', model: process.env.ANTHROPIC_MODEL || '', apiKey: process.env.ANTHROPIC_API_KEY, argModel: get('--model'), effort: get('--effort'), resume: get('--resume') }) + '\\n');
const ev = (o) => console.log(JSON.stringify(o));
ev({ type: 'system', subtype: 'init', model: get('--model') || 'default' });
ev({ type: 'assistant', message: { model: get('--model') || 'x', content: [{ type: 'text', text: 'ok' }] } });
ev({ type: 'result', result: 'ECHO:' + p + ' |model=' + get('--model'), session_id: 'ds-sess-1', is_error: false, num_turns: 1, duration_ms: 700,
  total_cost_usd: 5, usage: { input_tokens: 1000000, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000000, output_tokens: 1000000 } });
`);

let balanceHits = 0, balanceAuth = '';
const balSrv = http.createServer((req, res) => {
  balanceHits++; balanceAuth = req.headers.authorization || '';
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '1.87', granted_balance: '0.00', topped_up_balance: '1.87' }] }));
});
await new Promise((r) => balSrv.listen(0, '127.0.0.1', r));
const balUrl = 'http://127.0.0.1:' + balSrv.address().port + '/user/balance';

const PORT = 3000 + 900 + Math.floor(Math.random() * 90), TOKEN = 'tok-ds';
const home = path.join(tmp, 'home'); fs.mkdirSync(home, { recursive: true });
const bridge = spawn(process.execPath, [bridgePath], {
  env: { ...process.env, BRIDGE_IMPORT_ONLY: '0', DATA_DIR: '', CLAUDE_WORKDIR: '', PORT: String(PORT), HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    CLAUDE_BIN: fakeClaude, AGY_BIN: path.join(tmp, 'no-agy'), COPILOT_BIN: path.join(tmp, 'no-copilot'), OPENCODE_BIN: path.join(tmp, 'no-opencode'),
    OLLAMA_BIN: path.join(tmp, 'no-ollama'), BRIDGE_ADMIN_TOKEN: TOKEN, ALLOWED_NUMBERS: '5511999990000', WAHA_URL: 'http://127.0.0.1:1',
    STARTUP_NOTICE: 'false', BRIDGE_AUTO_TITLE: 'off', AI_MEMORY: 'off', DEEPSEEK_API_KEY: 'sk-fake-ds', DEEPSEEK_BALANCE_URL: balUrl },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = ''; bridge.stdout.on('data', (d) => { logs += d; }); bridge.stderr.on('data', (d) => { logs += d; });
const base = 'http://127.0.0.1:' + PORT + '/admin';
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const waitReply = async (id, re, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const r = await api('GET', '/web/' + id + '/messages');
    const list = Array.isArray(r.body) ? r.body : (r.body && (r.body.messages || r.body.items)) || [];
    const hit = list.find((x) => re.test(String(x.text || x.content || '')));
    if (hit) return hit;
    await wait(200);
  }
  return null;
};

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) { await wait(200); up = await fetch(base + '/overview', { headers: { Authorization: 'Bearer ' + TOKEN } }).then((r) => r.ok).catch(() => false); }
  check('bridge up', up, logs.slice(-800));

  const prov = await api('GET', '/providers');
  const ds = prov.body && prov.body.providers.find((p) => p.id === 'deepseek');
  check('/providers has deepseek', ds && ds.installed === true && ds.name === 'DeepSeek (Claude Code)' && ds.defaultModel === 'deepseek-flash'
    && ds.models.length === 2 && ds.efforts.join(',') === 'low,high,max' && ds.authKind === 'apikey', ds);
  check('/providers keeps openai_compat', prov.body.providers.some((p) => p.id === 'openai_compat'), prov.body.providers.map((p) => p.id));

  const created = await api('POST', '/web', {});
  const id = String(created.body.id).replace(/^web:/, '');
  await api('POST', '/web/' + id + '/messages', { text: '/provider ds' });
  const provMsg = await waitReply(id, /DeepSeek/);
  check('/provider ds selects deepseek', Boolean(provMsg), provMsg);
  await api('POST', '/web/' + id + '/messages', { text: '/model deepseek-v4-pro' });
  await wait(400);
  await api('POST', '/web/' + id + '/messages', { text: 'oi deepseek' });
  const ans = await waitReply(id, /ECHO:[\s\S]*oi deepseek/);
  check('deepseek answered', Boolean(ans) && /model=deepseek-v4-pro/.test(ans.text || ans.content), ans);

  const dumps = fs.existsSync(envDump) ? fs.readFileSync(envDump, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const d0 = dumps[dumps.length - 1] || {};
  check('child env isolated to DeepSeek', d0.base === 'https://api.deepseek.com/anthropic' && d0.token === 'sk-fake-ds' && d0.apiKey === '' && d0.model === 'deepseek-v4-pro', d0);

  const chats = await api('GET', '/chats');
  const cv = (chats.body || []).find((c) => c.id === 'web:' + id) || {};
  check('dsSession stored, claude session untouched', cv.dsSession === 'ds-sess-1' && !cv.session && cv.provider === 'deepseek', cv);

  const usageLog = path.join(home, '.bridge', 'usage.jsonl');
  const lines = fs.existsSync(usageLog) ? fs.readFileSync(usageLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const dsLine = lines.find((l) => l.provider === 'deepseek');
  const expect = estimateDeepSeekCost('deepseek-v4-pro', { input_tokens: M, output_tokens: M, cache_read_input_tokens: M }, new Date(dsLine ? dsLine.at : Date.now()));
  check('usage logged as deepseek with estimated cost (not total_cost_usd=5)', dsLine && near(dsLine.cost, expect) && dsLine.cost < 5 && dsLine.model === 'deepseek-v4-pro', { dsLine, expect, lines });
  check('nothing logged as claude', !lines.some((l) => l.provider === 'claude'), lines);

  const usage = await api('GET', '/usage?days=7');
  const bal = usage.body && usage.body.deepseekBalance;
  check('deepseekBalance contract', bal && bal.ok === true && bal.isAvailable === true && bal.currency === 'USD' && bal.totalBalance === 1.87
    && bal.toppedUpBalance === 1.87 && bal.grantedBalance === 0 && typeof bal.fetchedAt === 'string', bal);
  check('balance uses Bearer key', balanceAuth === 'Bearer sk-fake-ds', balanceAuth);
  const today = (usage.body.days || []).slice(-1)[0] || {};
  check('usage day has deepseek bucket', today.deepseek && today.deepseek.runs === 1 && today.deepseek.tokens === 2 * M && today.deepseek.cacheRead === M && near(today.deepseek.cost, expect), today.deepseek);
  check('usage providers aggregate deepseek', usage.body.providers && usage.body.providers.deepseek && usage.body.providers.deepseek.runs >= 1, usage.body.providers && usage.body.providers.deepseek);
  const hitsBefore = balanceHits;
  await api('GET', '/usage?days=7');
  check('balance cached (60s)', balanceHits === hitsBefore, { balanceHits, hitsBefore });

  await api('POST', '/web/' + id + '/messages', { text: '/usage' });
  const usageMsg = await waitReply(id, /Saldo DeepSeek/);
  check('/usage shows DeepSeek balance', Boolean(usageMsg) && /USD 1\.87/.test(usageMsg.text || usageMsg.content), usageMsg);

  await api('POST', '/web/' + id + '/messages', { text: '/provider byom' });
  const byomMsg = await waitReply(id, /BYOM|não está configurada/);
  check('/provider byom maps to openai_compat', Boolean(byomMsg), byomMsg);
} catch (err) {
  check('no exception', false, String(err && err.stack || err));
} finally {
  bridge.kill('SIGTERM');
  balSrv.close();
  await wait(300);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? 'DEEPSEEK FAILED ' + failed : 'DEEPSEEK OK');
  process.exit(failed ? 1 : 0);
}
