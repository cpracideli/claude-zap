// Testes unitários e de integração do App Auth + /api/* diretamente no bridge.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
const tmp = path.join(dir, 'tmp-app-auth-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(path.join(tmp, 'workspace', 'inbox'), { recursive: true });
const DATA = path.join(tmp, '.bridge');
fs.mkdirSync(DATA, { recursive: true });

const PORT = 4312;
const PORT_OFF = 4313;
const GOOGLE_PORT = 4314;
const COOLIFY_PORT = 4315;
const ADMIN_TOK = 'bridge-admin-secret-tok';
const SESSION_SEC = 'super-secret-session-hmac-key-for-tests-1234';
const CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-google-client-secret';
const ADMIN_PASS = 'my-strong-test-pass-99';
const ALLOWED_EMAIL = 'alice@example.com';

let passed = 0;
const check = (name, cond, detail) => {
  if (!cond) {
    console.error('FAIL:', name, detail !== undefined ? JSON.stringify(detail).slice(0, 1200) : '');
    process.exitCode = 1;
    throw new Error(name);
  }
  passed++;
  console.log('PASS:', name);
};

function makeFakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return h + '.' + b + '.fakesig';
}

// ---------- 1) Testes unitários diretos das funções exportadas ----------
// Nota: importar bridge.mjs com env controlada inicia um servidor na porta 0/alta só se não estivermos cuidando,
// por isso fazemos os unitários num sub-processo isolado (PORT 4316) ou importando direto com env antes do import.
const unitOut = await new Promise((resolve, reject) => {
  const unitTmp = path.join(tmp, 'unit');
  fs.mkdirSync(path.join(unitTmp, 'workspace'), { recursive: true });
  const script = `
    import assert from 'node:assert/strict';
    const mod = await import(${JSON.stringify('file://' + bridgePath)});
    const now = Date.now();

    // Allowlist de esquemas (app_redirect)
    assert.equal(mod.appRedirectAllowed('agentcontrol://auth'), true);
    assert.equal(mod.appRedirectAllowed('exp://192.168.1.5:8081/--/auth'), true);
    assert.equal(mod.appRedirectAllowed('https://evil.com/auth'), false);
    assert.equal(mod.appRedirectAllowed('http://localhost/auth'), false);
    assert.equal(mod.appRedirectAllowed('javascript:alert(1)'), false);
    assert.equal(mod.appRedirectAllowed('agentcontrol:no-slashes'), false);
    assert.equal(mod.appRedirectAllowed('agentcontrol://user:pass@host/auth'), false);
    assert.equal(mod.appRedirectAllowed('otherapp://auth'), false);
    assert.equal(mod.appRedirectAllowed('agentcontrol://auth\\nX:1'), false);
    assert.equal(mod.appRedirectAllowed(''), false);

    // appRedirectWith preserva parâmetros
    const redir = mod.appRedirectWith('exp://192.168.1.5:8081/--/auth', { code: 'abc123' });
    assert.equal(redir, 'exp://192.168.1.5:8081/--/auth?code=abc123');

    // State anti-CSRF: uso único e expiração
    const st = mod.appNewState('agentcontrol://auth', now);
    assert.ok(st && st.length >= 16);
    assert.deepEqual(mod.appTakeState(st, now + 1000)?.appRedirect, 'agentcontrol://auth');
    assert.equal(mod.appTakeState(st, now + 1000), null, 'state must be single-use');
    const stExp = mod.appNewState('agentcontrol://auth', now);
    assert.equal(mod.appTakeState(stExp, now + 11 * 60000), null, 'state must expire after 10 min');

    // Código de uso único (2 min)
    const code = mod.appNewCode({ email: '${ALLOWED_EMAIL}', name: 'Alice', picture: 'https://img.example/a.png' }, now);
    const taken = mod.appTakeCode(code, now + 60000);
    assert.equal(taken?.email, '${ALLOWED_EMAIL}');
    assert.equal(mod.appTakeCode(code, now + 60000), null, 'code must be single-use');
    const codeExp = mod.appNewCode({ email: '${ALLOWED_EMAIL}', name: 'Alice', picture: '' }, now);
    assert.equal(mod.appTakeCode(codeExp, now + 3 * 60000), null, 'code must expire after 2 min');

    // Sessão HMAC: emissão, validação, expiração, adulteração, e-mail fora da allowlist, revogação
    const tok = mod.appIssueSession('${ALLOWED_EMAIL}', now);
    assert.equal(mod.appVerifySession(tok, now + 1000)?.email, '${ALLOWED_EMAIL}');
    assert.equal(mod.appVerifySession(tok, now + 15 * 86400000), null, 'session must expire');
    assert.equal(mod.appVerifySession(tok.slice(0, -1) + (tok.endsWith('a') ? 'b' : 'a'), now), null, 'tampered hmac rejected');
    const otherTok = mod.appIssueSession('intruder@evil.com', now);
    assert.equal(mod.appVerifySession(otherTok, now), null, 'non-allowlisted email rejected');
    assert.equal(mod.appRevokeSession(tok), true);
    assert.equal(mod.appVerifySession(tok, now), null, 'revoked session rejected');

    // Validação de Google id_token
    const mk = (p) => 'eyJhbGciOiJSUzI1NiJ9.' + Buffer.from(JSON.stringify(p)).toString('base64url') + '.sig';
    const goodExp = Math.floor(now / 1000) + 3600;
    const okUser = mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://accounts.google.com', exp: goodExp, email: '${ALLOWED_EMAIL}', email_verified: true, name: 'Alice', picture: 'https://img.example/a.png' }), now);
    assert.equal(okUser.email, '${ALLOWED_EMAIL}');
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: 'wrong-aud', iss: 'https://accounts.google.com', exp: goodExp, email: '${ALLOWED_EMAIL}', email_verified: true }), now));
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://evil.com', exp: goodExp, email: '${ALLOWED_EMAIL}', email_verified: true }), now));
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://accounts.google.com', exp: Math.floor(now / 1000) - 300, email: '${ALLOWED_EMAIL}', email_verified: true }), now));
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://accounts.google.com', email: '${ALLOWED_EMAIL}', email_verified: true }), now));
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://accounts.google.com', exp: goodExp, email: '${ALLOWED_EMAIL}', email_verified: false }), now));
    assert.throws(() => mod.appCheckGoogleIdToken(mk({ aud: '${CLIENT_ID}', iss: 'https://accounts.google.com', exp: goodExp, email: 'mallory@evil.com', email_verified: true }), now));

    // Rate limit / lockout
    assert.equal(mod.appLockedOut('10.0.0.1', now), false);
    for (let i = 0; i < 5; i++) mod.appRecordFailure('10.0.0.1', now);
    assert.equal(mod.appLockedOut('10.0.0.1', now + 1000), true);
    assert.equal(mod.appLockedOut('10.0.0.1', now + 61000), false);

    // Web Push VAPID ES256 + RFC 8291 aes128gcm
    const vapid = mod.appGenerateVapidKeys();
    assert.ok(vapid.publicKey && vapid.privateKey);
    const authHdr = mod.appVapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', vapid, 'mailto:${ALLOWED_EMAIL}', now);
    assert.ok(authHdr.startsWith('vapid t=') && authHdr.includes(', k='));
    const cryptoMod = await import('node:crypto');
    const ua = cryptoMod.createECDH('prime256v1'); ua.generateKeys();
    const enc = mod.appEncryptPush({ keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: cryptoMod.randomBytes(16).toString('base64url') } }, JSON.stringify({ title: 'hi' }));
    assert.ok(Buffer.isBuffer(enc) && enc.length > 86);

    console.log('UNIT_OK');
    process.exit(0);
  `;
  const p = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      ...process.env,
      PORT: '4316',
      HOME: unitTmp,
      DATA_DIR: path.join(unitTmp, '.bridge'),
      CLAUDE_WORKDIR: path.join(unitTmp, 'workspace'),
      WAHA_URL: '', ALLOWED_NUMBERS: '', STARTUP_NOTICE: 'false', AI_MEMORY: 'off', BRIDGE_AUTO_TITLE: 'off',
      WACALLS_ENABLED: '0',
      BRIDGE_ADMIN_TOKEN: ADMIN_TOK,
      SESSION_SECRET: SESSION_SEC,
      GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID,
      GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      ALLOWED_AUTH_EMAILS: ALLOWED_EMAIL,
      ADMIN_PASSWORD: ADMIN_PASS,
      PUBLIC_URL: 'https://bridge.example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (err += d));
  p.on('exit', (code) => {
    if (code === 0 && out.includes('UNIT_OK')) resolve(out);
    else reject(new Error('unit exit ' + code + ': ' + err + '\n' + out));
  });
});
check('unit tests (redirect allowlist, state, code, HMAC session, revocation, id_token, lockout, web push)', Boolean(unitOut));

