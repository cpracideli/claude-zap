// Unit + integration tests for Antigravity (agy) --output-format stream-json support:
// - Unit tests of createAgyStreamParser + webEventsFrom + describeTool
// - Live SSE streaming in Web Chat (init, incremental paragraph text, tool_use, tool_result ok/error)
// - Session extraction & --conversation resume
// - Usage & estimated cost extraction (from result and fallback from step_update)
// - Legacy single-JSON fallback and stream-without-result fallback
// - Structured error, rate-limit (429/quota) detection, non-JSON crash fallback, and /stop abort
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import vm from 'node:vm';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
const bridgeSrc = fs.readFileSync(bridgePath, 'utf8');

let failed = 0;
const check = (name, ok, extra) => {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' ' + String(JSON.stringify(extra)).slice(0, 1500)));
  if (!ok) failed++;
};

// 0) Critical bridge invariant: zero '$' in bridge.mjs
check('bridge.mjs has zero dollar signs', !bridgeSrc.includes('$'));

// 1) Unit tests: load describeTool, createAgyStreamParser, clip, webEventsFrom directly from bridge.mjs
function extractFn(src, signature) {
  const start = src.indexOf(signature);
  assert.ok(start >= 0, 'function not found: ' + signature);
  let i = src.indexOf('{', start);
  let depth = 0;
  let inStr = null;
  let esc = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces for ' + signature);
}

const unitCode = [
  extractFn(bridgeSrc, 'function describeTool('),
  extractFn(bridgeSrc, 'function createAgyStreamParser('),
  'const clip = (s, n) => { s = typeof s === "string" ? s : JSON.stringify(s); return s && s.length > n ? s.slice(0, n) + "…" : (s || ""); };',
  extractFn(bridgeSrc, 'function webEventsFrom('),
  '({ describeTool, createAgyStreamParser, webEventsFrom })',
].join('\n');
const unit = vm.runInNewContext(unitCode, {});

