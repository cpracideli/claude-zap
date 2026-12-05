// Tests for Tickets #049a4f and #12c5d8:
// Animated MP4 bot avatars: BOT_AVATAR_VIDEOS_DIR, getBotAvatarVideoInfo, avatarVideo & avatarVideos
// fields in /bots and /admin/bots, ?state=idle|thinking|writing|delegating with fallback, strict
// whitelist validation, GET/HEAD streaming with per-file ETag/304, Byte-Range/206/416, and path-traversal guards.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const repoRoot = path.resolve(dir, '..');
const bridgePath = path.join(repoRoot, 'bridge', 'bridge.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function rawRequest({ port, method = 'GET', reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function makeFakeMp4(size = 8192, seed = 7) {
  const buf = Buffer.alloc(size);
  // Minimal MP4 ftyp header followed by deterministic position-dependent bytes
  const header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d]);
  header.copy(buf, 0);
  for (let i = header.length; i < size; i++) {
    buf[i] = (i * 31 + (i >> 8) * 17 + seed) & 0xff;
  }
  return buf;
}

const tmp = path.join(dir, 'tmp-bot-avatar-video-' + crypto.randomBytes(3).toString('hex'));
const dataDir = path.join(tmp, '.bridge');
const avatarsDir = path.join(dataDir, 'bot-avatars-animated');
fs.mkdirSync(avatarsDir, { recursive: true });

const defaultMp4 = makeFakeMp4(8192);
const defaultMp4Path = path.join(avatarsDir, 'default.mp4');
fs.writeFileSync(defaultMp4Path, defaultMp4);
const defaultStat = fs.statSync(defaultMp4Path);

// Orphan .mp4 for a bot id that does NOT exist in bots.json (must return 404)
fs.writeFileSync(path.join(avatarsDir, 'orphan_bot.mp4'), makeFakeMp4(1024));

// Create a directory named dirbot.mp4 to ensure non-regular files are rejected
fs.mkdirSync(path.join(avatarsDir, 'dirbot.mp4'), { recursive: true });

const PORT = await getFreePort();
const TOKEN = 'tok-avatar-video-' + crypto.randomBytes(4).toString('hex');
const AUTH = { Authorization: 'Bearer ' + TOKEN };

const bridge = spawn(process.execPath, [bridgePath], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOME: tmp,
    DATA_DIR: dataDir,
    CLAUDE_WORKDIR: tmp,
    BRIDGE_ADMIN_TOKEN: TOKEN,
    STARTUP_NOTICE: 'false',
    AI_MEMORY: 'off',
    BRIDGE_AUTO_TITLE: 'off',
    WACALLS_ENABLED: '0',
    ALLOWED_NUMBERS: '5511999990000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let bridgeLogs = '';
bridge.stdout.on('data', (d) => { bridgeLogs += d.toString(); });
bridge.stderr.on('data', (d) => { bridgeLogs += d.toString(); });

async function waitHealthy(timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await rawRequest({ port: PORT, reqPath: '/health' });
      if (r.status === 200) return;
    } catch {}
    await wait(100);
  }
  throw new Error('Bridge did not become healthy. Logs:\n' + bridgeLogs);
}

await waitHealthy();

// Create a bot without .mp4, a bot whose .mp4 is a directory, and a bot with custom .mp4
const createBot = async (name) => {
  const r = await rawRequest({
    port: PORT,
    method: 'POST',
    reqPath: '/admin/bots',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description: 'Bot de teste ' + name, instructions: 'Teste' }),
  });
  assert.equal(r.status, 200, 'failed creating bot ' + name + ': ' + r.text);
  return r.json;
};

const botNoVideo = await createBot('Sem Video');
const botDirFile = await createBot('dirbot');
const botWithVideo = await createBot('Video Bot');
const botWithVideoMp4 = makeFakeMp4(4096);
const botWithVideoPath = path.join(avatarsDir, botWithVideo.id + '.mp4');
fs.writeFileSync(botWithVideoPath, botWithVideoMp4);