// ---------- Servidores fake (Google OAuth token endpoint + Coolify API) ----------
let nextGoogleTokenResponse = () => ({ id_token: makeFakeJwt({ aud: CLIENT_ID, iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600, email: ALLOWED_EMAIL, email_verified: true, name: 'Alice Test', picture: 'https://lh3.googleusercontent.com/a/test' }) });
const googleSrv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const params = new URLSearchParams(body);
    const out = nextGoogleTokenResponse(params);
    res.writeHead(out.status || 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out.body || out));
  });
}).listen(GOOGLE_PORT, '127.0.0.1');

let coolifyForceStatus = 0;
const coolifyCalls = [];
const coolifySrv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    coolifyCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    if (coolifyForceStatus) {
      res.writeHead(coolifyForceStatus, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'upstream error' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/v1/applications/app-123') return res.end(JSON.stringify({ name: 'claude-zap', status: 'running:healthy', fqdn: 'https://bridge.example.test', git_repository: 'example/claude-zap', git_branch: 'main', updated_at: '2026-12-21T00:00:00Z' }));
    if (req.url === '/api/v1/applications/app-123/envs' && req.method === 'GET') return res.end(JSON.stringify([{ uuid: 'e1', key: 'FOO', value: 'bar', is_preview: false }, { uuid: 'e2', key: 'PRV', value: 'x', is_preview: true }]));
    if (req.url.startsWith('/api/v1/applications/app-123/logs')) return res.end(JSON.stringify({ logs: 'line1\nline2' }));
    return res.end(JSON.stringify({ ok: true, method: req.method, url: req.url }));
  });
}).listen(COOLIFY_PORT, '127.0.0.1');

