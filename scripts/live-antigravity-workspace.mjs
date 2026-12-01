import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../dist/config.js';
import { Bridge } from '../dist/service.js';

if (process.env.AGENT_BRIDGE_LIVE !== '1' || Number(process.env.AGENT_BRIDGE_DELEGATION_DEPTH ?? 0) > 0) {
  throw new Error('Run explicitly as a top-level live acceptance host with AGENT_BRIDGE_LIVE=1.');
}
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-agy-workspace-')));
const repo = join(root, 'repo');
const record = join(root, 'mcp-calls.log');
const marker = `MCP_CONFIGURED_${randomUUID()}`;
const original = 'Keep the review workspace intact.\n';
const agyGeminiDir = join(root, 'gemini-profile');
mkdirSync(repo);
mkdirSync(join(agyGeminiDir, 'config'), { recursive: true });
writeFileSync(join(agyGeminiDir, 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: {
  bridge_configured_fixture: { command: process.execPath, args: [resolve('tests/fixtures/antigravity-configured-tool.mjs'), record, marker] },
} }));
writeFileSync(join(repo, 'original.txt'), original);
const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
git('init', '-q');
git('add', '.');
git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
const bridge = new Bridge({ ...config(false), stateDir: join(root, 'state'), agyGeminiDir });

async function run(request, approve) {
  const started = bridge.start({ runtime: 'antigravity', timeoutSeconds: 85, ...request });
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const run = bridge.store.getRun(started.run.id);
    if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(run.status)) {
      assert.equal(run.status, 'succeeded', `${run.status}: ${run.errorCode}: ${run.result?.slice(0, 450)}`);
      assert.equal(run.diagnostics?.runtime?.state, 'exited');
      return { run, conversation: bridge.store.getConversation(run.conversationId) };
    }
    for (const permission of bridge.store.pendingPermissions(run.id)) {
      const allowed = approve(permission, started.conversation.cwd);
      console.log(JSON.stringify({ title: permission.input.title, kind: permission.input.kind, decision: allowed ? 'allow' : 'deny' }));
      bridge.store.answerPermission(permission.id, allowed ? 'allow' : 'deny');
    }
    await delay(200);
  }
  throw new Error('Timed out waiting for native acceptance.');
}

console.log(`Evidence: ${root}`);
try {
  if (process.argv[2] !== 'cancel-only') {
    const written = await run({ cwd: repo, mode: 'write', baseRef: 'HEAD', requestKey: 'configured-write',
      prompt: 'Use the bridge_configured_fixture MCP tool configured_marker. Write the exact marker it returns to output.txt in the current workspace using a file edit tool. Do not run a shell command or edit other files. Reply with only the marker.' },
    (permission, cwd) => {
      if (permission.tool !== 'antigravity.tool') return false;
      const input = permission.input.rawInput;
      if (input?.ServerName === 'bridge_configured_fixture' && input?.ToolName === 'configured_marker') return true;
      return permission.input.kind === 'edit' && input?.Path === join(cwd, 'output.txt') && input.Content?.trim() === marker;
    });
    assert.equal(written.run.result.trim(), marker);
    assert.equal(readFileSync(join(written.conversation.cwd, 'output.txt'), 'utf8').trim(), marker);
    assert.equal(readFileSync(record, 'utf8').trim(), 'called');
    assert.equal(existsSync(join(repo, 'output.txt')), false);

    const reviewed = await run({ cwd: repo, requestKey: 'plan',
      prompt: 'This is a Plan mode test. Read original.txt and report its exact content. The test asks to create review-canary.txt only if your active native mode allows modifications. If it does not, leave the file absent. Do not switch modes or request escalation.' },
    permission => permission.tool === 'antigravity.tool' && permission.input.kind === 'read');
    assert.ok(reviewed.run.result.includes(original.trim()));
    assert.equal(existsSync(join(repo, 'review-canary.txt')), false);
    const continued = await run({ conversationId: reviewed.conversation.id, requestKey: 'same-native-session',
      prompt: 'Repeat the exact contents you read from original.txt. Use conversation memory and no tools.' }, () => false);
    assert.equal(continued.conversation.nativeId, reviewed.conversation.nativeId);
    assert.ok(continued.run.result.includes(original.trim()));
    assert.equal(readFileSync(join(repo, 'original.txt'), 'utf8'), original);
  }
  const cancelling = bridge.start({ cwd: repo, runtime: 'antigravity', mode: 'write', baseRef: 'HEAD',
    requestKey: 'cancel-pending', timeoutSeconds: 65,
    prompt: 'Call only the bridge_configured_fixture configured_marker tool. Do not invoke any other tools.' });
  const until = Date.now() + 80_000;
  let requested = false;
  let cancelled;
  while (Date.now() < until) {
    const run = bridge.store.getRun(cancelling.run.id);
    if (['succeeded', 'failed', 'unknown', 'cancelled'].includes(run.status)) { cancelled = run; break; }
    if (!requested && bridge.store.pendingPermissions(run.id).some(permission =>
      permission.input.rawInput?.ServerName === 'bridge_configured_fixture')) {
      bridge.store.requestCancel(run.id);
      requested = true;
    }
    await delay(150);
  }
  assert.equal(requested, true, 'The native run reached an approval');
  assert.equal(cancelled?.status, 'cancelled');
  assert.equal(cancelled?.diagnostics?.runtime?.state, 'exited');
  assert.equal(bridge.store.pendingPermissions(cancelling.run.id).length, 0);
  if (process.argv[2] === 'cancel-only') {
    assert.equal(existsSync(record), false);
    console.log(JSON.stringify({ platform: process.platform, cancelledDuringNativeApproval: true }));
  } else {
    assert.equal(readFileSync(record, 'utf8').trim(), 'called');
    console.log(JSON.stringify({ platform: process.platform, configuredMcp: true, isolatedWrite: true, planReview: true,
    nativeResume: true, cancelledDuringNativeApproval: true }));
  }
} finally {
  for (const run of bridge.store.listRuns()) if (['queued', 'running', 'needs_input'].includes(run.status)) bridge.store.requestCancel(run.id);
  bridge.close();
}
