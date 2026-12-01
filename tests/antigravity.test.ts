import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AntigravityClient } from '../src/antigravity-client.js';
import { runAntigravity } from '../src/antigravity-runtime.js';
import { Bridge } from '../src/service.js';
import { discoverAccountLimits } from '../src/limits.js';
import { DatabaseSync } from 'node:sqlite';
import type { client } from '@agentclientprotocol/sdk';
const script = fileURLToPath(new URL('./fixtures/antigravity-acp.mjs', import.meta.url));

function fixture(scenario: string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-acp-test-')));
  const stateDir = join(root, 'state');
  const log = join(root, 'wire');
  const agyGeminiDir = join(root, 'native-profile');
  const trajectory = join(agyGeminiDir, 'antigravity-cli', 'conversations', 'fixture-native-session.db');
  mkdirSync(agyGeminiDir);
  const settings = { executable: 'claude', codexExecutable: 'codex', agyExecutable: process.execPath,
    agyGeminiDir, stateDir, staleMs: 120_000, maxActive: 1 };
  const abort = new AbortController();
  const bridge = new Bridge(settings, () => {});
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const run = (input: Parameters<Bridge['start']>[0] = { requestKey: scenario, prompt: 'test', cwd: root, runtime: 'antigravity' }) => {
    const start = bridge.start(input);
    bridge.store.attachWorker(start.run.id, 'fixture', process.pid);
    bridge.store.claimRun(start.run.id, 'fixture');
    if (start.conversation.mode === 'write') mkdirSync(start.conversation.cwd, { recursive: true });
    const open = (_exe: string, cwd: string, app: ReturnType<typeof client>) =>
      new AntigravityClient(process.execPath, cwd, app, { args: [script, scenario, log, trajectory] });
    const work = runAntigravity(settings, bridge.store, bridge.store.getRun(start.run.id), start.conversation, 'fixture', abort, open);
    return { start, work };
  };
  return { root, log, trajectory, events, settings, abort, bridge, run, dispose() { bridge.close(); rmSync(root, { force: true, recursive: true, maxRetries: 10 }); } };
}

test('ACP starts, pins native defaults, ignores other sessions, preserves settings and resumes the same session', async () => {
  const f = fixture('ok');
  try {
    const first = f.run();
    assert.deepEqual(await first.work, { success: true, text: 'native fixture reply', errorCode: null });
    f.bridge.store.finishRun(first.start.run.id, 'fixture', 'succeeded', 'native fixture reply');
    const saved = f.bridge.store.getConversation(first.start.conversation.id);
    assert.equal(saved.nativeId, 'fixture-native-session');
    assert.equal(saved.model, 'first');
    assert.equal(saved.effort, 'high');
    assert.equal(f.bridge.store.getRun(first.start.run.id).usage?.contextTokensUsed, 20);
    assert.equal(f.bridge.store.getRun(first.start.run.id).usage?.turn?.tokens.input, 13);
    assert.equal(f.bridge.store.getRun(first.start.run.id).diagnostics?.shutdown, 'clean');
    const second = f.run({ conversationId: saved.id, requestKey: 'resume', prompt: 'test', model: 'second', effort: 'low' });
    assert.equal((await second.work).text, 'native fixture reply');
    assert.equal(f.bridge.store.getConversation(saved.id).model, 'first');
    const events = f.events();
    assert.equal(events.filter(e => e.method === 'session/new').length, 1);
    assert.equal(events.find(e => e.method === 'session/resume').params.sessionId, saved.nativeId);
    assert.equal(events.find(e => e.method === 'session/new').params._meta.antigravity.systemPrompt.append.includes('delegated review worker'), true);
    assert.equal(events.filter(e => e.method === 'session/prompt').length, 2);
  } finally { f.dispose(); }
});

for (const [scenario, code] of [
  ['wrong-mode', 'configuration_changed'], ['disconnect', 'unknown_outcome'], ['limit', 'allowance_exhausted'],
  ['no-close', 'unsupported_runtime'], ['missing-trajectory', 'unknown_outcome'], ['rpc-throttle', 'rate_limited'],
]) test(`ACP records ${scenario} correctly`, async () => {
  const f = fixture(scenario!);
  try {
    const job = f.run();
    await assert.rejects(job.work, { code });
    assert.equal(f.events().some(e => e.method === 'session/prompt'), !['wrong-mode', 'no-close'].includes(scenario!));
    if (scenario === 'no-close') assert.equal(f.events().some(e => e.method === 'session/new'), false);
  } finally { f.dispose(); }
});

