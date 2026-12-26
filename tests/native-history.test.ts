import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { prepareWorktree, snapshotFork } from '../src/git.js';
import { antigravityCheckpoint } from '../src/antigravity-outcome.js';
import { CodexClient, CodexRpcError } from '../src/codex-client.js';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-bridge-')));
const profile = join(root, 'claude');
process.env.CLAUDE_CONFIG_DIR = profile;
const { Bridge } = await import('../src/service.js');
const { nativeCheckpoint, verifyNativeHistory } = await import('../src/native-history.js');
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

function fixture() {
  const cwd = mkdtempSync(join(root, 'work space-'));
  const stateDir = mkdtempSync(join(root, 'ledger-'));
  const settings = { stateDir, executable: 'unused', codexExecutable: process.execPath, maxActive: 1, staleMs: 120_000 };
  const bridge = new Bridge(settings, () => {});
  const id = randomUUID();
  const dir = join(profile, 'projects', cwd.replace(/[^a-z0-9]/gi, '-'));
  mkdirSync(dir, { recursive: true });
  function save(sessionId = id, length = 2, stop = 'end_turn') {
    let parentUuid: string | null = null;
    const lines = Array.from({ length }, (_, index) => {
      const type = index % 2 ? 'assistant' : 'user';
      const row = { cwd, type, sessionId, uuid: randomUUID(), parentUuid, timestamp: new Date().toISOString(),
        message: { role: type, content: [{ type: 'text', text: index ? 'message ' + index : 'Native fixture' },
          ...(index ? [{ type: 'thinking', thinking: 'PRIVATE' }] : [])], stop_reason: stop } };
      parentUuid = row.uuid;
      return JSON.stringify(row);
    });
    writeFileSync(join(dir, sessionId + '.jsonl'), lines.join('\n') + '\n');
  }
  save();
  const target = { runtime: 'claude' as const, cwd, nativeId: id };
  const input = { ...target, action: 'resume' as const, requestKey: randomUUID(), prompt: 'continue' };
  return { bridge, cwd, save, target, settings, input };
}

test('Claude title lookup keeps duplicate choices distinct, pages and filters projects. Reads exclude thinking and tools.', async () => {
  const { bridge, cwd, target, save } = fixture();
  try {
    save(randomUUID()); save(target.nativeId, 82);
    const args = { runtime: target.runtime, cwd, query: 'nATive FiXTure', limit: 1 };
    const first = await bridge.searchNative(args);
    const second = await bridge.searchNative({ ...args, offset: first.nextOffset! });
    assert.equal(first.conversations.length, 1);
    assert.equal(second.conversations.length, 1);
    assert.notEqual(first.conversations[0]!.nativeId, second.conversations[0]!.nativeId);
    assert.equal(first.conversations[0]!.conversationId, null);
    assert.equal('reasoningEffort' in first.conversations[0]!, false);
    assert.equal((await bridge.searchNative({ ...args, query: 'missing' })).conversations.length, 0);
    const latest = await bridge.readNative({ ...target, limit: 2 });
    assert.equal('reasoningEffort' in latest, false);
    assert.deepEqual(latest.messages.map(m => m.text), ['message 80', 'message 81']);
    const older = await bridge.readNative({ ...target, cursor: latest.nextCursor!, limit: 2 });
    assert.deepEqual(older.messages.map(m => m.text), ['message 78', 'message 79']);
    assert.equal(bridge.store.listConversations().length, 0);
    await assert.rejects(bridge.readNative({ ...target, cwd: root }), { code: 'session_not_found' });
    await assert.rejects(bridge.readNative({ ...target, nativeId: '../bad' }));
    await assert.rejects(bridge.searchNative({ runtime: 'claude' }), { code: 'invalid_input' });
  } finally { bridge.close(); }
});

test('same native chat attaches once across hosts, retries survive reopening and linked follow-ups serialize', async () => {
  const { bridge, input, settings } = fixture();
  const other = new Bridge(settings, () => {});
  try {
    const results = await Promise.all([bridge.startNative(input), other.startNative(input)]);
    assert.deepEqual(results.map(r => r.created).sort(), [false, true]);
    const { run, conversation } = results[0]!;
    assert.equal(conversation.id, input.nativeId);
    assert.ok(conversation.nativeRevision);
    assert.equal(conversation.mode, 'review');
    await assert.rejects(other.startNative({ ...input, requestKey: randomUUID() }), { code: 'already_linked' });
    await assert.rejects(bridge.startNative({ ...input, prompt: 'changed' }), { code: 'idempotency_conflict' });
    const match = (await bridge.searchNative({ runtime: 'claude', cwd: input.cwd })).conversations[0]!;
    assert.equal(match.conversationId, conversation.id);
    assert.equal(match.bridgeBusy, true);
    const second = other.start({ conversationId: conversation.id, requestKey: randomUUID(), prompt: 'follow up' });
    other.store.attachWorker(second.run.id, 'test', process.pid);
    assert.equal(other.store.claimRun(second.run.id, 'test'), false);
    const again = new Bridge(settings, () => {});
    try { assert.equal((await again.startNative(input)).run.id, run.id); } finally { again.close(); }
  } finally { bridge.close(); other.close(); }
});