test.after(() => {
  try { bridge.kill('SIGTERM'); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GET /bots, GET /admin/bots, GET /bots/:id, GET /admin/bots/:id expose avatarVideo and avatarVideos properly', async () => {
  const expectedVer = Math.floor(defaultStat.mtimeMs);
  const expectedDefaultUrl = '/bots/default/avatar-video?v=' + expectedVer;
  const expectedDefaultIdleUrl = '/bots/default/avatar-video?state=idle&v=' + expectedVer;

  const localList = await rawRequest({ port: PORT, reqPath: '/bots' });
  assert.equal(localList.status, 200);
  assert.ok(Array.isArray(localList.json));

  const localDefault = localList.json.find((b) => b.id === 'default');
  const localNoVid = localList.json.find((b) => b.id === botNoVideo.id);
  const localDir = localList.json.find((b) => b.id === botDirFile.id);
  const localWithVid = localList.json.find((b) => b.id === botWithVideo.id);

  assert.equal(localDefault.avatarVideo, expectedDefaultUrl);
  assert.deepEqual(localDefault.avatarVideos, { idle: expectedDefaultIdleUrl });
  assert.equal(localNoVid.avatarVideo, null);
  assert.deepEqual(localNoVid.avatarVideos, {});
  assert.equal(localDir.avatarVideo, null);
  assert.deepEqual(localDir.avatarVideos, {});
  assert.match(localWithVid.avatarVideo, new RegExp('^/bots/' + botWithVideo.id + '/avatar-video\\?v=\\d+$'));
  assert.deepEqual(Object.keys(localWithVid.avatarVideos), ['idle']);
  assert.match(localWithVid.avatarVideos.idle, new RegExp('^/bots/' + botWithVideo.id + '/avatar-video\\?state=idle&v=\\d+$'));

  const adminList = await rawRequest({ port: PORT, reqPath: '/admin/bots', headers: AUTH });
  assert.equal(adminList.status, 200);
  const adminDefault = adminList.json.find((b) => b.id === 'default');
  const adminNoVid = adminList.json.find((b) => b.id === botNoVideo.id);
  const adminDir = adminList.json.find((b) => b.id === botDirFile.id);

  assert.equal(adminDefault.avatarVideo, expectedDefaultUrl);
  assert.deepEqual(adminDefault.avatarVideos, { idle: expectedDefaultIdleUrl });
  assert.equal(adminNoVid.avatarVideo, null);
  assert.deepEqual(adminNoVid.avatarVideos, {});
  assert.equal(adminDir.avatarVideo, null);
  assert.deepEqual(adminDir.avatarVideos, {});

  const localOne = await rawRequest({ port: PORT, reqPath: '/bots/default' });
  assert.equal(localOne.status, 200);
  assert.equal(localOne.json.avatarVideo, expectedDefaultUrl);
  assert.deepEqual(localOne.json.avatarVideos, { idle: expectedDefaultIdleUrl });

  const adminOne = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + botNoVideo.id, headers: AUTH });
  assert.equal(adminOne.status, 200);
  assert.equal(adminOne.json.avatarVideo, null);
  assert.deepEqual(adminOne.json.avatarVideos, {});
});

test('GET /bots/:id/avatar-video and GET /admin/bots/:id/avatar-video return 200, video/mp4 and required headers', async () => {
  const expectedEtag = '"default.mp4-' + defaultMp4.length + '-' + Math.floor(defaultStat.mtimeMs) + '"';

  for (const [reqPath, headers] of [
    ['/bots/default/avatar-video?v=' + Math.floor(defaultStat.mtimeMs), {}],
    ['/admin/bots/default/avatar-video?v=' + Math.floor(defaultStat.mtimeMs), AUTH],
  ]) {
    const r = await rawRequest({ port: PORT, reqPath, headers });
    assert.equal(r.status, 200, 'status for ' + reqPath);
    assert.equal(r.headers['content-type'], 'video/mp4');
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.equal(r.headers['cache-control'], 'private, max-age=86400');
    assert.equal(r.headers['etag'], expectedEtag);
    assert.equal(r.headers['x-avatar-state'], 'idle');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(Number(r.headers['content-length']), defaultMp4.length);
    assert.equal(Buffer.compare(r.buf, defaultMp4), 0, 'body mismatch for ' + reqPath);
  }

  // Unauthenticated /admin request must fail with 401
  const unauth = await rawRequest({ port: PORT, reqPath: '/admin/bots/default/avatar-video' });
  assert.equal(unauth.status, 401);
});

