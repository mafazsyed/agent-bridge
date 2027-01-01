import { commandKind } from './activity-summary.js';
import { createHash } from 'node:crypto';
import { trackRuntime } from './runtime-process.js';
import { stopReason, saveDiagnostics } from './run-diagnostics.js';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { execFileSync } from 'node:child_process';
import { BridgeError, type AdditionalFolder, type Conversation, type Run } from './types.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
import { CodexClient, CodexRpcError, CODEX_CONFIG, isolatedCodexClient } from './codex-client.js';
import { codexModels } from './codex-models.js';
import { isDeepStrictEqual } from 'node:util';
import { codexPermissionOptions, type CodexPermissionOptions } from './permission-options.js';
import { codexUsage, saveUsage, type RunUsage } from './usage.js';
import { steeringPump } from './steering.js';
import { validateWorkerScope, workerInstructions } from './worker-scope.js';
import { assertAdditionalFolders, codexFolderProfile } from './folder-access.js';
import { elicitationInput, elicitationContent } from './elicitation.js';

export interface RuntimeResult { text: string; success: boolean; errorCode: string | null }
const questionMethod = 'item/tool/requestUserInput';
const commandMethod = 'item/commandExecution/requestApproval';
const fileMethod = 'item/fileChange/requestApproval';
const permissionMethod = 'item/permissions/requestApproval';
const elicitationMethod = 'mcpServer/elicitation/request';
function inside(root: string, path: string) { const p = relative(root, resolve(root, path)); return p === '' || (!p.startsWith('..') && !isAbsolute(p)); }
function terminalError(error: any): string {
  const info = error?.codexErrorInfo;
  if (info === 'unauthorized') return 'auth_required';
  if (['usageLimitExceeded', 'sessionBudgetExceeded'].includes(info)) return 'allowance_exhausted';
  if (info === 'rateLimitExceeded') return 'rate_limited';
  if (info === 'serverOverloaded') return 'capacity';
  return typeof info === 'string' ? info : 'runtime_error';
}
export function verifySandbox(response: any, mode: Conversation['mode'], cwd: string, permissions?: CodexPermissionOptions | null, folders: readonly AdditionalFolder[] = [], profileId?: string) {
  const selected = codexPermissionOptions(mode, permissions, folders);
  const sandbox = response?.sandbox;
  const expected = { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' }[selected.sandbox];
  const roots: string[] = sandbox?.writableRoots ?? [];
  if (profileId) {
    const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    const allowed = folders.filter(f => f.access === 'read-write').map(f => canonical(f.path)).sort();
    if (response.activePermissionProfile?.id !== profileId || response.activePermissionProfile?.extends != null ||
        !Array.isArray(roots) || roots.some(p => typeof p !== 'string') ||
        !isDeepStrictEqual(roots.map(canonical).sort(), allowed)) {
      throw new BridgeError('sandbox_unavailable', 'Codex did not apply the approved folder profile exactly. No prompt was sent; update the CLI or check managed permissions.');
    }
  }
  if (sandbox?.type !== expected || (expected !== 'dangerFullAccess' && sandbox.networkAccess !== false) ||
      !isDeepStrictEqual(response.approvalPolicy, selected.approvalPolicy) || response.approvalsReviewer !== selected.approvalsReviewer ||
      resolve(response.cwd ?? '') !== resolve(cwd) ||
      (expected === 'workspaceWrite' && (!Array.isArray(roots) || (!profileId && roots.some(p => typeof p !== 'string' || !inside(cwd, p))) || sandbox.excludeTmpdirEnvVar !== true || sandbox.excludeSlashTmp !== true))) {
    throw new BridgeError('sandbox_unavailable', 'Codex did not apply the requested workspace sandbox and approval policy. No prompt was sent.');
  }
}

/** Runtime-local approval queue. Never grant session approvals or amend execution rules. */
export class CodexPermissions {
  private chain: Promise<unknown> = Promise.resolve();
  private resolved = new Set<string | number>();
  private pending = new Map<string | number, string>();
  readonly fileItems = new Map<string, unknown>();
  constructor(private store: Store, private run: Run, private conversation: Conversation, private token: string,
    private signal: AbortSignal, private scope: () => { threadId: string | null; turnId: string | null; dispatched: boolean }) {}
  resolvedRequest(id: string | number) {
    this.resolved.add(id);
    const p = this.pending.get(id); if (p) this.store.expirePermission(p, this.token);
  }
  handle(method: string, p: any, id: string | number): Promise<any> {
    const work = this.chain.then(() => this.request(method, p, id));
    this.chain = work.catch(() => {}); return work;
  }
  private async request(method: string, p: any, id: string | number) {
    const deny = method === questionMethod ? { answers: {} } : method === permissionMethod ? { permissions: {}, scope: 'turn' } : method === elicitationMethod ? { action: 'decline', content: null, _meta: null } : { decision: 'decline' };
    if (![questionMethod, commandMethod, fileMethod, permissionMethod, elicitationMethod].includes(method)) throw new Error('Unsupported Codex request');
    const scope = this.scope();
    if (!scope.dispatched || !scope.threadId || !scope.turnId || p?.threadId !== scope.threadId || (p?.turnId !== scope.turnId && !(method === elicitationMethod && p?.turnId == null)) ||
        this.signal.aborted || this.resolved.has(id) || this.store.getRun(this.run.id).cancelRequested || !this.store.heartbeat(this.run.id, this.token)) return deny;
    const question = method === questionMethod || method === elicitationMethod;
    if (!question && this.conversation.mode === 'review') return deny;
    if (!question && codexPermissionOptions(this.conversation.mode, this.run.permissions, this.conversation.additionalFolders).approvalPolicy === 'never') return deny;
    let tool: string; let input: Record<string, unknown>; let reason: string;
    if (method === questionMethod) {
      if (!Array.isArray(p.questions) || !p.questions.length || p.questions.length > 10 || p.questions.some((q: any) => q.isSecret || typeof q.id !== 'string' || typeof q.question !== 'string') ||
          new Set(p.questions.map((q: any) => q.question)).size !== p.questions.length || new Set(p.questions.map((q: any) => q.id)).size !== p.questions.length) return deny;
      tool = 'codex.userInput'; input = { questions: p.questions }; reason = 'Answer the delegated Codex questions. Do not provide passwords or credentials.';
    } else if (method === elicitationMethod) {
      tool = 'codex.mcpElicitation';
      try { input = elicitationInput(p); } catch { return deny; }
      reason = 'An MCP server requests input or browser authentication. Answer its exact form or complete the displayed URL yourself; do not supply passwords or credentials in Bridge answers.';
    } else if (method === permissionMethod) {
      if (!p.permissions || typeof p.permissions !== 'object' || Array.isArray(p.permissions) || typeof p.cwd !== 'string') return deny;
      tool = 'codex.permissions'; input = { permissions: p.permissions, cwd: p.cwd, reason: p.reason ?? null, itemId: p.itemId, environmentId: p.environmentId ?? null };
      reason = 'Approve exactly these requested Codex filesystem/network permissions for this turn only. This can expand access outside the workspace; approve only under the human task authorization.';
    } else if (method === commandMethod) {
      if (p.kind != null && p.kind !== 'command') return deny;
      const network = p.networkApprovalContext;
      if ((!network || typeof network.host !== 'string' || typeof network.protocol !== 'string') && (typeof p.command !== 'string' || !p.command.trim() || typeof p.cwd !== 'string')) return deny;
      tool = 'codex.command'; input = { kind: network ? 'network' : 'command', itemId: p.itemId, approvalId: p.approvalId ?? null, environmentId: p.environmentId ?? null, commandActions: p.commandActions ?? null, command: p.command ?? null, cwd: p.cwd ?? null, reason: p.reason ?? null, networkApprovalContext: network ?? null, additionalPermissions: p.additionalPermissions ?? null };
      reason = network ? 'Approve this native network destination. Codex can group pending requests to the same destination; approve only within the human task authorization.'
        : 'Approve this exact Codex command once. Escalation can access resources outside the worktree; approve only within the user’s authorization.';
    } else {
      const changes = this.fileItems.get(p.itemId);
      if (!Array.isArray(changes) || !changes.length || (p.grantRoot && this.conversation.scope !== 'host' && !inside(this.conversation.cwd, p.grantRoot))) return deny;
      tool = 'codex.fileChange'; input = { changes, reason: p.reason ?? null }; reason = 'Approve these exact Codex file changes once.';
    }
    if (JSON.stringify(input).length > 100_000) return deny;
    const permission = this.store.requestPermission(this.run.id, this.token, tool, input, reason);
    this.pending.set(id, permission.id);
    this.store.appendEvent(this.run.id, 'needs_input', { permissionId: permission.id, tool, reason });
    try {
      while (!this.signal.aborted && !this.resolved.has(id)) {
        // A patch can be replaced while the host is still reviewing its prior snapshot.
        if (method === fileMethod && this.fileItems.get(p.itemId) !== input.changes) return deny;
        const answer = this.store.consumePermission(permission.id, this.token);
        if (answer) {
          if (this.signal.aborted || this.resolved.has(id) || answer.decision !== 'allow') return deny;
          if (method === questionMethod) return { answers: Object.fromEntries(p.questions.map((q: any) => [q.id, { answers: [answer.answers?.[q.question] ?? ''] }])) };
          if (method === elicitationMethod) return { action: 'accept', content: elicitationContent(input, answer.answers ?? undefined) ?? null, _meta: null };
          if (method === permissionMethod) return { permissions: Object.fromEntries(Object.entries(input.permissions as Record<string, unknown>).filter(([key, value]) => ['network', 'fileSystem'].includes(key) && value != null)), scope: 'turn' };
          return { decision: 'accept' };
        }
        await delay(100);
      }
      return deny;
    } finally {
      this.pending.delete(id);
      try { this.store.expirePermission(permission.id, this.token); } catch (error) {
        if (!(error instanceof BridgeError && error.code === 'lease_lost')) throw error;
      }
    }
  }
}

export async function runCodex(settings: Config, store: Store, run: Run, conversation: Conversation, token: string,
  abort: AbortController, open = (executable: string, cwd: string) => settings.isolateNativeConfig ?
    isolatedCodexClient(executable, cwd) : new CodexClient(executable, cwd)): Promise<RuntimeResult> {
  if (!settings.codexExecutable) throw new BridgeError('cli_missing', 'Codex executable is missing. Set AGENT_BRIDGE_CODEX_PATH.');
  assertAdditionalFolders(conversation);
  const selected = codexPermissionOptions(conversation.mode, run.permissions, conversation.additionalFolders);
  const folderProfile = codexFolderProfile(conversation, settings.codexExecutable);
  validateWorkerScope(conversation.scope ?? 'workspace', 'codex', conversation.mode, run.permissions);
  const fork = !conversation.sessionInitialized ? conversation.fork : null;
  saveDiagnostics(store, run.id, token, { dispatch: 'not_sent', shutdown: 'pending', transcript: 'not_started' });
  const client = await open(settings.codexExecutable, conversation.cwd);
  const waitForExit = client.child ? trackRuntime(client.child, store, run.id, token) : undefined;
  let threadId: string | null = conversation.nativeId ?? null;
  let turnId: string | null = null; let dispatched = false; let finished = false;
  let usage: RunUsage | null = null;
  let resolveTerminal!: (p: any) => void; let rejectTerminal!: (e: Error) => void;
  const terminal = new Promise<any>((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject; });
  void terminal.catch(() => {});
  const steering = steeringPump(store, run.id, token, abort.signal, async request => {
    if (finished || !threadId || !turnId) return { status: 'rejected', errorCode: 'run_closed' };
    const expectedTurnId = turnId;
    try {
      const receipt = await client.request('turn/steer', { threadId, expectedTurnId,
        input: [{ type: 'text', text: request.prompt, text_elements: [] }] }, 10_000);
      return receipt.turnId === expectedTurnId ? { status: 'accepted' } : { status: 'unknown', errorCode: 'steering_identity_mismatch' };
    } catch (error) {
      // Only protocol/validation refusals prove no input was accepted. A dropped
      // connection, timeout or internal error can follow a successful dispatch.
      if (error instanceof CodexRpcError && [-32600, -32601, -32602].includes(error.rpcCode)) {
        return { status: 'rejected', errorCode: error.rpcCode === -32601 ? 'steering_unsupported' : 'steering_refused' };
      }
      return { status: 'unknown', errorCode: 'delivery_unconfirmed' };
    }
  }, rejectTerminal);
  const messages = new Map<string, { text: string; phase: string | null }>();
  const permissions = new CodexPermissions(store, run, conversation, token, abort.signal, () => ({ threadId, turnId, dispatched }));
  client.onRequest = (method, p, id) => permissions.handle(method, p, id);
  client.onNotification = (method, p) => {
    if (p?.threadId !== threadId) return;
    if (method === 'serverRequest/resolved') { permissions.resolvedRequest(p.requestId); return; }
    if (!dispatched) return;
    if (method === 'turn/started' && !turnId) turnId = p.turn?.id ?? null;
    const eventTurn = p.turnId ?? p.turn?.id;
    if (!eventTurn || (turnId && eventTurn !== turnId)) return;
    if (method === 'thread/tokenUsage/updated') {
      // Do not attach an early/foreign turn's usage before our native turn identity is known.
      if (!turnId || eventTurn !== turnId) return;
      const snapshot = codexUsage(p.tokenUsage);
      if (snapshot) { usage = snapshot; saveUsage(store, run.id, token, usage); }
    }
    if (method === 'item/started' && ['commandExecution','fileChange'].includes(p.item?.type)) {
      store.appendEvent(run.id, 'activity', { tool: p.item.type, kind: commandKind(p.item.command) }, `codex-start:${eventTurn}:${p.item.id}`);
    }
    if (method === 'item/started' && p.item?.type === 'fileChange') permissions.fileItems.set(p.item.id, p.item.changes);
    if (method === 'item/fileChange/patchUpdated') permissions.fileItems.set(p.itemId, p.changes);
    if (method === 'item/completed') {
      const item = p.item;
      if (item?.type === 'agentMessage') { messages.set(item.id, { text: item.text, phase: item.phase }); store.appendEvent(run.id, 'text', { text: item.text.slice(0, 16_000), truncated: item.text.length > 16_000, messageKey: `codex:${eventTurn}:${item.id}` }, `codex:${eventTurn}:${item.id}:${createHash('sha256').update(item.text).digest('hex')}`); }
      else if (item?.type === 'commandExecution' || item?.type === 'fileChange') store.appendEvent(run.id, 'tool', { tool: item.type, itemId: item.id, status: item.status, ...(item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : {}), ...(item.exitCode == null ? {} : { exitCode: item.exitCode }) }, `codex-tool:${eventTurn}:${item.id}`);
    }
    if (method === 'turn/completed') { finished = true; steering.close(); resolveTerminal(p); }
  };
  let interruptTimer: ReturnType<typeof setTimeout> | undefined;
  const interrupt = () => {
    if (finished || interruptTimer) return;
    if (!dispatched) { void client.close(); return; }
    if (threadId && turnId) void client.request('turn/interrupt', { threadId, turnId }, 5000).catch(() => {});
    interruptTimer = setTimeout(() => rejectTerminal(new BridgeError('unknown_outcome', 'Codex did not settle after interruption.')), 10_000);
  };
  abort.signal.addEventListener('abort', interrupt, { once: true });
  try {
    if (abort.signal.aborted) throw new BridgeError('cancelled', 'Run stopped before startup.');
    await client.initialize();
    const account = await client.request('account/read', { refreshToken: false });
    if (account.requiresOpenaiAuth === true && !account.account) throw new BridgeError('auth_required', 'Codex is signed out. Run codex login on this machine.');
    const configResponse = await client.request('config/read', { cwd: conversation.cwd, includeLayers: false });
    if (settings.isolateNativeConfig && Object.values(configResponse.config?.mcp_servers ?? {}).some(server =>
      (server as { enabled?: boolean }).enabled !== false)) {
      throw new BridgeError('invalid_config', 'Codex left a native MCP server enabled in the isolated test. No thread or prompt was sent.');
    }
    const catalogue = await codexModels(client);
    const modelName = run.model === 'default' ? (conversation.model !== 'default' ? conversation.model : configResponse.config?.model ?? catalogue.find(m => m.isDefault)?.model) : run.model;
    const model = catalogue.find(m => m.model === modelName || m.id === modelName);
    if (!model) throw new BridgeError('model_unavailable', 'The requested/configured Codex model is not in its current catalogue. Use list_models with runtime=codex.');
    const serviceTier = run.serviceTier ?? undefined;
    if (serviceTier !== undefined) {
      if (!model.serviceTiers.some(tier => tier.id === serviceTier)) {
        throw new BridgeError('service_tier_unavailable', 'The selected Codex model does not offer that speed. Refresh list_models with runtime=codex. No prompt was sent.');
      }
      if (!await client.supportsServiceTierForTurn()) {
        throw new BridgeError('service_tier_unsupported', 'This Codex CLI does not confirm per-turn speed support. Update it or omit serviceTier. No prompt was sent.');
      }
    }
    const configuredEffort = configResponse.config?.model_reasoning_effort;
    const effort = run.effort === 'default' ? (conversation.effort !== 'default' ? conversation.effort : run.model === 'default' && model.supportedReasoningEfforts.some(e => e.reasoningEffort === configuredEffort) ? configuredEffort : model.defaultReasoningEffort) : run.effort;
    if (!model.supportedReasoningEfforts.some(e => e.reasoningEffort === effort)) throw new BridgeError('invalid_effort', 'This Codex model does not report support for the requested effort. Use list_models.');
    const overrides: Record<string, unknown> = { ...CODEX_CONFIG, 'model_reasoning_effort': effort };
    if (folderProfile) {
      overrides.permissions = { [folderProfile.id]: folderProfile.profile };
      overrides.default_permissions = folderProfile.id;
    }
    const params = { cwd: conversation.cwd, ...(conversation.fork ? { runtimeWorkspaceRoots: [conversation.cwd] } : {}), model: model.model, approvalsReviewer: selected.approvalsReviewer, approvalPolicy: selected.approvalPolicy,
      ...(folderProfile ? { permissions: folderProfile.id } : { sandbox: selected.sandbox }), config: overrides,
      developerInstructions: workerInstructions(conversation) };
    if (abort.signal.aborted || store.getRun(run.id).cancelRequested) throw new BridgeError('cancelled', 'Run stopped before creating or resuming history.');
    if (fork) store.checkForkLease(run.id, token);
    let response;
    try {
      if (conversation.fork || conversation.nativeRevision) {
        // An externally assigned goal can spawn its own turns after our prompt,
        // or resume itself while history is being opened. Bridge owns one turn.
        const goal = await client.request('thread/goal/get', { threadId: fork?.nativeId ?? threadId });
        if (!goal || typeof goal !== 'object') throw new BridgeError('fork_unsupported', 'Codex did not confirm the native goal state. No prompt was sent.');
        if (goal.goal != null) throw new BridgeError('fork_native_goal_unsupported', 'This native thread has a goal set outside Bridge. Remove it in Codex before forking or resuming the fork. No prompt was sent.');
      }
      response = await client.request(fork ? 'thread/fork' : threadId ? 'thread/resume' : 'thread/start', fork
        ? { ...params, threadId: fork.nativeId, ...(fork.turnId ? { lastTurnId: fork.turnId } : {}), excludeTurns: true, ephemeral: false, deferGoalContinuation: true }
        : threadId ? { ...params, threadId, excludeTurns: true } : { ...params, ephemeral: false });
    } catch (error) {
      if (conversation.fork && error instanceof CodexRpcError && error.rpcCode === -32601) throw new BridgeError('fork_unsupported', 'This Codex runtime cannot safely fork or inspect native goals. Update the CLI; no prompt was sent.');
      if (fork && error instanceof CodexRpcError && /(?:thread|session).*not found|not found.*(?:thread|session)/i.test(error.message)) throw new BridgeError('fork_source_missing', 'The source Codex thread is unavailable. No prompt was sent.');
      throw error;
    }
    if (conversation.nativeRevision && response.thread?.status?.type === 'active') throw new BridgeError('native_busy', 'Codex is still working in this chat.');
    if (fork && response.thread?.id === fork.nativeId) throw new BridgeError('fork_identity_invalid', 'Codex returned the parent identity for a fork. No prompt was sent.');
    if (conversation.fork) {
      const canonical = (p: string) => process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
      if (!Array.isArray(response.runtimeWorkspaceRoots) || response.runtimeWorkspaceRoots.length !== 1 ||
          typeof response.runtimeWorkspaceRoots[0] !== 'string' || canonical(response.runtimeWorkspaceRoots[0]) !== canonical(conversation.cwd)) {
        throw new BridgeError('sandbox_unavailable', 'Codex did not replace the fork workspace roots. No prompt was sent.');
      }
    }
    if (threadId && response.thread?.id !== threadId) throw new BridgeError('session_identity_changed', 'Codex resumed a different thread.');
    if (typeof response.thread?.id !== 'string') throw new BridgeError('codex_protocol', 'Codex did not return a thread ID.');
    threadId = response.thread.id;
    verifySandbox(response, conversation.mode, conversation.cwd, selected, conversation.additionalFolders, folderProfile?.id);
    if (response.model !== model.model || response.reasoningEffort !== effort) throw new BridgeError('configuration_changed', 'Codex did not apply the selected model and effort. No prompt was sent.');
    store.bindNativeSession(run.id, token, threadId!, response.model, response.reasoningEffort);
    store.appendEvent(run.id, 'started', { runtime: 'codex', model: response.model, effortRequested: run.effort, effortApplied: effort, effortReported: true, sessionId: threadId, scope: conversation.scope ?? 'workspace', additionalFolders: conversation.additionalFolders ?? [], permissionsRequested: run.permissions ?? null, sandbox: response.sandbox, approvalPolicy: response.approvalPolicy, approvalsReviewer: response.approvalsReviewer,
      ...(fork ? { forkTurnPinned: Boolean(fork.turnId) } : {}),
      ...(serviceTier === undefined ? {} : { serviceTierRequested: serviceTier }) });
    if (abort.signal.aborted || store.getRun(run.id).cancelRequested || !store.heartbeat(run.id, token)) throw new BridgeError('cancelled', 'Run stopped before dispatch.');
    saveDiagnostics(store, run.id, token, { dispatch: 'sent', transcript: 'unverified' });
    dispatched = true; // From here an unacknowledged write may have reached the model. Never retry it.
    const started = await client.request('turn/start', { threadId, model: model.model, effort, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer,
      ...(serviceTier === undefined ? {} : { serviceTierForTurn: serviceTier }),
      ...(folderProfile ? { permissions: folderProfile.id } : { sandboxPolicy: response.sandbox }), input: [{ type: 'text', text: run.prompt, text_elements: [] }] });
    if (typeof started.turn?.id !== 'string' || (turnId && turnId !== started.turn.id)) throw new BridgeError('session_identity_changed', 'Codex returned a different turn identity.');
    turnId = started.turn.id;
    if (!finished) steering.open();
    if (abort.signal.aborted) { clearTimeout(interruptTimer); interruptTimer = undefined; interrupt(); }
    const completion = await Promise.race([terminal, client.failure]);
    if (completion.threadId !== threadId || completion.turn?.id !== turnId) throw new BridgeError('session_identity_changed', 'Codex completion belongs to another turn.');
    finished = true;
    for (const item of completion.turn.items ?? []) if (item.type === 'agentMessage') messages.set(item.id, { text: item.text, phase: item.phase });
    const entries = [...messages.values()];
    const text = (entries.findLast(m => m.phase === 'final_answer') ?? entries.at(-1))?.text ?? '';
    const status = completion.turn.status;
    const nativeCode = status === 'completed' ? null : status === 'interrupted' ? 'cancelled' : terminalError(completion.turn.error);
    saveDiagnostics(store, run.id, token, { terminalResultAt: Date.now(), nativeCode: typeof completion.turn.error?.codexErrorInfo === 'string' ? completion.turn.error.codexErrorInfo : nativeCode, stopReason: stopReason(nativeCode, status === 'completed'), transcript: 'runtime_reported' });
    const reportedUsage = usage as RunUsage | null; // Assigned by the notification callback.
    if (reportedUsage && status === 'completed') saveUsage(store, run.id, token, { ...reportedUsage, status: 'reported' });
    store.appendEvent(run.id, 'result', { runtime: 'codex', status, turnId });
    if (status === 'completed') return { text: text.slice(0, 1_000_000), success: true, errorCode: null };
    if (status === 'failed') return { text: (completion.turn.error?.message ?? text).slice(0, 1_000_000), success: false, errorCode: terminalError(completion.turn.error) };
    throw new BridgeError('unknown_outcome', 'Codex turn was interrupted without a completed result.');
  } catch (error) {
    if (dispatched && !finished && !(error instanceof BridgeError && error.code === 'session_identity_changed')) throw new BridgeError('unknown_outcome', `Codex turn may have executed: ${String(error).slice(0, 2000)}`);
    throw error;
  } finally {
    await steering.drain();
    clearTimeout(interruptTimer); abort.signal.removeEventListener('abort', interrupt);
    await client.close();
    const exited = await waitForExit?.();
    saveDiagnostics(store, run.id, token, { shutdown: exited ? 'clean' : 'unverified' });
    if (conversation.mode === 'write') {
      try {
        const paths = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '-uall'], { cwd: conversation.cwd, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        if (/(?:^|[\/" ])(?:\.claude|\.codex|\.agents|\.mcp\.json)(?:[\/"\s]|$)/m.test(paths)) store.appendEvent(run.id, 'warning', { code: 'agent_configuration_changed', message: 'Codex changed agent configuration. Review it before merging; Codex does not use Claude’s per-file hook protections.' });
      } catch { /* Reporting cannot overwrite the turn outcome. */ }
    }
  }
}