{
  // Unit 1a: describeTool maps agy native tools
  check('unit: describeTool maps agy tool names',
    unit.describeTool('run_command') === 'executando comando' &&
    unit.describeTool('read_file') === 'lendo arquivo' &&
    unit.describeTool('replace_file_content') === 'editando arquivo' &&
    unit.describeTool('grep_search') === 'buscando no código' &&
    unit.describeTool('custom_xyz') === 'usando custom_xyz',
    [unit.describeTool('run_command'), unit.describeTool('read_file')]);

  // Unit 1b: incremental text_delta flushes cleanly by paragraph without splitting words, and tool_use/tool_result correlate
  const rawEvs = [];
  const webEvs = [];
  const tools = [];
  const activities = [];
  const p = unit.createAgyStreamParser(
    { model: 'gemini-4-neon' },
    (ev) => { rawEvs.push(ev); for (const we of unit.webEventsFrom(ev, tools)) webEvs.push(we); },
    (act) => activities.push(act),
  );
  const lines = [
    'warning: conversation "old-id" not found',
    JSON.stringify({ event: 'init', conversation_id: 'conv-u1', init: { cwd: '/tmp', tools: ['run_command'], permission_mode: 'always-proceed' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 0, state: 'DONE', step_type: 'user_input' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Primeiro ' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'parágrafo.\n\nSegun' } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'do parágrafo.\n', usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: 0 } } }),
    // Tool with duplicate ACTIVE update (must not duplicate tool card)
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo 1' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo 1' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.1, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo 1' }, output: '1\n' } } }),
    // Tool with ERROR
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/nope' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-u1', step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/nope' }, error: { type: 'TOOL_ERROR', message: 'file does not exist' } } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'conv-u1', status: 'SUCCESS', response: 'Primeiro parágrafo.\n\nSegundo parágrafo.\n', duration_seconds: 2.1, num_turns: 1, usage: { input_tokens: 500, output_tokens: 50, thinking_tokens: 10, cache_read_tokens: 200 } } }),
  ];
  for (const l of lines) p.handleLine(l);
  const fin = p.finalize(lines.join('\n'));
  const textEvs = webEvs.filter((e) => e.type === 'text').map((e) => e.text);
  const toolEvs = webEvs.filter((e) => e.type === 'tool');
  const trEvs = webEvs.filter((e) => e.type === 'tool_result');
  check('unit: init event emitted with model', webEvs.some((e) => e.type === 'init' && e.model === 'gemini-4-neon'), webEvs);
  check('unit: paragraph text_delta joins cleanly via \\n\\n without splitting words',
    textEvs.length === 2 && textEvs[0] === 'Primeiro parágrafo.' && textEvs[1] === 'Segundo parágrafo.' && textEvs.join('\n\n') === 'Primeiro parágrafo.\n\nSegundo parágrafo.',
    textEvs);
  check('unit: tools deduplicated and correlated with tool_result (ok + error)',
    toolEvs.length === 2 && trEvs.length === 2 &&
    trEvs[0].id === toolEvs[0].id && trEvs[0].isError === false && trEvs[0].text.includes('1') &&
    trEvs[1].id === toolEvs[1].id && trEvs[1].isError === true && trEvs[1].text.includes('file does not exist'),
    { toolEvs, trEvs });
  check('unit: onActivity emitted for agy tools', activities.length === 2 && activities[0] === 'executando comando' && activities[1] === 'lendo arquivo', activities);
  check('unit: finalize extracts sessionId and usage from result',
    fin.sessionId === 'conv-u1' && fin.usage.input_tokens === 500 && fin.usage.cache_read_tokens === 200, fin);

  // Unit 1c: stream without final result falls back to accumulatedText + summed step usages
  const p2 = unit.createAgyStreamParser({ model: 'gemini-3.8-flash' }, null, null);
  p2.handleLine(JSON.stringify({ event: 'init', conversation_id: 'conv-no-res' }));
  p2.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Parte A ' } }));
  p2.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Parte B', usage: { input_tokens: 120, output_tokens: 30, thinking_tokens: 4, cache_read_tokens: 10 } } }));
  p2.handleLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '!', usage: { input_tokens: 80, output_tokens: 10, thinking_tokens: 1, cache_read_tokens: 90 } } }));
  const fin2 = p2.finalize('');
  check('unit: no-result fallback keeps accumulatedText, sessionId and summed step usage',
    !fin2.resultEv && fin2.sessionId === 'conv-no-res' && fin2.accumulatedText === 'Parte A Parte B!' &&
    fin2.usage.input_tokens === 200 && fin2.usage.output_tokens === 40 && fin2.usage.thinking_tokens === 5 && fin2.usage.cache_read_tokens === 100,
    fin2);

  // Unit 1d: legacy pretty-printed single JSON fallback
  const p3 = unit.createAgyStreamParser({}, null, null);
  const prettyLegacy = JSON.stringify({ conversation_id: 'conv-pretty', status: 'SUCCESS', response: 'PRETTY_OK', duration_seconds: 0.7, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } }, null, 2);
  for (const l of prettyLegacy.split('\n')) p3.handleLine(l.trim());
  const fin3 = p3.finalize(prettyLegacy);
  check('unit: pretty-printed single-JSON fallback works',
    Boolean(fin3.resultEv) && fin3.resultEv.response === 'PRETTY_OK' && fin3.sessionId === 'conv-pretty', fin3);

  // Unit 1e: real NDJSON captured from `agy -p ... --output-format stream-json` on 28/11/2026 (read_file + run_command).
  // Note the result usage is the aggregate of all agent_response steps and must win over the step sum.
  const REAL_TOOL_RUN = [
    "{\"event\": \"init\", \"conversation_id\": \"1598c9a3-4c56-44a1-a4cc-a797d9532956\", \"init\": {\"cwd\": \"/tmp/agyprobe\", \"tools\": [\"ask_custom_permission\", \"ask_permission\", \"ask_question\"], \"permission_mode\": \"always-proceed\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":0,\"state\":\"DONE\",\"step_type\":\"user_input\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":1,\"state\":\"DONE\",\"step_type\":\"agent_response\",\"duration_seconds\":4.072400657,\"usage\":{\"input_tokens\":11507,\"output_tokens\":204,\"thinking_tokens\":177,\"cache_read_tokens\":0,\"total_tokens\":11711}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":2,\"state\":\"ACTIVE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"/tmp/agyprobe/nota.txt\"}}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":2,\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"read_file\",\"duration_seconds\":0.159755421,\"tool_info\":{\"name\":\"read_file\",\"parameters\":{\"Path\":\"/tmp/agyprobe/nota.txt\"},\"output\":\"1 lines, 20 bytes\"}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":3,\"state\":\"DONE\",\"step_type\":\"agent_response\",\"duration_seconds\":2.5594905690000003,\"usage\":{\"input_tokens\":2360,\"output_tokens\":59,\"thinking_tokens\":15,\"cache_read_tokens\":9450,\"total_tokens\":2419}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":4,\"state\":\"ACTIVE\",\"step_type\":\"tool\",\"tool_name\":\"run_command\",\"tool_info\":{\"name\":\"run_command\",\"parameters\":{\"CommandLine\":\"echo oi-do-shell\"}}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":4,\"state\":\"DONE\",\"step_type\":\"tool\",\"tool_name\":\"run_command\",\"duration_seconds\":0.154496551,\"tool_info\":{\"name\":\"run_command\",\"parameters\":{\"CommandLine\":\"echo oi-do-shell\"},\"output\":\"Created At: 2026-11-28T21:12:00-03:00\\nCompleted At: 2026-11-28T21:12:00-03:00\\nCommand exited with code 0.\\n\\nCommand output:\\noi-do-shell\\r\\n\"}}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"- Conteúdo \"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"de [nota.txt\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"](file:///tmp/agyprobe/n\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"ota.\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"txt): `conteudo-secreto-\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"42`\\n- Saída\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\" de `echo oi-do-shell`:\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\" `oi-do-shel\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"ACTIVE\",\"step_type\":\"agent_response\",\"text_delta\":\"l`\"}}",
    "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"step_index\":5,\"state\":\"DONE\",\"step_type\":\"agent_response\",\"text_delta\":\"\\n\",\"duration_seconds\":3.214124783,\"usage\":{\"input_tokens\":2206,\"output_tokens\":80,\"thinking_tokens\":30,\"cache_read_tokens\":9761,\"total_tokens\":2286}}}",
    "{\"event\":\"result\",\"result\":{\"conversation_id\":\"1598c9a3-4c56-44a1-a4cc-a797d9532956\",\"status\":\"SUCCESS\",\"response\":\"- Conteúdo de [nota.txt](file:///tmp/agyprobe/nota.txt): `conteudo-secreto-42`\\n- Saída de `echo oi-do-shell`: `oi-do-shell`\\n\",\"duration_seconds\":11.086326046,\"num_turns\":1,\"usage\":{\"input_tokens\":16073,\"output_tokens\":343,\"thinking_tokens\":222,\"cache_read_tokens\":19211,\"total_tokens\":16416}}}"
  ];
  const realEvs = []; const realAct = [];
  const p4 = unit.createAgyStreamParser({ model: 'gemini-4-neon' }, (ev) => realEvs.push(ev), (a) => realAct.push(a));
  for (const l of REAL_TOOL_RUN) p4.handleLine(l);
  const fin4 = p4.finalize(REAL_TOOL_RUN.join('\n'));
  const realWeb = []; const realTools = [];
  for (const ev of realEvs) realWeb.push(...unit.webEventsFrom(ev, realTools));
  const rTools = realWeb.filter((e) => e.type === 'tool');
  const rRes = realWeb.filter((e) => e.type === 'tool_result');
  check('unit: real agy NDJSON maps to tool + tool_result events in order',
    rTools.length === 2 && rRes.length === 2 && rTools[0].name === 'read_file' && rTools[1].name === 'run_command' &&
    rRes[0].id === rTools[0].id && rRes[1].id === rTools[1].id && rRes[1].text.includes('oi-do-shell') && !rRes.some((x) => x.isError) &&
    realAct.join('|') === 'lendo arquivo|executando comando', { realWeb, realAct });
  check('unit: real agy NDJSON final text/session/usage come from the result event',
    fin4.resultEv && fin4.resultEv.status === 'SUCCESS' && fin4.sessionId === '1598c9a3-4c56-44a1-a4cc-a797d9532956' &&
    fin4.resultEv.response.includes('conteudo-secreto-42') && fin4.usage.input_tokens === 16073 && fin4.usage.cache_read_tokens === 19211,
    fin4);
}