for (const scenario of ['approval', 'question', 'review-edit', 'review-mcp', 'review-direct-mcp', 'review-shell', 'cancel']) test(`ACP ${scenario}`, async () => {
  const f = fixture(scenario);
  const job = f.run();
  void job.work.catch(() => {});
  try {
    const deadline = Date.now() + 5000;
    if (scenario === 'cancel') {
      while (!f.events().some(e => e.method === 'session/prompt')) {
        assert.ok(Date.now() < deadline);
        await delay(10);
      }
      f.abort.abort();
      assert.equal((await job.work).errorCode, 'cancelled');
      assert.equal(f.events().filter(e => e.method === 'session/cancel').length, 1);
    } else {
      if (!['review-edit', 'review-shell'].includes(scenario)) {
        while (!f.bridge.store.pendingPermissions(job.start.run.id).length) {
          assert.ok(Date.now() < deadline);
          await delay(10);
        }
        const [permission] = f.bridge.store.pendingPermissions(job.start.run.id);
        if (scenario === 'question') assert.throws(() => f.bridge.store.answerPermission(permission!.id, 'allow', { 'Which option?': 'not-an-option' }), { code: 'invalid_answers' });
        f.bridge.store.answerPermission(permission!.id, 'allow',
          scenario === 'question' ? { 'Which option?': 'blue' } : undefined);
      }
      assert.equal((await job.work).success, true);
      const optionId = f.events().find(e => e.id === 101 && !e.method).result.outcome.optionId;
      assert.equal(optionId, ['approval', 'review-mcp', 'review-direct-mcp'].includes(scenario) ? 'allow' : scenario === 'question' ? 'blue' : 'deny');
    }
    assert.equal(f.bridge.store.pendingPermissions(job.start.run.id).length, 0);
  } finally {
    f.abort.abort();
    await job.work.catch(() => {});
    f.dispose();
  }
});

for (const scenario of ['prefixed', 'v-prefixed']) test(`ACP accepts the ${scenario} supported version`, async () => {
  const f = fixture(scenario);
  try {
    assert.equal((await f.run().work).success, true);
  } finally { f.dispose(); }
});

for (const [scenario, errorCode] of [
  ['end-turn-error', 'capacity'], ['late-error', 'capacity'], ['end-turn-rate-limit', 'rate_limited'],
] as const) test(`ACP classifies ${scenario} despite assistant text, a completed tool and end_turn`, async () => {
  const f = fixture(scenario);
  try {
    const job = f.run();
    assert.deepEqual(await job.work, { success: false, text: 'Upstream Bad Gateway', errorCode });
    assert.equal(f.bridge.store.getRun(job.start.run.id).diagnostics?.stopReason, errorCode === 'capacity' ? 'capacity' : 'throttled');
  } finally { f.dispose(); }
});

for (const scenario of ['ok', 'unchanged-trajectory']) test(`ACP never reuses a stale native failure (${scenario})`, async () => {
  const f = fixture(scenario);
  try {
    mkdirSync(dirname(f.trajectory), { recursive: true });
    const db = new DatabaseSync(f.trajectory);
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload TEXT); INSERT INTO steps VALUES (1, 17, 'Old error')");
    db.close();
    const job = f.run();
    if (scenario === 'ok') assert.equal((await job.work).success, true);
    else await assert.rejects(job.work, { code: 'unknown_outcome' });
  } finally { f.dispose(); }
});

