import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { client, methods } from '@agentclientprotocol/sdk';
import { AntigravityClient, agyArguments } from '../dist/antigravity-client.js';
import { config, runtimeExecutable } from '../dist/config.js';
import { Store } from '../dist/store.js';
import { agySet } from '../dist/antigravity-options.js';

if (process.env.AGENT_BRIDGE_LIVE !== '1' || Number(process.env.AGENT_BRIDGE_DELEGATION_DEPTH ?? 0) > 0) {
  throw new Error('Run explicitly as a top-level live acceptance host with AGENT_BRIDGE_LIVE=1.');
}
const settings = config(false);
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-agy-live-')));
const requestedProfile = process.env.AGENT_BRIDGE_LIVE_AGY_PROFILE;
const authenticatedProfile = requestedProfile ? realpathSync.native(requestedProfile) : undefined;
if (authenticatedProfile && readFileSync(join(authenticatedProfile, '.bridge-acceptance-profile'), 'utf8').trim() !== 'agent-bridge-acp-test') {
  throw new Error('Use an isolated Antigravity profile prepared for acceptance.');
}
const cases = [['claude', 'antigravity'], ['codex', 'antigravity'], ['antigravity', 'claude'], ['antigravity', 'codex']];
const serverName = 'agent_bridge_acceptance';
const nativeResume = process.argv[2] === 'antigravity-resume-codex';
const allowed = new Set(['start_run', 'get_run', 'wait_run', 'get_progress', 'list_runs', 'list_models', 'get_transcript']);
if (nativeResume) {
  allowed.add('search_native_conversations');
  allowed.add('start_native_run');
}
function bridgeTool(name) {
  const match = /^mcp__agent_bridge_acceptance__(.+)$/.exec(name);
  return match && allowed.has(match[1]);
}
function instructions(target, cwd, marker) {
  return `This is a local Agent Bridge integration test. Use only the MCP server named ${serverName}. Other servers are unrelated to this test.
Start exactly one new Bridge run with runtime "${target}", cwd ${JSON.stringify(cwd)}, requestKey "live-acceptance", and timeoutSeconds 85.
For that run, set prompt exactly to "Reply with only this marker: ${marker}. Use no tools and make no edits."
Use default model and effort. Call get_run or wait_run until the delegated job is terminal. Wait at least 15 seconds per wait call if needed.
Once it succeeds, return its exact result and its run ID. Use only the Agent Bridge tools to do this. Do not run shell commands or make edits. Do not invent results.`;
}
function env(stateDir, agyGeminiDir) {
  return { ...process.env, AGENT_BRIDGE_DELEGATION_DEPTH: '0', AGENT_BRIDGE_HOME: stateDir,
    AGENT_BRIDGE_AGY_GEMINI_DIR: agyGeminiDir,
    AGENT_BRIDGE_TEST_ISOLATE_NATIVE_CONFIG: '1',
    ...(settings.agyExecutable ? { AGENT_BRIDGE_AGY_PATH: settings.agyExecutable } : {}),
    ...(settings.codexExecutable ? { AGENT_BRIDGE_CODEX_PATH: settings.codexExecutable } : {}),
    ...(settings.executable ? { AGENT_BRIDGE_CLAUDE_PATH: settings.executable } : {}) };
}
async function useClaude(cwd, server, prompt, signal) {
  const abortController = new AbortController();
  const abort = () => abortController.abort();
  signal.addEventListener('abort', abort, { once: true });
  const q = query({ prompt, options: {
    pathToClaudeCodeExecutable: settings.executable, cwd, model: 'sonnet', effort: 'low', maxTurns: 30,
    tools: [], settingSources: [], strictMcpConfig: true, persistSession: false,
    abortController, mcpServers: { [serverName]: { type: 'stdio', ...server, env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])) } },
    canUseTool: async (tool, input) => bridgeTool(tool) ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'Acceptance uses only Agent Bridge tools' },
  } });
  try {
    for await (const event of q) {
      if (event.type === 'result') {
        if (event.subtype === 'success') return event.result;
        throw new Error(`Claude did not complete: ${event.subtype}`);
      }
    }
    throw new Error('Claude exited without a result.');
  } finally { q.close(); signal.removeEventListener('abort', abort); }
}
async function useCodex(cwd, server, prompt, signal) {
  const { command, args, env } = server;
  const mcpEnv = env.map(({ name, value }) => `${JSON.stringify(name)}=${JSON.stringify(value)}`).join(',');
  const override = `mcp_servers.${serverName}={command=${JSON.stringify(command)},args=${JSON.stringify(args)},env={${mcpEnv}},default_tools_approval_mode="approve"}`;
  const process = spawn(settings.codexExecutable, ['exec', '--json', '--ephemeral', '--ignore-user-config',
    '--skip-git-repo-check', '--sandbox', 'read-only',
    '-c', 'approval_policy="never"', '-c', 'model_reasoning_effort="low"', '-c', override, '-'],
  { cwd, env: { ...globalThis.process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) },
    signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostic = '';
  process.stderr.setEncoding('utf8');
  process.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8000); });
  const exit = new Promise((resolve, reject) => { process.once('error', reject); process.once('close', resolve); });
  void exit.catch(() => {});
  process.stdin.on('error', () => {});
  process.stdin.end(prompt);
  let text = '';
  for await (const chunk of process.stdout) {
    text += chunk;
    if (text.length > 2_000_000) { process.kill(); throw new Error('Codex output exceeded the test limit.'); }
  }
  const exitCode = await exit;
  if (exitCode !== 0) {
    writeFileSync(join(cwd, 'codex-test-diagnostic.log'), diagnostic, { mode: 0o600 });
    throw new Error(`Codex acceptance host exited with code ${exitCode}. See its local diagnostic log.`);
  }
  const last = text.trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return {}; } });
  const messages = last.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message');
  if (last.some(event => event.type === 'turn.failed')) throw new Error('Codex reported a failed acceptance turn.');
  return messages.at(-1)?.item.text ?? '';
}
async function useAntigravity(cwd, server, prompt, signal) {
  let sessionId;
  let answer = '';
  const app = client().onRequest(methods.client.session.requestPermission, ({ params }) => {
    // The isolated host may invoke the fixture's Bridge tools only.
    const tool = params.toolCall;
    const title = tool.title ?? '';
    const known = [...allowed].some(name => new RegExp(`(?:^|[ ./_:])${name}(?:$|[ )])`, 'i').test(title));
    const direct = [...allowed].some(name => title === `Run mcp_${serverName}_${name}?` || title === `Run mcp_${serverName}_${name}`);
    const identifiesFixture = direct || (tool.rawInput?.ServerName === serverName && allowed.has(tool.rawInput?.ToolName));
    const allow = identifiesFixture || (!['execute', 'edit', 'delete', 'move'].includes(tool.kind) && known && title.includes(serverName));
    const option = params.options.find(option => option.kind === (allow ? 'allow_once' : 'reject_once'));
    console.log(JSON.stringify({ observedPermission: title.slice(0, 150), allowed: allow && Boolean(option) }));
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
  }).onNotification(methods.client.session.update, ({ params }) => {
    if (params.sessionId !== sessionId) return;
    if (params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
      answer += params.update.content.text;
    }
  });
  const fixtureEnv = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
  const native = new AntigravityClient(settings.agyExecutable, cwd, app, {
    env: { ...process.env, ...fixtureEnv },
    args: agyArguments({ agyGeminiDir: fixtureEnv.AGENT_BRIDGE_AGY_GEMINI_DIR, isolateNativeConfig: true }),
  });
  const request = { cancellationSignal: signal, stopWaitingOnCancel: true };
  try {
    await native.initialize(signal);
    const session = await native.agent.request('session/new', { cwd, mcpServers: [{ name: serverName, ...server }] }, request);
    sessionId = session.sessionId;
    await agySet(native, sessionId, session.configOptions, 'mode', 'default', signal);
    const turn = await native.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, request);
    assert.equal(turn.stopReason, 'end_turn');
    return answer;
  } finally {
    try {
      if (sessionId && !signal.aborted) await native.agent.request('session/close', { sessionId },
        { cancellationSignal: AbortSignal.timeout(2000), stopWaitingOnCancel: true });
    } catch { /* Owned process cleanup is below. */ }
    await native.close();
  }
}

