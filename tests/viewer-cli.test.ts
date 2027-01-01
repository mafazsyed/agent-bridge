import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
test('delegated workers cannot launch a detached viewer', () => {
  assert.throws(() => execFileSync(process.execPath, ['--import', 'tsx', cli, 'view'], {
    env: { ...process.env, AGENT_BRIDGE_DELEGATION_DEPTH: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), (e: any) => e.status === 1 && String(e.stderr).includes('delegation_loop'));
});
test('compact Stop response is bounded when the task already finished with a large result', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-cli-')), store = new Store(dir);
  try {
    const { run } = store.createRun({ conversation: { id: randomUUID(), runtime: 'claude', nativeId: null,
      cwd: dir, sourceCwd: dir, mode: 'review', model: 'claude-opus-5-5', effort: 'high', baseCommit: null,
      branch: null, sessionInitialized: false, createdAt: Date.now() }, requestKey: randomUUID(), fingerprint: 'fixture',
      prompt: 'fixture', model: 'claude-opus-5-5', effort: 'high', timeoutMs: 60000, maxTurns: 5 });
    store.finishRun(run.id, null, 'succeeded', 'x'.repeat(400000));
    const stdout = execFileSync(process.execPath, ['--import', 'tsx', cli, 'cancel', run.id, '--compact'], {
      env: { ...process.env, AGENT_BRIDGE_HOME: dir }, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 10000,
    });
    assert.deepEqual(JSON.parse(stdout), { id: run.id, status: 'succeeded', cancelRequested: false });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