for (const scenario of ['write-diff', 'large-diff']) test(`ACP ${scenario} approval preserves an inspectable proposal`, async () => {
  const f = fixture(scenario);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.root, stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'test');
  const job = f.run({ requestKey: scenario, prompt: 'test', cwd: f.root, runtime: 'antigravity', mode: 'write', baseRef: 'HEAD' });
  void job.work.catch(() => {});
  try {
    if (scenario === 'write-diff') {
      const deadline = Date.now() + 5000;
      while (!f.bridge.store.pendingPermissions(job.start.run.id).length) {
        assert.ok(Date.now() < deadline);
        await delay(10);
      }
      const [request] = f.bridge.store.pendingPermissions(job.start.run.id);
      assert.deepEqual(request?.input.content, [{ type: 'diff', path: 'note.txt', oldText: 'before', newText: 'after' }]);
      f.bridge.store.answerPermission(request!.id, 'allow');
    }
    await job.work;
    assert.equal(f.events().find(e => e.id === 101 && !e.method).result.outcome.optionId, scenario === 'write-diff' ? 'allow' : undefined);
    assert.equal(f.bridge.store.pendingPermissions(job.start.run.id).length, 0);
  } finally {
    f.abort.abort();
    await job.work.catch(() => {});
    f.dispose();
  }
});

test('cancelling a pending approval cannot turn an incomplete ACP reply into success or failure', async () => {
  const f = fixture('approval-cancel');
  const job = f.run();
  void job.work.catch(() => {});
  try {
    const deadline = Date.now() + 5000;
    while (!f.bridge.store.pendingPermissions(job.start.run.id).length) {
      assert.ok(Date.now() < deadline);
      await delay(10);
    }
    // No AbortController notification yet, just the durable request from the UI.
    f.bridge.store.requestCancel(job.start.run.id);
    const result = await job.work;
    assert.equal(result.success, false);
    assert.equal(result.errorCode, 'cancelled');
    assert.equal(f.bridge.store.pendingPermissions(job.start.run.id).length, 0);
  } finally {
    f.abort.abort();
    await job.work.catch(() => {});
    f.dispose();
  }
});

test('a durable Stop racing an unverified end_turn cannot make partial Antigravity output succeed', async () => {
  const f = fixture('partial-stop');
  const job = f.run();
  void job.work.catch(() => {});
  try {
    const deadline = Date.now() + 5000;
    while (!f.events().some(e => e.method === 'session/prompt')) {
      assert.ok(Date.now() < deadline);
      await delay(10);
    }
    f.bridge.store.requestCancel(job.start.run.id);
    assert.deepEqual(await job.work, { success: false, text: 'Partial reply', errorCode: 'cancelled' });
    assert.equal(f.bridge.store.getRun(job.start.run.id).diagnostics?.transcript, 'unverified');
  } finally {
    f.abort.abort();
    await job.work.catch(() => {});
    f.dispose();
  }
});

test('upgrades a v9 ledger with existing jobs and lets Antigravity share it with Codex and Claude', async () => {
  const f = fixture('ok');
  const file = join(f.settings.stateDir, 'bridge.sqlite');
  const original = f.bridge.start({ requestKey: 'legacy', runtime: 'codex', prompt: 'legacy', cwd: f.root });
  f.bridge.close();
  // Model the actual v9 constraint, on the exact table layout the prev release used.
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = OFF');
  const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'conversations'").get()!.sql as string;
  db.exec(`${ddl.replace(/CREATE TABLE\s+"?conversations"?/i, 'CREATE TABLE conversations_v9').replace(", 'antigravity'", '')};
    INSERT INTO conversations_v9 SELECT * FROM conversations;
    DROP TABLE conversations;
    ALTER TABLE conversations_v9 RENAME TO conversations;
    PRAGMA user_version = 9;`);
  db.close();
  const migrated = new Bridge(f.settings, () => {});
  try {
    assert.equal(migrated.start({ requestKey: 'legacy', runtime: 'codex', prompt: 'legacy', cwd: f.root }).run.id, original.run.id);
    assert.equal(migrated.start({ requestKey: 'new', runtime: 'antigravity', prompt: 'new', cwd: f.root }).conversation.runtime, 'antigravity');
    const inspection = new DatabaseSync(file);
    try { assert.deepEqual(inspection.prepare('PRAGMA foreign_key_check').all(), []); }
    finally { inspection.close(); }
    assert.equal((await discoverAccountLimits(f.settings, 'antigravity')).status, 'unsupported');
  } finally {
    migrated.close();
    rmSync(f.root, { force: true, recursive: true, maxRetries: 10 });
  }
});
