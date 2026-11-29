// Auto-tier (menor modelo compatível), revisão por modelo superior, sessão nova por delegação e /auto liga/desliga.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const tmp = path.join(dir, 'tmp-auto'); fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
const PORT = 4052, TOKEN = 'tok-auto';
const fakeClaude = path.join(tmp, 'claude.mjs');
fs.writeFileSync(fakeClaude, `
const a = process.argv.slice(2);
const get = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : null;
if (a[0] === '--version') { console.log('9.9.9'); process.exit(0); }
const msgs = []; let buf = ''; let wake = null;
if (a.includes('--input-format')) {
  process.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1);
    try { msgs.push(JSON.parse(l).message.content.map((x) => x.text || '').join('')); } catch {} if (wake) wake(); } });
  process.stdin.on('error', () => {});
} else msgs.push(get('-p') || '');
while (!msgs.length) await new Promise((r) => { wake = r; setTimeout(r, 50); });
const p = msgs[0];
const mod = get('--model') || 'none';
let text;
if (p.includes('[Revisão de qualidade. Um modelo')) text = (p.includes('RUIM') ? 'REPROVADO\\nfaltou o teste' : 'APROVADO\\nok') + ' rev=' + mod;
else if (p.includes('sua entrega foi REPROVADA')) text = 'CORRIGIDO mod=' + mod;
else text = 'R mod=' + mod + ' resume=' + (get('--resume') || 'none');
console.log(JSON.stringify({ type: 'result', result: text, session_id: 'sess-' + Math.random().toString(36).slice(2, 7), is_error: false, num_turns: 1, duration_ms: 10, total_cost_usd: 0.01 }));
process.exit(0);
`);
const waha = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.setHeader('Content-Type', 'application/json'); res.end('{"id":"m1"}'); }); }).listen(4051);
fs.mkdirSync(path.join(tmp, '.bridge'));
const bridge = spawn(process.execPath, [path.join(dir, '..', 'bridge', 'bridge.mjs')], {
  env: { ...process.env, PORT: String(PORT), HOME: tmp, CLAUDE_BIN: fakeClaude, AGY_BIN: path.join(tmp, 'no-agy'), OPENCODE_BIN: path.join(tmp, 'no-oc'), COPILOT_BIN: path.join(tmp, 'no-cp'), BRIDGE_ADMIN_TOKEN: TOKEN,
    ALLOWED_NUMBERS: '5511999990000', WAHA_URL: 'http://127.0.0.1:4051', WAHA_SESSION: 'S', STARTUP_NOTICE: 'false', AI_MEMORY: 'off', DEFAULT_PROVIDER: 'claude' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = ''; bridge.stdout.on('data', (d) => { logs += d; }); bridge.stderr.on('data', (d) => { logs += d; });
const base = 'http://127.0.0.1:' + PORT;
const api = async (method, p, body) => {
  const r = await fetch(base + '/admin' + p, { method, headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => null) };
};
let failed = 0;
const check = (name, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + JSON.stringify(extra))); if (!ok) failed++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(100); } return null; };
const msgs = async (id) => (await api('GET', '/web/' + id.slice(4) + '/messages')).body.messages;
const newChat = async (b) => (await api('POST', '/web', b || {})).body;
const say = (id, text) => api('POST', '/web/' + id.slice(4) + '/messages', { text });
const replies = async (id, n) => until(async () => { const x = (await msgs(id)).filter((m) => m.role === 'assistant'); return x.length >= n ? x : null; });
const ask = (bot, body) => fetch(base + '/bots/' + bot + '/ask', { method: 'POST', body: JSON.stringify({ wait: 15, ...body }) }).then((x) => x.json());

