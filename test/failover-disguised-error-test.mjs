// Tests for Ticket #7c0074:
// Provider responses that finish with status "done" but contain safety-filter blocks,
// missing credits, usage/rate limits, quota exceeded or overloaded messages must be
// treated as errors so failover triggers and raw provider error text is never delivered
// as a normal assistant answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'));
const repoRoot = path.resolve(dir, '..');
const bridgePath = path.join(repoRoot, 'bridge', 'bridge.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const unitTmp = path.join(dir, 'tmp-failover-unit-' + crypto.randomBytes(3).toString('hex'));
fs.mkdirSync(unitTmp, { recursive: true });
process.env.BRIDGE_IMPORT_ONLY = '1';
process.env.DATA_DIR = path.join(unitTmp, 'data');
process.env.CLAUDE_WORKDIR = path.join(unitTmp, 'work');
const bridgeMod = await import(bridgePath);
const { detectProviderErrorResponse } = bridgeMod;

test.after(() => {
  fs.rmSync(unitTmp, { recursive: true, force: true });
});

test('Unit: detectProviderErrorResponse detects disguised provider errors (7c0074)', () => {
  // Exact evidence examples from auto-melhoria 04/12
  assert.equal(
    detectProviderErrorResponse("This request was blocked by Gemini's filters. Please try rephrasing your prompt."),
    'blocked_by_filters'
  );
  assert.equal(
    detectProviderErrorResponse("This request was blocked by Gemini's filters..."),
    'blocked_by_filters'
  );
  assert.equal(
    detectProviderErrorResponse('Fable 5.1 requires usage credits. Please add credits to continue.'),
    'usage_credits'
  );
  assert.equal(
    detectProviderErrorResponse('Fable 5.1 requires usage credits...'),
    'usage_credits'
  );

  // Other required patterns
  assert.equal(detectProviderErrorResponse('Response blocked by safety filters.'), 'blocked_by_filters');
  assert.equal(detectProviderErrorResponse("You've hit your 5-hour limit · resets 9am (America/Sao_Paulo)"), 'usage_limit');
  assert.equal(detectProviderErrorResponse('Free usage limit reached. Try again tomorrow.'), 'usage_limit');
  assert.equal(detectProviderErrorResponse('Rate limit exceeded. Please retry in 30s.'), 'rate_limit');
  assert.equal(detectProviderErrorResponse('Error 429: rate limit'), 'rate_limit');
  assert.equal(detectProviderErrorResponse('API Error: quota exceeded for this project.'), 'quota_exceeded');
  assert.equal(detectProviderErrorResponse('The model is currently overloaded. Please try again later.'), 'overloaded');
  assert.equal(detectProviderErrorResponse('529 Overloaded'), 'overloaded');
  assert.equal(detectProviderErrorResponse('overloaded_error: Overloaded'), 'overloaded');
});

test('Unit: detectProviderErrorResponse avoids false positives on legitimate replies (7c0074)', () => {
  const longArticle =
    'Para tornar sua API resiliente em produção, vale configurar tratamento explícito para rate limit, ' +
    'quota exceeded e erros de servidor overloaded. Quando um provedor retorna rate limit exceeded (HTTP 429) ' +
    'ou informa que a resposta foi blocked by safety filters ou que o modelo requires usage credits, ' +
    'use backoff exponencial com jitter e circuit breaker antes de alternar para um provedor secundário. ' +
    'Além disso, registre métricas de uso para antecipar usage limit antes que o usuário perceba impacto. ' +
    'Em testes automatizados, simule respostas lentas e quedas parciais para garantir degradação elegante.';
  assert.ok(longArticle.length > 500);
  assert.equal(detectProviderErrorResponse(longArticle), '');

  // Short explanations in Portuguese
  assert.equal(
    detectProviderErrorResponse('Rate limit é o limite de requisições por minuto que uma API permite antes de bloquear chamadas.'),
    ''
  );
  assert.equal(
    detectProviderErrorResponse("O erro 'quota exceeded' significa que a cota do projeto acabou no provedor."),
    ''
  );
  assert.equal(
    detectProviderErrorResponse('Se o serviço ficar overloaded, implemente retry com backoff exponencial.'),
    ''
  );

  // Code snippet mentioning error strings
  assert.equal(
    detectProviderErrorResponse("```js\nif (msg.includes('rate limit exceeded')) retry();\n```"),
    ''
  );

  // Normal short response
  assert.equal(
    detectProviderErrorResponse('Pronto! Resumi o arquivo Copilot_Bombas_2026.pdf em 3 pontos principais.'),
    ''
  );
});

async function getFreePort() {
  return await new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

async function waitUp(port, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) return; } catch {}
    await wait(100);
  }
  throw new Error('bridge did not start on port ' + port);
}

