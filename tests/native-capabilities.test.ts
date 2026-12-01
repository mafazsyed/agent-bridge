import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Bridge, workerEnv } from '../src/service.js';
import { CodexPermissions } from '../src/codex-runtime.js';
import { CODEX_CONFIG } from '../src/codex-client.js';
import { agyArguments } from '../src/antigravity-client.js';
import { claudeOptions } from '../src/claude-options.js';
import { evaluateTool } from '../src/policy.js';
import { elicitationInput, elicitationContent, MCP_FORM_QUESTION } from '../src/elicitation.js';
import { codexPermissionOptions, validatePermissions } from '../src/permission-options.js';

const form = { mode: 'form', serverName: 'fixture', message: 'Select destination', requestedSchema: { type: 'object', properties: { count: { type: 'integer' }, enabled: { type: 'boolean' }, name: { type: 'string', enum: ['test'] } }, required: ['count', 'enabled', 'name'], additionalProperties: false } };
const content = { count: 2, enabled: false, name: 'test' };
const answers = { [MCP_FORM_QUESTION]: JSON.stringify(content) };
function fixture(review = false, never = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-native-tools-')));
  const settings = { stateDir: join(root, 'state'), executable: 'fixture', codexExecutable: 'fixture', maxActive: 1, staleMs: 120_000 };
  const bridge = new Bridge(settings, () => {});
  const start = bridge.start({ runtime: 'codex', requestKey: 'native-tools', prompt: 'fixture', cwd: root });
  bridge.store.attachWorker(start.run.id, 'fixture', process.pid); bridge.store.claimRun(start.run.id, 'fixture');
  const run = { ...bridge.store.getRun(start.run.id), permissions: never ? { runtime: 'codex' as const, sandbox: 'workspace-write' as const, approvalPolicy: 'never' as const, approvalsReviewer: 'user' as const } : null };
  const abort = new AbortController();
  const requests = new CodexPermissions(bridge.store, run, { ...start.conversation, mode: review ? 'review' : 'write' }, 'fixture', abort.signal, () => ({ threadId: 'thread', turnId: 'turn', dispatched: true }));
  return { root, settings, bridge, run, abort, requests, async pending() {
    for (let i = 0; i < 100; i++) { const pending = bridge.store.pendingPermissions(run.id)[0]; if (pending) return pending; await delay(5); }
    throw new Error('No permission');
  }, clean() { abort.abort(); bridge.close(); rmSync(root, { force: true, recursive: true }); } };
}
test('normal tasks preserve configured native integrations while metadata discovery stays inert', () => {
  const f = fixture();
  try {
    const options = claudeOptions(f.settings);
    assert.deepEqual(options.settingSources, ['user', 'project', 'local']);
    for (const key of ['strictMcpConfig', 'mcpServers', 'extraArgs']) assert.equal(key in options, false);
    const probe = claudeOptions(f.settings, true);
    assert.deepEqual(probe.settingSources, []); assert.equal(probe.strictMcpConfig, true);
    assert.deepEqual(probe.mcpServers, {});
    const isolatedSettings = { ...f.settings, isolateNativeConfig: true };
    const isolated = claudeOptions(isolatedSettings);
    assert.deepEqual(isolated.settingSources, []);
    assert.equal(isolated.strictMcpConfig, true);
    assert.deepEqual(isolated.mcpServers, {});
    assert.equal(workerEnv(isolatedSettings, {}).AGENT_BRIDGE_TEST_ISOLATE_NATIVE_CONFIG, '1');
    assert.equal(workerEnv(f.settings, {}).AGENT_BRIDGE_TEST_ISOLATE_NATIVE_CONFIG, undefined);
    assert.deepEqual(agyArguments({}), ['acp', '--stdio', '--sandbox']);
    assert.deepEqual(agyArguments({ isolateNativeConfig: true, agyGeminiDir: f.root }),
      ['acp', '--stdio', '--sandbox', '--gemini-dir', f.root, '--include-default-customizations=false']);
    assert.equal(Object.keys(CODEX_CONFIG).some(key => /^(features|skills|memories|web_search|project_doc)/.test(key)), false);
    for (const tool of ['Agent', 'Skill', 'WebFetch', 'WebSearch', 'mcp__browser__screenshot', 'mcp__computer__click', 'FutureNativeTool']) {
      for (const mode of ['review', 'write'] as const) assert.equal(evaluateTool(f.root, mode, tool, {}).kind, 'ask');
    }
    assert.equal(evaluateTool(f.root, 'write', 'NotebookEdit', { notebook_path: join(f.root, 'test.ipynb') }).kind, 'allow');
    assert.equal(evaluateTool(f.root, 'review', 'NotebookEdit', { notebook_path: join(f.root, 'test.ipynb') }).kind, 'deny');
  } finally { f.clean(); }
});
test('Codex reviews permit native prompts by default while honoring an explicit never policy', () => {
  const selected = codexPermissionOptions('review');
  assert.equal(selected.sandbox, 'read-only'); assert.equal(selected.approvalPolicy, 'on-request');
  validatePermissions(selected, 'codex', 'review');
  const never = { ...selected, approvalPolicy: 'never' as const };
  assert.deepEqual(codexPermissionOptions('review', never), never);
  assert.throws(() => validatePermissions({ ...selected, approvalsReviewer: 'auto_review' }, 'codex', 'review'), { code: 'invalid_permissions' });
});
test('MCP forms retain native typed content and reject invalid answers before consuming approval', () => {
  assert.deepEqual(elicitationContent(elicitationInput(form), answers), content);
  for (const raw of ['[]', 'null', '{}', '{"count":"2","enabled":false,"name":"test"}', '{"count":2,"enabled":false,"name":"test","extra":true}']) {
    assert.throws(() => elicitationContent(elicitationInput(form), { [MCP_FORM_QUESTION]: raw }), { code: 'invalid_answers' });
  }
  assert.throws(() => elicitationInput({ ...form, mode: 'future' }), { code: 'invalid_elicitation' });
  assert.throws(() => elicitationInput({ ...form, mode: 'url', url: 'file:///secret' }), { code: 'invalid_elicitation' });
});
for (const mode of ['form', 'url']) test(`Codex forwards native MCP ${mode} elicitation even with null turnId in a read-only review`, async () => {
  const f = fixture(true); let work: Promise<unknown> | undefined;
  try {
    work = f.requests.handle('mcpServer/elicitation/request', { ...form, mode, ...(mode === 'url' ? { url: 'https://example.invalid/authorize' } : {}), threadId: 'thread', turnId: null }, 1);
    const pending = await f.pending(); assert.equal(pending.tool, 'codex.mcpElicitation');
    if (mode === 'form') {
      assert.throws(() => f.bridge.store.answerPermission(pending.id, 'allow', { [MCP_FORM_QUESTION]: '{}' }), { code: 'invalid_answers' });
      assert.equal(f.bridge.store.getPermission(pending.id).decision, 'pending');
    }
    f.bridge.store.answerPermission(pending.id, 'allow', mode === 'form' ? answers : undefined);
    assert.deepEqual(await work, { action: 'accept', content: mode === 'form' ? content : null, _meta: null });
  } finally { f.abort.abort(); await work?.catch(() => {}); f.clean(); }
});
test('Codex permission tool grants exactly the requested access for one turn and shows command additions', async () => {
  const f = fixture(); let work: Promise<unknown> | undefined;
  try {
    const permissions = { network: { enabled: true }, fileSystem: { read: ['/approved'], write: null } };
    work = f.requests.handle('item/permissions/requestApproval', { threadId: 'thread', turnId: 'turn', itemId: 'p', cwd: f.root, permissions }, 2);
    const pending = await f.pending(); assert.deepEqual(pending.input.permissions, permissions);
    f.bridge.store.answerPermission(pending.id, 'allow');
    assert.deepEqual(await work, { permissions, scope: 'turn' });
    const networkApprovalContext = { host: 'example.invalid', protocol: 'https' };
    work = f.requests.handle('item/commandExecution/requestApproval', { threadId: 'thread', turnId: 'turn', networkApprovalContext, additionalPermissions: permissions }, 3);
    const command = await f.pending(); assert.equal(command.input.kind, 'network'); assert.deepEqual(command.input.additionalPermissions, permissions);
    f.bridge.store.answerPermission(command.id, 'deny'); assert.deepEqual(await work, { decision: 'decline' });
  } finally { f.abort.abort(); await work?.catch(() => {}); f.clean(); }
});
for (const condition of ['foreign', 'cancel', 'resolved', 'denied', 'review', 'never'] as const) test(`native permissions remain fenced: ${condition}`, async () => {
  const f = fixture(condition === 'review', condition === 'never'); let work: Promise<unknown> | undefined;
  try {
    work = f.requests.handle('item/permissions/requestApproval', { threadId: condition === 'foreign' ? 'foreign' : 'thread', turnId: 'turn', itemId: 'p', cwd: f.root, permissions: { network: { enabled: true } } }, 4);
    if (!['foreign', 'review', 'never'].includes(condition)) {
      const pending = await f.pending();
      if (condition === 'cancel') f.abort.abort();
      else if (condition === 'resolved') f.requests.resolvedRequest(4);
      else f.bridge.store.answerPermission(pending.id, 'deny');
    }
    assert.deepEqual(await work, { permissions: {}, scope: 'turn' });
    assert.equal(f.bridge.store.pendingPermissions(f.run.id).length, 0);
  } finally { f.abort.abort(); await work?.catch(() => {}); f.clean(); }
});
