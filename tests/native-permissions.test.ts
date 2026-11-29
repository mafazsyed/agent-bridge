import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Bridge } from '../src/service.js';
import { Store } from '../src/store.js';
import { CLAUDE_PERMISSION_MODES, runtimePermissionsSchema, validatePermissions, type RuntimePermissions } from '../src/permission-options.js';
import { claudePermissionPolicy, runClaude } from '../src/runtime.js';
import { discoverClaudePermissions, discoverCodexPermissions, codexPermissionCatalogue } from '../src/permission-discovery.js';
import { mkdirSync } from 'node:fs';
import { BridgeError } from '../src/types.js';
import { CodexRpcError } from '../src/codex-client.js';
import type { query, Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { MCP_FORM_QUESTION } from '../src/elicitation.js';

function setup() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-native-permissions-')));
  const settings = { stateDir: join(root, 'state'), executable: 'fixture', codexExecutable: 'fixture', maxActive: 1, staleMs: 120_000 };
  const bridge = new Bridge(settings, () => {});
  return { root, settings, bridge, clean() { bridge.close(); rmSync(root, { force: true, recursive: true }); } };
}
function git(root: string) {
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
}

test('native permissions persist defaults and snapshot each queued override without changing prior receipts', () => {
  const f = setup(); git(f.root);
  try {
    const first = f.bridge.start({ requestKey: 'first', prompt: 'plan', cwd: f.root, mode: 'write', baseRef: 'HEAD', permissions: { runtime: 'claude', permissionMode: 'plan' } });
    const second = f.bridge.start({ requestKey: 'second', prompt: 'edit', conversationId: first.conversation.id, permissions: { runtime: 'claude', permissionMode: 'acceptEdits' } });
    const third = f.bridge.start({ requestKey: 'third', prompt: 'plan again', conversationId: first.conversation.id });
    const fourth = f.bridge.start({ requestKey: 'fourth', prompt: 'controlled', conversationId: first.conversation.id, permissions: null });
    assert.equal(first.run.permissions?.runtime, 'claude');
    assert.deepEqual(second.run.permissions, { runtime: 'claude', permissionMode: 'acceptEdits' });
    assert.deepEqual(third.run.permissions, first.run.permissions);
    assert.equal(fourth.run.permissions, null);
    assert.deepEqual(f.bridge.store.getConversation(first.conversation.id).permissions, first.run.permissions);
    const reopened = new Store(f.settings.stateDir);
    assert.deepEqual(reopened.getRun(second.run.id).permissions, second.run.permissions); reopened.close();
    assert.throws(() => f.bridge.start({ requestKey: 'second', prompt: 'edit', conversationId: first.conversation.id, permissions: null }), { code: 'idempotency_conflict' });
    assert.throws(() => f.bridge.start({ requestKey: 'cross', prompt: 'x', conversationId: first.conversation.id, permissions: { runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'never', approvalsReviewer: 'user' } }), { code: 'invalid_permissions' });
  } finally { f.clean(); }
});

test('v2 nullable migration preserves existing settings and idempotent replay', () => {
  const f = setup(); const input = { requestKey: 'old', prompt: 'review', cwd: f.root }; const first = f.bridge.start(input); f.bridge.close();
  const db = new DatabaseSync(join(f.settings.stateDir, 'bridge.sqlite'));
  db.exec('ALTER TABLE runs DROP COLUMN permissions_json; ALTER TABLE conversations DROP COLUMN permissions_json; PRAGMA user_version=2'); db.close();
  const migrated = new Bridge(f.settings, () => { throw new Error('must not dispatch twice'); });
  try { assert.equal(migrated.start(input).run.id, first.run.id); assert.equal(migrated.store.getRun(first.run.id).permissions, null); assert.equal(migrated.store.getConversation(first.conversation.id).permissions, null); }
  finally { migrated.close(); rmSync(f.root, { force: true, recursive: true }); }
});