test('If-None-Match returns 304 Not Modified for exact, weak W/ and comma-separated ETags', async () => {
  const first = await rawRequest({ port: PORT, reqPath: '/bots/default/avatar-video' });
  const etag = first.headers['etag'];
  assert.ok(etag);

  for (const inm of [etag, 'W/' + etag, '"other-etag", ' + etag, '"a", W/' + etag + ', "b"', '*']) {
    const rLocal = await rawRequest({ port: PORT, reqPath: '/bots/default/avatar-video', headers: { 'If-None-Match': inm } });
    assert.equal(rLocal.status, 304, 'expected 304 for If-None-Match: ' + inm);
    assert.equal(rLocal.buf.length, 0);
    assert.equal(rLocal.headers['etag'], etag);
    assert.equal(rLocal.headers['cache-control'], 'private, max-age=86400');

    const rAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/default/avatar-video', headers: { ...AUTH, 'If-None-Match': inm } });
    assert.equal(rAdmin.status, 304, 'expected admin 304 for If-None-Match: ' + inm);
    assert.equal(rAdmin.buf.length, 0);
  }

  // Non-matching ETag returns 200
  const miss = await rawRequest({ port: PORT, reqPath: '/bots/default/avatar-video', headers: { 'If-None-Match': '"stale-etag"' } });
  assert.equal(miss.status, 200);
  assert.equal(miss.buf.length, defaultMp4.length);
});

test('Range requests return 206 Partial Content with exact bytes (explicit, Safari 0-1, open-ended, suffix, clamped)', async () => {
  const total = defaultMp4.length;

  const cases = [
    { range: 'bytes=0-1023', start: 0, end: 1023 },
    { range: 'bytes=0-1', start: 0, end: 1 },
    { range: 'bytes=1024-2047', start: 1024, end: 2047 },
    { range: 'bytes=7000-', start: 7000, end: total - 1 },
    { range: 'bytes=-512', start: total - 512, end: total - 1 },
    { range: 'bytes=-999999', start: 0, end: total - 1 },
    { range: 'bytes=8000-999999', start: 8000, end: total - 1 },
  ];

  for (const tc of cases) {
    const expectedLen = tc.end - tc.start + 1;
    const expectedSlice = defaultMp4.subarray(tc.start, tc.end + 1);
    const expectedRange = 'bytes ' + tc.start + '-' + tc.end + '/' + total;

    for (const [reqPath, extra] of [
      ['/bots/default/avatar-video', {}],
      ['/admin/bots/default/avatar-video', AUTH],
    ]) {
      const r = await rawRequest({ port: PORT, reqPath, headers: { ...extra, Range: tc.range } });
      assert.equal(r.status, 206, reqPath + ' Range=' + tc.range);
      assert.equal(r.headers['content-type'], 'video/mp4');
      assert.equal(r.headers['accept-ranges'], 'bytes');
      assert.equal(r.headers['content-range'], expectedRange);
      assert.equal(Number(r.headers['content-length']), expectedLen);
      assert.equal(r.buf.length, expectedLen);
      assert.equal(Buffer.compare(r.buf, expectedSlice), 0, 'byte mismatch for ' + tc.range);
    }
  }
});

test('Invalid or out-of-bounds Range returns 416 Range Not Satisfiable with Content-Range: bytes */size', async () => {
  const total = defaultMp4.length;
  const badRanges = [
    'bytes=' + total + '-',
    'bytes=9000-9500',
    'bytes=500-100',
    'bytes=-0',
    'bytes=-',
    'bytes=abc-def',
    'items=0-10',
    'bytes=0-10, 20-30',
  ];

  for (const bad of badRanges) {
    for (const [reqPath, extra] of [
      ['/bots/default/avatar-video', {}],
      ['/admin/bots/default/avatar-video', AUTH],
    ]) {
      const r = await rawRequest({ port: PORT, reqPath, headers: { ...extra, Range: bad } });
      assert.equal(r.status, 416, 'expected 416 for ' + reqPath + ' Range=' + bad);
      assert.equal(r.headers['content-range'], 'bytes */' + total);
      assert.equal(r.buf.length, 0);
    }
  }
});

