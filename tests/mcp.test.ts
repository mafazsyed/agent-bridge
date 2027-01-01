import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Bridge } from '../src/service.js';
import { createMcpServer } from '../src/mcp.js';

test('MCP advertises lifecycle tools and executes real handler/schema paths', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-mcp-')));
  const bridge = new Bridge({ stateDir: join(root, 'state'), executable: 'unused', codexExecutable: 'unused', maxActive: 1, staleMs: 120_000 }, () => {});
  const server = createMcpServer(bridge);
  const client = new Client({ name: 'fixture', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b); await client.connect(a);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(t => t.name).sort(), ['answer_permission', 'cancel_debate', 'cancel_run', 'capture_checkpoint', 'fork_conversation', 'get_account_limits', 'get_debate', 'get_progress', 'get_run', 'get_transcript', 'list_conversations', 'list_debates', 'list_models', 'list_permission_modes', 'list_runs', 'open_dashboard', 'read_native_conversation', 'record_handoff', 'search_native_conversations', 'start_debate', 'start_native_run', 'start_run', 'steer_run', 'wait_run']);
    for (const args of [{ view: 'bogus' }, { runId: 'bad' }, { view: 'active', debateId: '00000000-0000-4000-8000-000000000001' },
      {runId: '00000000-0000-4000-8000-000000000001'}, {debateId: '00000000-0000-4000-8000-000000000001'}, {path: 'anything'}]) {
      const response = await client.callTool({name: 'open_dashboard', arguments: args});
      assert.equal(response.isError, true);
    }
    const startTool = tools.tools.find(t => t.name === 'start_run')!;
    for (const name of ['start_run', 'start_native_run', 'fork_conversation']) {
      const timeout = tools.tools.find(t => t.name === name)!.inputSchema.properties!.timeoutSeconds as any;
      assert.equal(timeout.maximum, 86_400);
      assert.match(timeout.description, /persistent/);
    }
    const long = { requestKey: 'long', prompt: 'test', runtime: 'codex', cwd: root, timeoutSeconds: 86_400 };
    assert.equal((await client.callTool({ name: 'start_run', arguments: { ...long, effort: 'high' } })).isError, true);
    const persistent = await client.callTool({ name: 'start_run', arguments: { ...long, effort: 'persistent' } });
    assert.equal((persistent.structuredContent as any).result.run.timeoutMs, 86_400_000);
    bridge.store.requestCancel((persistent.structuredContent as any).result.run.id);
    assert.deepEqual((startTool.inputSchema.properties!.scope as any).enum, ['workspace', 'host']);
    assert.match(startTool.description!, /human explicitly authorizes/);
    const badScope = await client.callTool({ name: 'start_run', arguments: { requestKey: 'bad-scope', prompt: 'x', cwd: root, scope: 'host' } });
    assert.equal(badScope.isError, true);
    const start = await client.callTool({ name: 'start_run', arguments: { requestKey: 'mcp-fixture', prompt: 'Review', cwd: root } });
    assert.equal(start.isError, undefined);
    const payload = (start.structuredContent as any).result;
    const read = await client.callTool({ name: 'get_run', arguments: { runId: payload.run.id } });
    assert.equal((read.structuredContent as any).result.run.status, 'queued');
    const progress = await client.callTool({ name: 'get_progress', arguments: { runId: payload.run.id } });
    assert.equal((progress.structuredContent as any).result.recovery.nextAction, 'wait');
    const transcript = await client.callTool({ name: 'get_transcript', arguments: { runId: payload.run.id } });
    assert.deepEqual((transcript.structuredContent as any).result.events, []);
    assert.equal((await client.callTool({ name: 'get_transcript', arguments: { runId: payload.run.id, limit: 101 } })).isError, true);
    const checkpoint = await client.callTool({ name: 'capture_checkpoint', arguments: { runId: payload.run.id } });
    assert.equal((checkpoint.structuredContent as any).result.workspace.status, 'unavailable');
    const handoff = await client.callTool({ name: 'record_handoff', arguments: { runId: payload.run.id, summary: 'Waiting', unfinishedWork: ['Run review'] } });
    assert.equal((handoff.structuredContent as any).result.handoff.source, 'host_reported');
    const invalid = await client.callTool({ name: 'start_run', arguments: { requestKey: 'oops', prompt: '' } });
    assert.equal(invalid.isError, true);
    const native = await client.callTool({ name: 'start_run', arguments: { requestKey: 'native-plan', prompt: 'Plan', cwd: root,
      permissions: { runtime: 'claude', permissionMode: 'plan' } } });
    assert.equal(native.isError, undefined);
    assert.deepEqual((native.structuredContent as any).result.run.permissions, { runtime: 'claude', permissionMode: 'plan' });
    const mixed = await client.callTool({ name: 'start_run', arguments: { requestKey: 'mixed', prompt: 'Plan', cwd: root,
      permissions: { runtime: 'claude', permissionMode: 'default', sandbox: 'danger-full-access' } } });
    assert.equal(mixed.isError, true);
    bridge.store.attachWorker(payload.run.id, 'fixture', process.pid);
    bridge.store.claimRun(payload.run.id, 'fixture');
    bridge.store.openSteering(payload.run.id, 'fixture');
    const steered = await client.callTool({ name: 'steer_run', arguments: { runId: payload.run.id, requestKey: 'steer', prompt: 'Focus on tests' } });
    assert.equal((steered.structuredContent as any).result.status, 'pending');
    assert.equal((await client.callTool({ name: 'steer_run', arguments: { runId: payload.run.id, requestKey: 'bad-steer', prompt: 'test', permissions: null } })).isError, true);
    const permission = bridge.store.requestPermission(payload.run.id, 'fixture', 'AskUserQuestion', { questions: [{ question: 'Which colour?' }] }, 'fixture');
    const waiting = await client.callTool({ name: 'wait_run', arguments: { runId: payload.run.id, seconds: 0 } });
    assert.equal((waiting.structuredContent as any).result.permissions[0].id, permission.id);
    const badAnswer = await client.callTool({ name: 'answer_permission', arguments: { permissionId: permission.id, decision: 'allow' } });
    assert.equal(badAnswer.isError, true);
    const depth = process.env.AGENT_BRIDGE_DELEGATION_DEPTH;
    process.env.AGENT_BRIDGE_DELEGATION_DEPTH = '1';
    try {
      const nestedAnswer = await client.callTool({ name: 'answer_permission', arguments: { permissionId: permission.id, decision: 'allow', answers: { 'Which colour?': 'Blue' } } });
      assert.equal(nestedAnswer.isError, true);
      const nestedCancel = await client.callTool({ name: 'cancel_run', arguments: { runId: payload.run.id } });
      assert.equal(nestedCancel.isError, true);
      assert.equal(bridge.store.getRun(payload.run.id).cancelRequested, false);
      assert.equal(bridge.store.getPermission(permission.id).decision, 'pending');
    } finally { if (depth === undefined) delete process.env.AGENT_BRIDGE_DELEGATION_DEPTH; else process.env.AGENT_BRIDGE_DELEGATION_DEPTH = depth; }
    const answer = await client.callTool({ name: 'answer_permission', arguments: { permissionId: permission.id, decision: 'allow', answers: { 'Which colour?': 'Blue' } } });
    assert.equal(answer.isError, undefined);
    assert.deepEqual(bridge.store.consumePermission(permission.id, 'fixture')?.answers, { 'Which colour?': 'Blue' });
    await client.callTool({ name: 'cancel_run', arguments: { runId: payload.run.id } });
    assert.equal(bridge.store.getRun(payload.run.id).cancelRequested, true);
    bridge.store.markSessionInitialized(payload.conversation.id);
    bridge.store.finishRun(payload.run.id, 'fixture', 'succeeded', 'Completed before cancellation arrived');
    const forkInput = { sourceConversationId: payload.conversation.id, requestKey: 'fork-mcp', prompt: 'Alternative' };
    const fork = await client.callTool({ name: 'fork_conversation', arguments: forkInput });
    assert.equal(fork.isError, undefined);
    const forked = (fork.structuredContent as any).result;
    assert.notEqual(forked.conversation.id, payload.conversation.id);
    assert.equal(forked.conversation.fork.conversationId, payload.conversation.id);
    const duplicate = await client.callTool({ name: 'fork_conversation', arguments: forkInput });
    assert.equal((duplicate.structuredContent as any).result.run.id, forked.run.id);
    assert.equal((await client.callTool({ name: 'fork_conversation', arguments: { ...forkInput, cwd: root } })).isError, true);
    const review = join(root, 'review'), briefs = join(root, 'briefs'), reports = join(root, 'reports');
    for (const path of [review, briefs, reports]) mkdirSync(path);
    const additionalFolders = [{ path: briefs, access: 'read-only' }, { path: reports, access: 'read-write' }];
    const granted = await client.callTool({ name: 'start_run', arguments: { requestKey: 'approved-folders-mcp', prompt: 'Read brief and write report', cwd: review, additionalFolders } });
    assert.equal(granted.isError, undefined);
    assert.deepEqual((granted.structuredContent as any).result.conversation.additionalFolders, additionalFolders);
    assert.equal((granted.structuredContent as any).result.conversation.mode, 'review');
    const invalidAccess = await client.callTool({ name: 'start_run', arguments: { requestKey: 'bad-folder-access', prompt: 'x', cwd: review, additionalFolders: [{ path: reports, access: 'full' }] } });
    assert.equal(invalidAccess.isError, true);

  } finally { await client.close(); await server.close(); bridge.close(); rmSync(root, { recursive: true, force: true }); }
});