// 2) Integration tests against the real bridge HTTP + SSE + WhatsApp webhook with a mock agy CLI
const tmp = path.join(dir, 'tmp-agy-stream');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });
fs.mkdirSync(path.join(tmp, '.bridge'), { recursive: true });

const CALL_LOG = path.join(tmp, 'agy-calls.jsonl');
const fakeAgy = path.join(tmp, 'agy.mjs');
fs.writeFileSync(fakeAgy, `#!/usr/bin/env node
import fs from 'node:fs';
const a = process.argv.slice(2);
const get = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : '';
if (a[0] === '--version') { console.log('agy 0.99.0-test'); process.exit(0); }
if (a[0] === 'models') {
  console.log('Available models:\\n  gemini-4-neon-high  Gemini 4 Neon (High)\\n  gemini-3.8-flash-medium  Gemini 3.8 Flash (Medium)');
  process.exit(0);
}
const prompt = get('-p');
const fmt = get('--output-format');
const conv = get('--conversation');
const model = get('--model');
fs.appendFileSync(${JSON.stringify(CALL_LOG)}, JSON.stringify({ fmt, conv, model, promptTail: prompt.slice(-120) }) + '\\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (prompt.includes('CASE_STREAM')) {
  const sid = conv || 'agy-stream-conv-1';
  process.stdout.write('warning: non-json diagnostic line\\n');
  emit({ event: 'init', conversation_id: sid, init: { cwd: process.cwd(), tools: ['run_command', 'read_file'], permission_mode: 'always-proceed' } });
  await sleep(30);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Analisando ' } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'o ambiente.\\n\\nExecutando verificação' } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '.\\n', usage: { input_tokens: 10000, output_tokens: 40, thinking_tokens: 20, cache_read_tokens: 0 } } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo LIVE_42' } } } });
  await sleep(40);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.04, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo LIVE_42' }, output: 'LIVE_42\\n' } } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/tmp/missing.txt' } } } });
  await sleep(35);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.03, tool_info: { name: 'read_file', parameters: { Path: '/tmp/missing.txt' }, error: { type: 'TOOL_ERROR', message: 'file does not exist' } } } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Resultado final: ' } });
  await sleep(25);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: 'LIVE_42 OK\\n', usage: { input_tokens: 2000, output_tokens: 30, thinking_tokens: 10, cache_read_tokens: 8000 } } });
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'Analisando o ambiente.\\n\\nExecutando verificação.\\nResultado final: LIVE_42 OK\\n', duration_seconds: 1.25, num_turns: 2, usage: { input_tokens: 12000, output_tokens: 70, thinking_tokens: 30, cache_read_tokens: 8000, total_tokens: 12070 } } });
  process.exit(0);
}

if (prompt.includes('CASE_RESUME')) {
  const sid = conv || 'unexpected-new';
  emit({ event: 'init', conversation_id: sid, init: { cwd: process.cwd(), tools: [] } });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 6, state: 'DONE', step_type: 'agent_response', text_delta: 'RESUMED:' + conv + '\\n', usage: { input_tokens: 500, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 1000 } } });
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'RESUMED:' + conv, duration_seconds: 0.4, num_turns: 3, usage: { input_tokens: 500, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 1000 } } });
  process.exit(0);
}

if (prompt.includes('CASE_LEGACY_JSON')) {
  console.log(JSON.stringify({
    conversation_id: 'agy-legacy-1',
    status: 'SUCCESS',
    response: 'LEGACY_SINGLE_JSON_OK',
    duration_seconds: 0.35,
    num_turns: 1,
    usage: { input_tokens: 4000, output_tokens: 100, thinking_tokens: 0, cache_read_tokens: 0 },
  }));
  process.exit(0);
}

if (prompt.includes('CASE_NO_RESULT')) {
  emit({ event: 'init', conversation_id: 'agy-nores-1' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-nores-1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Sem evento ' } });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-nores-1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'result final.', usage: { input_tokens: 3000, output_tokens: 50, thinking_tokens: 5, cache_read_tokens: 500 } } });
  process.exit(0);
}

if (prompt.includes('CASE_RATE_LIMIT')) {
  // Real agy 429 (captured 28/11/2026): steps user_input/system_message/error_message, then an ERROR result, exit 3.
  const sid = 'agy-quota-1';
  emit({ event: 'init', conversation_id: sid, init: { cwd: process.cwd(), tools: [], permission_mode: 'always-proceed' } });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 0, state: 'DONE', step_type: 'user_input' } });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 1, state: 'DONE', step_type: 'system_message', duration_seconds: 0.00004 } });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 2, state: 'DONE', step_type: 'error_message' } });
  emit({ event: 'result', result: { conversation_id: sid, status: 'ERROR', response: '', error: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 43m46s.', duration_seconds: 0.17, num_turns: 1, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: 'error' } });
  process.stderr.write('error: Individual quota reached.\\nAGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached.","status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}\\n');
  process.exit(3);
}

if (prompt.includes('CASE_CRASH_NON_JSON')) {
  process.stderr.write('fatal: panic in agy runtime\\n');
  process.stdout.write('not valid json at all\\n');
  process.exit(2);
}

if (prompt.includes('CASE_SLOW_STOP')) {
  emit({ event: 'init', conversation_id: 'agy-slow-1' });
  emit({ event: 'step_update', step_update: { conversation_id: 'agy-slow-1', step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 30' } } } });
  setTimeout(() => process.exit(0), 30000);
  // Real agy traps SIGTERM: prints an ERROR result and exits with code 1 (no signal).
  process.on('SIGTERM', () => {
    emit({ event: 'result', result: { conversation_id: 'agy-slow-1', status: 'ERROR', response: '', error: 'context canceled', duration_seconds: 0.2, num_turns: 0, usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 }, finished_reason: 'error' } });
    process.exit(1);
  });
  await new Promise(() => {});
}

if (prompt.includes('CASE_WA_ACTIVITY')) {
  const sid = conv || 'agy-wa-1';
  emit({ event: 'init', conversation_id: sid });
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'uptime' } } } });
  await sleep(60);
  emit({ event: 'step_update', step_update: { conversation_id: sid, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'uptime' }, output: 'up 10 days' } } });
  emit({ event: 'result', result: { conversation_id: sid, status: 'SUCCESS', response: 'WA_AGY_OK', duration_seconds: 0.5, num_turns: 1, usage: { input_tokens: 2000, output_tokens: 40, thinking_tokens: 0, cache_read_tokens: 0 } } });
  process.exit(0);
}

emit({ event: 'result', result: { conversation_id: conv || 'agy-default', status: 'SUCCESS', response: 'DEFAULT_OK', duration_seconds: 0.1, num_turns: 1 } });
`);
fs.chmodSync(fakeAgy, 0o755);

