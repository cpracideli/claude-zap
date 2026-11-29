// Comprehensive tests for the Execution Traces Bus (Ticket #659096):
// - Unit checks: extractTraceFiles, toolFileOp, zero '$' in bridge.mjs
// - REST API: GET /admin/traces (filters, activeCount), GET /admin/traces/:id (TraceDetail, edges, fileStats), DELETE /admin/traces (preserves running)
// - SSE: GET /admin/traces/events (hello, trace_start, span_start, span_update, span_end + tracePatch, trace_end, traces_clear)
// - Propagation: normal run + tool_use/tool_result, delegation (startAsk), parallel task (startTaskSession async close rule),
//   council (runCouncil), failover, dangling tool span auto-close in finally
// - Providers: Claude, Copilot (toolRequests + tool.execution_complete + dangling close on shutdown), OpenCode, OpenAI-compat (BYOM)
// - Security & limits: redactSecretsText + clip (200/600), MAX_SPANS_PER_TRACE (droppedSpans), MAX_TRACES eviction (preserves running)
// - Boot recovery: persisted running trace/span recovered as stopped ("ponte reiniciada")
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
assert.equal(fs.readFileSync(bridgePath, 'utf8').includes('$'), false, 'bridge.mjs must not contain $');

let okCount = 0;
let failCount = 0;
const check = (name, cond, detail) => {
  if (!cond) {
    failCount++;
    console.error('FAIL:', name, detail !== undefined ? JSON.stringify(detail).slice(0, 1500) : '');
    throw new Error('Test failed: ' + name);
  }
  okCount++;
  console.log('PASS:', name);
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(80);
  }
  return null;
};

// ---------- 1. Unit tests via BRIDGE_IMPORT_ONLY=1 ----------
const unitTmp = path.join(dir, 'tmp-traces-unit');
fs.rmSync(unitTmp, { recursive: true, force: true });
fs.mkdirSync(path.join(unitTmp, 'workspace'), { recursive: true });
process.env.BRIDGE_IMPORT_ONLY = '1';
process.env.HOME = unitTmp;
process.env.CLAUDE_WORKDIR = path.join(unitTmp, 'workspace');
process.env.DATA_DIR = path.join(unitTmp, '.bridge');
const mod = await import(bridgePath);

const extracted = mod.extractTraceFiles({
  file_path: '/home/node/workspace/a.js',
  Path: 'sub/b.js',
  url: 'https://example.com/foo.js',
  path: 'http://ignored.local/bar.js',
  paths: ['/home/node/workspace/a.js', '/tmp/c.txt'],
});
check('unit: extractTraceFiles extracts normalized unique paths and ignores http(s)',
  extracted.includes('/home/node/workspace/a.js')
  && extracted.includes(path.join(unitTmp, 'workspace', 'sub', 'b.js'))
  && extracted.includes('/tmp/c.txt')
  && !extracted.some((x) => x.startsWith('http')),
  extracted);
check('unit: toolFileOp classifies write vs read tools',
  mod.toolFileOp('Edit') === 'write'
  && mod.toolFileOp('write_file') === 'write'
  && mod.toolFileOp('multi_edit') === 'write'
  && mod.toolFileOp('Read') === 'read'
  && mod.toolFileOp('Grep') === 'read');

// ---------- 2. Integration setup ----------
const tmp = path.join(dir, 'tmp-traces');
fs.rmSync(tmp, { recursive: true, force: true });
const workdir = path.join(tmp, 'workspace');
const dataDir = path.join(tmp, '.bridge');
fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(workdir, 'sample.txt'), 'hello from sample file\n');

// Seed traces.json with a stuck running trace + span to test boot recovery
fs.writeFileSync(path.join(dataDir, 'traces.json'), JSON.stringify([
  {
    id: 'tr_bootstuck',
    chatId: 'web:boot001',
    chatTitle: 'Boot Stuck Chat',
    source: 'web',
    bot: 'default',
    botName: '🤖 Agent',
    provider: 'claude',
    model: 'sonnet',
    prompt: 'unfinished run before restart',
    status: 'running',
    error: '',
    startedAt: Date.now() - 5000,
    endedAt: null,
    ms: 0,
    cost: 0,
    usage: { in: 0, out: 0, cacheRead: 0, turns: 0, estimated: false },
    spanCount: 1,
    toolCount: 0,
    delegationCount: 0,
    droppedSpans: 0,
    bots: ['default'],
    files: [],
    spans: [
      {
        id: 'sp_1',
        traceId: 'tr_bootstuck',
        parentSpanId: null,
        kind: 'run',
        name: 'default',
        label: '🤖 Agent (Claude Code)',
        chatId: 'web:boot001',
        bot: 'default',
        botName: '🤖 Agent',
        provider: 'claude',
        model: 'sonnet',
        status: 'running',
        error: '',
        startedAt: Date.now() - 5000,
        endedAt: null,
        ms: 0,
        cost: 0,
        usage: null,
        input: 'unfinished',
        output: '',
        files: [],
        meta: {},
      },
    ],
  },
]));

