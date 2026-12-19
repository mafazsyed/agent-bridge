// Opt-in. Creates real native chats in a disposable project, never uses existing chats as test subjects.
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { query, renameSession } from '@anthropic-ai/claude-agent-sdk';
import { client, methods } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AntigravityClient, agyArguments } from '../dist/antigravity-client.js';
import { config } from '../dist/config.js';

if (process.env.AGENT_BRIDGE_LIVE !== '1' || Number(process.env.AGENT_BRIDGE_DELEGATION_DEPTH ?? 0) !== 0) throw new Error('Run explicitly with AGENT_BRIDGE_LIVE=1 as a top-level host.');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-native-live-')));
const settings = config(false);
const profile = process.env.AGENT_BRIDGE_LIVE_AGY_PROFILE;
if (profile && readFileSync(join(profile, '.bridge-acceptance-profile'), 'utf8').trim() !== 'agent-bridge-acp-test') throw new Error('Use an isolated Antigravity profile.');
const agyGeminiDir = profile ?? join(root, 'gemini');
mkdirSync(agyGeminiDir, { recursive: true });
const host = new Client({ name: 'native-acceptance', version: '1' });
const env = { ...process.env, AGENT_BRIDGE_HOME: join(root, 'ledger'), AGENT_BRIDGE_TEST_ISOLATE_NATIVE_CONFIG: '1',
  AGENT_BRIDGE_AGY_GEMINI_DIR: agyGeminiDir };
const transport = new StdioClientTransport({ command: process.execPath, args: [resolve('dist/cli.js'), 'mcp'], env });
async function call(name, args) {
  const result = await host.callTool({ name, arguments: args });
  if (result.isError) throw Object.assign(new Error(result.content[0].text), JSON.parse(result.content[0].text));
  return result.structuredContent.result;
}

async function seed(runtime, cwd, prompt) {
  if (runtime === 'codex') {
    const lines = execFileSync(settings.codexExecutable, ['exec', '--json', '--ignore-user-config', '--skip-git-repo-check',
      '--sandbox', 'read-only', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'model_reasoning_effort="low"', '-'], {
      cwd, input: prompt, encoding: 'utf8', timeout: 90000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.ok(lines.some(e => e.type === 'turn.completed'), 'Codex seed did not complete');
    return lines.find(e => e.type === 'thread.started').thread_id;
  }
  if (runtime === 'claude') {
    const q = query({ prompt, options: { cwd, model: 'sonnet', effort: 'low', tools: [], settingSources: [],
      strictMcpConfig: true, persistSession: true, pathToClaudeCodeExecutable: settings.executable, maxTurns: 2 } });
    let id;
    try {
      for await (const event of q) if (event.type === 'result') {
        assert.equal(event.is_error, false, event.result?.slice(0, 200)); id = event.session_id;
      }
    } finally { q.close(); }
    await renameSession(id, 'Native acceptance ' + id.slice(0, 8), { dir: cwd });
    return id;
  }
  const rpc = new AntigravityClient(settings.agyExecutable, cwd, client(), { args: agyArguments({ agyGeminiDir, isolateNativeConfig: true }) });
  const opts = { cancellationSignal: AbortSignal.timeout(90_000), stopWaitingOnCancel: true };
  try {
    await rpc.initialize(opts.cancellationSignal);
    const { sessionId } = await rpc.agent.request(methods.agent.session.new, { cwd, mcpServers: [] }, opts);
    const result = await rpc.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: prompt }] }, opts);
    assert.equal(result.stopReason, 'end_turn');
    await rpc.agent.request(methods.agent.session.close, { sessionId }, opts);
    return sessionId;
  } finally { await rpc.close(); }
}