test('runtime schemas reject cross keys, unknown aliases, incomplete granular policies and widening review', () => {
  assert.equal(runtimePermissionsSchema.safeParse({ runtime: 'claude', permissionMode: 'auto', sandbox: 'danger-full-access' }).success, false);
  assert.equal(runtimePermissionsSchema.safeParse({ runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'on-failure', approvalsReviewer: 'user' }).success, false);
  assert.equal(runtimePermissionsSchema.safeParse({ runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: { granular: { rules: true } }, approvalsReviewer: 'user' }).success, false);
  for (const permissionMode of ['acceptEdits', 'auto', 'bypassPermissions'] as const) assert.throws(() => validatePermissions({ runtime: 'claude', permissionMode }, 'claude', 'review'), { code: 'invalid_permissions' });
  for (const sandbox of ['workspace-write', 'danger-full-access'] as const) assert.throws(() => validatePermissions({ runtime: 'codex', sandbox, approvalPolicy: 'never', approvalsReviewer: 'user' }, 'codex', 'review'), { code: 'invalid_permissions' });
});

async function runFixture(permissions: RuntimePermissions | null, work: (options: Options, f: ReturnType<typeof setup>, runId: string) => Promise<void>, override: {
  reviewFolders?: boolean; scope?: 'workspace' | 'host'; applied?: string; initMode?: string; setError?: boolean; autoSupported?: boolean; unknownModel?: boolean; hooksApplied?: boolean;
  setupHang?: 'initialize' | 'models' | 'mode' | 'reinitialize'; cancelSetup?: boolean; drainHang?: boolean; abortDuringDrain?: boolean; failedResult?: boolean; drainError?: boolean; closeError?: boolean;
} = {}) {
  const f = setup();
  const submitted = f.bridge.start({ requestKey: randomUUID(), prompt: 'fixture', cwd: f.root });
  const run = { ...f.bridge.store.getRun(submitted.run.id), permissions };
  const conversation = { ...submitted.conversation, mode: 'write' as 'review' | 'write', scope: override.scope, additionalFolders: [] as import('../src/types.js').AdditionalFolder[] };
  if (override.reviewFolders) {
    conversation.mode = 'review'; conversation.cwd = join(f.root, 'review');
    for (const name of ['review', 'brief', 'output']) mkdirSync(join(f.root, name));
    conversation.additionalFolders = [{ path: join(f.root, 'brief'), access: 'read-only' }, { path: join(f.root, 'output'), access: 'read-write' }];
  }
  f.bridge.store.attachWorker(run.id, 'fixture', process.pid); f.bridge.store.claimRun(run.id, 'fixture');
  let received = false, closed = false, drained = false, options!: Options;
  const abort = new AbortController();
  const control = async (name: typeof override.setupHang) => {
    if (override.setupHang !== name) return;
    if (override.cancelSetup) setTimeout(() => abort.abort(), 5);
    await new Promise(() => {});
  };
  const selected = permissions?.runtime === 'claude' ? permissions.permissionMode : 'default';
  const open = ((input: Parameters<typeof query>[0]) => {
    options = input.options!;
    return {
      initializationResult: async () => { await control('initialize'); return {}; },
      supportedModels: async () => { await control('models'); return [{ value: override.unknownModel ? 'other-model' : run.model, supportsAutoMode: override.autoSupported ?? true }]; },
      setPermissionMode: async (mode: string) => { await control('mode'); assert.equal(received, false); assert.equal(mode, selected); if (override.setError) throw new Error('organization denied'); },
      reinitialize: async () => { await control('reinitialize'); return { current_permission_mode: override.applied ?? selected, hooks_applied: override.hooksApplied ?? true }; },
      close: () => { closed = true; if (override.closeError) throw new Error('Close failed'); },
      async *[Symbol.asyncIterator]() {
        const incoming = typeof input.prompt === 'string' ? null : input.prompt[Symbol.asyncIterator]();
        if (incoming) { const p = await incoming.next(); assert.equal(p.value.message.content, 'fixture'); }
        received = true;
        yield { type: 'system', subtype: 'init', session_id: conversation.id, model: 'fixture', permissionMode: override.initMode ?? selected };
        await work(options, f, run.id);
        yield override.failedResult ? { type: 'result', subtype: 'error_max_turns', session_id: conversation.id, is_error: true, errors: ['Turn limit'] }
          : { type: 'result', subtype: 'success', session_id: conversation.id, is_error: false, result: 'done' };
        if (override.abortDuringDrain) { abort.abort(); assert.equal(closed, false, 'Completed native turn must flush before close'); }
        if (override.drainHang) await new Promise(() => {});
        if (override.drainError) throw new Error('Transcript flush failed');
        if (incoming) assert.equal((await incoming.next()).done, true);
        drained = true;
      },
    };
  }) as unknown as typeof query;
  try { await runClaude(f.settings, f.bridge.store, run, conversation, 'fixture', abort, open, { setupMs: 40, drainMs: 40 }); return { received, closed, drained, options }; }
  catch (error) { Object.assign(error as Error, { received, closed }); throw error; }
  finally { f.clean(); }
}
async function hook(options: Options, tool: string, input: any, mode?: string) {
  const callback = options.hooks!.PreToolUse![0]!.hooks[0]!;
  return callback({ hook_event_name: 'PreToolUse', session_id: 'fixture', transcript_path: 'fixture', cwd: options.cwd!, tool_name: tool, tool_input: input, tool_use_id: 'fixture', ...(mode ? { permission_mode: mode } : {}) }, 'fixture', { signal: new AbortController().signal });
}
test('Claude configured MCP/browser tools and native subagents reach the native permission engine', async () => {
  await runFixture({ runtime: 'claude', permissionMode: 'default' }, async options => {
    assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
    assert.deepEqual(options.settingSources, ['user', 'project', 'local']);
    assert.equal(options.strictMcpConfig, undefined); assert.equal(options.extraArgs, undefined);
    assert.ok(options.projectConfigRoot);
    for (const tool of ['Agent', 'Skill', 'WebSearch', 'mcp__computer__screenshot', 'mcp__browser__click']) assert.deepEqual(await hook(options, tool, {}, 'default'), {});
  });
});
test('Claude MCP elicitation uses the existing approval channel and preserves typed form answers', async () => {
  await runFixture(null, async (options, f, runId) => {
    const response = options.onElicitation!({ mode: 'form', serverName: 'fixture', message: 'Choose', requestedSchema: { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'] } }, { signal: new AbortController().signal, requestId: 'native-form' });
    await new Promise(r => setTimeout(r, 10));
    const pending = f.bridge.store.pendingPermissions(runId)[0]!;
    assert.equal(pending.tool, 'claude.mcpElicitation');
    f.bridge.store.answerPermission(pending.id, 'allow', { [MCP_FORM_QUESTION]: '{"count":2}' });
    assert.deepEqual(await response, { action: 'accept', content: { count: 2 } });
    const denied = options.onElicitation!({ mode: 'url', serverName: 'fixture', message: 'Sign in', url: 'https://example.invalid/auth' }, { signal: new AbortController().signal, requestId: 'native-url' });
    await new Promise(r => setTimeout(r, 10));
    f.bridge.store.answerPermission(f.bridge.store.pendingPermissions(runId)[0]!.id, 'deny');
    assert.deepEqual(await denied, { action: 'decline' });
  });
});
for (const permissionMode of CLAUDE_PERMISSION_MODES) test(`Claude native ${permissionMode}: pass-through decisions with enforced boundaries`, async () => {
  const result = await runFixture({ runtime: 'claude', permissionMode }, async (options, f) => {
    assert.equal(options.permissionMode, permissionMode);
    assert.equal(options.allowDangerouslySkipPermissions, permissionMode === 'bypassPermissions' ? true : undefined);
    assert.deepEqual(options.allowedTools, []);
    const edit = await hook(options, 'Write', { file_path: join(f.root, 'file.txt'), content: 'test' }, permissionMode);
    if (permissionMode === 'plan') assert.equal((edit as any).hookSpecificOutput.permissionDecision, 'deny');
    else assert.deepEqual(edit, {});
    assert.equal((await hook(options, 'Write', { file_path: join(f.root, '..', 'outside.txt') }, permissionMode) as any).hookSpecificOutput.permissionDecision, 'deny');
    const background = await hook(options, 'Bash', { command: 'echo test', run_in_background: true }, permissionMode);
    if (permissionMode === 'plan') assert.equal((background as any).hookSpecificOutput.permissionDecision, 'deny');
    else assert.deepEqual(background, {});
    assert.equal((await hook(options, 'Write', { file_path: join(f.root, '.codex', 'config.toml') }, permissionMode) as any).hookSpecificOutput.permissionDecision, 'deny');
  });
  assert.equal(result.received, true); assert.equal(result.closed, true); assert.equal(result.drained, true);
});

test('Claude native callback forwards an edit instead of auto-allowing like the legacy preset', async () => {
  await runFixture({ runtime: 'claude', permissionMode: 'default' }, async (options, f, runId) => {
    const response = options.canUseTool!('Write', { file_path: join(f.root, 'test.txt'), content: 'test' }, { signal: new AbortController().signal, toolUseID: 'fixture', requestId: 'fixture' });
    await new Promise(r => setTimeout(r, 10));
    const pending = f.bridge.store.pendingPermissions(runId)[0]!; assert.equal(pending.tool, 'Write');
    f.bridge.store.answerPermission(pending.id, 'deny'); assert.equal((await response)?.behavior, 'deny');
  });
  await runFixture(null, async (options, f) => {
    assert.deepEqual(options.allowedTools, ['Read', 'Glob', 'Grep', 'Edit', 'Write']);
    assert.equal((await hook(options, 'Write', { file_path: join(f.root, 'file.txt') }) as any).hookSpecificOutput.permissionDecision, 'allow');
    assert.equal((await hook(options, 'Bash', { command: 'echo test' }) as any).hookSpecificOutput.permissionDecision, 'ask');
  });
});
for (const permissions of [null, { runtime: 'claude' as const, permissionMode: 'default' as const }]) test(`usage storage failure cannot interrupt Claude result/flush: ${JSON.stringify(permissions)}`, async () => {
  const result = await runFixture(permissions, async (_options, f) => {
    f.bridge.store.recordUsage = () => { throw new Error('Simulated disk failure'); };
  });
  assert.equal(result.received, true); assert.equal(result.drained, true); assert.equal(result.closed, true);
});
for (const override of [{ applied: 'default' }, { setError: true }, { autoSupported: false }, { unknownModel: true }, { hooksApplied: false }]) test(`Claude unavailable mode refuses before prompt: ${JSON.stringify(override)}`, async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'auto' }, async () => { throw new Error('no tools'); }, override), { code: 'permissions_unavailable', received: false, closed: true });
});
test('Claude post-dispatch mode drift is uncertain, never silently downgraded', async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'acceptEdits' }, async () => { throw new Error('no tools'); }, { initMode: 'default' }), { code: 'unknown_outcome', received: true, closed: true });
});
test('legacy reset rejects a resumed native mode', async () => {
  await assert.rejects(runFixture(null, async () => { throw new Error('no tools'); }, { initMode: 'bypassPermissions' }), { code: 'unknown_outcome', received: true, closed: true });
});
for (const permissions of [null, { runtime: 'claude' as const, permissionMode: 'bypassPermissions' as const }]) test(`hook mode drift is recorded and cannot finish successfully: ${JSON.stringify(permissions)}`, async () => {
  await assert.rejects(runFixture(permissions, async (options, f, id) => {
    const result = await hook(options, 'Read', { file_path: join(f.root, 'file.txt') }, 'unexpected');
    assert.equal((result as any).hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(f.bridge.store.events(id, 0).some(e => e.type === 'warning' && (e.data as any).code === 'permission_mode_changed'));
  }), { code: 'unknown_outcome', received: true, closed: true });
});
for (const setupHang of ['initialize', 'models', 'mode', 'reinitialize'] as const) for (const cancelSetup of [false, true]) test(`Claude setup ${setupHang} is bounded and cancellation is predispatch: ${cancelSetup}`, async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'auto' }, async () => { throw new Error('no tools'); }, { setupHang, cancelSetup }), { code: cancelSetup ? 'cancelled' : 'permissions_unavailable', received: false, closed: true });
});
test('a result followed by stuck transcript shutdown is uncertain and bounded', async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'default' }, async () => {}, { drainHang: true }), { code: 'unknown_outcome', received: true, closed: true, completedResult: 'done' });
});
test('a non-fork failed native turn with failed transcript shutdown is also uncertain', async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'default' }, async () => {}, { failedResult: true, drainError: true }),
    { code: 'unknown_outcome', received: true, closed: true, completedResult: 'Turn limit' });
});
test('a missing native hook permission mode is denied and cannot finish successfully', async () => {
  await assert.rejects(runFixture({ runtime: 'claude', permissionMode: 'default' }, async (options, f) => {
    const result = await hook(options, 'Read', { file_path: join(f.root, 'file.txt') });
    assert.equal((result as any).hookSpecificOutput.permissionDecision, 'deny');
  }), { code: 'unknown_outcome', completedResult: 'done' });
});
test('cancellation racing a completed native turn still allows transcript flush', async () => {
  const result = await runFixture({ runtime: 'claude', permissionMode: 'default' }, async () => {}, { abortDuringDrain: true });
  assert.equal(result.drained, true); assert.equal(result.closed, true);
});