const PORT = 4191;
const WAHA_PORT = 4192;
const BYOM_PORT = 4193;
const TOKEN = 'tok-traces-test';

const waha = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
}).listen(WAHA_PORT);

// Fake OpenAI-compat server (BYOM) that makes 2 tool calls (read_file + write_file) then responds
let byomStep = 0;
const byom = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const body = JSON.parse(b || '{}');
    const hasToolRole = Array.isArray(body.messages) && body.messages.some((m) => m.role === 'tool');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (!hasToolRole) {
      byomStep++;
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'byom-tc-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ file_path: 'sample.txt' }) } },
              { id: 'byom-tc-2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file_path: 'out-byom.txt', content: 'written by byom' }) } },
            ],
          },
        }],
        usage: { prompt_tokens: 50, completion_tokens: 20 },
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'BYOM_TOOLS_DONE' } }],
        usage: { prompt_tokens: 80, completion_tokens: 15 },
      }));
    }
  });
}).listen(BYOM_PORT);

// Fake Claude CLI script: handles normal tools, secret redaction, delegation, parallel task, dangling tool, spam >200 tools, fail for failover, slow hold
const fakeClaude = path.join(tmp, 'claude.mjs');
fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import readline from 'node:readline';

const port = process.env.PORT || '${PORT}';
const chatId = process.env.WA_CHAT_ID || '';
const botId = process.env.WA_BOT_ID || 'default';

async function readPrompt() {
  const args = process.argv.slice(2);
  const pIdx = args.indexOf('-p');
  if (!args.includes('--input-format') && pIdx !== -1 && args[pIdx + 1]) return args[pIdx + 1];
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      try {
        const j = JSON.parse(line);
        if (j && j.message && j.message.content) {
          const c = j.message.content;
          const txt = Array.isArray(c) ? c.map((x) => (x && x.text) || (typeof x === 'string' ? x : '')).join('\\n') : String(c);
          resolve(txt);
          rl.close();
          return;
        }
      } catch {}
    });
    rl.on('close', () => resolve(''));
  });
}

const emit = (obj) => console.log(JSON.stringify(obj));
const finish = (code = 0) => {
  try { process.stdin.pause(); } catch {}
  process.stdout.write('', () => process.exit(code));
};

const prompt = await readPrompt();
if (prompt.includes('FAIL_PRIMARY')) {
  process.stderr.write('simulated primary provider failure 529');
  finish(1);
  await new Promise(() => {});
}

emit({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-test', session_id: 'cl-sess-' + Date.now() });

if (prompt.includes('SLOW_HOLD')) {
  await new Promise((r) => setTimeout(r, 900));
  emit({ type: 'result', subtype: 'success', result: 'SLOW_DONE', session_id: 'cl-slow', duration_ms: 900, num_turns: 1, total_cost_usd: 0.005, usage: { input_tokens: 10, output_tokens: 5 } });
  finish(0);
  await new Promise(() => {});
}

if (prompt.includes('DANGLING_TOOL')) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-dangle-1', name: 'Read', input: { file_path: '${workdir}/sample.txt' } }] } });
  // Intentionally omit tool_result and exit with error
  process.stderr.write('crash before tool_result');
  finish(1);
  await new Promise(() => {});
}

if (prompt.includes('SPAM_TOOLS')) {
  for (let i = 1; i <= 205; i++) {
    const id = 'tu-spam-' + i;
    emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '${workdir}/f' + i + '.txt' } }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok ' + i, is_error: false }] } });
  }
  emit({ type: 'result', subtype: 'success', result: 'SPAM_OK', session_id: 'cl-spam', duration_ms: 50, num_turns: 1, total_cost_usd: 0.001, usage: { input_tokens: 100, output_tokens: 20 } });
  finish(0);
  await new Promise(() => {});
}

if (prompt.includes('DO_DELEGATE') && botId === 'default') {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-ask', name: 'Bash', input: { command: 'curl ask' } }] } });
  const r = await fetch('http://127.0.0.1:' + port + '/bots/helper/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: chatId, question: 'SUB_TASK_FOR_HELPER', wait: 20 }),
  });
  const j = await r.json();
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-ask', content: JSON.stringify(j), is_error: false }] } });
  emit({ type: 'result', subtype: 'success', result: 'DELEG_PARENT_OK:' + (j.answer || ''), session_id: 'cl-del-1', duration_ms: 120, num_turns: 2, total_cost_usd: 0.01, usage: { input_tokens: 200, output_tokens: 50 } });
  process.exit(0);
}

