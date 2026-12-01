import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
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
  const settings = { executable: 'claude', codexExecutable: 'codex', agyExecutable: process.execPath, stateDir, staleMs: 120_000, maxActive: 1 };
  const abort = new AbortController();
  const bridge = new Bridge(settings, () => {});
  const events = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const run = (input: Parameters<Bridge['start']>[0] = { requestKey: scenario, prompt: 'test', cwd: root, runtime: 'antigravity' }) => {
    const start = bridge.start(input);
    bridge.store.attachWorker(start.run.id, 'fixture', process.pid);
    bridge.store.claimRun(start.run.id, 'fixture');
    const open = (_exe: string, cwd: string, app: ReturnType<typeof client>) => new AntigravityClient(process.execPath, cwd, app, { args: [script, scenario, log] });
    const work = runAntigravity(settings, bridge.store, bridge.store.getRun(start.run.id), start.conversation, 'fixture', abort, open);
    return { start, work };
  };
  return { root, log, events, settings, abort, bridge, run, dispose() { bridge.close(); rmSync(root, { force: true, recursive: true, maxRetries: 10 }); } };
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
]) test(`ACP records ${scenario} correctly`, async () => {
  const f = fixture(scenario!);
  try {
    const job = f.run();
    await assert.rejects(job.work, { code });
    assert.equal(f.events().some(e => e.method === 'session/prompt'), scenario !== 'wrong-mode');
  } finally { f.dispose(); }
});

for (const scenario of ['approval', 'question', 'review-edit', 'review-mcp', 'review-shell', 'cancel']) test(`ACP ${scenario}`, async () => {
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
      assert.equal(optionId, ['approval', 'review-mcp'].includes(scenario) ? 'allow' : scenario === 'question' ? 'blue' : 'deny');
    }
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