test('Integration: disguised provider errors trigger failover and never leak as normal reply (7c0074)', async (t) => {
  const tmp = path.join(dir, 'tmp-failover-e2e-' + crypto.randomBytes(3).toString('hex'));
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmp, '.bridge'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'workspace'), { recursive: true });

  const callsLog = path.join(tmp, 'calls.jsonl');

  // Primary provider: fake Claude Code that exits 0 (status done) with disguised errors on markers
  const fakeClaude = path.join(tmp, 'fake-claude.mjs');
  fs.writeFileSync(fakeClaude, `
import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
const get = (f) => a.includes(f) ? a[a.indexOf(f) + 1] : null;
const prompt = get('-p') || '';
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ prov: 'claude', prompt: prompt.slice(-120) }) + '\\n');
let out = 'CLAUDE_OK: resposta normal';
if (prompt.includes('CASE_FILTER')) {
  out = "This request was blocked by Gemini's filters. Please try rephrasing your prompt.";
} else if (prompt.includes('CASE_CREDITS')) {
  out = 'Fable 5.1 requires usage credits. Please add credits to continue.';
} else if (prompt.includes('CASE_BOTH_FAIL')) {
  out = "This request was blocked by Gemini's filters...";
} else if (prompt.includes('CASE_LEGIT_LONG')) {
  out = 'Explicação completa sobre resiliência de APIs: ' +
    'Quando lidamos com rate limit, quota exceeded, usage limit ou servidores overloaded, ' +
    'é fundamental implementar backoff exponencial com jitter e circuit breaker. ' +
    'Mesmo quando um modelo retorna erro ou indica blocked by safety filters ou requires usage credits, ' +
    'o cliente deve registrar telemetria detalhada, aplicar fallback configurado e manter o histórico limpo ' +
    'para não degradar a experiência do usuário final em cenários de pico de tráfego e manutenção programada.';
}
console.log(JSON.stringify({
  type: 'result',
  result: out,
  session_id: 'sess-cl-' + Math.random().toString(36).slice(2, 7),
  is_error: false,
  num_turns: 1,
  duration_ms: 15,
  total_cost_usd: 0.001,
}));
`);

  // Secondary provider: fake OpenCode
  const fakeOcScript = path.join(tmp, 'fake-opencode.mjs');
  fs.writeFileSync(fakeOcScript, `
import fs from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('1.19.6'); process.exit(0); }
if (a[0] === 'models') { console.log('opencode/free-a'); process.exit(0); }
const prompt = a[a.indexOf('--') + 1] || '';
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ prov: 'opencode', prompt: prompt.slice(-120) }) + '\\n');
let out = 'OPENCODE_BACKUP_OK: atendido pelo fallback';
if (prompt.includes('CASE_BOTH_FAIL')) {
  out = 'Fable 5.1 requires usage credits...';
}
const sid = 'ses_' + Math.random().toString(36).slice(2, 7);
console.log(JSON.stringify({ type: 'text', sessionID: sid, part: { type: 'text', text: out } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: sid, part: { type: 'step-finish', cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } } }));
`);
  const fakeOcBin = path.join(tmp, 'opencode');
  fs.writeFileSync(fakeOcBin, '#!/bin/sh\nexec ' + process.execPath + ' ' + fakeOcScript + ' "$@"\n', { mode: 0o755 });

  const port = await getFreePort();
  const TOKEN = 'tok-fo-7c0074';
  const bridge = spawn(process.execPath, [bridgePath], {
    env: {
      ...process.env,
      BRIDGE_IMPORT_ONLY: '0',
      PORT: String(port),
      HOME: tmp,
      DATA_DIR: path.join(tmp, '.bridge'),
      CLAUDE_WORKDIR: path.join(tmp, 'workspace'),
      CLAUDE_BIN: fakeClaude,
      AGY_BIN: path.join(tmp, 'no-agy'),
      COPILOT_BIN: path.join(tmp, 'no-cp'),
      OPENCODE_BIN: fakeOcBin,
      BRIDGE_ADMIN_TOKEN: TOKEN,
      ALLOWED_NUMBERS: '5511984691018',
      WAHA_URL: '',
      STARTUP_NOTICE: 'false',
      BRIDGE_AUTO_TITLE: 'off',
      AI_MEMORY: 'off',
      DEFAULT_PROVIDER: 'claude',
      CLAUDE_STEERING: 'off',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(() => {
    bridge.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await waitUp(port);

  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/admin${p}`, {
      method,
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  // Enable failover: claude -> opencode
  const curSet = await api('GET', '/settings');
  await api('PUT', '/settings', {
    routing: {
      ...(curSet.body.routing || {}),
      enabled: true,
      autoTier: false,
      autoProvider: false,
      fallbackOrder: ['claude', 'opencode'],
    },
  });

  const sendAndWait = async (chatId, text) => {
    const shortId = chatId.slice(4);
    const before = ((await api('GET', `/web/${shortId}/messages`)).body.messages || []).filter((m) => m.role === 'assistant').length;
    await api('POST', `/web/${shortId}/messages`, { text });
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const msgs = ((await api('GET', `/web/${shortId}/messages`)).body.messages || []).filter((m) => m.role === 'assistant');
      if (msgs.length > before) return msgs[msgs.length - 1];
      await wait(100);
    }
    throw new Error('timeout waiting for assistant reply for ' + text);
  };

  const c1 = (await api('POST', '/web', { title: 'Filter Test' })).body;
  const rFilter = await sendAndWait(c1.id, 'Analise Copilot_Bombas_2026.html CASE_FILTER');
  assert.ok(rFilter.text.includes('OPENCODE_BACKUP_OK'), 'filter block must fail over to opencode, got: ' + rFilter.text);
  assert.equal(Boolean(rFilter.error), false);
  assert.ok(!rFilter.text.includes("blocked by Gemini's filters"), 'raw filter text must never be delivered');

  const c2 = (await api('POST', '/web', { title: 'Credits Test' })).body;
  const rCredits = await sendAndWait(c2.id, 'Resuma este doc CASE_CREDITS');
  assert.ok(rCredits.text.includes('OPENCODE_BACKUP_OK'), 'missing credits must fail over to opencode, got: ' + rCredits.text);
  assert.ok(!rCredits.text.includes('requires usage credits'), 'raw credits text must never be delivered');

  const c3 = (await api('POST', '/web', { title: 'All Fail Test' })).body;
  const rBoth = await sendAndWait(c3.id, 'Teste falha total CASE_BOTH_FAIL');
  assert.equal(rBoth.error, true, 'when all providers return disguised errors, message must be marked as error');
  assert.ok(/^Erro/i.test(rBoth.text), 'error reply must go through standard error path, got: ' + rBoth.text);

  const c4 = (await api('POST', '/web', { title: 'Legit Long Test' })).body;
  const rLong = await sendAndWait(c4.id, 'Explique rate limit e fallback CASE_LEGIT_LONG');
  assert.equal(Boolean(rLong.error), false);
  assert.ok(rLong.text.includes('Explicação completa sobre resiliência'), 'long legit reply must be preserved');
  assert.equal(rLong.provider, 'claude', 'long legit reply must NOT trigger failover');

  const auditLog = fs.readFileSync(path.join(tmp, '.bridge', 'audit.log'), 'utf8');
  assert.ok(auditLog.includes('provider-failover'), 'audit log must record provider-failover');
});