function spawnBridge(port, extraEnv = {}) {
  const sub = path.join(tmp, 'srv-' + port);
  fs.mkdirSync(path.join(sub, 'workspace', 'inbox'), { recursive: true });
  const dataDir = path.join(sub, '.bridge');
  fs.mkdirSync(dataDir, { recursive: true });
  let logs = '';
  const child = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env,
      PORT: String(port),
      HOME: sub,
      DATA_DIR: dataDir,
      CLAUDE_WORKDIR: path.join(sub, 'workspace'),
      WAHA_URL: '', ALLOWED_NUMBERS: '', STARTUP_NOTICE: 'false', AI_MEMORY: 'off', BRIDGE_AUTO_TITLE: 'off',
      WACALLS_ENABLED: '0',
      BRIDGE_ADMIN_TOKEN: ADMIN_TOK,
      SESSION_SECRET: '', GOOGLE_OAUTH_CLIENT_ID: '', GOOGLE_OAUTH_CLIENT_SECRET: '', ALLOWED_AUTH_EMAILS: '', ADMIN_PASSWORD: '', PUBLIC_URL: '',
      COOLIFY_URL: '', COOLIFY_TOKEN: '', COOLIFY_APP_UUID: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  return {
    child,
    sub,
    dataDir,
    getLogs: () => logs,
    stop: () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill('SIGTERM'); }),
  };
}