if (prompt.includes('SUB_TASK_FOR_HELPER')) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-sub-read', name: 'Read', input: { Path: '${workdir}/sample.txt' } }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-sub-read', content: 'sub read ok', is_error: false }] } });
  emit({ type: 'result', subtype: 'success', result: 'HELPER_ANSWER', session_id: 'cl-del-2', duration_ms: 40, num_turns: 1, total_cost_usd: 0.004, usage: { input_tokens: 80, output_tokens: 20 } });
  process.exit(0);
}

if (prompt.includes('SPAWN_BG_TASK') && !chatId.startsWith('task:')) {
  await fetch('http://127.0.0.1:' + port + '/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentChatId: chatId, title: 'Async Bg Job', prompt: 'BG_SLOW_CHILD', bot: 'helper' }),
  });
  emit({ type: 'result', subtype: 'success', result: 'PARENT_FINISHED_EARLY', session_id: 'cl-bg-p', duration_ms: 30, num_turns: 1, total_cost_usd: 0.002, usage: { input_tokens: 40, output_tokens: 10 } });
  process.exit(0);
}

if (prompt.includes('BG_SLOW_CHILD')) {
  await new Promise((r) => setTimeout(r, 500));
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-bg-edit', name: 'Edit', input: { file_path: '${workdir}/bg-file.txt' } }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-bg-edit', content: 'edited ok', is_error: false }] } });
  emit({ type: 'result', subtype: 'success', result: 'BG_CHILD_DONE', session_id: 'cl-bg-c', duration_ms: 500, num_turns: 1, total_cost_usd: 0.003, usage: { input_tokens: 60, output_tokens: 15 } });
  process.exit(0);
}

// Default normal run: emits read + write + read tools, tests secret redaction & clipping
const bigPayload = 'A'.repeat(900) + ' SUPER_SECRET_TOKEN_XYZ987 ' + 'B'.repeat(200);
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '${workdir}/sample.txt', note: bigPayload } }] } });
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Read result with SUPER_SECRET_TOKEN_XYZ987 ' + 'C'.repeat(800), is_error: false }] } });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-2', name: 'Edit', input: { TargetFile: '${workdir}/sample.txt' } }] } });
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'edited ok', is_error: false }] } });
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-3', name: 'Read', input: { AbsolutePath: '${workdir}/other.txt' } }] } });
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-3', content: 'read other ok', is_error: false }] } });
emit({ type: 'result', subtype: 'success', result: 'CLAUDE_OK:' + prompt.slice(0, 30), session_id: 'cl-norm-1', duration_ms: 110, num_turns: 2, total_cost_usd: 0.0125, usage: { input_tokens: 300, output_tokens: 90, cache_read_input_tokens: 50 } });
`);
fs.chmodSync(fakeClaude, 0o755);

// Fake Copilot CLI: emits toolRequests + tool.execution_complete + a second tool left open until session.shutdown
const fakeCopilot = path.join(tmp, 'copilot.mjs');
fs.writeFileSync(fakeCopilot, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a.includes('--version')) { console.log('GitHub Copilot CLI 1.0.114.'); process.exit(0); }
const model = 'gpt-5.3-codex';
console.log(JSON.stringify({ type: 'session.start', data: { sessionId: 'cp-tr-1' } }));
console.log(JSON.stringify({ type: 'assistant.message', data: { model, toolRequests: [
  { toolCallId: 'cp-call-1', name: 'read_file', arguments: { path: '${workdir}/cp-read.txt' } },
  { toolCallId: 'cp-call-2', name: 'write_file', arguments: { filePath: '${workdir}/cp-write.txt' } },
] } }));
console.log(JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'cp-call-1', result: { content: 'cp read content' }, success: true } }));
// Intentionally omit tool.execution_complete for cp-call-2 so session.shutdown auto-closes it
console.log(JSON.stringify({ type: 'assistant.message', data: { model, content: 'COPILOT_TRACED_OK' } }));
console.log(JSON.stringify({ type: 'session.shutdown', data: { totalApiDurationMs: 90, accountingSnapshot: { currentModel: model, tokenDetails: { input: { tokenCount: 100 }, output: { tokenCount: 30 }, cache_read: { tokenCount: 10 }, cache_write: { tokenCount: 0 } } } } }));
console.log(JSON.stringify({ type: 'result', sessionId: 'cp-tr-1', exitCode: 0, usage: { sessionDurationMs: 95 } }));
`);
fs.chmodSync(fakeCopilot, 0o755);