try {
  await wait(800);
  await api('POST', '/bots', { name: 'Dev', emoji: '💻', description: 'código' });
  await api('PATCH', '/bots/default', { provider: 'claude', model: 'opus' });
  const c = await newChat();
  // desligado: segue o modelo do bot
  await say(c.id, 'oi tudo bem?');
  let rep = await replies(c.id, 1);
  check('auto off keeps configured model', rep && rep[0].text.includes('mod=opus'), rep && rep[0].text);
  // /auto on
  await say(c.id, '/auto on');
  rep = await replies(c.id, 2);
  check('/auto on reports enabled', rep && /Modelo por complexidade \(tier\): ligado/.test(rep[1].text) && /Provedor automático: ligado/.test(rep[1].text), rep && rep[1].text);
  const st = await api('GET', '/settings');
  check('settings persisted', st.body.routing.autoTier === true && st.body.routing.autoProvider === true, st.body.routing);
  await say(c.id, 'que horas são em Tóquio?');
  rep = await replies(c.id, 3);
  check('light prompt -> haiku', rep && rep[2].text.includes('mod=haiku'), rep && rep[2].text);
  await say(c.id, 'Refatore o código do endpoint /pages, corrija o bug de cache, rode os testes e faça deploy no Coolify.');
  rep = await replies(c.id, 4);
  check('heavy prompt -> opus', rep && rep[3].text.includes('mod=opus'), rep && rep[3].text);
  await say(c.id, 'Resuma este e-mail e crie um ticket no board com os próximos passos combinados ontem.');
  rep = await replies(c.id, 5);
  check('standard prompt -> sonnet', rep && rep[4].text.includes('mod=sonnet'), rep && rep[4].text);
  // lock
  await say(c.id, '/auto lock');
  await replies(c.id, 6);
  await say(c.id, 'oi de novo');
  rep = await replies(c.id, 7);
  check('/auto lock pins configured model', rep && rep[6].text.includes('mod=opus'), rep && rep[6].text);
  await say(c.id, '/auto unlock');
  await replies(c.id, 8);

  // delegação: não herda opus do coordenador, tier explícito, revisão
  let d = await ask('dev', { from: c.id, question: 'traduza "bom dia"', tier: 'light' });
  check('delegation explicit light tier -> haiku, no review', d.status === 'done' && d.answer.includes('mod=haiku') && !d.review && d.tier === 'light', d);
  d = await ask('dev', { from: c.id, question: 'Crie um relatório das vendas e envie por e-mail' });
  check('delegation standard -> sonnet + auto review by opus approved', d.status === 'done' && d.answer.includes('mod=sonnet') && d.review && d.review.verdict === 'aprovado' && d.review.tier === 'heavy', d);
  check('fresh session per ask (no resume)', d.answer.includes('resume=none'), d.answer);
  d = await ask('dev', { from: c.id, question: 'Crie a planilha RUIM de custos' });
  check('rejected review -> worker fixes on higher tier', d.status === 'done' && d.answer.includes('CORRIGIDO mod=opus') && d.review && d.review.verdict === 'reprovado' && /corrigido/.test(d.review.fix || ''), d);
  d = await ask('dev', { from: c.id, question: 'outra pergunta curta', continue: true, review: false });
  check('continue:true resumes previous session', /resume=sess-/.test(d.answer) && !d.review, d);
  // painel: travas por conversa via PATCH /admin/chats/:id e status de roteamento em /admin/settings
  {
    const view = async () => (await api('GET', '/chats')).body.find((x) => x.id === c.id);
    let v = await view();
    check('chatView exposes locks (default false)', v && v.tierLock === false && v.providerLock === false && v.autoLock === false, v && { t: v.tierLock, p: v.providerLock });
    let r = await api('PATCH', '/chats/' + c.id, { autoLock: true });
    check('PATCH autoLock=true sets both', r.status === 200 && r.body.tierLock === true && r.body.providerLock === true && r.body.autoLock === true, r.body);
    r = await api('PATCH', '/chats/' + c.id, { providerLock: false });
    check('PATCH providerLock=false keeps tierLock', r.status === 200 && r.body.tierLock === true && r.body.providerLock === false && r.body.autoLock === false, r.body);
    r = await api('PATCH', '/chats/' + c.id, { tierLock: 'sim' });
    check('PATCH rejects non-boolean lock', r.status >= 400, r);
    r = await api('PATCH', '/chats/' + c.id, { autoLock: false });
    check('PATCH autoLock=false clears both', r.status === 200 && r.body.tierLock === false && r.body.providerLock === false, r.body);
    const st2 = await api('GET', '/settings');
    const rs = st2.body.routingStatus;
    check('settings.routingStatus has provider pressure', rs && rs.providers && rs.providers.claude && typeof rs.providers.claude.pressure === 'number' && typeof rs.providers.claude.active === 'number' && typeof rs.autoTier === 'boolean', rs);
  }
  // override por bot (autoTier/autoProvider tri-estado). Aqui o global está ligado.
  {
    let r = await api('GET', '/bots/dev');
    check('bot GET exposes autoTier/autoProvider (inherit = "")', r.status === 200 && r.body.autoTier === '' && r.body.autoProvider === '', r.body);
    const lst = (await api('GET', '/bots')).body.find((x) => x.id === 'dev');
    check('bot list exposes autoTier/autoProvider', lst && lst.autoTier === '' && lst.autoProvider === '', lst);
    r = await api('PATCH', '/bots/dev', { autoTier: 'talvez' });
    check('PATCH rejects invalid autoTier (400)', r.status === 400 && /autoTier/.test(r.body.error), r);
    r = await api('PATCH', '/bots/dev', { autoProvider: 1 });
    check('PATCH rejects invalid autoProvider (400)', r.status === 400, r);
    r = await api('PATCH', '/bots/dev', { autoTier: false, autoProvider: 'off' });
    check('PATCH accepts false/"off" -> "off"', r.status === 200 && r.body.autoTier === 'off' && r.body.autoProvider === 'off', r.body);
    r = await api('PATCH', '/bots/dev', { model: 'opus' });
    // global on + bot off: delegação sem heurística mantém o modelo do bot
    d = await ask('dev', { from: c.id, question: 'que horas são?', review: false });
    check('deleg: bot autoTier=off keeps bot model despite global on', d.status === 'done' && d.answer.includes('mod=opus') && !d.tier, d);
    d = await ask('dev', { from: c.id, question: 'que horas são?', tier: 'light', review: false });
    check('deleg: explicit tier still wins over bot off', d.status === 'done' && d.answer.includes('mod=haiku'), d);
    // turno: conversa com o bot dev (global on, bot off) -> modelo fixo
    const c2 = await newChat({ bot: 'dev' });
    await api('PATCH', '/chats/' + c2.id, { bot: 'dev' });
    await say(c2.id, 'oi tudo bem?');
    let rr = await replies(c2.id, 1);
    check('turn: bot autoTier=off keeps bot model despite global on', rr && rr[0].text.includes('mod=opus'), rr && rr[0].text);
    await say(c2.id, '/auto');
    rr = await replies(c2.id, 2);
    check('/auto shows bot override', rr && /Bot .*Dev: tier desligado, provedor desligado/.test(rr[1].text), rr && rr[1].text);
    // global off + bot on
    await api('PUT', '/settings', { routing: { ...(await api('GET', '/settings')).body.routing, autoTier: false, autoProvider: false } });
    r = await api('PATCH', '/bots/dev', { autoTier: 'on', autoProvider: true });
    check('PATCH accepts "on"/true -> "on"', r.status === 200 && r.body.autoTier === 'on' && r.body.autoProvider === 'on', r.body);
    await say(c2.id, 'que horas são em Tóquio?');
    rr = await replies(c2.id, 3);
    check('turn: bot autoTier=on routes despite global off', rr && rr[2].text.includes('mod=haiku'), rr && rr[2].text);
    d = await ask('dev', { from: c.id, question: 'que horas são?', review: false });
    check('deleg: bot autoTier=on routes despite global off', d.status === 'done' && d.answer.includes('mod=haiku') && d.tier === 'light', d);
    // conversa travada vence o bot
    await api('PATCH', '/chats/' + c2.id, { tierLock: true });
    await say(c2.id, 'que horas são?');
    rr = await replies(c2.id, 4);
    check('turn: chat tierLock beats bot on', rr && rr[3].text.includes('mod=opus'), rr && rr[3].text);
    await api('PATCH', '/chats/' + c2.id, { tierLock: false });
    // herdar: "" / null / "inherit" removem o override
    r = await api('PATCH', '/bots/dev', { autoTier: 'inherit', autoProvider: null });
    check('PATCH inherit/null -> ""', r.status === 200 && r.body.autoTier === '' && r.body.autoProvider === '', r.body);
    await say(c2.id, 'que horas são?');
    rr = await replies(c2.id, 5);
    check('turn: inherit follows global off', rr && rr[4].text.includes('mod=opus'), rr && rr[4].text);
    r = await api('POST', '/bots', { name: 'Fixo', autoTier: 'off' });
    check('POST /bots accepts autoTier', r.status === 200 && r.body.autoTier === 'off' && r.body.autoProvider === '', r.body);
    r = await api('POST', '/bots', { name: 'Ruim', autoProvider: 'x' });
    check('POST /bots rejects invalid autoProvider', r.status === 400, r);
    await api('PUT', '/settings', { routing: { ...(await api('GET', '/settings')).body.routing, autoTier: true, autoProvider: true } });
  }
  // off
  await say(c.id, '/auto off');
  rep = await replies(c.id, 9);
  check('/auto off disables', rep && /tier\): desligado/.test(rep[8].text), rep && rep[8].text);
  await say(c.id, 'que horas são?');
  rep = await replies(c.id, 10);
  check('after off back to opus', rep && rep[9].text.includes('mod=opus'), rep && rep[9].text);
} catch (e) {
  console.log('FAIL exception', e); failed++;
} finally {
  bridge.kill('SIGTERM'); waha.close();
}
if (failed) console.log(logs.slice(-3000));
console.log(failed ? 'AUTO ROUTING FAILED (' + failed + ')' : 'AUTO ROUTING OK');
process.exit(failed ? 1 : 0);