async function waitHealth(port, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/health'); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

function wsUpgradeCheck(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(port, '127.0.0.1', () => {
      const hdrs = [
        'GET ' + reqPath + ' HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + key,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => k + ': ' + v),
      ];
      sock.write(hdrs.join('\r\n') + '\r\n\r\n');
    });
    let buf = '';
    const done = (status) => { try { sock.destroy(); } catch {} resolve(status); };
    sock.setTimeout(4000, () => done(0));
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.includes('\r\n\r\n')) {
        const m = /^HTTP\/1\.1 (\d+)/.exec(buf);
        done(m ? Number(m[1]) : 0);
      }
    });
    sock.on('error', reject);
  });
}

let bOff = null;
let bOn = null;
try {
  // ---------- 2) Modo desligado (sem SESSION_SECRET) ----------
  bOff = spawnBridge(PORT_OFF);
  check('bridge (auth off) healthy', await waitHealth(PORT_OFF));
  for (const [m, p] of [['GET', '/api/me'], ['POST', '/api/login'], ['GET', '/api/auth/google?app_redirect=agentcontrol://auth'], ['POST', '/api/auth/exchange'], ['GET', '/api/bridge/overview']]) {
    const r = await fetch('http://127.0.0.1:' + PORT_OFF + p, { method: m, headers: m === 'POST' ? { 'Content-Type': 'application/json' } : {}, body: m === 'POST' ? '{}' : undefined });
    check('auth-off ' + m + ' ' + p + ' -> 503', r.status === 503, r.status);
  }
  const admOff = await fetch('http://127.0.0.1:' + PORT_OFF + '/admin/overview', { headers: { Authorization: 'Bearer ' + ADMIN_TOK } });
  check('auth-off /admin/overview still works with ADMIN_TOKEN', admOff.status === 200);
  await bOff.stop(); bOff = null;

  // ---------- 3) Modo completo (Google OAuth + Password + Proxy + Coolify + WS) ----------
  bOn = spawnBridge(PORT, {
    SESSION_SECRET: SESSION_SEC,
    GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_OAUTH_TOKEN_URL: 'http://127.0.0.1:' + GOOGLE_PORT + '/token',
    ALLOWED_AUTH_EMAILS: ALLOWED_EMAIL,
    ADMIN_PASSWORD: ADMIN_PASS,
    PUBLIC_URL: 'https://bridge.example.test',
    APP_REDIRECT_SCHEMES: 'agentcontrol,exp',
    COOLIFY_URL: 'http://127.0.0.1:' + COOLIFY_PORT,
    COOLIFY_TOKEN: 'cool-tok',
    COOLIFY_APP_UUID: 'app-123',
  });
  check('bridge (auth on) healthy', await waitHealth(PORT));
  const base = 'http://127.0.0.1:' + PORT;

  // CORS desligado + headers seguros
  const optRes = await fetch(base + '/api/me', { method: 'OPTIONS' });
  check('OPTIONS /api/me -> 405 (CORS off)', optRes.status === 405 && !optRes.headers.get('access-control-allow-origin'));
  const meAnon = await fetch(base + '/api/me');
  const meAnonJson = await meAnon.json();
  check('GET /api/me anon returns 200 ok:false + capabilities + security headers',
    meAnon.status === 200 && meAnonJson.ok === false && meAnonJson.google === true && meAnonJson.password === true && meAnonJson.coolify === true &&
    meAnon.headers.get('x-content-type-options') === 'nosniff' && meAnon.headers.get('x-frame-options') === 'DENY' &&
    meAnon.headers.get('referrer-policy') === 'no-referrer' && !meAnon.headers.get('access-control-allow-origin'),
    meAnonJson);

  // GET /api/me com Bearer inválido -> 401 (Expo app boot check!)
  const meBadBearer = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer invalid.token.here' } });
  check('GET /api/me with invalid Bearer -> 401', meBadBearer.status === 401);

  // Google OAuth: redirect allowlist
  const badRedir = await fetch(base + '/api/auth/google?app_redirect=https://evil.com/cb', { redirect: 'manual' });
  check('GET /api/auth/google rejects https:// app_redirect (400)', badRedir.status === 400);

  // Google OAuth: fluxo feliz (agentcontrol://auth)
  const gStart = await fetch(base + '/api/auth/google?app_redirect=' + encodeURIComponent('agentcontrol://auth'), { redirect: 'manual' });
  check('GET /api/auth/google -> 302 to accounts.google.com', gStart.status === 302);
  const gLoc = new URL(gStart.headers.get('location'));
  check('Google auth URL has client_id, scope, state, redirect_uri, login_hint',
    gLoc.origin === 'https://accounts.google.com' &&
    gLoc.searchParams.get('client_id') === CLIENT_ID &&
    gLoc.searchParams.get('scope') === 'openid email profile' &&
    gLoc.searchParams.get('redirect_uri') === 'https://bridge.example.test/api/auth/google/callback' &&
    gLoc.searchParams.get('login_hint') === ALLOWED_EMAIL &&
    Boolean(gLoc.searchParams.get('state')),
    gLoc.toString());
  const state1 = gLoc.searchParams.get('state');

  // Callback com state inválido -> 400
  const cbBadState = await fetch(base + '/api/auth/google/callback?code=x&state=bogus', { redirect: 'manual' });
  check('callback rejects invalid state (400)', cbBadState.status === 400);

  // Callback feliz -> 302 para agentcontrol://auth?code=...
  const cbOk = await fetch(base + '/api/auth/google/callback?code=g-code-1&state=' + encodeURIComponent(state1), { redirect: 'manual' });
  check('callback redirects to app_redirect with one-time code', cbOk.status === 302 && String(cbOk.headers.get('location') || '').startsWith('agentcontrol://auth?code='), cbOk.headers.get('location'));
  const appCode = new URL(cbOk.headers.get('location')).searchParams.get('code');

  // Reuso do mesmo state -> 400
  const cbReuseState = await fetch(base + '/api/auth/google/callback?code=g-code-1&state=' + encodeURIComponent(state1), { redirect: 'manual' });
  check('callback rejects reused state (400)', cbReuseState.status === 400);

  // Exchange -> { ok, token, email, name, picture } + cookie
  const exOk = await fetch(base + '/api/auth/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: appCode }) });
  const exJson = await exOk.json();
  const setCookie = exOk.headers.get('set-cookie') || '';
  check('POST /api/auth/exchange returns token + profile + HttpOnly Secure cookie',
    exOk.status === 200 && exJson.ok === true && Boolean(exJson.token) && exJson.email === ALLOWED_EMAIL && exJson.name === 'Alice Test' &&
    setCookie.includes('acp_session=') && setCookie.includes('HttpOnly') && setCookie.includes('Secure'),
    { exJson, setCookie });

  // Reuso do código -> 401
  const exReuse = await fetch(base + '/api/auth/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: appCode }) });
  check('POST /api/auth/exchange rejects reused code (401)', exReuse.status === 401);

  const googleToken = exJson.token;
  const googleCookie = setCookie.split(';')[0];

  // Callback com e-mail negado (allowlist) usando exp://
  const gStart2 = await fetch(base + '/api/auth/google?app_redirect=' + encodeURIComponent('exp://192.168.1.5:8081/--/auth'), { redirect: 'manual' });
  const state2 = new URL(gStart2.headers.get('location')).searchParams.get('state');
  nextGoogleTokenResponse = () => ({ id_token: makeFakeJwt({ aud: CLIENT_ID, iss: 'https://accounts.google.com', exp: Math.floor(Date.now() / 1000) + 3600, email: 'mallory@evil.com', email_verified: true }) });
  const cbDenied = await fetch(base + '/api/auth/google/callback?code=g-code-2&state=' + encodeURIComponent(state2), { redirect: 'manual' });
  const deniedLoc = String(cbDenied.headers.get('location') || '');
  check('callback denies non-allowlisted email and redirects with ?error=', cbDenied.status === 302 && deniedLoc.startsWith('exp://192.168.1.5:8081/--/auth?error='), deniedLoc);

  // Autenticação Bearer vs Cookie em /api/me e /api/bridge/*
  const meBearer = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('GET /api/me with Bearer returns user profile', meBearer.ok === true && meBearer.email === ALLOWED_EMAIL && meBearer.name === 'Alice Test', meBearer);
  const meCookie = await fetch(base + '/api/me', { headers: { Cookie: googleCookie } }).then((r) => r.json());
  check('GET /api/me with Cookie returns user profile', meCookie.ok === true && meCookie.email === ALLOWED_EMAIL, meCookie);

  // /api/bridge/* sem auth -> 401; com Bearer ou Cookie -> 200
  const brUnauth = await fetch(base + '/api/bridge/overview');
  check('GET /api/bridge/overview unauth -> 401 JSON', brUnauth.status === 401 && Boolean((await brUnauth.json()).error));
  const brBearer = await fetch(base + '/api/bridge/overview', { headers: { Authorization: 'Bearer ' + googleToken } });
  check('GET /api/bridge/overview with Bearer -> 200', brBearer.status === 200);
  const brCookie = await fetch(base + '/api/bridge/overview', { headers: { Cookie: googleCookie } });
  check('GET /api/bridge/overview with Cookie -> 200', brCookie.status === 200);

  // /admin/* NÃO aceita sessão do app (só BRIDGE_ADMIN_TOKEN)
  const admSession = await fetch(base + '/admin/overview', { headers: { Authorization: 'Bearer ' + googleToken } });
  check('/admin/overview rejects app session Bearer (401)', admSession.status === 401);
  const admCookie = await fetch(base + '/admin/overview', { headers: { Cookie: googleCookie } });
  check('/admin/overview rejects app session Cookie (401)', admCookie.status === 401);
  const admValid = await fetch(base + '/admin/overview', { headers: { Authorization: 'Bearer ' + ADMIN_TOK } });
  check('/admin/overview accepts BRIDGE_ADMIN_TOKEN (200)', admValid.status === 200);

  // /api/prefs
  const pPutBad = await fetch(base + '/api/prefs', { method: 'PUT', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ dock: ['invalid-page'] }) });
  check('PUT /api/prefs rejects invalid dock (400)', pPutBad.status === 400);
  const pPut = await fetch(base + '/api/prefs', { method: 'PUT', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ dock: ['chat', 'bots', 'board'] }) });
  const pPutJ = await pPut.json();
  const pGet = await fetch(base + '/api/prefs', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('PUT/GET /api/prefs persists per-user dock', pPut.status === 200 && pPutJ.ok === true && JSON.stringify(pGet.dock) === JSON.stringify(['chat', 'bots', 'board']), { pPutJ, pGet });

  for (const dock of [['chat', 'hoje', 'board', 'more'], ['chat', 'projects', 'more']]) {
    const put = await fetch(base + '/api/prefs', { method: 'PUT', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ dock }) });
    const got = await fetch(base + '/api/prefs', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
    check('PUT/GET /api/prefs accepts app dock ' + dock.join(','), put.status === 200 && JSON.stringify(got.dock) === JSON.stringify(dock), got);
  }

  // /api/push/*
  const pushKey = await fetch(base + '/api/push/key', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('GET /api/push/key returns VAPID publicKey', Boolean(pushKey.publicKey) && pushKey.count === 0, pushKey);
  const pushSub = await fetch(base + '/api/push/subscribe', {
    method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://push.example/sub/1', keys: { p256dh: 'B' + 'A'.repeat(86), auth: 'A'.repeat(22) } }),
  }).then((r) => r.json());
  check('POST /api/push/subscribe saves subscription', pushSub.ok === true && pushSub.count === 1, pushSub);
  const pushUnsub = await fetch(base + '/api/push/unsubscribe', {
    method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://push.example/sub/1' }),
  }).then((r) => r.json());
  check('POST /api/push/unsubscribe removes subscription', pushUnsub.ok === true && pushUnsub.count === 0, pushUnsub);

  // /api/page-preview/:id
  const createdPage = await fetch(base + '/api/bridge/pages', {
    method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Demo', html: '<html><head></head><body><h1>Hi</h1></body></html>' }),
  }).then((r) => r.json());
  const prevRes = await fetch(base + '/api/page-preview/' + encodeURIComponent(createdPage.id), { headers: { Authorization: 'Bearer ' + googleToken } });
  const prevHtml = await prevRes.text();
  check('GET /api/page-preview/:id injects pagedata shim and removes X-Frame-Options',
    prevRes.status === 200 && prevHtml.includes('pagedata-req') && !prevRes.headers.get('x-frame-options'),
    { status: prevRes.status, xfo: prevRes.headers.get('x-frame-options') });

  // /api/reliability
  const rel = await fetch(base + '/api/reliability', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('GET /api/reliability returns available:true and alerts array', rel.available === true && Array.isArray(rel.alerts), rel);

  // /api/bridge/web/files/:name com Range (206) e HEAD
  fs.writeFileSync(path.join(bOn.sub, 'workspace', 'inbox', 'web-2026-abcd_sample.txt'), '0123456789abcdef');
  const fRange = await fetch(base + '/api/bridge/web/files/web-2026-abcd_sample.txt', { headers: { Authorization: 'Bearer ' + googleToken, Range: 'bytes=2-5' } });
  const fRangeTxt = await fRange.text();
  check('GET /api/bridge/web/files/:name supports byte Range 206', fRange.status === 206 && fRangeTxt === '2345' && fRange.headers.get('content-range') === 'bytes 2-5/16', { status: fRange.status, fRangeTxt });

  // /api/coolify/*
  const cStatus = await fetch(base + '/api/coolify/status', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('GET /api/coolify/status proxies application info', cStatus.name === 'claude-zap' && cStatus.status === 'running:healthy', cStatus);
  const cEnvs = await fetch(base + '/api/coolify/envs', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('GET /api/coolify/envs filters out preview envs', Array.isArray(cEnvs) && cEnvs.length === 1 && cEnvs[0].key === 'FOO', cEnvs);
  const cAddBad = await fetch(base + '/api/coolify/envs', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: '123-BAD', value: 'x' }) });
  check('POST /api/coolify/envs validates key name (400)', cAddBad.status === 400);
  const cAdd = await fetch(base + '/api/coolify/envs', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'NEW_VAR', value: 'v1' }) });
  check('POST /api/coolify/envs succeeds', cAdd.status === 200);
  const cPatch = await fetch(base + '/api/coolify/envs', { method: 'PATCH', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'NEW_VAR', value: 'v2' }) });
  check('PATCH /api/coolify/envs succeeds', cPatch.status === 200);
  const cDel = await fetch(base + '/api/coolify/envs/e1', { method: 'DELETE', headers: { Authorization: 'Bearer ' + googleToken } });
  check('DELETE /api/coolify/envs/:uuid succeeds', cDel.status === 200);
  const cRestart = await fetch(base + '/api/coolify/restart', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken } });
  const cDeploy = await fetch(base + '/api/coolify/deploy', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken } });
  const cLogs = await fetch(base + '/api/coolify/logs?lines=50', { headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('Coolify restart/deploy/logs succeed', cRestart.status === 200 && cDeploy.status === 200 && cLogs.logs === 'line1\nline2');
  coolifyForceStatus = 401;
  const cUpstream401 = await fetch(base + '/api/coolify/status', { headers: { Authorization: 'Bearer ' + googleToken } });
  coolifyForceStatus = 0;
  check('Coolify upstream 401 is mapped to 502 (does not log user out)', cUpstream401.status === 502, cUpstream401.status);

  // /api/shortcut (usa token próprio de atalho)
  const scBad = await fetch(base + '/api/shortcut', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'oi' }) });
  check('POST /api/shortcut rejects missing shortcut token (401)', scBad.status === 401);
  const scRot = await fetch(base + '/api/bridge/shortcuts/token', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken } }).then((r) => r.json());
  check('rotated shortcut token via /api/bridge/shortcuts/token', Boolean(scRot.token));
  const scOk = await fetch(base + '/api/shortcut', { method: 'POST', headers: { Authorization: 'Bearer ' + scRot.token, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'nota teste', mode: 'inbox' }) });
  check('POST /api/shortcut accepts personal shortcut token', scOk.status === 200, scOk.status);

  // WebSockets: rejeita sem sessão; aceita ?token=, Bearer e Cookie em /api/bridge/voice/ws e /voice/ws; rejeita em /wacalls/ws e /api/bridge/computer/ws sem sessão
  check('WS /api/bridge/voice/ws without token -> 401', (await wsUpgradeCheck(PORT, '/api/bridge/voice/ws')) === 401);
  check('WS /voice/ws without token -> 401', (await wsUpgradeCheck(PORT, '/voice/ws')) === 401);
  check('WS /wacalls/ws without token -> 401', (await wsUpgradeCheck(PORT, '/wacalls/ws')) === 401);
  check('WS /api/bridge/computer/ws without token -> 401', (await wsUpgradeCheck(PORT, '/api/bridge/computer/ws')) === 401);
  check('WS /api/bridge/voice/ws with ?token= -> 101', (await wsUpgradeCheck(PORT, '/api/bridge/voice/ws?token=' + encodeURIComponent(googleToken))) === 101);
  check('WS /voice/ws with ?token= -> 101', (await wsUpgradeCheck(PORT, '/voice/ws?token=' + encodeURIComponent(googleToken))) === 101);
  check('WS /api/bridge/voice/ws with Bearer header -> 101', (await wsUpgradeCheck(PORT, '/api/bridge/voice/ws', { Authorization: 'Bearer ' + googleToken })) === 101);
  check('WS /api/bridge/voice/ws with Cookie -> 101', (await wsUpgradeCheck(PORT, '/api/bridge/voice/ws', { Cookie: googleCookie })) === 101);

  // Local Bridge WS mantém token próprio de dispositivo
  const devPair = await fetch(base + '/api/bridge/local-bridge/pair', {
    method: 'POST', headers: { Authorization: 'Bearer ' + googleToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'MacBook Teste' }),
  }).then((r) => r.json());
  check('WS /api/local-bridge/ws rejects invalid device token (401)', (await wsUpgradeCheck(PORT, '/api/local-bridge/ws?token=wrong')) === 401);
  check('WS /api/local-bridge/ws accepts paired device token (101)', (await wsUpgradeCheck(PORT, '/api/local-bridge/ws?token=' + encodeURIComponent(devPair.token))) === 101);

  // Password login + Rate limit / lockout
  for (let i = 0; i < 5; i++) {
    const r = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    check('login bad password #' + (i + 1) + ' -> 401', r.status === 401);
  }
  const locked = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
    body: JSON.stringify({ password: ADMIN_PASS }),
  });
  check('login locked out after 5 failures -> 429', locked.status === 429);

  const pwdOk = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11' },
    body: JSON.stringify({ password: ADMIN_PASS }),
  });
  const pwdJson = await pwdOk.json();
  check('POST /api/login with valid password -> 200 {ok, token}', pwdOk.status === 200 && pwdJson.ok === true && Boolean(pwdJson.token), pwdJson);

  // Logout revoga o token imediatamente
  const loRes = await fetch(base + '/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + googleToken } });
  check('POST /api/logout -> 200', loRes.status === 200);
  const afterLo = await fetch(base + '/api/bridge/overview', { headers: { Authorization: 'Bearer ' + googleToken } });
  check('revoked token rejected on /api/bridge/overview (401)', afterLo.status === 401);
  const meAfterLo = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + googleToken } });
  check('revoked token rejected on /api/me (401)', meAfterLo.status === 401);

  // Garante que nenhum segredo/token apareceu nos logs do bridge
  const allLogs = bOn.getLogs();
  check('no secrets leaked in bridge logs',
    !allLogs.includes(SESSION_SEC) && !allLogs.includes(CLIENT_SECRET) && !allLogs.includes(ADMIN_PASS) && !allLogs.includes(googleToken) && !allLogs.includes(pwdJson.token));

  console.log('ALL ' + passed + ' APP-AUTH CHECKS PASSED');
} finally {
  if (bOff) await bOff.stop();
  if (bOn) await bOn.stop();
  googleSrv.close();
  coolifySrv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
