// Comprehensive test suite for Projects (Claude Code-style workspaces):
// 1. Unit tests: zero '$' in bridge.mjs, env blocklist, .env parser, git branch & GitHub repo validation, canDeleteProjectFiles
// 2. CRUD across all 3 modes (local, existing, github via fake gh + bare git repo) + workspace-dirs + overview count
// 3. Anti path-traversal & symlink escape protection
// 4. Env var blocklist, individual/batch PUT, .env import (imported/blocked/invalid, atomic replace), DELETE
// 5. At-rest AES-256-GCM encryption (project-envs.json mode 0600, zero plaintext in projects.json / state.db) & zero secret leakage
// 6. Multi-provider execution (claude, antigravity, opencode, copilot, deepseek, openai_compat) with cwd, env, WA_PROJECT_ID, prompt & isolation
// 7. Chat project switching (409 while running, resets SESSION_KEYS while keeping transcript handoff), fork & delegation inheritance
// 8. git-status & sync (clean pull, dirty 409, dirty + autostash 200, branch switch, malicious branch 400)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';

const dir = path.dirname(new URL(import.meta.url).pathname);
const bridgePath = path.join(dir, '..', 'bridge', 'bridge.mjs');
assert.equal(fs.readFileSync(bridgePath, 'utf8').includes('$'), false, 'bridge.mjs must not contain $');