test('refuse unfinished native history, workspace confusion, nested access and unapproved in-place writes', async () => {
  const { bridge, input, target, save } = fixture();
  try {
    await assert.rejects(bridge.startNative({ ...input, cwd: root }), { code: 'session_not_found' });
    await assert.rejects(bridge.startNative({ ...input, mode: 'write' }), { code: 'invalid_workspace' });
    await assert.rejects(bridge.startNative({ ...input, action: 'fork', allowInPlace: true }), { code: 'invalid_workspace' });
    await assert.rejects(bridge.startNative({ ...input, runtime: 'antigravity', action: 'fork' }), { code: 'fork_unsupported' });
    await assert.rejects(bridge.startNative({ ...input, scope: 'host' }), { code: 'invalid_scope' });
    await assert.rejects(bridge.startNative({ ...input, serviceTier: 'priority' }), { code: 'unsupported_option' });
    save(target.nativeId, 3);
    await assert.rejects(bridge.startNative(input), { code: 'native_busy' });
    save(target.nativeId, 4, 'tool_use');
    await assert.rejects(bridge.startNative(input), { code: 'native_busy' });
    const old = process.env.AGENT_BRIDGE_DELEGATION_DEPTH;
    try {
      process.env.AGENT_BRIDGE_DELEGATION_DEPTH = '1';
      await assert.rejects(bridge.searchNative({ runtime: 'claude', cwd: target.cwd }), { code: 'delegation_loop' });
      await assert.rejects(bridge.readNative(target), { code: 'delegation_loop' });
      await assert.rejects(bridge.startNative(input), { code: 'delegation_loop' });
    } finally { if (old === undefined) delete process.env.AGENT_BRIDGE_DELEGATION_DEPTH; else process.env.AGENT_BRIDGE_DELEGATION_DEPTH = old; }
    assert.equal(bridge.store.listRuns().length, 0);
  } finally { bridge.close(); }
});

for (const action of ['resume', 'fork'] as const) test(`a queued native ${action} refuses changed or missing history`, async () => {
  const { bridge, settings, input, save } = fixture();
  try {
    const { conversation, run } = await bridge.startNative({ ...input, action });
    const check = () => verifyNativeHistory(settings, bridge.store, conversation, run.id);
    await check();
    save(input.nativeId, 4);
    await assert.rejects(check(), { code: 'session_changed' });
    save(input.nativeId, 5);
    await assert.rejects(check(), { code: 'native_busy' });
    save(input.nativeId, 0);
    await assert.rejects(check());
  } finally { bridge.close(); }
});

test('explicit native write resume preserves the existing directory and never initializes or resets Git', async () => {
  const { bridge, cwd, input } = fixture();
  try {
    writeFileSync(join(cwd, 'unsaved'), 'keep');
    const { conversation } = await bridge.startNative({ ...input, mode: 'write', allowInPlace: true });
    assert.equal(conversation.cwd, cwd);
    await prepareWorktree(conversation);
    assert.equal(readFileSync(join(cwd, 'unsaved'), 'utf8'), 'keep');
    assert.equal(existsSync(join(cwd, '.git')), false);
  } finally { bridge.close(); }
});

test('a native write fork snapshots uncommitted files separately and prevents concurrent attachment', async () => {
  const { bridge, cwd, input } = fixture();
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', ...args], { cwd });
    git('init', '-q'); git('commit', '--allow-empty', '--no-gpg-sign', '-qm', 'initial');
    writeFileSync(join(cwd, 'untracked'), 'keep');
    const { run, conversation } = await bridge.startNative({ ...input, action: 'fork', mode: 'write' });
    await assert.rejects(bridge.startNative({ ...input, requestKey: randomUUID() }), { code: 'fork_in_progress' });
    assert.notEqual(conversation.id, input.nativeId);
    assert.equal(conversation.fork?.nativeId, input.nativeId);
    assert.equal(conversation.fork?.conversationId, null);
    bridge.store.attachWorker(run.id, 'test', process.pid);
    assert.ok(bridge.store.claimRun(run.id, 'test'));
    const child = bridge.store.recordForkSnapshot(run.id, 'test', await snapshotFork(conversation));
    await prepareWorktree(child);
    assert.equal(readFileSync(join(child.cwd, 'untracked'), 'utf8'), 'keep');
    writeFileSync(join(child.cwd, 'untracked'), 'new');
    assert.equal(readFileSync(join(cwd, 'untracked'), 'utf8'), 'keep');
  } finally { bridge.close(); }
});