const wahaSent = [];
const WAHA_PORT = 4087;
const PORT = 4088;
const TOKEN = 'tok-agy-stream';
const waha = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    try {
      const j = JSON.parse(b || '{}');
      wahaSent.push({ url: req.url, body: j });
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'waha-msg-' + wahaSent.length }));
  });
}).listen(WAHA_PORT);

const bridge = spawn(process.execPath, [bridgePath], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOME: tmp,
    CLAUDE_WORKDIR: path.join(tmp, 'workspace'),
    WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT,
    WAHA_API_KEY: 'k',
    WAHA_SESSION: 'S',
    ALLOWED_NUMBERS: '5511999990000',
    CLAUDE_BIN: path.join(tmp, 'no-claude'),
    AGY_BIN: fakeAgy,
    OPENCODE_BIN: path.join(tmp, 'no-oc'),
    COPILOT_BIN: path.join(tmp, 'no-cp'),
    BRIDGE_ADMIN_TOKEN: TOKEN,
    STARTUP_NOTICE: 'false',
    BRIDGE_AUTO_TITLE: 'off',
    AI_MEMORY: 'off',
    SCHEDULER_TICK_MS: '60000',
    CLAUDE_PERMISSION_MODE: 'bypassPermissions',
    LIVE_STATUS_MS: '10',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
bridge.stdout.on('data', (d) => { logs += d; });
bridge.stderr.on('data', (d) => { logs += d; });

const base = 'http://127.0.0.1:' + PORT;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(60);
  }
  return null;
};
const api = async (method, p, body) => {
  const r = await fetch(base + '/admin' + p, {
    method,
    headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};

function subscribeSse(webHexId) {
  const events = [];
  const req = http.get({
    host: '127.0.0.1',
    port: PORT,
    path: '/admin/web/' + webHexId + '/events',
    headers: { Authorization: 'Bearer ' + TOKEN },
  }, (res) => {
    let buf = '';
    res.on('data', (d) => {
      buf += d.toString('utf8');
      let sep;
      while ((sep = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data:')) {
            try { events.push({ t: Date.now(), ev: JSON.parse(line.slice(5).trim()) }); } catch {}
          }
        }
      }
    });
  });
  req.on('error', () => {});
  return { events, close: () => { try { req.destroy(); } catch {} } };
}

const calls = () => (fs.existsSync(CALL_LOG) ? fs.readFileSync(CALL_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

try {
  await until(async () => {
    try { const r = await api('GET', '/status'); return r.status === 200; } catch { return false; }
  }, 8000);

  // Create web chat configured for antigravity
  const created = await api('POST', '/web', { title: 'Agy Stream Test' });
  const chatId = created.body.id;
  const hex = chatId.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(chatId), { provider: 'antigravity', agyModel: 'gemini-4-neon' });

  // Scenario 1: Live SSE streaming (init, paragraph text, tool ok, tool error, final text, usage)
  const sse = subscribeSse(hex);
  await until(() => sse.events.some((x) => x.ev.type === 'hello'), 3000);

  const send1 = await api('POST', '/web/' + hex + '/messages', { text: 'CASE_STREAM' });
  check('int 1: message queued', send1.status === 202, send1);
  await until(() => sse.events.some((x) => x.ev.type === 'idle'), 10000);

  const evList = sse.events.map((x) => x.ev);
  const idleIdx = evList.findIndex((e) => e.type === 'idle');
  const beforeIdle = evList.slice(0, idleIdx);
  const initEv = beforeIdle.find((e) => e.type === 'init');
  const textEvs = beforeIdle.filter((e) => e.type === 'text').map((e) => e.text);
  const toolEvs = beforeIdle.filter((e) => e.type === 'tool');
  const toolResEvs = beforeIdle.filter((e) => e.type === 'tool_result');

  check('int 1: CLI invoked with --output-format stream-json', calls()[0] && calls()[0].fmt === 'stream-json', calls());
  check('int 1: SSE emitted init before idle', Boolean(initEv && String(initEv.model || '').startsWith('gemini-4-neon')), initEv);
  check('int 1: SSE streamed incremental text blocks before idle',
    textEvs.length === 3 &&
    textEvs[0] === 'Analisando o ambiente.' &&
    textEvs[1] === 'Executando verificação.' &&
    textEvs[2] === 'Resultado final: LIVE_42 OK',
    textEvs);
  check('int 1: SSE streamed tool_use and tool_result (ok + error) before idle',
    toolEvs.length === 2 && toolResEvs.length === 2 &&
    toolEvs[0].name === 'run_command' && toolResEvs[0].id === toolEvs[0].id && toolResEvs[0].isError === false && toolResEvs[0].text.includes('LIVE_42') &&
    toolEvs[1].name === 'read_file' && toolResEvs[1].id === toolEvs[1].id && toolResEvs[1].isError === true && toolResEvs[1].text.includes('file does not exist'),
    { toolEvs, toolResEvs });

  // Verify final persisted message has no duplicated text, preserves tools and cost
  const msgs1 = (await api('GET', '/web/' + hex + '/messages')).body.messages;
  const bot1 = msgs1.filter((m) => m.role === 'assistant').pop();
  check('int 1: persisted reply matches result.response without duplication',
    Boolean(bot1) && bot1.text.trim() === 'Analisando o ambiente.\n\nExecutando verificação.\nResultado final: LIVE_42 OK' && !bot1.error,
    bot1 && bot1.text);
  check('int 1: persisted message saves tools and estimated usage/cost',
    Boolean(bot1 && Array.isArray(bot1.tools) && bot1.tools.length === 2 && bot1.tools[1].isError === true && bot1.usage && bot1.usage.cost > 0 && bot1.usage.estimated === true && bot1.usage.turns === 2),
    bot1 && { tools: bot1.tools, usage: bot1.usage });

  // Scenario 2: Resume via --conversation
  const evBefore2 = sse.events.length;
  await api('POST', '/web/' + hex + '/messages', { text: 'CASE_RESUME' });
  await until(() => sse.events.slice(evBefore2).some((x) => x.ev.type === 'idle'), 10000);
  const msgs2 = (await api('GET', '/web/' + hex + '/messages')).body.messages;
  const bot2 = msgs2.filter((m) => m.role === 'assistant').pop();
  const call2 = calls()[1];
  check('int 2: second turn resumes with --conversation agy-stream-conv-1',
    call2 && call2.conv === 'agy-stream-conv-1' && bot2 && bot2.text.includes('RESUMED:agy-stream-conv-1'),
    { call2, text: bot2 && bot2.text });
  sse.close();

  // Scenario 3: Legacy single-JSON fallback
  const c3 = await api('POST', '/web', { title: 'Legacy' });
  const h3 = c3.body.id.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(c3.body.id), { provider: 'antigravity' });
  await api('POST', '/web/' + h3 + '/messages', { text: 'CASE_LEGACY_JSON' });
  const bot3 = await until(async () => {
    const r = await api('GET', '/web/' + h3 + '/messages');
    return r.body.messages.find((m) => m.role === 'assistant');
  }, 8000);
  check('int 3: legacy single-JSON output still works', Boolean(bot3 && bot3.text === 'LEGACY_SINGLE_JSON_OK' && !bot3.error && bot3.usage && bot3.usage.cost > 0), bot3);

  // Scenario 4: Stream closes with code 0 without result event (uses accumulatedText + step usage)
  const c4 = await api('POST', '/web', { title: 'NoResult' });
  const h4 = c4.body.id.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(c4.body.id), { provider: 'antigravity' });
  await api('POST', '/web/' + h4 + '/messages', { text: 'CASE_NO_RESULT' });
  const bot4 = await until(async () => {
    const r = await api('GET', '/web/' + h4 + '/messages');
    return r.body.messages.find((m) => m.role === 'assistant');
  }, 8000);
  check('int 4: stream without result event falls back to accumulated text + step usage',
    Boolean(bot4 && bot4.text === 'Sem evento result final.' && !bot4.error && bot4.usage && bot4.usage.cost > 0), bot4);

  // Scenario 5: Structured rate-limit error & non-JSON crash error
  const c5 = await api('POST', '/web', { title: 'RateLimit' });
  const h5 = c5.body.id.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(c5.body.id), { provider: 'antigravity' });
  await api('POST', '/web/' + h5 + '/messages', { text: 'CASE_RATE_LIMIT' });
  const bot5 = await until(async () => {
    const r = await api('GET', '/web/' + h5 + '/messages');
    return r.body.messages.find((m) => m.role === 'assistant');
  }, 8000);
  check('int 5a: structured 429/quota error detected cleanly',
    Boolean(bot5 && bot5.error === true && /limite\/cota/i.test(bot5.text) && /Individual quota reached/.test(bot5.text) && !/AGY_ERROR/.test(bot5.text)), bot5);

  const c5b = await api('POST', '/web', { title: 'Crash' });
  const h5b = c5b.body.id.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(c5b.body.id), { provider: 'antigravity' });
  await api('POST', '/web/' + h5b + '/messages', { text: 'CASE_CRASH_NON_JSON' });
  const bot5b = await until(async () => {
    const r = await api('GET', '/web/' + h5b + '/messages');
    return r.body.messages.find((m) => m.role === 'assistant');
  }, 8000);
  check('int 5b: non-JSON crash returns exit code + stderr',
    Boolean(bot5b && bot5b.error === true && /código 2/.test(bot5b.text) && /panic in agy runtime/.test(bot5b.text)), bot5b);

  // Scenario 6: /stop during active streaming
  const c6 = await api('POST', '/web', { title: 'SlowStop' });
  const h6 = c6.body.id.replace(/^web:/, '');
  await api('PATCH', '/chats/' + encodeURIComponent(c6.body.id), { provider: 'antigravity' });
  const sse6 = subscribeSse(h6);
  await until(() => sse6.events.some((x) => x.ev.type === 'hello'), 3000);
  await api('POST', '/web/' + h6 + '/messages', { text: 'CASE_SLOW_STOP' });
  await until(() => sse6.events.some((x) => x.ev.type === 'tool'), 5000);
  await api('POST', '/chats/' + encodeURIComponent(c6.body.id) + '/stop');
  const bot6 = await until(async () => {
    const r = await api('GET', '/web/' + h6 + '/messages');
    return r.body.messages.find((m) => m.role === 'assistant');
  }, 6000);
  sse6.close();
  check('int 6: /stop aborts streaming agy process cleanly', Boolean(bot6 && bot6.stopped === true), bot6);

  // Scenario 7: WhatsApp live activity + usage.jsonl persistence
  const W = '5511999990000@c.us';
  await fetch(base + '/webhook', { method: 'POST', body: JSON.stringify({ event: 'message', session: 'S', payload: { id: 'wa-p1', from: W, body: '/provider antigravity' } }) });
  await until(() => wahaSent.some((m) => m.body && /Antigravity/.test(m.body.text || '')), 5000);
  const waCountBefore = wahaSent.length;
  await fetch(base + '/webhook', { method: 'POST', body: JSON.stringify({ event: 'message', session: 'S', payload: { id: 'wa-p2', from: W, body: 'CASE_WA_ACTIVITY' } }) });
  await until(() => wahaSent.slice(waCountBefore).some((m) => m.body && /WA_AGY_OK/.test(m.body.text || '')), 8000);
  const waReplied = wahaSent.slice(waCountBefore).some((m) => m.body && /WA_AGY_OK/.test(m.body.text || ''));
  const usageFile = path.join(tmp, '.bridge', 'usage.jsonl');
  const usageLines = fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  check('int 7: WhatsApp turn succeeds with agy stream-json and logs usage.jsonl',
    waReplied && usageLines.some((u) => u.provider === 'antigravity' && u.in >= 12000 && u.cost > 0),
    { waReplied, usageCount: usageLines.length });
} catch (e) {
  check('no uncaught exception', false, e.stack);
} finally {
  bridge.kill('SIGTERM');
  waha.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? failed + ' FAILED' : 'ALL OK');
  if (failed) console.log(logs.slice(-3000));
  process.exit(failed ? 1 : 0);
}