let okCount = 0;
const check = (name, cond, detail) => {
  if (!cond) {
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
const unitTmp = path.join(dir, 'tmp-projects-unit');
fs.rmSync(unitTmp, { recursive: true, force: true });
fs.mkdirSync(path.join(unitTmp, 'workspace'), { recursive: true });
process.env.BRIDGE_IMPORT_ONLY = '1';
process.env.HOME = unitTmp;
process.env.CLAUDE_WORKDIR = path.join(unitTmp, 'workspace');
process.env.DATA_DIR = path.join(unitTmp, '.bridge');
const mod = await import(bridgePath);

check('unit: isBlockedProjectEnvKey blocks exact keys & prefixes (case-insensitive)',
  mod.isBlockedProjectEnvKey('PATH')
  && mod.isBlockedProjectEnvKey('path')
  && mod.isBlockedProjectEnvKey('LD_PRELOAD')
  && mod.isBlockedProjectEnvKey('LD_CUSTOM')
  && mod.isBlockedProjectEnvKey('DYLD_INSERT_LIBRARIES')
  && mod.isBlockedProjectEnvKey('NODE_OPTIONS')
  && mod.isBlockedProjectEnvKey('GIT_SSH_COMMAND')
  && mod.isBlockedProjectEnvKey('ANTHROPIC_BASE_URL')
  && mod.isBlockedProjectEnvKey('WA_CHAT_ID')
  && mod.isBlockedProjectEnvKey('BRIDGE_ADMIN_TOKEN')
  && mod.isBlockedProjectEnvKey('BRIDGE_CUSTOM')
  && !mod.isBlockedProjectEnvKey('DATABASE_URL')
  && !mod.isBlockedProjectEnvKey('STRIPE_API_KEY'));

const parsedEnv = mod.parseDotEnv([
  '# comment line',
  '',
  'DATABASE_URL=postgres://user:pass@localhost:5432/app',
  'export API_KEY="hello\\nworld"',
  "SINGLE='literal value'",
  'PATH=/evil/bin',
  'LD_PRELOAD=/evil.so',
  '123INVALID=abc',
].join('\n'));
check('unit: parseDotEnv separates valid, blocked and invalid',
  parsedEnv.valid.DATABASE_URL === 'postgres://user:pass@localhost:5432/app'
  && parsedEnv.valid.API_KEY === 'hello\nworld'
  && parsedEnv.valid.SINGLE === 'literal value'
  && parsedEnv.blocked.includes('PATH')
  && parsedEnv.blocked.includes('LD_PRELOAD')
  && parsedEnv.invalid.includes('123INVALID'),
  parsedEnv);

check('unit: validateGitBranch accepts safe branches and rejects dangerous ones',
  mod.validateGitBranch('main')
  && mod.validateGitBranch('feat/projects-v1')
  && !mod.validateGitBranch('-u')
  && !mod.validateGitBranch('--upload-pack=sh')
  && !mod.validateGitBranch('a..b')
  && !mod.validateGitBranch('main@{0}')
  && !mod.validateGitBranch('feat//x')
  && !mod.validateGitBranch('branch.lock'));

check('unit: parseGitHubRepoSpec accepts owner/repo and https://github.com only',
  mod.parseGitHubRepoSpec('cpracideli/celeste-care').fullName === 'cpracideli/celeste-care'
  && mod.parseGitHubRepoSpec('https://github.com/cpracideli/celeste-care.git').url === 'https://github.com/cpracideli/celeste-care.git');

for (const bad of ['file:///etc/passwd', 'ssh://git@github.com/a/b', 'ext::sh -c id', 'https://tok@github.com/a/b', 'https://evil.com/a/b', 'a/..']) {
  let threw = false;
  try { mod.parseGitHubRepoSpec(bad); } catch { threw = true; }
  check('unit: parseGitHubRepoSpec rejects ' + bad, threw);
}

const unitWsReal = fs.realpathSync(path.join(unitTmp, 'workspace'));
check('unit: canDeleteProjectFiles only true for direct child of WORKDIR/projects/',
  mod.canDeleteProjectFiles(path.join(unitWsReal, 'projects', 'demo')) === true
  && mod.canDeleteProjectFiles(path.join(unitWsReal, 'projects')) === false
  && mod.canDeleteProjectFiles(path.join(unitWsReal, 'projects', 'a', 'b')) === false
  && mod.canDeleteProjectFiles(path.join(unitWsReal, 'existing-dir')) === false);

// ---------- 2. Integration test environment ----------
const tmp = path.join(dir, 'tmp-projects');
fs.rmSync(tmp, { recursive: true, force: true });
const workdir = path.join(tmp, 'workspace');
const dataDir = path.join(tmp, '.bridge');
const outsideDir = path.join(tmp, 'outside');
const bareDir = path.join(tmp, 'origin-demo.git');
const seedClone = path.join(tmp, 'seed-clone');
fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

// Pre-populate workspace directories for workspace-dirs + existing mode tests
fs.mkdirSync(path.join(workdir, '.hidden-dir'), { recursive: true });
fs.mkdirSync(path.join(workdir, 'node_modules'), { recursive: true });
fs.mkdirSync(path.join(workdir, 'plain-folder'), { recursive: true });
fs.writeFileSync(path.join(workdir, 'plain-folder', 'hello.txt'), 'plain');

const existingGitDir = path.join(workdir, 'existing-repo');
fs.mkdirSync(existingGitDir, { recursive: true });
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(existingGitDir, ['init', '-b', 'main']);
git(existingGitDir, ['config', 'user.email', 'test@example.com']);
git(existingGitDir, ['config', 'user.name', 'Tester']);
git(existingGitDir, ['remote', 'add', 'origin', 'https://github.com/cpracideli/existing-repo.git']);
fs.writeFileSync(path.join(existingGitDir, 'README.md'), '# existing\n');
git(existingGitDir, ['add', '.']);
git(existingGitDir, ['commit', '-m', 'initial existing']);

// Create symlink escaping WORKDIR to test anti-traversal
fs.symlinkSync(outsideDir, path.join(workdir, 'escape-link'));

// Create bare git repo for fake `gh repo clone` and `sync` tests
fs.mkdirSync(bareDir, { recursive: true });
git(bareDir, ['init', '--bare', '-b', 'main']);
git(tmp, ['clone', bareDir, seedClone]);
git(seedClone, ['config', 'user.email', 'test@example.com']);
git(seedClone, ['config', 'user.name', 'Tester']);
fs.writeFileSync(path.join(seedClone, 'app.txt'), 'v1\n');
git(seedClone, ['add', '.']);
git(seedClone, ['commit', '-m', 'initial bare commit']);
git(seedClone, ['push', '-u', 'origin', 'main']);
git(seedClone, ['checkout', '-b', 'dev']);
fs.writeFileSync(path.join(seedClone, 'dev.txt'), 'dev branch\n');
git(seedClone, ['add', '.']);
git(seedClone, ['commit', '-m', 'dev branch commit']);
git(seedClone, ['push', '-u', 'origin', 'dev']);
git(seedClone, ['checkout', 'main']);

// Fake gh CLI script
const fakeGh = path.join(tmp, 'fake-gh.mjs');
fs.writeFileSync(fakeGh, `
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'token') {
  console.log('fake-gh-token-for-copilot');
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'list') {
  console.log(JSON.stringify([
    {
      name: 'demo-repo',
      nameWithOwner: 'cpracideli/demo-repo',
      description: 'Demo repository for tests',
      url: 'https://github.com/cpracideli/demo-repo',
      isPrivate: true,
      defaultBranchRef: { name: 'main' },
      updatedAt: '2026-11-29T18:00:00Z',
      primaryLanguage: { name: 'JavaScript' },
      isArchived: false,
    },
    {
      name: 'existing-repo',
      nameWithOwner: 'cpracideli/existing-repo',
      description: 'Already cloned locally',
      url: 'https://github.com/cpracideli/existing-repo',
      isPrivate: false,
      defaultBranchRef: { name: 'main' },
      updatedAt: '2026-11-28T10:00:00Z',
      primaryLanguage: { name: 'TypeScript' },
      isArchived: false,
    },
  ]));
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'clone') {
  const fullName = args[2];
  const dest = args[3];
  const dashIdx = args.indexOf('--');
  const extra = dashIdx >= 0 ? args.slice(dashIdx + 1) : [];
  if (fullName === 'cpracideli/demo-repo') {
    execFileSync('git', ['clone', ...extra, '--', ${JSON.stringify(bareDir)}, dest], { stdio: 'inherit' });
    process.exit(0);
  }
  console.error('repo not found: ' + fullName);
  process.exit(1);
}
process.exit(1);
`);

// Fake Claude CLI (handles claude + deepseek, slow hold, tool_use with secret redaction, resume inspection)
const fakeClaude = path.join(tmp, 'fake-claude.mjs');
fs.writeFileSync(fakeClaude, `
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.0.0-fake'); process.exit(0); }
const getArg = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };
const getAllArgs = (flag) => { const out = []; for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1]) out.push(args[i + 1]); return out; };
const sysPrompt = getArg('--append-system-prompt');
const resume = getArg('--resume');
const addDirs = getAllArgs('--add-dir');
const streamIn = args.includes('--input-format');

const handlePrompt = async (userPrompt) => {
  if (userPrompt.includes('SLOW_HOLD')) {
    await new Promise((r) => setTimeout(r, 1500));
  }
  if (userPrompt.includes('TRIGGER_ERROR_WITH_SECRET')) {
    process.stderr.write('boom leaked=' + (process.env.SECRET_API_TOKEN || '') + '\\n');
    process.exit(2);
  }
  if (userPrompt.includes('EMIT_TOOL_WITH_SECRET')) {
    console.log(JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6',
        content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'src/index.js', note: process.env.SECRET_API_TOKEN || '' } }],
      },
    }));
    console.log(JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'content ' + (process.env.SECRET_API_TOKEN || '') }] },
    }));
  }
  const payload = {
    provider: process.env.ANTHROPIC_BASE_URL ? 'deepseek-or-custom' : 'claude',
    cwd: process.cwd(),
    projTag: process.env.PROJ_TAG || '',
    secretTokenPresent: Boolean(process.env.SECRET_API_TOKEN),
    waProjectId: process.env.WA_PROJECT_ID || '',
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || '',
    resume,
    addDirs,
    hasActiveProjectBlock: sysPrompt.includes('PROJETO ATIVO:'),
    hasInstructions: sysPrompt.includes('REGRA_ALPHA_TEST') || sysPrompt.includes('REGRA_BETA_TEST'),
    sysPromptHasSecretName: sysPrompt.includes('SECRET_API_TOKEN'),
    sysPromptLeaksSecretVal: sysPrompt.includes('super-secret-value-9988') || sysPrompt.includes('alpha-secret-1111'),
    userPromptHasHandoff: userPrompt.includes('[Contexto da conversa'),
  };
  console.log(JSON.stringify({
    type: 'result',
    result: 'CLAUDE_JSON:' + JSON.stringify(payload),
    session_id: 'sess-cl-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    duration_ms: 15,
    num_turns: 1,
    total_cost_usd: 0.001,
    usage: { input_tokens: 10, output_tokens: 5 },
  }));
  process.exit(0);
};

if (streamIn) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (line) => {
    let txt = line;
    try { const j = JSON.parse(line); txt = j.message.content[0].text; } catch {}
    handlePrompt(txt);
  });
} else {
  handlePrompt(getArg('-p'));
}
`);

// Fake Antigravity CLI
const fakeAgy = path.join(tmp, 'fake-agy.mjs');
fs.writeFileSync(fakeAgy, `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.5.0-fake'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-4-argon\\n'); process.exit(0); }
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const addDirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--add-dir' && args[i + 1]) addDirs.push(args[i + 1]);
const payload = {
  provider: 'antigravity',
  cwd: process.cwd(),
  projTag: process.env.PROJ_TAG || '',
  waProjectId: process.env.WA_PROJECT_ID || '',
  addDirs,
  hasActiveProjectBlock: prompt.includes('PROJETO ATIVO:'),
  promptLeaksSecretVal: prompt.includes('super-secret-value-9988') || prompt.includes('alpha-secret-1111'),
};
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-1', init: { model: 'gemini-4-argon' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-1', status: 'SUCCESS', response: 'AGY_JSON:' + JSON.stringify(payload), num_turns: 1, duration_seconds: 0.1 } }));
process.exit(0);
`);

// Fake OpenCode CLI
const fakeOpenCode = path.join(tmp, 'fake-opencode.mjs');
fs.writeFileSync(fakeOpenCode, `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0-fake'); process.exit(0); }
if (args[0] === 'models') { console.log('opencode/nemotron-3.5-lightning-free'); process.exit(0); }
const dirIdx = args.indexOf('--dir');
const dirFlag = dirIdx >= 0 ? args[dirIdx + 1] : '';
const dashIdx = args.indexOf('--');
const prompt = dashIdx >= 0 ? args[dashIdx + 1] : '';
const payload = {
  provider: 'opencode',
  cwd: process.cwd(),
  dirFlag,
  projTag: process.env.PROJ_TAG || '',
  waProjectId: process.env.WA_PROJECT_ID || '',
  hasActiveProjectBlock: prompt.includes('PROJETO ATIVO:'),
  promptLeaksSecretVal: prompt.includes('super-secret-value-9988') || prompt.includes('alpha-secret-1111'),
};
console.log(JSON.stringify({ type: 'text', sessionID: 'oc-sess-1', part: { text: 'OC_JSON:' + JSON.stringify(payload) } }));
console.log(JSON.stringify({ type: 'step_finish', sessionID: 'oc-sess-1', part: { cost: 0, tokens: { input: 10, output: 5 } } }));
process.exit(0);
`);

// Fake Copilot CLI
const fakeCopilot = path.join(tmp, 'fake-copilot.mjs');
fs.writeFileSync(fakeCopilot, `
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.0.0-fake'); process.exit(0); }
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
const addDirs = [];
for (let i = 0; i < args.length; i++) if (args[i] === '--add-dir' && args[i + 1]) addDirs.push(args[i + 1]);
const payload = {
  provider: 'copilot',
  cwd: process.cwd(),
  projTag: process.env.PROJ_TAG || '',
  waProjectId: process.env.WA_PROJECT_ID || '',
  addDirs,
  hasActiveProjectBlock: prompt.includes('PROJETO ATIVO:'),
  promptLeaksSecretVal: prompt.includes('super-secret-value-9988') || prompt.includes('alpha-secret-1111'),
};
console.log(JSON.stringify({ type: 'session.start', data: { sessionId: 'cp-sess-1' } }));
console.log(JSON.stringify({ type: 'assistant.message', data: { model: 'auto', content: 'CP_JSON:' + JSON.stringify(payload) } }));
console.log(JSON.stringify({ type: 'result', sessionId: 'cp-sess-1', exitCode: 0 }));
process.exit(0);
`);

const PORT = 4231;
const WAHA_PORT = 4232;
const BYOM_PORT = 4233;
const TOKEN = 'tok-projects-test';

const waha = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
}).listen(WAHA_PORT);