async function test(runtime) {
  const cwd = join(root, 'test project ' + runtime);
  mkdirSync(cwd);
  const write = process.env.AGENT_BRIDGE_LIVE_WRITE === '1';
  if (write) {
    const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args], { cwd });
    git('init', '-q');
    git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'initial');
    writeFileSync(join(cwd, 'snapshot.txt'), 'original');
  }
  const marker = 'CODE' + randomUUID().replaceAll('-', '').slice(0, 10);
  const nativeId = await seed(runtime, cwd, 'Remember this case-sensitive test code: ' + marker + '. Reply with only that code. No tools.');
  assert.ok(nativeId);
  console.log(runtime, 'native seed', nativeId);
  const target = { runtime, cwd, nativeId };
  const search = async query => (await call('search_native_conversations', { runtime, cwd, query })).conversations.find(t => t.nativeId === nativeId);
  let found;
  for (let i = 0; i < 4 && !found; i++) { found = await search(); if (!found) await delay(1000); }
  assert.ok(found?.title, 'missing title or search match');
  assert.equal(found.conversationId, null);
  assert.equal((await search(found.title.slice(0, 32).toUpperCase()))?.nativeId, nativeId);
  await assert.rejects(call('read_native_conversation', { ...target, cwd: root }));
  const history = async () => {
    const messages = [];
    let cursor;
    do {
      const page = await call('read_native_conversation', { ...target, cursor, limit: 2 });
      messages.unshift(...page.messages);
      assert.ok(!cursor || cursor !== page.nextCursor);
      cursor = page.nextCursor;
    } while (cursor);
    return messages;
  };
  const first = await history();
  assert.ok(first.some(m => m.role === 'user' && m.text.includes(marker)), 'missing original user message');
  assert.ok(first.some(m => m.role === 'assistant' && m.text.includes(marker)), 'missing original assistant message');
  console.log(runtime, 'search/read/identity passed');
  const options = runtime === 'claude' ? { model: 'sonnet', effort: 'low' } : runtime === 'codex' ? { effort: 'low' } : {};
  for (const action of ['fork', 'resume']) {
    const input = { ...target, ...options, action, prompt: 'Reply with only the exact case-sensitive test code from my first message. No tools.',
      ...(write ? { mode: 'write', ...(action === 'resume' ? { allowInPlace: true } : {}) } : {}),
      requestKey: runtime + action, timeoutSeconds: 95 };
    if (runtime === 'antigravity' && action === 'fork') {
      await assert.rejects(call('start_native_run', input), { error: 'fork_unsupported' });
      continue;
    }
    const job = await call('start_native_run', input);
    assert.equal((await call('start_native_run', input)).run.id, job.run.id);
    let result;
    for (let i = 0; i < 145; i++) {
      result = await call('get_run', { runId: job.run.id });
      if (!['running', 'queued'].includes(result.run.status)) break;
      await delay(1000);
    }
    assert.equal(result.run.status, 'succeeded', [action, result.run.errorCode, result.run.result?.slice(0, 400)].join(' '));
    assert.equal(result.run.result.trim(), marker);
    const actualId = result.conversation.nativeId ?? result.conversation.id;
    if (action === 'fork') {
      assert.notEqual(actualId, nativeId);
      if (write) {
        assert.notEqual(result.conversation.cwd, cwd);
        assert.equal(readFileSync(join(result.conversation.cwd, 'snapshot.txt'), 'utf8'), 'original');
      }
      assert.deepEqual(await history(), first);
    } else {
      assert.equal(actualId, nativeId);
      assert.equal(result.conversation.cwd, cwd);
      if (write) assert.equal(readFileSync(join(cwd, 'snapshot.txt'), 'utf8'), 'original');
      assert.equal((await search()).conversationId, result.conversation.id);
      assert.ok((await history()).length > first.length);
      await assert.rejects(call('start_native_run', { ...input, requestKey: 'again-' + runtime }), { error: 'already_linked' });
    }
    console.log(runtime, action, 'history recall and identity passed', job.run.id);
  }
}

console.log('Evidence', root);
await host.connect(transport);
try {
  for (const runtime of process.argv.length > 2 ? process.argv.slice(2) : ['codex', 'claude', 'antigravity']) {
    try { await test(runtime); }
    catch (error) {
      console.error(runtime, error.stack?.slice(0, 1000)); process.exitCode = 1;
    }
  }
} finally { await host.close(); }