test('HEAD returns 200/206/304/404 with accurate headers and empty body', async () => {
  const total = defaultMp4.length;
  for (const [reqPath, extra] of [
    ['/bots/default/avatar-video', {}],
    ['/admin/bots/default/avatar-video', AUTH],
  ]) {
    const h200 = await rawRequest({ port: PORT, method: 'HEAD', reqPath, headers: extra });
    assert.equal(h200.status, 200);
    assert.equal(h200.headers['content-type'], 'video/mp4');
    assert.equal(h200.headers['accept-ranges'], 'bytes');
    assert.equal(h200.headers['cache-control'], 'private, max-age=86400');
    assert.equal(h200.headers['x-content-type-options'], 'nosniff');
    assert.equal(Number(h200.headers['content-length']), total);
    assert.equal(h200.buf.length, 0);

    const h206 = await rawRequest({ port: PORT, method: 'HEAD', reqPath, headers: { ...extra, Range: 'bytes=0-1023' } });
    assert.equal(h206.status, 206);
    assert.equal(h206.headers['content-range'], 'bytes 0-1023/' + total);
    assert.equal(Number(h206.headers['content-length']), 1024);
    assert.equal(h206.buf.length, 0);

    const h304 = await rawRequest({ port: PORT, method: 'HEAD', reqPath, headers: { ...extra, 'If-None-Match': h200.headers['etag'] } });
    assert.equal(h304.status, 304);
    assert.equal(h304.buf.length, 0);
  }

  const h404 = await rawRequest({ port: PORT, method: 'HEAD', reqPath: '/bots/' + botNoVideo.id + '/avatar-video' });
  assert.equal(h404.status, 404);
  assert.equal(h404.buf.length, 0);
});

test('Missing avatar file, directory masquerading as .mp4, or non-existent bot returns 404', async () => {
  for (const id of [botNoVideo.id, botDirFile.id, 'nao_existe', 'orphan_bot']) {
    const rLocal = await rawRequest({ port: PORT, reqPath: '/bots/' + id + '/avatar-video' });
    assert.equal(rLocal.status, 404, 'expected local 404 for ' + id);
    assert.deepEqual(rLocal.json, { error: 'avatar animado não encontrado' });

    const rAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + id + '/avatar-video', headers: AUTH });
    assert.equal(rAdmin.status, 404, 'expected admin 404 for ' + id);
    assert.deepEqual(rAdmin.json, { error: 'avatar animado não encontrado' });
  }
});

test('Path traversal and invalid botId payloads are strictly blocked (400/404)', async () => {
  const encodedBadIds = [
    '..%2Fbots.json',
    '..%2f..%2fetc%2fpasswd',
    '..%5Cbots.json',
    '..hidden',
    'DEFAULT',
    'bot.name',
    'bot%20space',
    'default%00',
    'a'.repeat(65),
  ];

  for (const badId of encodedBadIds) {
    const rLocal = await rawRequest({ port: PORT, reqPath: '/bots/' + badId + '/avatar-video' });
    assert.equal(rLocal.status, 400, 'expected local 400 for ' + badId + ', got ' + rLocal.status);
    assert.deepEqual(rLocal.json, { error: 'id inválido' });

    const rAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + badId + '/avatar-video', headers: AUTH });
    assert.equal(rAdmin.status, 400, 'expected admin 400 for ' + badId + ', got ' + rAdmin.status);
    assert.deepEqual(rAdmin.json, { error: 'id inválido' });
  }

  // Malformed percent-encoding
  const malLocal = await rawRequest({ port: PORT, reqPath: '/bots/%ZZ/avatar-video' });
  assert.equal(malLocal.status, 400);
  const malAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/%ZZ/avatar-video', headers: AUTH });
  assert.equal(malAdmin.status, 400);

  // Dot-segment path traversal (normalized by WHATWG URL parser -> must never leak files, must be 400 or 404)
  for (const [reqPath, extra] of [
    ['/bots/%2e%2e/avatar-video', {}],
    ['/admin/bots/%2e%2e/avatar-video', AUTH],
    ['/bots/../bots.json/avatar-video', {}],
    ['/admin/bots/../bots.json/avatar-video', AUTH],
    ['/bots/../../etc/passwd/avatar-video', {}],
    ['/admin/bots/../../etc/passwd/avatar-video', AUTH],
  ]) {
    const r = await rawRequest({ port: PORT, reqPath, headers: extra });
    assert.ok(r.status === 400 || r.status === 404, 'expected 400/404 for ' + reqPath + ', got ' + r.status);
  }
});