// Fake OpenCode CLI: emits tool_use (running -> completed) + text + step_finish
const fakeOpenCodeJs = path.join(tmp, 'opencode.mjs');
fs.writeFileSync(fakeOpenCodeJs, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('1.19.6'); process.exit(0); }
if (a[0] === 'models') { console.log('opencode/nemotron-3.5-lightning-free'); process.exit(0); }
console.log(JSON.stringify({ type: 'tool_use', sessionID: 'oc-tr-1', part: { type: 'tool', callID: 'oc-call-1', tool: 'read_file', state: { status: 'running', input: { file_path: '${workdir}/oc-file.txt' } } } }));
console.log(JSON.stringify({ type: 'tool_use', sessionID: 'oc-tr-1', part: { type: 'tool', callID: 'oc-call-1', tool: 'read_file', state: { status: 'completed', input: { file_path: '${workdir}/oc-file.txt' }, output: 'oc file content' } } }));
console.log(JSON.stringify({ type: 'text', sessionID: 'oc-tr-1', part: { type: 'text', text: 'OPENCODE_TRACED_OK' } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'oc-tr-1', part: { type: 'step-finish', cost: 0.002, tokens: { input: 40, output: 12, reasoning: 0, cache: { read: 5, write: 0 } } } }));
`);
const fakeOpenCodeBin = path.join(tmp, 'opencode');
fs.writeFileSync(fakeOpenCodeBin, '#!/bin/sh\nexec ' + process.execPath + ' ' + fakeOpenCodeJs + ' "$@"\n', { mode: 0o755 });

const bridge = spawn(process.execPath, [bridgePath], {
  env: {
    ...process.env,
    BRIDGE_IMPORT_ONLY: '0',
    PORT: String(PORT),
    HOME: tmp,
    DATA_DIR: dataDir,
    CLAUDE_WORKDIR: workdir,
    WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT,
    WAHA_API_KEY: 'k',
    WAHA_SESSION: 'S',
    ALLOWED_NUMBERS: '5511999990000',
    CLAUDE_BIN: fakeClaude,
    AGY_BIN: path.join(tmp, 'no-agy'),
    COPILOT_BIN: fakeCopilot,
    COPILOT_GITHUB_TOKEN: 'gho_test',
    OPENCODE_BIN: fakeOpenCodeBin,
    BRIDGE_ADMIN_TOKEN: TOKEN,
    STARTUP_NOTICE: 'false',
    BRIDGE_AUTO_TITLE: 'off',
    AI_MEMORY_AUTO: 'false',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bridgeLogs = '';
bridge.stdout.on('data', (d) => { bridgeLogs += d; });
bridge.stderr.on('data', (d) => { bridgeLogs += d; });

const api = async (method, p, body) => {
  const r = await fetch('http://127.0.0.1:' + PORT + p, {
    method,
    headers: {
      ...(p.startsWith('/admin') ? { Authorization: 'Bearer ' + TOKEN } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  let parsed = txt; try { parsed = JSON.parse(txt); } catch {}
  return { status: r.status, body: parsed };
};

// Connect SSE client to /admin/traces/events
function connectSse() {
  const events = [];
  const req = http.request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/admin/traces/events',
    method: 'GET',
    headers: { Authorization: 'Bearer ' + TOKEN },
  });
  req.on('response', (res) => {
    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data: ')) {
            try { events.push(JSON.parse(line.slice(6))); } catch {}
          }
        }
      }
    });
  });
  req.on('error', () => {});
  req.end();
  return { events, close: () => { try { req.destroy(); } catch {} } };
}

let sse = null;
let bridge2 = null;
try {
  const healthy = await until(async () => { try { return (await api('GET', '/health')).body.ok; } catch { return false; } });
  check('bridge healthy', healthy, bridgeLogs.slice(-500));

  // Verify boot recovery of stuck running trace & span
  const bootDetail = await api('GET', '/admin/traces/tr_bootstuck');
  check('boot recovery closes stuck running trace as stopped',
    bootDetail.status === 200
    && bootDetail.body.status === 'stopped'
    && bootDetail.body.error === 'ponte reiniciada'
    && bootDetail.body.spans[0].status === 'stopped'
    && bootDetail.body.spans[0].error === 'ponte reiniciada',
    bootDetail.body);

  // 404 check
  const missing = await api('GET', '/admin/traces/tr_does_not_exist');
  check('GET /admin/traces/:id returns 404 for unknown id', missing.status === 404, missing);

  // Save a secret in the vault to verify redaction in traces
  const secRes = await api('POST', '/admin/secrets', { name: 'test_trace_tok', value: 'SUPER_SECRET_TOKEN_XYZ987' });
  check('vault secret saved for redaction test', secRes.status === 200, secRes);

  // Create a helper bot for delegation & parallel task tests
  const botRes = await api('POST', '/admin/bots', { id: 'helper', name: 'Helper', emoji: '🛠️', instructions: 'help' });
  check('helper bot created', botRes.status === 200, botRes);

  // Connect SSE and verify hello event
  sse = connectSse();
  const helloEv = await until(() => sse.events.find((e) => e.type === 'hello'));
  check('SSE /admin/traces/events emits hello with traces array',
    Boolean(helloEv && Array.isArray(helloEv.traces) && helloEv.traces.some((t) => t.id === 'tr_bootstuck')),
    helloEv);

  // ---------- 3. Normal web run with tools, files, fileStats, edges, redaction, clipping ----------
  const c1 = (await api('POST', '/admin/web', { title: 'Trace Normal', provider: 'claude' })).body;
  const longPrompt = 'Normal prompt with SUPER_SECRET_TOKEN_XYZ987 ' + 'P'.repeat(250);
  await api('POST', '/admin/web/' + c1.id.slice(4) + '/messages', { text: longPrompt });

  const normTraceSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(c1.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  check('normal run creates completed trace', Boolean(normTraceSummary), normTraceSummary);
  check('TraceSummary prompt clipped <= 201 and secret redacted',
    normTraceSummary.prompt.length <= 201
    && !normTraceSummary.prompt.includes('SUPER_SECRET_TOKEN_XYZ987')
    && normTraceSummary.prompt.includes('[SEGREDO:test_trace_tok]'),
    normTraceSummary.prompt);
  check('TraceSummary has counts, cost, usage, model, files',
    normTraceSummary.source === 'web'
    && normTraceSummary.model === 'claude-sonnet-4-test'
    && normTraceSummary.spanCount === 4
    && normTraceSummary.toolCount === 3
    && normTraceSummary.cost === 0.0125
    && normTraceSummary.usage.in === 300
    && normTraceSummary.usage.out === 90
    && normTraceSummary.usage.cacheRead === 50
    && normTraceSummary.files.includes(path.join(workdir, 'sample.txt'))
    && normTraceSummary.files.includes(path.join(workdir, 'other.txt')),
    normTraceSummary);

  const normDetail = (await api('GET', '/admin/traces/' + normTraceSummary.id)).body;
  check('TraceDetail has edges derived from parentSpanId',
    Array.isArray(normDetail.edges)
    && normDetail.edges.length === 3
    && normDetail.edges.every((e) => e.from === normDetail.spans[0].id && e.kind === 'tool'),
    normDetail.edges);
  check('TraceDetail fileStats counts reads & writes sorted by total desc',
    normDetail.fileStats.length === 2
    && normDetail.fileStats[0].path === path.join(workdir, 'sample.txt')
    && normDetail.fileStats[0].reads === 1
    && normDetail.fileStats[0].writes === 1
    && normDetail.fileStats[0].total === 2
    && normDetail.fileStats[1].path === path.join(workdir, 'other.txt')
    && normDetail.fileStats[1].reads === 1
    && normDetail.fileStats[1].writes === 0,
    normDetail.fileStats);
  const readSpan1 = normDetail.spans.find((s) => s.kind === 'tool' && s.name === 'Read' && s.files.includes(path.join(workdir, 'sample.txt')));
  check('span input/output clipped <= 601 and secret redacted',
    Boolean(readSpan1)
    && readSpan1.input.length <= 601
    && readSpan1.output.length <= 601
    && !readSpan1.input.includes('SUPER_SECRET_TOKEN_XYZ987')
    && !readSpan1.output.includes('SUPER_SECRET_TOKEN_XYZ987')
    && readSpan1.output.includes('[SEGREDO:test_trace_tok]'),
    readSpan1);

  // Check SSE events captured during the normal run
  const tid = normTraceSummary.id;
  check('SSE emitted trace_start, span_start, span_update, span_end (+tracePatch), trace_end',
    sse.events.some((e) => e.type === 'trace_start' && e.trace.id === tid)
    && sse.events.some((e) => e.type === 'span_start' && e.traceId === tid && e.span.kind === 'tool')
    && sse.events.some((e) => e.type === 'span_update' && e.traceId === tid && e.patch && e.patch.model === 'claude-sonnet-4-test')
    && sse.events.some((e) => e.type === 'span_end' && e.traceId === tid && e.tracePatch && typeof e.tracePatch.toolCount === 'number')
    && sse.events.some((e) => e.type === 'trace_end' && e.trace.id === tid && e.trace.status === 'done'),
    sse.events.filter((e) => e.traceId === tid || (e.trace && e.trace.id === tid)).map((e) => e.type));

  // ---------- 4. Delegation propagation (startAsk) ----------
  const cDel = (await api('POST', '/admin/web', { title: 'Trace Deleg', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cDel.id.slice(4) + '/messages', { text: 'DO_DELEGATE please' });
  const delSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cDel.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  check('delegation trace completed with both bots and delegationCount=1',
    Boolean(delSummary && delSummary.delegationCount === 1 && delSummary.bots.includes('default') && delSummary.bots.includes('helper')),
    delSummary);
  const delDetail = (await api('GET', '/admin/traces/' + delSummary.id)).body;
  const delegSpan = delDetail.spans.find((s) => s.kind === 'delegation');
  const childRunSpan = delDetail.spans.find((s) => s.kind === 'run' && s.parentSpanId === (delegSpan && delegSpan.id));
  const childToolSpan = delDetail.spans.find((s) => s.kind === 'tool' && s.parentSpanId === (childRunSpan && childRunSpan.id));
  check('delegation tree chains root -> delegation -> child run -> child tool',
    Boolean(delegSpan && childRunSpan && childToolSpan && delegSpan.status === 'done' && childRunSpan.bot === 'helper'),
    delDetail.spans.map((s) => ({ id: s.id, p: s.parentSpanId, k: s.kind, bot: s.bot, st: s.status })));
  check('delegation cost is not double-counted (0.01 + 0.004 = 0.014)',
    Math.abs(delDetail.cost - 0.014) < 0.0001,
    { cost: delDetail.cost });

  // ---------- 5. Parallel task propagation & async close rule ----------
  const cTask = (await api('POST', '/admin/web', { title: 'Trace Task', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cTask.id.slice(4) + '/messages', { text: 'SPAWN_BG_TASK now' });
  const taskTraceClosedEarly = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cTask.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  check('parent trace closes without waiting for background task', Boolean(taskTraceClosedEarly), taskTraceClosedEarly);
  // Wait for async background task to finish and update the closed trace without reopening status
  const taskUpdated = await until(async () => {
    const d = (await api('GET', '/admin/traces/' + taskTraceClosedEarly.id)).body;
    const ts = d.spans && d.spans.find((s) => s.kind === 'task');
    return ts && ts.status === 'done' ? d : null;
  });
  check('background task finishes later, updates task span + files + cost without reopening trace',
    Boolean(taskUpdated
      && taskUpdated.status === 'done'
      && taskUpdated.files.includes(path.join(workdir, 'bg-file.txt'))
      && taskUpdated.spans.some((s) => s.kind === 'task' && s.status === 'done')
      && Math.abs(taskUpdated.cost - 0.005) < 0.0001),
    taskUpdated);

  // ---------- 6. Council propagation (runCouncil) ----------
  const councilRes = await api('POST', '/admin/council', { prompt: 'Compare architectures', providers: ['claude', 'copilot'], bot: 'default' });
  check('POST /admin/council succeeds', councilRes.status === 200 && councilRes.body.opinions.length === 2, councilRes);
  const councilTrace = await until(async () => {
    const r = await api('GET', '/admin/traces?q=' + encodeURIComponent('Compare architectures'));
    return r.body && r.body.traces && r.body.traces.find((t) => t.source === 'council' && t.status === 'done');
  });
  const councilDetail = councilTrace ? (await api('GET', '/admin/traces/' + councilTrace.id)).body : null;
  check('council trace contains council root + 2 council_opinion + 1 council_synth + child runs',
    Boolean(councilDetail
      && councilDetail.spans.filter((s) => s.kind === 'council').length === 1
      && councilDetail.spans.filter((s) => s.kind === 'council_opinion').length === 2
      && councilDetail.spans.filter((s) => s.kind === 'council_synth').length === 1
      && councilDetail.spans.filter((s) => s.kind === 'run').length === 3),
    councilDetail && councilDetail.spans.map((s) => ({ id: s.id, p: s.parentSpanId, k: s.kind, prov: s.provider })));

  // ---------- 7. Failover propagation + Copilot tool normalization ----------
  await api('PUT', '/admin/settings', { routing: { enabled: true, fallbackOrder: ['copilot', 'opencode'] } });
  const cFo = (await api('POST', '/admin/web', { title: 'Trace Failover', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cFo.id.slice(4) + '/messages', { text: 'FAIL_PRIMARY trigger failover' });
  const foSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cFo.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  const foDetail = foSummary ? (await api('GET', '/admin/traces/' + foSummary.id)).body : null;
  const initRunSpan = foDetail && foDetail.spans.find((s) => s.kind === 'run');
  const foSpan = foDetail && foDetail.spans.find((s) => s.kind === 'failover');
  const cpTools = foDetail ? foDetail.spans.filter((s) => s.kind === 'tool' && s.parentSpanId === (foSpan && foSpan.id)) : [];
  check('failover closes initial run as error and opens failover span under original parentSpanId=null',
    Boolean(initRunSpan && initRunSpan.status === 'error' && foSpan && foSpan.parentSpanId === null && foSpan.status === 'done' && foSpan.provider === 'copilot'),
    foDetail && foDetail.spans.map((s) => ({ id: s.id, p: s.parentSpanId, k: s.kind, st: s.status, prov: s.provider })));
  check('runCopilot emits tool_use/tool_result and closes dangling cp-call-2 on shutdown',
    cpTools.length === 2
    && cpTools.every((s) => s.status === 'done')
    && foDetail.files.includes(path.join(workdir, 'cp-read.txt'))
    && foDetail.files.includes(path.join(workdir, 'cp-write.txt')),
    cpTools);
  await api('PUT', '/admin/settings', { routing: { enabled: false } });

  // ---------- 8. OpenCode tool normalization ----------
  const cOc = (await api('POST', '/admin/web', { title: 'Trace OpenCode', provider: 'opencode' })).body;
  await api('POST', '/admin/web/' + cOc.id.slice(4) + '/messages', { text: 'hello opencode' });
  const ocSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cOc.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status !== 'running');
  });
  const ocDetail = ocSummary ? (await api('GET', '/admin/traces/' + ocSummary.id)).body : null;
  check('runOpenCode emits tool_use/tool_result spans with file extraction',
    Boolean(ocDetail && ocDetail.status === 'done' && ocDetail.toolCount === 1 && ocDetail.files.includes(path.join(workdir, 'oc-file.txt')) && ocDetail.spans.some((s) => s.kind === 'tool' && s.status === 'done' && s.output.includes('oc file content'))),
    ocDetail || bridgeLogs.slice(-600));

  // ---------- 9. OpenAI-compat (BYOM) tool normalization ----------
  await api('PUT', '/admin/settings', { openaiCompat: { enabled: true, baseUrl: 'http://127.0.0.1:' + BYOM_PORT + '/v1', defaultModel: 'byom-test-1' } });
  const cByom = (await api('POST', '/admin/web', { title: 'Trace BYOM', provider: 'openai_compat' })).body;
  await api('POST', '/admin/web/' + cByom.id.slice(4) + '/messages', { text: 'run byom tools' });
  const byomSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cByom.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  const byomDetail = byomSummary ? (await api('GET', '/admin/traces/' + byomSummary.id)).body : null;
  check('runOpenAiCompat emits tool_use/tool_result spans with read/write fileStats',
    Boolean(byomDetail
      && byomDetail.toolCount === 2
      && byomDetail.files.includes(path.join(workdir, 'sample.txt'))
      && byomDetail.files.includes(path.join(workdir, 'out-byom.txt'))
      && byomDetail.fileStats.some((f) => f.path === path.join(workdir, 'out-byom.txt') && f.writes === 1)),
    byomDetail);

  // ---------- 10. Dangling tool auto-closed in finally ----------
  const cDang = (await api('POST', '/admin/web', { title: 'Trace Dangling', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cDang.id.slice(4) + '/messages', { text: 'DANGLING_TOOL crash' });
  const dangSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cDang.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'error');
  });
  const dangDetail = dangSummary ? (await api('GET', '/admin/traces/' + dangSummary.id)).body : null;
  check('dangling tool span is auto-closed as error in finally (never stuck running)',
    Boolean(dangDetail && dangDetail.spans.length === 2 && dangDetail.spans.every((s) => s.status === 'error' && s.endedAt !== null)),
    dangDetail && dangDetail.spans);

  // ---------- 11. MAX_SPANS_PER_TRACE (200) & droppedSpans ----------
  const cSpam = (await api('POST', '/admin/web', { title: 'Trace Spam', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cSpam.id.slice(4) + '/messages', { text: 'SPAM_TOOLS test limit' });
  const spamSummary = await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cSpam.id));
    return r.body && r.body.traces && r.body.traces.find((t) => t.status === 'done');
  });
  check('MAX_SPANS_PER_TRACE caps spans at 200 and tracks droppedSpans',
    Boolean(spamSummary && spamSummary.spanCount === 200 && spamSummary.droppedSpans === 6),
    spamSummary);

  // ---------- 12. Query filters & DELETE /admin/traces preserving running ----------
  const filtErr = await api('GET', '/admin/traces?status=error&bot=default&limit=5');
  check('GET /admin/traces filters by status & bot',
    filtErr.status === 200 && filtErr.body.traces.length >= 1 && filtErr.body.traces.every((t) => t.status === 'error'),
    filtErr.body);

  // Start a slow run so one trace is actively running during DELETE /admin/traces
  const cSlow = (await api('POST', '/admin/web', { title: 'Trace Slow', provider: 'claude' })).body;
  await api('POST', '/admin/web/' + cSlow.id.slice(4) + '/messages', { text: 'SLOW_HOLD please' });
  const runningCheck = await until(async () => {
    const r = await api('GET', '/admin/traces?status=running');
    return r.body && r.body.activeCount >= 1 && r.body.traces.find((t) => t.chatId === cSlow.id) ? r.body : null;
  });
  check('activeCount reports running trace while executing', Boolean(runningCheck), runningCheck);

  const delRes = await api('DELETE', '/admin/traces');
  check('DELETE /admin/traces clears finished traces and preserves running',
    delRes.status === 200 && delRes.body.ok === true && delRes.body.cleared >= 5,
    delRes.body);
  const clearEv = await until(() => sse.events.find((e) => e.type === 'traces_clear'));
  check('SSE receives traces_clear event on DELETE /admin/traces', Boolean(clearEv));
  const afterDel = (await api('GET', '/admin/traces')).body;
  check('after DELETE only the running trace remains',
    afterDel.traces.length === 1 && afterDel.traces[0].chatId === cSlow.id,
    afterDel);

  // Wait for slow trace to finish
  await until(async () => {
    const r = await api('GET', '/admin/traces?chatId=' + encodeURIComponent(cSlow.id));
    return r.body && r.body.traces && r.body.traces[0] && r.body.traces[0].status === 'done';
  });

  // ---------- 13. MAX_TRACES ring buffer eviction (preserving running) ----------
  const tmp2 = path.join(dir, 'tmp-traces-max');
  fs.rmSync(tmp2, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp2, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(tmp2, '.bridge'), { recursive: true });
  const PORT2 = 4194;
  bridge2 = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env,
      BRIDGE_IMPORT_ONLY: '0',
      PORT: String(PORT2),
      HOME: tmp2,
      DATA_DIR: path.join(tmp2, '.bridge'),
      CLAUDE_WORKDIR: path.join(tmp2, 'workspace'),
      WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT,
      WAHA_API_KEY: 'k',
      WAHA_SESSION: 'S',
      ALLOWED_NUMBERS: '5511999990000',
      CLAUDE_BIN: fakeClaude,
      AGY_BIN: path.join(tmp2, 'no-agy'),
      COPILOT_BIN: path.join(tmp2, 'no-cp'),
      OPENCODE_BIN: path.join(tmp2, 'no-oc'),
      BRIDGE_ADMIN_TOKEN: TOKEN,
      BRIDGE_MAX_TRACES: '3',
      STARTUP_NOTICE: 'false',
      BRIDGE_AUTO_TITLE: 'off',
      AI_MEMORY_AUTO: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const api2 = async (method, p, body) => {
    const r = await fetch('http://127.0.0.1:' + PORT2 + p, {
      method,
      headers: {
        ...(p.startsWith('/admin') ? { Authorization: 'Bearer ' + TOKEN } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  await until(async () => { try { return (await api2('GET', '/health')).body.ok; } catch { return false; } });
  const cm = (await api2('POST', '/admin/web', { title: 'RingBuf', provider: 'claude' })).body;
  for (let i = 1; i <= 5; i++) {
    await api2('POST', '/admin/web/' + cm.id.slice(4) + '/messages', { text: 'msg-' + i });
    await until(async () => {
      const r = await api2('GET', '/admin/traces');
      return r.body && r.body.traces.some((t) => t.prompt.includes('msg-' + i) && t.status === 'done');
    });
  }
  const ringList = (await api2('GET', '/admin/traces')).body;
  check('MAX_TRACES ring buffer evicts oldest finished traces (capped at 3)',
    ringList.traces.length === 3
    && ringList.traces.some((t) => t.prompt.includes('msg-5'))
    && !ringList.traces.some((t) => t.prompt.includes('msg-1')),
    ringList.traces.map((t) => t.prompt));

  console.log('\nALL TRACES TESTS PASSED (' + okCount + ' checks)');
} finally {
  if (sse) sse.close();
  const stopProc = (p) => new Promise((resolve) => {
    if (!p || p.exitCode !== null) return resolve();
    p.once('exit', resolve);
    try { p.kill('SIGTERM'); } catch { resolve(); }
    setTimeout(resolve, 1500);
  });
  await Promise.all([stopProc(bridge), stopProc(bridge2)]);
  waha.close();
  byom.close();
  try { fs.rmSync(unitTmp, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(path.join(dir, 'tmp-traces-max'), { recursive: true, force: true }); } catch {}
}