test('Claude discovery probes native controls without a model turn or persisted session', async () => {
  let mode = '', options!: Options, next!: Promise<IteratorResult<SDKUserMessage>>, closed = false;
  const result = await discoverClaudePermissions({ stateDir: 'unused', executable: 'unused', maxActive: 1, staleMs: 1000 }, { open: input => {
    options = input.options!; next = (input.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next();
    return { initializationResult: async () => ({ claude_code_version: 'fixture' } as any), setPermissionMode: async m => { mode = m; }, reinitialize: async () => ({ current_permission_mode: mode === 'auto' ? 'default' : mode } as any), close: () => { closed = true; } };
  } });
  assert.deepEqual(result.modes.filter(m => !m.available).map(m => m.value), ['auto']);
  assert.equal(options.persistSession, false); assert.deepEqual(options.tools, []); assert.equal(closed, true);
  assert.equal((await next).done, true);
});
test('Claude discovery bounds unresponsive controls', async () => {
  let closed = false;
  await assert.rejects(discoverClaudePermissions({ stateDir: 'unused', executable: 'unused', maxActive: 1, staleMs: 1000 }, { timeoutMs: 10, open: () => ({ initializationResult: () => new Promise(() => {}), setPermissionMode: async () => {}, reinitialize: async () => ({} as any), close: () => { closed = true; } }) }), { code: 'permission_discovery_timeout' });
  assert.equal(closed, true);
});
test('Codex discovery uses native enums and reports new unsupported values without guessing', () => {
  const value = codexPermissionCatalogue({ definitions: { AskForApproval: { oneOf: [{ enum: ['never', 'new-policy'] }, { properties: { granular: {} } }] }, ApprovalsReviewer: { enum: ['user', 'auto_review', 'guardian_subagent'] }, SandboxMode: { enum: ['read-only', 'workspace-write', 'danger-full-access'] } } }, { allowedSandboxModes: ['read-only'], allowedApprovalsReviewers: ['user'] });
  assert.deepEqual(value.approvalPolicy.find(v => v.value === 'new-policy'), { value: 'new-policy', supported: false, allowedByRequirements: null });
  assert.equal(value.sandbox.find(v => v.value === 'danger-full-access')!.allowedByRequirements, false);
  assert.equal(value.approvalsReviewer.find(v => v.value === 'guardian_subagent')!.supported, false);
  assert.equal(value.approvalsReviewer.find(v => v.value === 'auto_review')!.allowedByRequirements, false);
  assert.throws(() => codexPermissionCatalogue({}, null), { code: 'permission_discovery_failed' });
});
for (const outcome of ['unsupported', 'missing', 'denied']) test(`Codex requirements discovery distinguishes unknown policy from failure: ${outcome}`, async () => {
  const promise = discoverCodexPermissions({ executable: '', codexExecutable: 'fixture', stateDir: 'unused', maxActive: 1, staleMs: 1000 }, {
    generate: async (_, cwd) => { mkdirSync(join(cwd, 'v2')); writeFileSync(join(cwd, 'v2', 'ThreadStartParams.json'), JSON.stringify({ definitions: { AskForApproval: { enum: ['never'] }, SandboxMode: { enum: ['read-only'] }, ApprovalsReviewer: { enum: ['user'] } } })); },
    open: () => ({ initialize: async () => {}, request: async () => {
      if (outcome === 'missing') return {};
      if (outcome === 'unsupported') throw new CodexRpcError(-32601, 'Localized unsupported request');
      throw new BridgeError('codex_rpc', 'Access denied');
    }, close: async () => {} }) as any,
  });
  if (outcome === 'denied') await assert.rejects(promise, /Access denied/);
  else { const result = await promise; assert.equal(result.requirements, null); assert.equal(result.approvalsReviewer[0]!.allowedByRequirements, null); }
});

test('Claude command evidence distinguishes completion, explicit exit code and failure without retaining output', async () => {
  await runFixture(null, async (options, f, runId) => {
    const post = options.hooks!.PostToolUse![0]!.hooks[0]!, fail = options.hooks!.PostToolUseFailure![0]!.hooks[0]!;
    const base = { session_id: 'fixture', transcript_path: 'fixture', cwd: f.root, tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'check' };
    await post({ ...base, hook_event_name: 'PostToolUse', tool_response: { stdout: 'SECRET' } }, 'check', { signal: new AbortController().signal });
    await post({ ...base, hook_event_name: 'PostToolUse', tool_response: { stdout: 'SECRET' } }, 'check', { signal: new AbortController().signal });
    await post({ ...base, tool_use_id: 'exit-check', hook_event_name: 'PostToolUse', tool_response: { exitCode: 1 } }, 'exit-check', { signal: new AbortController().signal });
    await fail({ ...base, tool_use_id: 'failure', hook_event_name: 'PostToolUseFailure', error: 'SECRET' }, 'failure', { signal: new AbortController().signal });
    const commands = f.bridge.store.events(runId).filter(e => e.type === 'command_result');
    assert.equal(commands.length, 3); assert.equal((commands[0]!.data as any).exitCode, null);
    assert.equal((commands[1]!.data as any).exitCode, 1); assert.equal((commands[2]!.data as any).status, 'tool_failed');
    assert.equal(JSON.stringify(commands).includes('SECRET'), false);
  });
});

test('Claude cleanup failure retains the completed result and reports uncertainty', async () => {
  await assert.rejects(runFixture(null, async () => {}, { closeError: true }), { code: 'unknown_outcome', completedResult: 'done' });
});
test('diagnostics storage failure cannot mask a Claude result or prevent its drain', async () => {
  const done = await runFixture(null, async (_options, f) => { f.bridge.store.recordDiagnostics = () => { throw new Error('Disk unavailable'); }; });
  assert.equal(done.drained, true); assert.equal(done.closed, true);
});
test('steering inbox failure cannot prevent Claude runtime cleanup', async () => {
  await assert.rejects(runFixture(null, async (_options, f) => {
    f.bridge.store.closeSteering = () => { throw new Error('Disk unavailable'); };
  }), (error: any) => error.code === 'unknown_outcome' && error.closed === true && error.completedResult === 'done');
});


test('Claude host scope reaches native options and hooks while retaining the selected approval mode', async () => {
  await runFixture({ runtime: 'claude', permissionMode: 'acceptEdits' }, async (options, f) => {
    assert.equal(options.permissionMode, 'acceptEdits');
    assert.equal(options.allowDangerouslySkipPermissions, undefined);
    const prompt = options.systemPrompt as { append: string };
    assert.match(prompt.append, /human owner has authorized work outside/);
    assert.doesNotMatch(prompt.append, /Stay within|Do not push/);
    assert.deepEqual(await hook(options, 'Write', { file_path: join(f.root, '..', 'host-file.txt') }, 'acceptEdits'), {});
    assert.deepEqual(await hook(options, 'Bash', { command: 'service fixture restart', run_in_background: true }, 'acceptEdits'), {});
    assert.equal((await hook(options, 'Write', { file_path: join(f.root, '..', '.codex', 'config.toml') }, 'acceptEdits') as any).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(await hook(options, 'Agent', {}, 'acceptEdits'), {});
  }, { scope: 'host' });
});


for (const permissionMode of [null, 'acceptEdits'] as const) test(`Claude approved review folders reach real SDK options and file hooks: ${permissionMode}`, async () => {
  await runFixture(permissionMode ? { runtime: 'claude', permissionMode } : null, async (options, f) => {
    assert.deepEqual(options.additionalDirectories, [join(f.root, 'brief'), join(f.root, 'output')]);
    assert.deepEqual(options.tools, { type: 'preset', preset: 'claude_code' });
    assert.match((options.systemPrompt as { append: string }).append, /main review workspace is read-only/);
    for (const tool of ['Read', 'Write', 'Edit']) {
      const allowed = await hook(options, tool, { file_path: join(f.root, 'output', 'report.txt') }, permissionMode ?? undefined);
      if (permissionMode) assert.deepEqual(allowed, {});
      else assert.equal((allowed as any).hookSpecificOutput.permissionDecision, 'allow');
    }
    for (const file of [join(f.root, 'review', 'source.txt'), join(f.root, 'brief', 'brief.txt'), join(f.root, 'unapproved.txt'), join(f.root, 'output', '.codex', 'config.toml')]) {
      assert.equal((await hook(options, 'Write', { file_path: file }, permissionMode ?? undefined) as any).hookSpecificOutput.permissionDecision, 'deny');
    }
    assert.equal((await hook(options, 'Bash', { command: 'echo forbidden' }, permissionMode ?? undefined) as any).hookSpecificOutput.permissionDecision, 'deny');
  }, { reviewFolders: true });
});