test('Codex search keeps native effort on each match without reading individual chats', async t => {
  const { bridge, cwd, target } = fixture();
  const query = { runtime: 'codex' as const, cwd, query: 'match' };
  const row = { cwd, updatedAt: 100, name: 'Match', id: target.nativeId };
  t.mock.method(CodexClient.prototype, 'request', async (method: string, { cursor }: { cursor?: string } = {}) => {
    if (method === 'initialize') return {};
    assert.equal(method, 'thread/list');
    if (cursor) return { data: [ { ...row, id: randomUUID(), reasoningEffort: 'high' }, { ...row, id: randomUUID() },
      { ...row, id: randomUUID(), reasoningEffort: { private: 'hidden' } } ] };
    return { data: [{ ...row, name: 'ignored', reasoningEffort: 'low' }, { ...row, reasoningEffort: 'persistent' }], nextCursor: 'page2' };
  });
  try {
    const first = await bridge.searchNative({ ...query, limit: 1 });
    assert.equal(first.conversations[0]?.reasoningEffort, 'persistent');
    assert.equal(first.nextOffset, 2);
    const second = await bridge.searchNative({ ...query, offset: first.nextOffset! });
    assert.deepEqual(second.conversations.map(c => c.reasoningEffort), ['high', null, null]);
    assert.equal(second.nextOffset, null);
  } finally { bridge.close(); }
});

test('Codex uses wrapped paginated items, checks the last turn, supports legacy readers and rejects foreign IDs', async t => {
  const { bridge, target, settings, input } = fixture();
  const chat = { ...target, runtime: 'codex' as const };
  let status = 'inProgress', legacy = false, id = chat.nativeId;
  const items = [{ type: 'userMessage', content: [{ type: 'text', text: 'user' }] },
    { type: 'commandExecution', output: 'PRIVATE' }, { type: 'agentMessage', text: 'response' }];
  t.mock.method(CodexClient.prototype, 'request', async (method: string) => {
    if (method === 'initialize') return {};
    if (method === 'thread/read') return { thread: { id, cwd: chat.cwd, reasoningEffort: legacy ? undefined : 'persistent', turns: [{ status, id: 'turn', items }] } };
    if (legacy) throw new CodexRpcError(-32601, 'unknown');
    if (method === 'thread/items/list') return { data: [...items].reverse().map(item => ({ item })) };
    if (method === 'thread/turns/list') return { data: [{ status, id: 'turn' }] };
    throw new Error(method);
  });
  try {
    await assert.rejects(nativeCheckpoint(settings, chat), { code: 'native_busy' });
    status = 'completed';
    for (legacy of [false, true]) {
      assert.equal(await nativeCheckpoint(settings, chat), 'turn');
      const page = await bridge.readNative(chat);
      assert.equal(page.reasoningEffort, legacy ? null : 'persistent');
      assert.deepEqual(page.messages.map(m => m.text), ['user', 'response']);
    }
    const fork = await bridge.startNative({ ...input, ...chat, action: 'fork', effort: 'persistent', timeoutSeconds: 86400 });
    assert.equal(fork.conversation.fork?.turnId, 'turn');
    assert.equal(fork.run.timeoutMs, 86_400_000);
    bridge.store.requestCancel(fork.run.id);
    const resume = await bridge.startNative({ ...input, ...chat, requestKey: randomUUID(), effort: 'persistent' });
    assert.equal(resume.run.timeoutMs, 86_400_000);
    id = randomUUID();
    await assert.rejects(bridge.readNative(chat), { code: 'session_not_found' });
  } finally { bridge.close(); }
});

test('Antigravity refuses pending native steps and only accepts a recorded response or error', () => {
  const dir = join(root, 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  const db = new DatabaseSync(join(dir, id + '.db'));
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER); INSERT INTO steps VALUES(0,14)');
    assert.equal(antigravityCheckpoint(root, id), undefined);
    db.exec('INSERT INTO steps VALUES(1,15)');
    assert.equal(antigravityCheckpoint(root, id), '1');
    db.exec('INSERT INTO steps VALUES(2,14)');
    assert.equal(antigravityCheckpoint(root, id), undefined);
    db.exec('INSERT INTO steps VALUES(3,17)');
    assert.equal(antigravityCheckpoint(root, id), '3');
  } finally { db.close(); }
});