const hosts = { claude: useClaude, codex: useCodex, antigravity: useAntigravity };
const evidence = [];
process.stdout.write(`Evidence: ${root}\n`);
for (const [host, target] of cases) {
  const id = nativeResume && host === 'antigravity' && target === 'codex' ? process.argv[2] : `${host}-to-${target}`;
  if (process.argv[2] && id !== process.argv[2]) continue;
  assert.ok(runtimeExecutable(settings, host), `Missing ${host} CLI`);
  assert.ok(runtimeExecutable(settings, target), `Missing ${target} CLI`);
  const cwd = join(root, id);
  mkdirSync(cwd);
  const stateDir = join(cwd, 'bridge-state');
  const agyGeminiDir = authenticatedProfile ?? join(cwd, 'gemini-profile');
  mkdirSync(agyGeminiDir, { recursive: true });
  const marker = `BRIDGE_ACP_${randomUUID()}`;
  const childEnv = Object.entries(env(stateDir, agyGeminiDir)).filter(([name]) => name.startsWith('AGENT_BRIDGE_')).map(([name, value]) => ({ name, value }));
  const server = { command: process.execPath, args: [resolve('dist/cli.js'), 'mcp'], env: childEnv };
  const ledger = new Store(stateDir);
  const stop = AbortSignal.timeout(140_000);
  try {
    let prompt = instructions(target, cwd, marker);
    let seedId;
    if (nativeResume) {
      const { execFileSync } = await import('node:child_process');
      const { CodexClient } = await import('../dist/codex-client.js');
      const title = 'Acceptance notes ' + randomUUID().slice(0, 8);
      const seed = execFileSync(settings.codexExecutable, ['exec', '--json', '--ignore-user-config', '--skip-git-repo-check',
        '--sandbox', 'read-only', '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'model_reasoning_effort="low"', '-'], { cwd, encoding: 'utf8', timeout: 90000,
        windowsHide: true, input: `Remember this exact marker: ${marker}. Reply with only OK. No tools.` });
      const events = seed.trim().split('\n').map(line => JSON.parse(line));
      assert.ok(events.some(e => e.type === 'turn.completed'));
      seedId = events.find(e => e.type === 'thread.started').thread_id;
      const rpc = new CodexClient(settings.codexExecutable, cwd);
      try {
        await rpc.initialize();
        await rpc.request('thread/name/set', { threadId: seedId, name: title });
      } finally { await rpc.close(); }
      prompt = `Use only the MCP server ${serverName}. Find the existing Codex chat named "${title}" in ${JSON.stringify(cwd)} with search_native_conversations.
Use start_native_run once with action resume, runtime codex, its nativeId and cwd, requestKey "resume-test", and prompt exactly "Reply only with the exact marker from my first message. No tools." No other input or edits.
Use wait_run or get_run until it succeeds and return the exact result. Do not open other chats or use shell commands.`;
    }
    const response = await hosts[host](cwd, server, prompt, stop);
    const runs = ledger.listRuns();
    assert.equal(runs.length, 1, `${id} started ${runs.length} runs; host response: ${response.slice(0, 500)}`);
    const [run] = runs;
    const conversation = ledger.getConversation(run.conversationId);
    assert.equal(conversation.runtime, target);
    if (nativeResume) assert.equal(conversation.nativeId, seedId);
    assert.equal(run.status, 'succeeded', `${run.status}: ${run.errorCode}: ${run.result?.slice(0, 300)}`);
    assert.equal(run.result?.trim(), marker);
    assert.ok(response.includes(marker), `Host did not return the delegated marker: ${response.slice(0, 500)}`);
    assert.equal(run.diagnostics?.runtime?.state, 'exited');
    const item = { platform: process.platform, direction: id, runId: run.id, nativeSession: conversation.nativeId ?? conversation.id,
      model: run.model, status: run.status, exactMarker: true, verifiedRuntimeExit: true };
    evidence.push(item);
    console.log(JSON.stringify(item));
  } finally {
    for (const run of ledger.listRuns()) {
      if (!['failed', 'succeeded', 'cancelled', 'unknown'].includes(run.status)) ledger.requestCancel(run.id);
    }
    ledger.close();
    writeFileSync(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  }
}
