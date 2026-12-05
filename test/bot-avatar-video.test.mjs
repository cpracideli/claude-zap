// Tests for Ticket #049a4f:
// Animated MP4 bot avatars: BOT_AVATAR_VIDEOS_DIR, getBotAvatarVideoInfo, avatarVideo field in
// /bots and /admin/bots, GET/HEAD streaming with ETag/304, Byte-Range/206/416, and path-traversal guards.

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

function makeFakeMp4(size = 8192) {
  const buf = Buffer.alloc(size);
  // Minimal MP4 ftyp header followed by deterministic position-dependent bytes
  const header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d]);
  header.copy(buf, 0);
  for (let i = header.length; i < size; i++) {
    buf[i] = (i * 31 + (i >> 8) * 17 + 7) & 0xff;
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

test('GET /bots, GET /admin/bots, GET /bots/:id, GET /admin/bots/:id expose avatarVideo properly', async () => {
  const expectedVer = Math.floor(defaultStat.mtimeMs);
  const expectedDefaultUrl = '/bots/default/avatar-video?v=' + expectedVer;

  const localList = await rawRequest({ port: PORT, reqPath: '/bots' });
  assert.equal(localList.status, 200);
  assert.ok(Array.isArray(localList.json));

  const localDefault = localList.json.find((b) => b.id === 'default');
  const localNoVid = localList.json.find((b) => b.id === botNoVideo.id);
  const localDir = localList.json.find((b) => b.id === botDirFile.id);
  const localWithVid = localList.json.find((b) => b.id === botWithVideo.id);

  assert.equal(localDefault.avatarVideo, expectedDefaultUrl);
  assert.equal(localNoVid.avatarVideo, null);
  assert.equal(localDir.avatarVideo, null);
  assert.match(localWithVid.avatarVideo, new RegExp('^/bots/' + botWithVideo.id + '/avatar-video\\?v=\\d+$'));

  const adminList = await rawRequest({ port: PORT, reqPath: '/admin/bots', headers: AUTH });
  assert.equal(adminList.status, 200);
  const adminDefault = adminList.json.find((b) => b.id === 'default');
  const adminNoVid = adminList.json.find((b) => b.id === botNoVideo.id);
  const adminDir = adminList.json.find((b) => b.id === botDirFile.id);

  assert.equal(adminDefault.avatarVideo, expectedDefaultUrl);
  assert.equal(adminNoVid.avatarVideo, null);
  assert.equal(adminDir.avatarVideo, null);

  const localOne = await rawRequest({ port: PORT, reqPath: '/bots/default' });
  assert.equal(localOne.status, 200);
  assert.equal(localOne.json.avatarVideo, expectedDefaultUrl);

  const adminOne = await rawRequest({ port: PORT, reqPath: '/admin/bots/' + botNoVideo.id, headers: AUTH });
  assert.equal(adminOne.status, 200);
  assert.equal(adminOne.json.avatarVideo, null);
});

test('GET /bots/:id/avatar-video and GET /admin/bots/:id/avatar-video return 200, video/mp4 and required headers', async () => {
  const expectedEtag = '"' + defaultMp4.length + '-' + Math.floor(defaultStat.mtimeMs) + '"';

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