test('Updating .mp4 mtime invalidates ETag and updates ?v= query param', async () => {
  const before = await rawRequest({ port: PORT, reqPath: '/bots/' + botWithVideo.id });
  const beforeUrl = before.json.avatarVideo;
  const beforeRes = await rawRequest({ port: PORT, reqPath: '/bots/' + botWithVideo.id + '/avatar-video' });
  const beforeEtag = beforeRes.headers['etag'];

  const nextTime = new Date(Date.now() + 5000);
  fs.utimesSync(botWithVideoPath, nextTime, nextTime);

  const after = await rawRequest({ port: PORT, reqPath: '/bots/' + botWithVideo.id });
  assert.notEqual(after.json.avatarVideo, beforeUrl);

  const afterRes = await rawRequest({
    port: PORT,
    reqPath: '/bots/' + botWithVideo.id + '/avatar-video',
    headers: { 'If-None-Match': beforeEtag },
  });
  assert.equal(afterRes.status, 200);
  assert.notEqual(afterRes.headers['etag'], beforeEtag);
});

test('?state=idle|thinking|writing|delegating serves dedicated files with distinct ETags, HEAD and Range 206', async () => {
  const stateBot = await createBot('State Bot');
  const fixedTime = new Date(Date.now() - 10000);
  // Create legacy <id>.mp4 AND dedicated <id>-idle.mp4 to verify <id>-idle.mp4 takes precedence for idle.
  // Use identical size and mtime across states to prove ETags still never collide.
  const files = {
    legacy: { name: stateBot.id + '.mp4', buf: makeFakeMp4(3072, 1) },
    idle: { name: stateBot.id + '-idle.mp4', buf: makeFakeMp4(3072, 11) },
    thinking: { name: stateBot.id + '-thinking.mp4', buf: makeFakeMp4(3072, 22) },
    writing: { name: stateBot.id + '-writing.mp4', buf: makeFakeMp4(3072, 33) },
    delegating: { name: stateBot.id + '-delegating.mp4', buf: makeFakeMp4(3072, 44) },
  };
  for (const f of Object.values(files)) {
    const p = path.join(avatarsDir, f.name);
    fs.writeFileSync(p, f.buf);
    fs.utimesSync(p, fixedTime, fixedTime);
  }

  const etags = new Map();
  for (const st of ['idle', 'thinking', 'writing', 'delegating']) {
    for (const [prefix, extra] of [
      ['/bots/' + stateBot.id + '/avatar-video?state=' + st, {}],
      ['/admin/bots/' + stateBot.id + '/avatar-video?state=' + st, AUTH],
    ]) {
      const r = await rawRequest({ port: PORT, reqPath: prefix, headers: extra });
      assert.equal(r.status, 200, prefix);
      assert.equal(r.headers['content-type'], 'video/mp4');
      assert.equal(r.headers['x-avatar-state'], st);
      assert.equal(Buffer.compare(r.buf, files[st].buf), 0, 'body mismatch for ' + prefix);
      etags.set(st, r.headers['etag']);

      // HEAD
      const h = await rawRequest({ port: PORT, method: 'HEAD', reqPath: prefix, headers: extra });
      assert.equal(h.status, 200, 'HEAD ' + prefix);
      assert.equal(h.headers['x-avatar-state'], st);
      assert.equal(h.headers['etag'], r.headers['etag']);
      assert.equal(Number(h.headers['content-length']), files[st].buf.length);
      assert.equal(h.buf.length, 0);

      // Range 206
      const rng = await rawRequest({ port: PORT, reqPath: prefix, headers: { ...extra, Range: 'bytes=0-511' } });
      assert.equal(rng.status, 206, 'Range ' + prefix);
      assert.equal(rng.headers['x-avatar-state'], st);
      assert.equal(rng.headers['content-range'], 'bytes 0-511/' + files[st].buf.length);
      assert.equal(Number(rng.headers['content-length']), 512);
      assert.equal(Buffer.compare(rng.buf, files[st].buf.subarray(0, 512)), 0);

      // Matching ETag -> 304
      const nm = await rawRequest({ port: PORT, reqPath: prefix, headers: { ...extra, 'If-None-Match': r.headers['etag'] } });
      assert.equal(nm.status, 304, '304 ' + prefix);
      assert.equal(nm.headers['x-avatar-state'], st);
    }
  }

  // All 4 states must have strictly distinct ETags despite identical size & mtime
  assert.equal(new Set(etags.values()).size, 4, 'ETags must be distinct across all 4 states');

  // Omitted ?state= and empty ?state= must serve <id>-idle.mp4 (taking precedence over <id>.mp4)
  for (const q of ['', '?state=']) {
    const r = await rawRequest({ port: PORT, reqPath: '/bots/' + stateBot.id + '/avatar-video' + q });
    assert.equal(r.status, 200);
    assert.equal(r.headers['x-avatar-state'], 'idle');
    assert.equal(Buffer.compare(r.buf, files.idle.buf), 0);
  }

  // Cross-state ETag must NOT hit 304
  const cross = await rawRequest({
    port: PORT,
    reqPath: '/bots/' + stateBot.id + '/avatar-video?state=writing',
    headers: { 'If-None-Match': etags.get('thinking') },
  });
  assert.equal(cross.status, 200);
  assert.equal(Buffer.compare(cross.buf, files.writing.buf), 0);

  // GET /bots and GET /admin/bots expose all 4 states in avatarVideos + legacy avatarVideo
  const idleVer = Math.floor(fs.statSync(path.join(avatarsDir, files.idle.name)).mtimeMs);
  for (const [reqPath, extra] of [['/bots', {}], ['/admin/bots', AUTH]]) {
    const list = await rawRequest({ port: PORT, reqPath, headers: extra });
    const found = list.json.find((b) => b.id === stateBot.id);
    assert.equal(found.avatarVideo, '/bots/' + stateBot.id + '/avatar-video?v=' + idleVer);
    assert.deepEqual(Object.keys(found.avatarVideos).sort(), ['delegating', 'idle', 'thinking', 'writing']);
    for (const st of ['idle', 'thinking', 'writing', 'delegating']) {
      const stVer = Math.floor(fs.statSync(path.join(avatarsDir, files[st].name)).mtimeMs);
      assert.equal(found.avatarVideos[st], '/bots/' + stateBot.id + '/avatar-video?state=' + st + '&v=' + stVer);
    }
  }
});