// Fake OpenAI-compat server: runs run_bash (pwd + PROJ_TAG + WA_PROJECT_ID) and write_file relative to cwd
let byomLastSys = '';
const byom = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => (b += d));
  req.on('end', () => {
    const body = JSON.parse(b || '{}');
    const sysMsg = (body.messages || []).find((m) => m.role === 'system');
    if (sysMsg) byomLastSys = sysMsg.content || '';
    const toolMsgs = (body.messages || []).filter((m) => m.role === 'tool');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (!toolMsgs.length) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'tc-bash', type: 'function', function: { name: 'run_bash', arguments: JSON.stringify({ command: 'pwd && echo TAG=$PROJ_TAG && echo WP=$WA_PROJECT_ID' }) } },
              { id: 'tc-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ file_path: 'byom-marker.txt', content: 'written-in-project' }) } },
            ],
          },
        }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }));
    } else {
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'BYOM_RESULT:' + JSON.stringify({ toolOutputs: toolMsgs.map((m) => m.content) }) } }],
        usage: { prompt_tokens: 30, completion_tokens: 15 },
      }));
    }
  });
}).listen(BYOM_PORT);

const bridge = spawn(process.execPath, [bridgePath], {
  env: {
    ...process.env,
    BRIDGE_IMPORT_ONLY: '0',
    HOME: tmp,
    CLAUDE_WORKDIR: workdir,
    DATA_DIR: dataDir,
    PORT: String(PORT),
    WAHA_URL: 'http://127.0.0.1:' + WAHA_PORT,
    BRIDGE_ADMIN_TOKEN: TOKEN,
    VAULT_KEY: 'test-vault-key-projects',
    ALLOWED_NUMBERS: '5511999990000',
    STARTUP_NOTICE: 'false',
    BRIDGE_AUTO_TITLE: 'off',
    AI_MEMORY: 'off',
    WACALLS_ENABLED: '0',
    CLAUDE_BIN: fakeClaude,
    AGY_BIN: fakeAgy,
    OPENCODE_BIN: fakeOpenCode,
    COPILOT_BIN: fakeCopilot,
    GH_BIN: fakeGh,
    DEEPSEEK_API_KEY: 'ds-fake-key-1234',
    DEEPSEEK_ANTHROPIC_URL: 'https://api.deepseek.com/anthropic',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bridgeLogs = '';
bridge.stdout.on('data', (d) => { bridgeLogs += d; });
bridge.stderr.on('data', (d) => { bridgeLogs += d; });

const api = async (method, p, body) => {
  const isAdmin = p.startsWith('/admin/');
  const r = await fetch('http://127.0.0.1:' + PORT + p, {
    method,
    headers: {
      ...(isAdmin ? { Authorization: 'Bearer ' + TOKEN } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
};

const sendAndWait = async (chatId, text) => {
  const before = (await api('GET', '/admin/web/' + chatId.slice(4) + '/messages')).json.messages.length;
  const r = await api('POST', '/admin/web/' + chatId.slice(4) + '/messages', { text });
  check('web message accepted for ' + chatId, r.status === 202, r);
  const done = await until(async () => {
    const msgs = (await api('GET', '/admin/web/' + chatId.slice(4) + '/messages')).json.messages;
    if (msgs.length >= before + 2 && msgs[msgs.length - 1].role === 'assistant') return msgs[msgs.length - 1];
    return null;
  }, 15000);
  check('assistant replied for ' + text.slice(0, 30), Boolean(done), { chatId, bridgeLogs: bridgeLogs.slice(-1000) });
  return done;
};

try {
  const healthy = await until(async () => {
    try { return (await fetch('http://127.0.0.1:' + PORT + '/health')).ok; } catch { return false; }
  }, 10000);
  check('bridge started and /health is ok', Boolean(healthy), bridgeLogs);

  // Configure BYOM + create a specialist bot for delegation tests
  await api('PUT', '/admin/settings', {
    openaiCompat: { enabled: true, baseUrl: 'http://127.0.0.1:' + BYOM_PORT, defaultModel: 'fake-byom', models: ['fake-byom'] },
  });
  const botRes = await api('POST', '/admin/bots', { name: 'Especialista', emoji: '🧪', description: 'Bot especialista para testes' });
  check('created specialist bot', botRes.status === 200 && botRes.json.id === 'especialista', botRes);

  // ---------- 3. workspace-dirs ----------
  const wsDirs1 = await api('GET', '/admin/projects/workspace-dirs');
  check('GET /admin/projects/workspace-dirs returns eligible dirs excluding hidden/inbox/projects/node_modules',
    wsDirs1.status === 200
    && Array.isArray(wsDirs1.json.dirs)
    && wsDirs1.json.dirs.some((d) => d.name === 'existing-repo' && d.isGit === true && d.linkedProjectId === null)
    && wsDirs1.json.dirs.some((d) => d.name === 'plain-folder' && d.isGit === false && d.linkedProjectId === null)
    && !wsDirs1.json.dirs.some((d) => ['.hidden-dir', 'node_modules', 'inbox', 'projects'].includes(d.name)),
    wsDirs1.json);

  // ---------- 4. Anti path-traversal & symlinks ----------
  for (const badPath of ['../outside', outsideDir, 'escape-link', '.', workdir, 'inbox', 'inbox/sub', 'projects']) {
    const r = await api('POST', '/admin/projects', { name: 'Bad', mode: 'existing', workdir: badPath });
    check('anti path-traversal rejects existing workdir=' + badPath, r.status === 400, r);
  }
  const missingExisting = await api('POST', '/admin/projects', { name: 'Missing', mode: 'existing', workdir: 'does-not-exist' });
  check('mode=existing returns 404 for nonexistent dir', missingExisting.status === 404, missingExisting);

  // ---------- 5. CRUD: mode=local, mode=existing, mode=github ----------
  const projAlpha = await api('POST', '/admin/projects', {
    name: 'Projeto Alpha',
    slug: 'proj-alpha',
    description: 'Projeto local de teste',
    emoji: '🚀',
    color: '#ff9f0a',
    mode: 'local',
    initGit: true,
    instructions: 'REGRA_ALPHA_TEST: sempre validar tudo.',
    defaultBot: 'especialista',
    defaultProvider: 'claude',
  });
  check('POST /admin/projects (local + initGit) creates project in WORKDIR/projects/proj-alpha',
    projAlpha.status === 201
    && projAlpha.json.id === 'proj-alpha'
    && projAlpha.json.canDeleteFiles === true
    && projAlpha.json.exists === true
    && projAlpha.json.workdirRel === path.join('projects', 'proj-alpha')
    && fs.existsSync(path.join(projAlpha.json.workdir, '.git')),
    projAlpha.json);

  const projBeta = await api('POST', '/admin/projects', {
    name: 'Projeto Beta',
    slug: 'proj-beta',
    mode: 'local',
    instructions: 'REGRA_BETA_TEST: modo beta.',
  });
  check('POST /admin/projects (local) creates proj-beta', projBeta.status === 201 && projBeta.json.id === 'proj-beta', projBeta);

  const projExisting = await api('POST', '/admin/projects', {
    mode: 'existing',
    workdir: 'existing-repo',
  });
  check('POST /admin/projects (existing) auto-detects GitHub remote, branch & sets canDeleteFiles=false',
    projExisting.status === 201
    && projExisting.json.id === 'existing-repo'
    && projExisting.json.canDeleteFiles === false
    && projExisting.json.repo && projExisting.json.repo.fullName === 'cpracideli/existing-repo'
    && projExisting.json.repo.branch === 'main',
    projExisting.json);

  const dupWorkdir = await api('POST', '/admin/projects', { name: 'Dup', slug: 'dup-existing', mode: 'existing', workdir: 'existing-repo' });
  check('duplicate workdir returns 409 Conflict', dupWorkdir.status === 409, dupWorkdir);

  const wsDirs2 = await api('GET', '/admin/projects/workspace-dirs');
  check('workspace-dirs marks existing-repo with linkedProjectId',
    wsDirs2.json.dirs.find((d) => d.name === 'existing-repo')?.linkedProjectId === 'existing-repo',
    wsDirs2.json);

  // GitHub repos listing + clone
  const ghList = await api('GET', '/admin/projects/github/repos');
  check('GET /admin/projects/github/repos returns repos and marks linkedProjectId',
    ghList.status === 200
    && ghList.json.authenticated === true
    && ghList.json.repos.length === 2
    && ghList.json.repos.find((r) => r.fullName === 'cpracideli/existing-repo')?.linkedProjectId === 'existing-repo'
    && ghList.json.repos.find((r) => r.fullName === 'cpracideli/demo-repo')?.linkedProjectId === null,
    ghList.json);

  const ghFiltered = await api('GET', '/admin/projects/github/repos?q=demo');
  check('GET /admin/projects/github/repos?q=demo filters results',
    ghFiltered.status === 200 && ghFiltered.json.repos.length === 1 && ghFiltered.json.repos[0].name === 'demo-repo',
    ghFiltered.json);

  const projGh = await api('POST', '/admin/projects', {
    mode: 'github',
    repo: 'cpracideli/demo-repo',
    branch: 'main',
    slug: 'demo-repo',
  });
  check('POST /admin/projects (github) clones repo via gh and sets repo metadata',
    projGh.status === 201
    && projGh.json.id === 'demo-repo'
    && projGh.json.canDeleteFiles === true
    && projGh.json.repo && projGh.json.repo.fullName === 'cpracideli/demo-repo'
    && projGh.json.repo.branch === 'main'
    && fs.existsSync(path.join(projGh.json.workdir, 'app.txt')),
    projGh.json);

  // PATCH immutability & validation
  const patchOk = await api('PATCH', '/admin/projects/proj-alpha', {
    name: 'Projeto Alpha Editado',
    pinned: true,
    workdir: '/tmp/hack',
  });
  check('PATCH updates mutable fields and ignores immutable workdir',
    patchOk.status === 200
    && patchOk.json.name === 'Projeto Alpha Editado'
    && patchOk.json.pinned === true
    && patchOk.json.workdir === projAlpha.json.workdir,
    patchOk.json);

  const patchBadBot = await api('PATCH', '/admin/projects/proj-alpha', { defaultBot: 'bot-inexistente' });
  check('PATCH rejects invalid defaultBot with 400', patchBadBot.status === 400, patchBadBot);

  const listAll = await api('GET', '/admin/projects');
  check('GET /admin/projects sorts pinned first and lists all 4 projects',
    listAll.status === 200 && listAll.json.length === 4 && listAll.json[0].id === 'proj-alpha',
    listAll.json);

  const ov = await api('GET', '/admin/overview');
  check('GET /admin/overview includes projects count', ov.status === 200 && ov.json.projects === 4, ov.json);

  // Local read-only routes
  const localProjs = await api('GET', '/projects');
  const localProjOne = await api('GET', '/projects/proj-alpha');
  check('local GET /projects and GET /projects/:id work read-only',
    localProjs.status === 200 && localProjs.json.length === 4 && localProjOne.status === 200 && localProjOne.json.id === 'proj-alpha');

  // ---------- 6. Env vars: blocklist, PUT, import, DELETE, encryption at rest, zero leakage ----------
  for (const blockedKey of ['PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'WA_CHAT_ID', 'ANTHROPIC_BASE_URL', 'BRIDGE_SECRET', '123BAD']) {
    const r = await api('PUT', '/admin/projects/proj-alpha/env', { key: blockedKey, value: 'bad' });
    check('PUT /env rejects dangerous/invalid key ' + blockedKey + ' with 400', r.status === 400, r);
  }

  const putEnvAlpha = await api('PUT', '/admin/projects/proj-alpha/env', {
    vars: { PROJ_TAG: 'alpha-secret-1111', CUSTOM_FLAG: 'enabled' },
  });
  check('PUT /env stores valid vars and returns masked hints only',
    putEnvAlpha.status === 200
    && putEnvAlpha.json.saved.length === 2
    && !putEnvAlpha.text.includes('alpha-secret-1111')
    && putEnvAlpha.json.items.some((x) => x.key === 'PROJ_TAG' && x.hint === '••••1111'),
    putEnvAlpha.json);

  const importRes = await api('POST', '/admin/projects/proj-alpha/env/import', {
    content: '# header\nexport SECRET_API_TOKEN="super-secret-value-9988"\nPATH=/evil\nLD_PRELOAD=/bad.so\n123BAD=x\n',
    replace: false,
  });
  check('POST /env/import separates imported, blocked and invalid without aborting batch',
    importRes.status === 200
    && importRes.json.imported.includes('SECRET_API_TOKEN')
    && importRes.json.blocked.includes('PATH')
    && importRes.json.blocked.includes('LD_PRELOAD')
    && importRes.json.invalid.includes('123BAD')
    && !importRes.text.includes('super-secret-value-9988'),
    importRes.json);

  const importEmptyReplace = await api('POST', '/admin/projects/proj-alpha/env/import', {
    content: 'PATH=/only-blocked\n',
    replace: true,
  });
  check('POST /env/import replace=true with 0 valid returns 400 and keeps existing vars',
    importEmptyReplace.status === 400
    && (await api('GET', '/admin/projects/proj-alpha/env')).json.items.length === 3,
    importEmptyReplace.json);

  const delEnv = await api('DELETE', '/admin/projects/proj-alpha/env/CUSTOM_FLAG');
  check('DELETE /env/:key removes variable', delEnv.status === 200 && delEnv.json.items.length === 2, delEnv.json);

  await api('PUT', '/admin/projects/proj-beta/env', { key: 'PROJ_TAG', value: 'beta-secret-2222' });

  // Verify encryption at rest & zero plaintext in projects.json / state.db / GET endpoints
  const envFilePath = path.join(dataDir, 'project-envs.json');
  const envFileRaw = fs.readFileSync(envFilePath, 'utf8');
  const envFileJson = JSON.parse(envFileRaw);
  const envFileMode = fs.statSync(envFilePath).mode & 0o777;
  const projectsFileRaw = fs.readFileSync(path.join(dataDir, 'projects.json'), 'utf8');
  const stateDbBuf = fs.existsSync(path.join(dataDir, 'state.db')) ? fs.readFileSync(path.join(dataDir, 'state.db')).toString('latin1') : '';
  check('at-rest encryption: project-envs.json uses AES-256-GCM (_enc:1), mode 0600, no plaintext',
    envFileJson._enc === 1
    && envFileJson.alg === 'aes-256-gcm'
    && envFileMode === 0o600
    && !envFileRaw.includes('super-secret-value-9988')
    && !envFileRaw.includes('alpha-secret-1111'),
    { alg: envFileJson.alg, mode: envFileMode.toString(8) });
  check('projects.json and state.db contain ZERO env values in plaintext',
    !projectsFileRaw.includes('super-secret-value-9988')
    && !projectsFileRaw.includes('alpha-secret-1111')
    && !stateDbBuf.includes('super-secret-value-9988')
    && !stateDbBuf.includes('alpha-secret-1111'));
  check('GET /admin/projects & /env never leak secret values',
    !(await api('GET', '/admin/projects')).text.includes('super-secret-value-9988')
    && !(await api('GET', '/admin/projects/proj-alpha/env')).text.includes('super-secret-value-9988'));

  // ---------- 7. Multi-provider execution + isolation + traces + redaction ----------
  const chatAlphaRes = await api('POST', '/admin/web', { title: 'Chat Alpha', projectId: 'proj-alpha' });
  check('POST /admin/web with projectId applies defaultBot/defaultProvider and populates chatView.project (with branch & envCount)',
    chatAlphaRes.status === 200
    && chatAlphaRes.json.projectId === 'proj-alpha'
    && chatAlphaRes.json.bot === 'especialista'
    && chatAlphaRes.json.provider === 'claude'
    && chatAlphaRes.json.project
    && chatAlphaRes.json.project.id === 'proj-alpha'
    && chatAlphaRes.json.project.envCount === 2
    && typeof chatAlphaRes.json.project.branch === 'string',
    chatAlphaRes.json);
  const chatAlphaId = chatAlphaRes.json.id;

  const chatBadProj = await api('POST', '/admin/web', { title: 'Bad', projectId: 'nope' });
  check('POST /admin/web with nonexistent projectId returns 404', chatBadProj.status === 404, chatBadProj);

  const chatGlobalRes = await api('POST', '/admin/web', { title: 'Chat Global' });
  const chatGlobalId = chatGlobalRes.json.id;

  const chatsAlphaOnly = await api('GET', '/admin/chats?projectId=proj-alpha');
  const chatsNoneOnly = await api('GET', '/admin/chats?projectId=none');
  check('GET /admin/chats?projectId= filters properly (specific & none)',
    chatsAlphaOnly.json.length === 1 && chatsAlphaOnly.json[0].id === chatAlphaId
    && chatsNoneOnly.json.some((c) => c.id === chatGlobalId)
    && !chatsNoneOnly.json.some((c) => c.id === chatAlphaId),
    { alpha: chatsAlphaOnly.json.length, none: chatsNoneOnly.json.length });

  // 7a. Claude + tool_use trace + secret redaction
  const clMsg = await sendAndWait(chatAlphaId, 'EMIT_TOOL_WITH_SECRET check claude');
  const clData = JSON.parse(clMsg.text.replace(/^CLAUDE_JSON:/, ''));
  check('claude runs in project cwd with env, WA_PROJECT_ID, --add-dir INBOX, active project prompt & zero secret leak in prompt',
    clData.cwd === projAlpha.json.workdir
    && clData.projTag === 'alpha-secret-1111'
    && clData.secretTokenPresent === true
    && clData.waProjectId === 'proj-alpha'
    && clData.addDirs.includes(path.join(workdir, 'inbox'))
    && clData.hasActiveProjectBlock === true
    && clData.hasInstructions === true
    && clData.sysPromptHasSecretName === true
    && clData.sysPromptLeaksSecretVal === false,
    clData);

  // Verify trace has projectId, projectName, project-relative file path resolved & secret redacted
  const tracesList = (await api('GET', '/admin/traces?chatId=' + encodeURIComponent(chatAlphaId))).json;
  const latestTrace = tracesList.traces && tracesList.traces[0];
  const traceDet = latestTrace ? (await api('GET', '/admin/traces/' + latestTrace.id)).json : null;
  check('trace includes projectId/projectName, resolves files relative to project workdir, and redacts project env values',
    Boolean(traceDet)
    && traceDet.projectId === 'proj-alpha'
    && traceDet.projectName === 'Projeto Alpha Editado'
    && traceDet.files.includes(path.join(projAlpha.json.workdir, 'src', 'index.js'))
    && !JSON.stringify(traceDet).includes('super-secret-value-9988')
    && JSON.stringify(traceDet).includes('[ENV:SECRET_API_TOKEN]'),
    traceDet);

  // Verify error output from runner also redacts project env value
  const errChat = (await api('POST', '/admin/web', { title: 'Err Test', projectId: 'proj-alpha', provider: 'claude' })).json.id;
  const errMsg = await sendAndWait(errChat, 'TRIGGER_ERROR_WITH_SECRET');
  check('runner error output redacts project env secret value',
    !errMsg.text.includes('super-secret-value-9988') && errMsg.text.includes('[ENV:SECRET_API_TOKEN]'),
    errMsg.text);

  // 7b. Antigravity
  const agyChat = (await api('POST', '/admin/web', { title: 'Agy', projectId: 'proj-alpha', provider: 'antigravity' })).json.id;
  const agyMsg = await sendAndWait(agyChat, 'hello agy');
  const agyData = JSON.parse(agyMsg.text.replace(/^AGY_JSON:/, ''));
  check('antigravity runs in project cwd with env, WA_PROJECT_ID, --add-dir INBOX & prompt without secret leak',
    agyData.cwd === projAlpha.json.workdir
    && agyData.projTag === 'alpha-secret-1111'
    && agyData.waProjectId === 'proj-alpha'
    && agyData.addDirs.includes(path.join(workdir, 'inbox'))
    && agyData.hasActiveProjectBlock === true
    && agyData.promptLeaksSecretVal === false,
    agyData);

  // 7c. OpenCode
  const ocChat = (await api('POST', '/admin/web', { title: 'OC', projectId: 'proj-alpha', provider: 'opencode' })).json.id;
  const ocMsg = await sendAndWait(ocChat, 'hello opencode');
  const ocData = JSON.parse(ocMsg.text.replace(/^OC_JSON:/, ''));
  check('opencode runs with --dir and cwd set to project workdir + env + prompt',
    ocData.cwd === projAlpha.json.workdir
    && ocData.dirFlag === projAlpha.json.workdir
    && ocData.projTag === 'alpha-secret-1111'
    && ocData.waProjectId === 'proj-alpha'
    && ocData.hasActiveProjectBlock === true
    && ocData.promptLeaksSecretVal === false,
    ocData);

  // 7d. Copilot
  const cpChat = (await api('POST', '/admin/web', { title: 'CP', projectId: 'proj-alpha', provider: 'copilot' })).json.id;
  const cpMsg = await sendAndWait(cpChat, 'hello copilot');
  const cpData = JSON.parse(cpMsg.text.replace(/^CP_JSON:/, ''));
  check('copilot runs in project cwd with env, WA_PROJECT_ID & prompt',
    cpData.cwd === projAlpha.json.workdir
    && cpData.projTag === 'alpha-secret-1111'
    && cpData.waProjectId === 'proj-alpha'
    && cpData.addDirs.includes(path.join(workdir, 'inbox'))
    && cpData.hasActiveProjectBlock === true
    && cpData.promptLeaksSecretVal === false,
    cpData);

  // 7e. DeepSeek (must keep ANTHROPIC_BASE_URL pointing to DeepSeek + project cwd & env)
  const dsChat = (await api('POST', '/admin/web', { title: 'DS', projectId: 'proj-alpha', provider: 'deepseek' })).json.id;
  const dsMsg = await sendAndWait(dsChat, 'hello deepseek');
  const dsData = JSON.parse(dsMsg.text.replace(/^CLAUDE_JSON:/, ''));
  check('deepseek runs in project cwd with project env while preserving ANTHROPIC_BASE_URL',
    dsData.cwd === projAlpha.json.workdir
    && dsData.projTag === 'alpha-secret-1111'
    && dsData.waProjectId === 'proj-alpha'
    && dsData.anthropicBaseUrl === 'https://api.deepseek.com/anthropic',
    dsData);

  // 7f. OpenAI-compat (BYOM) internal tools run in project cwd with project env
  const byomChat = (await api('POST', '/admin/web', { title: 'BYOM', projectId: 'proj-alpha', provider: 'openai_compat' })).json.id;
  const byomMsg = await sendAndWait(byomChat, 'hello byom');
  const byomData = JSON.parse(byomMsg.text.replace(/^BYOM_RESULT:/, ''));
  check('openai_compat tools (run_bash + write_file) run in project cwd with env & redacted output',
    byomData.toolOutputs[0].includes(projAlpha.json.workdir)
    && byomData.toolOutputs[0].includes('WP=proj-alpha')
    && byomData.toolOutputs[0].includes('[ENV:PROJ_TAG]')
    && !byomData.toolOutputs[0].includes('alpha-secret-1111')
    && fs.existsSync(path.join(projAlpha.json.workdir, 'byom-marker.txt'))
    && byomLastSys.includes('PROJETO ATIVO:')
    && !byomLastSys.includes('alpha-secret-1111'),
    byomData);

  // 7g. Isolation between projects & global chat
  const betaChat = (await api('POST', '/admin/web', { title: 'Chat Beta', projectId: 'proj-beta', provider: 'claude' })).json.id;
  const betaMsg = await sendAndWait(betaChat, 'check beta isolation');
  const betaData = JSON.parse(betaMsg.text.replace(/^CLAUDE_JSON:/, ''));
  check('proj-beta is isolated from proj-alpha env vars',
    betaData.cwd === projBeta.json.workdir
    && betaData.projTag === 'beta-secret-2222'
    && betaData.secretTokenPresent === false
    && betaData.waProjectId === 'proj-beta',
    betaData);

  const globalMsg = await sendAndWait(chatGlobalId, 'check global clean');
  const globalData = JSON.parse(globalMsg.text.replace(/^CLAUDE_JSON:/, ''));
  check('global chat has no project env leakage and runs in WORKDIR',
    globalData.cwd === fs.realpathSync(workdir)
    && globalData.projTag === ''
    && globalData.waProjectId === ''
    && globalData.hasActiveProjectBlock === false,
    globalData);

  // ---------- 8. Switching project on chat (409 while running, reset sessions + keep transcript handoff), fork & delegation ----------
  // Start slow run on chatAlphaId and try switching project -> must 409
  await api('POST', '/admin/web/' + chatAlphaId.slice(4) + '/messages', { text: 'SLOW_HOLD wait' });
  const isRunningNow = await until(async () => {
    const ov2 = (await api('GET', '/admin/overview')).json;
    return ov2.running.some((x) => x.chatId === chatAlphaId);
  }, 5000);
  check('slow run is active on chatAlphaId', Boolean(isRunningNow));
  const switchWhileRunning = await api('PATCH', '/admin/chats/' + encodeURIComponent(chatAlphaId), { projectId: 'proj-beta' });
  check('PATCH /admin/chats/:id changing projectId while running returns 409', switchWhileRunning.status === 409, switchWhileRunning);

  // Wait for slow run to finish
  await until(async () => {
    const ov2 = (await api('GET', '/admin/overview')).json;
    return !ov2.running.some((x) => x.chatId === chatAlphaId);
  }, 10000);

  const beforeSwitchChat = (await api('GET', '/admin/web/' + chatAlphaId.slice(4) + '/messages')).json.chat;
  check('chatAlphaId had an active claude session before switch', Boolean(beforeSwitchChat.session));

  const switchOk = await api('PATCH', '/admin/chats/' + encodeURIComponent(chatAlphaId), { projectId: 'proj-beta' });
  check('PATCH /admin/chats/:id switches project when idle and clears SESSION_KEYS',
    switchOk.status === 200
    && switchOk.json.projectId === 'proj-beta'
    && switchOk.json.session === '',
    switchOk.json);

  const afterSwitchMsg = await sendAndWait(chatAlphaId, 'after switch to beta');
  const afterSwitchData = JSON.parse(afterSwitchMsg.text.replace(/^CLAUDE_JSON:/, ''));
  check('turn after project switch starts fresh CLI session in new cwd with transcript handoff',
    afterSwitchData.cwd === projBeta.json.workdir
    && afterSwitchData.projTag === 'beta-secret-2222'
    && afterSwitchData.resume === ''
    && afterSwitchData.userPromptHasHandoff === true,
    afterSwitchData);

  // Fork inherits projectId
  const forkRes = await api('POST', '/admin/web/' + chatAlphaId.slice(4) + '/fork', {});
  check('forkWebChat inherits projectId from source chat',
    forkRes.status === 200 && forkRes.json.chat.projectId === 'proj-beta',
    forkRes.json);

  // Delegation inherits projectId from caller chat (chatAlphaId is now on proj-beta with bot 'especialista', delegate to 'default')
  const askRes = await api('POST', '/bots/default/ask', { from: chatAlphaId, question: 'delegated check', wait: 15 });
  check('delegation /bots/:id/ask succeeds', askRes.status === 200 && askRes.json.status === 'done', askRes.json);
  const delegData = JSON.parse(askRes.json.answer.replace(/^CLAUDE_JSON:/, ''));
  check('delegation inherits projectId, cwd and project envs from caller chat',
    delegData.cwd === projBeta.json.workdir
    && delegData.projTag === 'beta-secret-2222'
    && delegData.waProjectId === 'proj-beta',
    delegData);

  // ---------- 9. git-status & sync ----------
  const gs1 = await api('GET', '/admin/projects/demo-repo/git-status');
  check('GET /git-status reports clean git repo with branch and lastCommit',
    gs1.status === 200
    && gs1.json.isGit === true
    && gs1.json.branch === 'main'
    && gs1.json.dirty === false
    && gs1.json.lastCommit && gs1.json.lastCommit.message === 'initial bare commit',
    gs1.json);

  // Push a new commit to bare origin from seedClone
  fs.writeFileSync(path.join(seedClone, 'app.txt'), 'v2\n');
  git(seedClone, ['add', '.']);
  git(seedClone, ['commit', '-m', 'upstream v2']);
  git(seedClone, ['push', 'origin', 'main']);

  const syncClean = await api('POST', '/admin/projects/demo-repo/sync', {});
  check('POST /sync pulls clean upstream commit (200) and updates lastSyncedAt',
    syncClean.status === 200
    && syncClean.json.ok === true
    && syncClean.json.status.lastCommit.message === 'upstream v2'
    && fs.readFileSync(path.join(projGh.json.workdir, 'app.txt'), 'utf8').trim() === 'v2',
    syncClean.json);

  // Dirty local file -> sync without autostash must 409
  fs.writeFileSync(path.join(projGh.json.workdir, 'app.txt'), 'local-dirty-edit\n');
  const gsDirty = await api('GET', '/admin/projects/demo-repo/git-status');
  check('GET /git-status detects dirty working tree', gsDirty.json.dirty === true && gsDirty.json.changed === 1, gsDirty.json);

  const syncDirtyNoStash = await api('POST', '/admin/projects/demo-repo/sync', { autostash: false });
  check('POST /sync rejects dirty repo without autostash (409)', syncDirtyNoStash.status === 409, syncDirtyNoStash);

  // Another upstream commit on a different file + sync with autostash=true -> 200 and preserves local edit
  fs.writeFileSync(path.join(seedClone, 'extra.txt'), 'extra v3\n');
  git(seedClone, ['add', '.']);
  git(seedClone, ['commit', '-m', 'upstream extra v3']);
  git(seedClone, ['push', 'origin', 'main']);

  const syncAutostash = await api('POST', '/admin/projects/demo-repo/sync', { autostash: true });
  check('POST /sync with autostash=true succeeds (200) and keeps local dirty edit',
    syncAutostash.status === 200
    && syncAutostash.json.ok === true
    && fs.existsSync(path.join(projGh.json.workdir, 'extra.txt'))
    && fs.readFileSync(path.join(projGh.json.workdir, 'app.txt'), 'utf8').trim() === 'local-dirty-edit',
    syncAutostash.json);

  // Malicious branch names rejected with 400
  for (const badBranch of ['-u', '--exec=sh', 'a..b', 'main@{0}']) {
    const r = await api('POST', '/admin/projects/demo-repo/sync', { branch: badBranch });
    check('POST /sync rejects malicious branch "' + badBranch + '" with 400', r.status === 400, r);
  }

  // Clean working tree and switch to dev branch via sync
  git(projGh.json.workdir, ['checkout', '--', 'app.txt']);
  const syncBranch = await api('POST', '/admin/projects/demo-repo/sync', { branch: 'dev' });
  check('POST /sync switches to valid branch dev when clean',
    syncBranch.status === 200
    && syncBranch.json.status.branch === 'dev'
    && fs.existsSync(path.join(projGh.json.workdir, 'dev.txt')),
    syncBranch.json);

  // ---------- 10. DELETE rules (existing deleteFiles=1 forbidden, projects/ deleteFiles=1 allowed + detaches chats) ----------
  const delExistingWithFiles = await api('DELETE', '/admin/projects/existing-repo?deleteFiles=1');
  check('DELETE ?deleteFiles=1 on mode=existing project returns 400 and preserves directory',
    delExistingWithFiles.status === 400 && fs.existsSync(existingGitDir),
    delExistingWithFiles);

  const delExistingSafe = await api('DELETE', '/admin/projects/existing-repo');
  check('DELETE without deleteFiles removes project metadata and preserves directory',
    delExistingSafe.status === 200 && delExistingSafe.json.filesDeleted === false && fs.existsSync(existingGitDir),
    delExistingSafe.json);

  const delBetaWithFiles = await api('DELETE', '/admin/projects/proj-beta?deleteFiles=1');
  check('DELETE ?deleteFiles=1 on projects/ child deletes folder and detaches chats',
    delBetaWithFiles.status === 200
    && delBetaWithFiles.json.filesDeleted === true
    && delBetaWithFiles.json.detachedChats >= 2
    && !fs.existsSync(projBeta.json.workdir),
    delBetaWithFiles.json);

  const chatAfterDel = (await api('GET', '/admin/web/' + chatAlphaId.slice(4) + '/messages')).json.chat;
  check('deleted project detached from previously linked chat', chatAfterDel.projectId === '' && chatAfterDel.project === null, chatAfterDel);

  console.log('\nALL PROJECTS TESTS PASSED (' + okCount + ' assertions)');
} finally {
  try { bridge.kill('SIGTERM'); } catch {}
  try { waha.close(); } catch {}
  try { byom.close(); } catch {}
  fs.rmSync(unitTmp, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}
