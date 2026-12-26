import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Bridge } from '../src/service.js';
import { CodexClient } from '../src/codex-client.js';
import { codexModels } from '../src/codex-models.js';
import { runCodex } from '../src/codex-runtime.js';
import { discoverAccountLimits } from '../src/limits.js';
import type { StartInput } from '../src/types.js';
const fixture = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
function setup(scenario: string, mode: 'review' | 'write' = 'review', overrides: Partial<StartInput> = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-codex-'))); const record = join(root, 'rpc.jsonl');
  const settings = { stateDir: join(root, 'state'), executable: '', codexExecutable: process.execPath, maxActive: 1, staleMs: 120_000 };
  const bridge = new Bridge(settings, () => {});
  const start = bridge.start({ runtime: 'codex', requestKey: scenario, prompt: 'Fixture', cwd: root, ...overrides });
  bridge.store.attachWorker(start.run.id, 'fixture', process.pid); bridge.store.claimRun(start.run.id, 'fixture');
  const run = bridge.store.getRun(start.run.id), conversation = { ...start.conversation, mode };
  const abort = new AbortController();
  const open = () => {
    const client = new CodexClient(process.execPath, root, { args: [fixture, scenario, record], requestTimeoutMs: 2000 });
    if (scenario.startsWith('speed-')) client.supportsServiceTierForTurn = async () => scenario !== 'speed-legacy';
    return client;
  };
  const events = () => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [];
  return { root, bridge, run, conversation, settings, abort, open, events, clean: () => { bridge.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
test('Codex discovery reads all native model pages without creating a thread', async () => {
  const f = setup('discovery'); const client = f.open();
  try { await client.initialize(); assert.equal((await codexModels(client))[0]?.model, 'native-model'); await client.close(); assert.equal(f.events().filter(e => e.method?.startsWith('thread/') || e.method?.startsWith('turn/')).length, 0); }
  finally { await client.close(); f.clean(); }
});

test('Codex native persistent defaults update the running deadline and the saved effort', async () => {
  const f = setup('persistent-default');
  try {
    assert.equal(f.run.timeoutMs, 1_800_000);
    const queued = f.bridge.start({ conversationId: f.conversation.id, requestKey: 'queued', prompt: 'Continue' });
    const execute = (id: string) => runCodex(f.settings, f.bridge.store, f.bridge.store.getRun(id),
      f.bridge.store.getConversation(f.conversation.id), 'fixture', f.abort, f.open);
    assert.ok((await execute(f.run.id)).success);
    f.bridge.store.finishRun(f.run.id, 'fixture', 'succeeded', 'ok');
    assert.equal(f.bridge.get(f.run.id).run.timeoutMs, 86_400_000);
    assert.equal(f.bridge.get(f.run.id).conversation.effort, 'persistent');
    f.bridge.store.attachWorker(queued.run.id, 'fixture', process.pid);
    assert.ok(f.bridge.store.claimRun(queued.run.id, 'fixture'));
    assert.ok((await execute(queued.run.id)).success);
    assert.equal(f.bridge.get(queued.run.id).run.timeoutMs, 86_400_000);
    assert.deepEqual(f.events().filter(e => e.method === 'turn/start').map(e => e.params.effort), ['persistent', 'persistent']);
  } finally { f.clean(); }
});

for (const serviceTier of ['default', 'priority', 'ultrafast']) test(`Codex sends ${serviceTier} only on the delegated turn alongside reasoning effort`, async () => {
  const f = setup('speed-selection', 'review', { serviceTier, effort: 'low' });
  try {
    assert.equal(f.bridge.get(f.run.id).run.serviceTier, serviceTier);
    const result = await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    assert.equal(result.success, true);
    const start = f.events().find(e => e.method === 'thread/start');
    assert.equal('serviceTier' in start.params, false);
    assert.equal('service_tier' in start.params.config, false);
    const turn = f.events().find(e => e.method === 'turn/start');
    assert.equal(turn.params.serviceTierForTurn, serviceTier);
    assert.equal(turn.params.effort, 'low');
    assert.equal('serviceTier' in turn.params, false);
  } finally { f.clean(); }
});

test('Codex speed selection is per run on follow-ups and forks', async () => {
  const f = setup('speed-selection', 'review', { serviceTier: 'ultrafast' });
  try {
    const run = (r: typeof f.run, c: typeof f.conversation) =>
      runCodex(f.settings, f.bridge.store, r, c, 'fixture', f.abort, f.open);
    assert.equal((await run(f.run, f.conversation)).success, true);
    f.bridge.store.finishRun(f.run.id, 'fixture', 'succeeded', 'native result');
    const next = f.bridge.start({ requestKey: 'follow-up', conversationId: f.conversation.id, prompt: 'Follow-up' });
    assert.equal(next.run.serviceTier, null);
    f.bridge.store.attachWorker(next.run.id, 'fixture', process.pid);
    f.bridge.store.claimRun(next.run.id, 'fixture');
    assert.equal((await run(f.bridge.store.getRun(next.run.id), next.conversation)).success, true);
    f.bridge.store.finishRun(next.run.id, 'fixture', 'succeeded', 'native result');
    const fork = f.bridge.fork({ requestKey: 'fork', sourceConversationId: f.conversation.id, prompt: 'Fork', serviceTier: 'priority' });
    f.bridge.store.attachWorker(fork.run.id, 'fixture', process.pid);
    f.bridge.store.claimRun(fork.run.id, 'fixture');
    assert.equal((await run(f.bridge.store.getRun(fork.run.id), fork.conversation)).success, true);
    assert.deepEqual(f.events().filter(e => e.method === 'turn/start').map(e => e.params.serviceTierForTurn), ['ultrafast', undefined, 'priority']);
    assert.ok(f.events().some(e => e.method === 'thread/resume'));
    assert.ok(f.events().some(e => e.method === 'thread/fork'));
  } finally { f.clean(); }
});

for (const [scenario, serviceTier, code] of [
  ['speed-selection', 'unavailable', 'service_tier_unavailable'],
  ['speed-legacy', 'priority', 'service_tier_unsupported'],
] as const) test(`Codex rejects ${code} before opening a thread or sending a prompt`, async () => {
  const f = setup(scenario, 'review', { serviceTier });
  try {
    await assert.rejects(runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open), { code });
    assert.equal(f.events().some(e => /^(thread|turn)\//.test(e.method ?? '')), false);
  } finally { f.clean(); }
});
test('native runtime launches the canonical executable behind an installation symlink', { skip: process.platform === 'win32' }, async () => {
  const f = setup('canonical-executable'); const link = join(f.root, 'codex-link');
  symlinkSync(process.execPath, link);
  const client = new CodexClient(link, f.root, { args: [fixture, 'canonical-executable', join(f.root, 'canonical.jsonl')] });
  try { await client.initialize(); assert.equal(client.child.spawnfile, realpathSync.native(process.execPath)); }
  finally { await client.close(); f.clean(); }
});
for (const [scenario, expected] of [['steer-ok', 'accepted'], ['steer-race', 'accepted'], ['steer-refused', 'rejected'], ['steer-unsupported', 'rejected'], ['steer-wrong-id', 'unknown'], ['steer-drop', 'unknown']]) test(`Codex real stdio steering: ${scenario}`, async () => {
  const f = setup(scenario!);
  const work = runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
  void work.catch(() => {});
  try {
    const deadline = Date.now() + 5000;
    while (!f.bridge.store.getRun(f.run.id).steeringOpen) { if (Date.now() > deadline) throw new Error('No active turn'); await delay(10); }
    const input = { runId: f.run.id, requestKey: 'live-steer', prompt: 'Focus on tests now' };
    const receipt = f.bridge.steer(input);
    assert.equal(f.bridge.steer(input).id, receipt.id);
    if (scenario === 'steer-drop') await assert.rejects(work);
    else await work;
    assert.equal(f.bridge.store.getSteering(receipt.id).status, expected);
    assert.equal(f.events().filter(e => e.method === 'turn/start').length, 1);
    const sends = f.events().filter(e => e.method === 'turn/steer');
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0].params, { threadId: 'native-thread', expectedTurnId: 'native-turn', input: [{ type: 'text', text: input.prompt, text_elements: [] }] });
    assert.equal(f.bridge.store.getRun(f.run.id).steeringOpen, false);
    assert.throws(() => f.bridge.steer({ ...input, requestKey: 'too-late' }), { code: 'not_steerable' });
  } finally { f.abort.abort(); await work.catch(() => {}); f.clean(); }
});
test('Codex account limit probe uses real stdio without creating threads or leaking identity', async () => {
  const f = setup('limits');
  try {
    const result = await discoverAccountLimits(f.settings, 'codex', { openCodex: f.open });
    assert.equal(result.buckets[0]?.windows[0]?.window?.usedPercent, 12);
    assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
    assert.equal(f.events().some(e => /^(thread|turn)\//.test(e.method ?? '')), false);
  } finally { f.clean(); }
});
for (const scenario of ['usage', 'usage-interrupted']) test(`Codex usage filters foreign identities and retains partial accounting: ${scenario}`, async () => {
  const f = setup(scenario);
  try {
    const work = runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    if (scenario === 'usage-interrupted') await assert.rejects(work, { code: 'unknown_outcome' });
    else await work;
    const usage = f.bridge.get(f.run.id).run.usage;
    assert.equal(usage?.cumulative.tokens?.total, 100);
    assert.equal(usage?.lastReported?.input, 10);
    assert.equal(usage?.status, scenario === 'usage' ? 'reported' : 'partial');
  } finally { f.clean(); }
});
test('usage storage failure cannot fail Codex transport or change a completed result', async () => {
  const f = setup('usage');
  let attempts = 0;
  try {
    f.bridge.store.recordUsage = () => { attempts++; throw new Error('Simulated disk failure'); };
    const result = await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    assert.equal(result.success, true); assert.equal(result.text, 'native result');
    assert.equal(attempts, 2, 'Exercise both the streamed snapshot and terminal update');
  } finally { f.clean(); }
});
for (const scenario of ['basic', 'early-complete', 'unknown-request', 'mcp-enabled']) test(`Codex completes ${scenario} and records native identity before dispatch`, async () => {
  const f = setup(scenario);
  try {
    const result = await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    assert.equal(result.success, true); assert.equal(result.text, 'native result');
    const saved = f.bridge.store.getConversation(f.conversation.id); assert.equal(saved.nativeId, 'native-thread'); assert.equal(saved.model, 'native-model');
    const start = f.events().find(e => e.method === 'thread/start'); assert.equal(start.params.approvalPolicy, 'on-request');
    assert.equal(start.params.config['windows.sandbox'], undefined, 'Never downgrade the native Windows sandbox');
    assert.equal(start.params.config.mcp_servers, undefined, 'Preserve configured MCP servers');
    assert.equal(Object.keys(start.params.config).some(k => /^(features\.|skills\.|web_search|project_doc)/.test(k)), false);
    assert.equal(f.events().find(e => e.method === 'turn/start').params.effort, 'high');
  } finally { f.clean(); }
});
for (const [scenario, code] of [['signed-out', 'auth_required'], ['unsafe', 'sandbox_unavailable'], ['before-dispatch-crash', 'codex_transport'], ['after-dispatch-crash', 'unknown_outcome'], ['invalid-json', 'unknown_outcome']]) test(`Codex fails safely: ${scenario}`, async () => {
  const f = setup(scenario!);
  try { await assert.rejects(runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open), { code }); }
  finally { f.clean(); }
});
test('Codex resumes the saved native thread and refuses identity substitution', async () => {
  const f = setup('wrong-resume');
  try { await assert.rejects(runCodex(f.settings, f.bridge.store, f.run, { ...f.conversation, nativeId: 'native-thread' }, 'fixture', f.abort, f.open), { code: 'session_identity_changed' }); assert.equal(f.events().some(e => e.method === 'turn/start'), false); assert.equal(f.events().find(e => e.method === 'thread/resume').params.threadId, 'native-thread'); }
  finally { f.clean(); }
});
for (const scenario of ['approval', 'file', 'question', 'foreign-approval', 'resolved', 'stdin-approval', 'patch-updated', 'empty-patch', 'patch-pending']) test(`Codex permission lifecycle: ${scenario}`, async () => {
  const f = setup(scenario, 'write');
  let answered = false;
  const timer = setInterval(() => {
    const p = f.bridge.store.pendingPermissions(f.run.id)[0]; if (!p || scenario === 'resolved' || scenario === 'patch-pending') return;
    if (scenario === 'patch-updated') assert.deepEqual(p.input.changes, [{ path: 'new.txt', diff: '+updated' }]);
    f.bridge.store.answerPermission(p.id, 'allow', scenario === 'question' ? { 'Which colour?': 'Blue' } : undefined); answered = true;
  }, 20);
  try {
    await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    assert.equal(answered, !['foreign-approval', 'resolved', 'stdin-approval', 'empty-patch', 'patch-pending'].includes(scenario));
    if (scenario === 'approval') assert.deepEqual(f.events().find(e => e.decision).decision, { decision: 'accept' });
    if (scenario === 'stdin-approval') assert.deepEqual(f.events().find(e => e.decision).decision, { decision: 'decline' });
    if (scenario === 'empty-patch' || scenario === 'patch-pending') assert.deepEqual(f.events().find(e => e.fileDecision).fileDecision, { decision: 'decline' });
    if (scenario === 'question') assert.deepEqual(f.events().find(e => e.questionAnswer).questionAnswer, { answers: { colour: { answers: ['Blue'] } } });
    assert.equal(f.bridge.store.pendingPermissions(f.run.id).length, 0);
  } finally { clearInterval(timer); f.clean(); }
});
test('Codex review mode declines even a native escalation request', async () => {
  const f = setup('approval');
  try { await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open); assert.deepEqual(f.events().find(e => e.decision).decision, { decision: 'decline' }); }
  finally { f.clean(); }
});
test('Codex cancellation interrupts the exact turn and kills owned grandchildren', async () => {
  const f = setup('cancel');
  const pending = runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
  void pending.catch(() => {});
  try {
    let pid: number | undefined;
    for (let i = 0; i < 200 && !pid; i++) { pid = f.events().find(e => e.grandchild)?.grandchild; await delay(20); }
    assert.ok(pid); f.abort.abort(); await assert.rejects(pending, { code: 'unknown_outcome' });
    assert.equal(f.events().find(e => e.method === 'turn/interrupt').params.turnId, 'native-turn');
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) { try { process.kill(pid, 0); } catch { alive = false; } if (alive) await delay(20); }
    assert.equal(alive, false);
  } finally { f.abort.abort(); await pending.catch(() => {}); f.clean(); }
});

test('Codex abort during startup closes pending RPCs without an uncertain dispatch', async () => {
  const f = setup('startup-hang');
  const pending = runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
  try {
    for (let i = 0; i < 100 && !f.events().length; i++) await delay(10);
    f.abort.abort(); await assert.rejects(pending, { code: 'codex_closed' });
    assert.equal(f.events().some(e => e.method === 'turn/start'), false);
  } finally { await pending.catch(() => {}); f.clean(); }
});

for (const permissions of [
  { runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  { runtime: 'codex', sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' },
  { runtime: 'codex', sandbox: 'read-only', approvalPolicy: 'untrusted', approvalsReviewer: 'user' },
  { runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: { granular: { sandbox_approval: true, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: false } }, approvalsReviewer: 'user' },
] as const) test(`Codex forwards and verifies explicit native permissions: ${JSON.stringify(permissions)}`, async () => {
  const f = setup('early-complete', 'write');
  try {
    await runCodex(f.settings, f.bridge.store, { ...f.run, permissions }, f.conversation, 'fixture', f.abort, f.open);
    for (const method of ['thread/start', 'turn/start']) {
      const params = f.events().find(e => e.method === method).params;
      assert.deepEqual(params.approvalPolicy, permissions.approvalPolicy); assert.equal(params.approvalsReviewer, permissions.approvalsReviewer);
    }
    const applied = f.bridge.store.events(f.run.id).find(e => e.type === 'started')!.data as any;
    assert.deepEqual(applied.permissionsRequested, permissions);
  } finally { f.clean(); }
});
for (const scenario of ['reviewer-downgrade', 'policy-downgrade']) test(`Codex refuses changed permissions before dispatch: ${scenario}`, async () => {
  const f = setup(scenario, 'write');
  try {
    await assert.rejects(runCodex(f.settings, f.bridge.store, { ...f.run, permissions: { runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' } }, f.conversation, 'fixture', f.abort, f.open), { code: 'sandbox_unavailable' });
    assert.equal(f.events().some(e => e.method === 'turn/start'), false);
  } finally { f.clean(); }
});
test('Codex never policy does not forward an unexpected native escalation', async () => {
  const f = setup('approval', 'write');
  try {
    await runCodex(f.settings, f.bridge.store, { ...f.run, permissions: { runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'never', approvalsReviewer: 'user' } }, f.conversation, 'fixture', f.abort, f.open);
    assert.deepEqual(f.events().find(e => e.decision).decision, { decision: 'decline' });
    assert.equal(f.bridge.store.events(f.run.id).some(e => e.type === 'needs_input'), false);
  } finally { f.clean(); }
});

for (const [native, reason] of [['usageLimitExceeded', 'allowance_exhausted'], ['sessionBudgetExceeded', 'allowance_exhausted'], ['rateLimitExceeded', 'throttled'], ['serverOverloaded', 'capacity']]) test(`Codex persists native stop evidence: ${native}`, async () => {
  const f = setup(`stop-${native}`);
  try {
    const result = await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, f.open);
    assert.equal(result.success, false);
    const diagnostics = f.bridge.store.getRun(f.run.id).diagnostics!;
    assert.equal(diagnostics.stopReason, reason); assert.equal(diagnostics.nativeCode, native); assert.equal(diagnostics.runtime?.state, 'exited');
    assert.equal(diagnostics.shutdown, 'clean'); assert.equal(diagnostics.transcript, 'runtime_reported');
  } finally { f.clean(); }
});

test('diagnostics storage failure cannot mask a Codex result or prevent runtime exit', async () => {
  const f = setup('basic'); let client: CodexClient | undefined;
  try {
    f.bridge.store.recordDiagnostics = () => { throw new Error('Disk unavailable'); };
    const result = await runCodex(f.settings, f.bridge.store, f.run, f.conversation, 'fixture', f.abort, () => { client = f.open(); return client; });
    assert.equal(result.success, true); assert.ok(client?.child.exitCode !== null || client?.child.signalCode !== null);
  } finally { f.clean(); }
});


for (const scope of ['workspace', 'host'] as const) test(`Codex full access does not imply host scope: ${scope}`, async () => {
  const f = setup('early-complete', 'write');
  const permissions = { runtime: 'codex', sandbox: 'danger-full-access', approvalPolicy: 'on-request', approvalsReviewer: 'user' } as const;
  try {
    await runCodex(f.settings, f.bridge.store, { ...f.run, permissions }, { ...f.conversation, scope }, 'fixture', f.abort, f.open);
    const params = f.events().find(e => e.method === 'thread/start').params;
    assert.equal(params.sandbox, 'danger-full-access'); assert.equal(params.approvalPolicy, 'on-request');
    if (scope === 'host') { assert.match(params.developerInstructions, /human owner has authorized work outside/); assert.doesNotMatch(params.developerInstructions, /Stay within|Do not push/); }
    else assert.match(params.developerInstructions, /Stay within the assigned workspace/);
    assert.match(params.developerInstructions, /modify agent configuration/);
    assert.equal((f.bridge.store.events(f.run.id).find(e => e.type === 'started')!.data as any).scope, scope);
  } finally { f.clean(); }
});
test('Codex refuses an incompatible host scope before opening its runtime', async () => {
  const f = setup('early-complete', 'write');
  try {
    await assert.rejects(runCodex(f.settings, f.bridge.store, f.run, { ...f.conversation, scope: 'host' }, 'fixture', f.abort, () => { throw new Error('must not open'); }), { code: 'invalid_scope' });
    assert.deepEqual(f.events(), []);
  } finally { f.clean(); }
});


for (const scope of ['workspace', 'host'] as const) test(`Codex outside patch approval root respects scope and remains one-shot: ${scope}`, async () => {
  const f = setup('file-host-root', 'write');
  const permissions = { runtime: 'codex', sandbox: 'danger-full-access', approvalPolicy: 'on-request', approvalsReviewer: 'user' } as const;
  const work = runCodex(f.settings, f.bridge.store, { ...f.run, permissions }, { ...f.conversation, scope }, 'fixture', f.abort, f.open);
  void work.catch(() => {});
  try {
    if (scope === 'host') {
      const deadline = Date.now() + 5000;
      while (!f.bridge.store.pendingPermissions(f.run.id).length) { if (Date.now() > deadline) throw new Error('No patch approval'); await delay(10); }
      const pending = f.bridge.store.pendingPermissions(f.run.id)[0]!;
      assert.equal(pending.tool, 'codex.fileChange');
      f.bridge.store.answerPermission(pending.id, 'allow');
    }
    await work;
    assert.deepEqual(f.events().find(e => e.fileDecision).fileDecision, { decision: scope === 'host' ? 'accept' : 'decline' });
  } finally { f.abort.abort(); await work.catch(() => {}); f.clean(); }
});


for (const scenario of ['early-complete', 'profile-missing', 'profile-wide']) test(`Codex approved review folders use a checked native profile on thread and turn: ${scenario}`, async () => {
  const f = setup(scenario);
  const cwd = join(f.root, 'review'), brief = join(f.root, 'brief'), output = join(f.root, 'output');
  for (const path of [cwd, brief, output]) mkdirSync(path);
  const c = { ...f.conversation, cwd, additionalFolders: [{ path: brief, access: 'read-only' as const }, { path: output, access: 'read-write' as const }] };
  try {
    const work = runCodex(f.settings, f.bridge.store, f.run, c, 'fixture', f.abort, f.open);
    if (scenario !== 'early-complete') { await assert.rejects(work, { code: 'sandbox_unavailable' }); assert.equal(f.events().some(e => e.method === 'turn/start'), false); }
    else {
      assert.equal((await work).success, true);
      const start = f.events().find(e => e.method === 'thread/start').params;
      const turn = f.events().find(e => e.method === 'turn/start').params;
      assert.equal(start.sandbox, undefined); assert.equal(turn.sandboxPolicy, undefined);
      assert.equal(turn.permissions, start.permissions); assert.equal(turn.approvalPolicy, 'on-request');
      assert.equal(start.config.default_permissions, start.permissions);
      const profile = start.config.permissions[start.permissions];
      assert.equal(profile.filesystem[cwd], 'read'); assert.equal(profile.filesystem[brief], 'read');
      assert.equal(profile.filesystem[output]['.'], 'write'); assert.equal(profile.filesystem[output]['.codex'], 'read');
      assert.equal(profile.network.enabled, false);
    }
  } finally { f.clean(); }
});