test('Missing state file falls back transparently to <botId>.mp4 and avoids cache collision once created', async () => {
  const partialBot = await createBot('Partial Bot');
  const fixedTime = new Date(Date.now() - 20000);
  const idleBuf = makeFakeMp4(2048, 51);
  const idlePath = path.join(avatarsDir, partialBot.id + '.mp4');
  fs.writeFileSync(idlePath, idleBuf);
  fs.utimesSync(idlePath, fixedTime, fixedTime);

  // Create a directory named <id>-writing.mp4 (must be ignored, falling back to idle)
  fs.mkdirSync(path.join(avatarsDir, partialBot.id + '-writing.mp4'), { recursive: true });

  // Before creating -thinking.mp4: fallback serves <id>.mp4 with X-Avatar-State: idle
  const fbLocal = await rawRequest({ port: PORT, reqPath: '/bots/' + partialBot.id + '/avatar-video?state=thinking' });
  assert.equal(fbLocal.status, 200);
  assert.equal(fbLocal.headers['x-avatar-state'], 'idle');
  assert.equal(Buffer.compare(fbLocal.buf, idleBuf), 0);
  const fallbackEtag = fbLocal.headers['etag'];

  const fbAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + partialBot.id + '/avatar-video?state=writing', headers: AUTH });
  assert.equal(fbAdmin.status, 200);
  assert.equal(fbAdmin.headers['x-avatar-state'], 'idle');
  assert.equal(Buffer.compare(fbAdmin.buf, idleBuf), 0);

  const fbHead = await rawRequest({ port: PORT, method: 'HEAD', reqPath: '/bots/' + partialBot.id + '/avatar-video?state=delegating' });
  assert.equal(fbHead.status, 200);
  assert.equal(fbHead.headers['x-avatar-state'], 'idle');
  assert.equal(Number(fbHead.headers['content-length']), idleBuf.length);
  assert.equal(fbHead.buf.length, 0);

  // Now create <id>-thinking.mp4 with the EXACT same size and mtime as <id>.mp4
  const thinkBuf = makeFakeMp4(2048, 99);
  const thinkPath = path.join(avatarsDir, partialBot.id + '-thinking.mp4');
  fs.writeFileSync(thinkPath, thinkBuf);
  fs.utimesSync(thinkPath, fixedTime, fixedTime);

  // Sending previous fallback ETag must NOT return 304 (no cache collision!)
  const dedicated = await rawRequest({
    port: PORT,
    reqPath: '/bots/' + partialBot.id + '/avatar-video?state=thinking',
    headers: { 'If-None-Match': fallbackEtag },
  });
  assert.equal(dedicated.status, 200);
  assert.equal(dedicated.headers['x-avatar-state'], 'thinking');
  assert.notEqual(dedicated.headers['etag'], fallbackEtag);
  assert.equal(Buffer.compare(dedicated.buf, thinkBuf), 0);

  // GET /bots and GET /admin/bots expose ONLY idle and thinking in avatarVideos (not writing/delegating)
  for (const [reqPath, extra] of [['/bots', {}], ['/admin/bots', AUTH]]) {
    const list = await rawRequest({ port: PORT, reqPath, headers: extra });
    const found = list.json.find((b) => b.id === partialBot.id);
    assert.deepEqual(Object.keys(found.avatarVideos).sort(), ['idle', 'thinking']);
    assert.equal(found.avatarVideos.writing, undefined);
    assert.equal(found.avatarVideos.delegating, undefined);
    assert.ok(found.avatarVideo.startsWith('/bots/' + partialBot.id + '/avatar-video?v='));
  }
});

test('Invalid ?state= values (unknown, path traversal, uppercase, duplicate) are strictly rejected with 400', async () => {
  const badQueries = [
    '?state=invalido',
    '?state=../default',
    '?state=..%2Fdefault',
    '?state=..%5Cdefault',
    '?state=THINKING',
    '?state=idle%20',
    '?state=%20',
    '?state=idle%00',
    '?state=%ZZ',
    '?state=idle&state=thinking',
    '?state=idle&state=../etc/passwd',
  ];

  for (const q of badQueries) {
    for (const [reqPath, extra] of [
      ['/bots/default/avatar-video' + q, {}],
      ['/admin/bots/default/avatar-video' + q, AUTH],
    ]) {
      const r = await rawRequest({ port: PORT, reqPath, headers: extra });
      assert.equal(r.status, 400, 'expected 400 for GET ' + reqPath + ', got ' + r.status);
      assert.deepEqual(r.json, { error: 'estado inválido' });

      const h = await rawRequest({ port: PORT, method: 'HEAD', reqPath, headers: extra });
      assert.equal(h.status, 400, 'expected 400 for HEAD ' + reqPath + ', got ' + h.status);
      assert.equal(h.buf.length, 0);
    }
  }
});

test('Returns 404 when neither requested state nor idle exists, and handles state-only bot cleanly', async () => {
  for (const st of ['idle', 'thinking', 'writing', 'delegating']) {
    const rLocal = await rawRequest({ port: PORT, reqPath: '/bots/' + botNoVideo.id + '/avatar-video?state=' + st });
    assert.equal(rLocal.status, 404);
    assert.deepEqual(rLocal.json, { error: 'avatar animado não encontrado' });

    const rAdmin = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + botNoVideo.id + '/avatar-video?state=' + st, headers: AUTH });
    assert.equal(rAdmin.status, 404);
    assert.deepEqual(rAdmin.json, { error: 'avatar animado não encontrado' });
  }

  // Bot that only has -thinking.mp4 (no idle file)
  const thinkOnlyBot = await createBot('Think Only');
  const thinkBuf = makeFakeMp4(1536, 77);
  fs.writeFileSync(path.join(avatarsDir, thinkOnlyBot.id + '-thinking.mp4'), thinkBuf);

  const ok = await rawRequest({ port: PORT, reqPath: '/bots/' + thinkOnlyBot.id + '/avatar-video?state=thinking' });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['x-avatar-state'], 'thinking');
  assert.equal(Buffer.compare(ok.buf, thinkBuf), 0);

  for (const missingSt of ['idle', 'writing', 'delegating']) {
    const r = await rawRequest({ port: PORT, reqPath: '/bots/' + thinkOnlyBot.id + '/avatar-video?state=' + missingSt });
    assert.equal(r.status, 404, 'expected 404 for ' + missingSt);
  }

  const one = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + thinkOnlyBot.id, headers: AUTH });
  assert.equal(one.status, 200);
  assert.equal(one.json.avatarVideo, null);
  assert.deepEqual(Object.keys(one.json.avatarVideos), ['thinking']);
});
