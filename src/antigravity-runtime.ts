import { client, methods, type CreateElicitationResponse, type RequestPermissionResponse, type SessionConfigOption } from '@agentclientprotocol/sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { AntigravityClient, agyArguments, agyError } from './antigravity-client.js';
import { agySet, agySelect } from './antigravity-options.js';
import { watchAntigravityOutcome } from './antigravity-outcome.js';
import { runtimeSetup, type Config } from './config.js';
import { elicitationContent, elicitationInput } from './elicitation.js';
import { validatePermissions } from './permission-options.js';
import { trackRuntime } from './runtime-process.js';
import { saveDiagnostics, stopReason } from './run-diagnostics.js';
import type { Store } from './store.js';
import { BridgeError, NATIVE_DEFAULT, type Conversation, type Run } from './types.js';
import { count, nonNegative, record, saveUsage, type RunUsage } from './usage.js';
import { workerInstructions, validateWorkerScope } from './worker-scope.js';
import type { RuntimeResult } from './codex-runtime.js';

const declined: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
const directMcpTitle = /^Run mcp_[A-Za-z0-9_-]+_[A-Za-z0-9_]+\??$/;

export async function runAntigravity(settings: Config, store: Store, run: Run, conversation: Conversation,
  token: string, abort: AbortController,
  open = (exe: string, cwd: string, app: ReturnType<typeof client>) => new AntigravityClient(exe, cwd, app, { args: agyArguments(settings) })): Promise<RuntimeResult> {
  if (!settings.agyExecutable) throw new BridgeError('cli_missing', runtimeSetup('antigravity'));
  if (conversation.additionalFolders?.length) throw new BridgeError('unsupported_option', 'Per-folder read/write grants are not available for Antigravity.');
  if (conversation.fork) throw new BridgeError('fork_unsupported', 'Native Antigravity ACP forks are not enabled.');
  validatePermissions(run.permissions, 'antigravity', conversation.mode);
  validateWorkerScope(conversation.scope ?? 'workspace', 'antigravity', conversation.mode, run.permissions);
  const mode = run.permissions?.runtime === 'antigravity' ? run.permissions.mode : conversation.mode === 'review' ? 'plan' : 'default';
  let sessionId: string | undefined;
  let dispatched = false;
  let active = false;
  let settled = false;
  let verifiedOutcome = false;
  let answerText = '';
  let toolCompleted = false;
  let cancelledApproval = false;
  let buffered = '';
  let usage: RunUsage | undefined;
  let pending = Promise.resolve();
  let callbackError: unknown;
  const stillOwns = () => active && !abort.signal.aborted && !store.getRun(run.id).cancelRequested && store.heartbeat(run.id, token);
  const flush = () => {
    while (buffered) {
      const text = buffered.slice(0, 16_000);
      buffered = buffered.slice(text.length);
      store.appendEvent(run.id, 'text', { text, truncated: false });
    }
  };
  const ask = (tool: string, input: Record<string, unknown>, reason: string, signal: AbortSignal) => {
    const work = pending.then(async () => {
      if (signal.aborted || !stillOwns() || JSON.stringify(input).length > 100_000) return null;
      const request = store.requestPermission(run.id, token, tool, input, reason);
      try {
        store.appendEvent(run.id, 'needs_input', { permissionId: request.id, tool, reason });
        while (!signal.aborted && stillOwns()) {
          const answer = store.consumePermission(request.id, token);
          if (answer) {
            store.appendEvent(run.id, 'permission_answered', { permissionId: request.id, decision: answer.decision });
            return signal.aborted || !stillOwns() ? null : answer;
          }
          await delay(100);
        }
        return null;
      } finally {
        cancelledApproval ||= store.getRun(run.id).cancelRequested;
        store.expirePermission(request.id, token);
      }
    });
    pending = work.then(() => {}, () => {});
    return work;
  };

  const app = client().onRequest(methods.client.session.requestPermission, async ({ params, signal }) => {
    if (!sessionId || params.sessionId !== sessionId || !active) return declined;
    const tool = params.toolCall;
    const choices = params.options;
    if (!Array.isArray(choices) || choices.length === 0 || choices.length > 24 ||
      choices.some(option => !option.optionId?.trim()) || new Set(choices.map(option => option.optionId)).size !== choices.length) return declined;
    if (tool.toolCallId?.startsWith('interaction_')) {
      // T3 observed that agy sends fixed-choice questions on the permission RPC.
      const question = tool.title?.slice(0, 2000) || 'Choose an option';
      const options = choices.map(choice => ({ id: choice.optionId, label: choice.name }));
      const answer = await ask('antigravity.userInput', { questions: [{ question, options }] }, 'Answer the Antigravity question with an offered option ID.', signal);
      const selected = answer?.decision === 'allow' && choices.find(choice => choice.optionId === answer.answers?.[question]);
      return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : declined;
    }
    const deny = choices.find(choice => choice.kind === 'reject_once');
    const allow = choices.find(choice => choice.kind === 'allow_once');
    const refused: RequestPermissionResponse = deny ? { outcome: { outcome: 'selected', optionId: deny.optionId } } : declined;
    if (!allow || tool.kind === 'switch_mode') return refused;
    const nativeInput = record(tool.rawInput);
    // agy labels MCP calls as execute too. The native server/tool identity
    // distinguishes them from local shell execution, which Plan refuses.
    const proxiedMcp = typeof nativeInput.ServerName === 'string' && nativeInput.ServerName.trim() !== '' &&
      typeof nativeInput.ToolName === 'string' && nativeInput.ToolName.trim() !== '';
    const isMcp = (proxiedMcp || directMcpTitle.test(tool.title?.trim() ?? '')) &&
      !['CommandLine', 'commandLine', 'command_line', 'command'].some(key => key in nativeInput);
    if (mode === 'plan' && (['edit', 'delete', 'move'].includes(tool.kind ?? '') ||
      (tool.kind === 'execute' && !isMcp))) return refused;
    const input = { toolCallId: tool.toolCallId, title: tool.title, kind: tool.kind,
      locations: tool.locations, rawInput: tool.rawInput, content: tool.content,
      options: { allow: allow.optionId, deny: deny?.optionId } };
    const answer = await ask('antigravity.tool', input, 'Approve this exact Antigravity action once under the human task authorization.', signal);
    if (!answer) return declined;
    return answer.decision === 'allow' ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : refused;
  }).onRequest(methods.client.elicitation.create, async ({ params, signal }): Promise<CreateElicitationResponse> => {
    if (!sessionId || !active || !('sessionId' in params) || params.sessionId !== sessionId) return { action: 'cancel' };
    const fields = record(params);
    let input: Record<string, unknown>;
    try {
      input = elicitationInput({ message: params.message, mode: params.mode, serverName: 'antigravity',
        url: fields.url, requestedSchema: fields.requestedSchema, elicitationId: fields.elicitationId });
    } catch { return { action: 'decline' }; }
    const answer = await ask('antigravity.mcpElicitation', input, 'Answer this native MCP request. Complete URL authentication yourself and keep credentials out of Bridge.', signal);
    if (!answer) return { action: 'cancel' };
    if (answer.decision !== 'allow') return { action: 'decline' };
    return { action: 'accept', content: elicitationContent(input, answer.answers ?? undefined) } as CreateElicitationResponse;
  }).onNotification(methods.client.session.update, ({ params }) => {
    if (!active || params.sessionId !== sessionId) return;
    try {
      const update = record(params.update);
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        const text = update.content.text.slice(0, 1_000_000 - answerText.length);
        buffered += text;
        answerText += text;
        if (buffered.length >= 1000 || buffered.includes('\n')) flush();
      } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
        flush();
        if (update.status === 'completed') toolCompleted = true;
        if (update.status || update.title) store.appendEvent(run.id, 'tool', { tool: String(update.title ?? update.kind ?? 'Antigravity tool').slice(0, 500),
          kind: typeof update.kind === 'string' ? update.kind.slice(0, 40) : undefined,
          itemId: String(update.toolCallId ?? '').slice(0, 240), status: update.status });
      } else if (update.sessionUpdate === 'config_option_update' || update.sessionUpdate === 'current_mode_update') {
        const options = Array.isArray(update.configOptions) ? update.configOptions : [];
        const nativeMode = update.currentModeId ?? agySelect(options, 'mode')?.currentValue;
        if (typeof nativeMode === 'string' && nativeMode !== mode) abort.abort(new BridgeError('configuration_changed', 'Antigravity changed the selected permission mode during the turn.'));
      } else if (update.sessionUpdate === 'usage_update') {
        const contextTokensUsed = count(update.used);
        const modelContextWindow = count(update.size);
        const estimatedCostUsd = update.cost?.currency === 'USD' ? nonNegative(update.cost.amount) : null;
        if ([contextTokensUsed, modelContextWindow, estimatedCostUsd].some(value => value !== null)) {
          usage = { runtime: 'antigravity', source: 'antigravity.session/update', observedAt: new Date().toISOString(), status: 'partial',
            reason: null, turn: null, lastReported: null, cumulative: { scope: 'session', tokens: null, estimatedCostUsd, models: null },
            modelContextWindow, contextTokensUsed };
          saveUsage(store, run.id, token, usage);
        }
      }
    } catch (error) {
      callbackError = error;
      abort.abort();
    }
  });

  if (abort.signal.aborted || store.getRun(run.id).cancelRequested) throw new BridgeError('cancelled', 'Run stopped before Antigravity startup.');
  saveDiagnostics(store, run.id, token, { dispatch: 'not_sent', shutdown: 'pending', transcript: 'not_started' });
  const native = open(settings.agyExecutable, conversation.cwd, app);
  const waitForExit = trackRuntime(native.child, store, run.id, token);
  let closeAttempted = false;
  let sessionClosed = false;
  const closeSession = async () => {
    if (closeAttempted || !sessionId || native.connection.signal.aborted) return;
    closeAttempted = true;
    try {
      await native.agent.request(methods.agent.session.close, { sessionId }, {
        cancellationSignal: AbortSignal.timeout(3000), stopWaitingOnCancel: true,
      });
      sessionClosed = true;
    } catch { /* Close and verify the owned process below. */ }
  };
  let cancelTimer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (!active || !sessionId) return;
    void native.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
    cancelTimer = setTimeout(() => { void native.close(); }, 15_000);
  };
  abort.signal.addEventListener('abort', cancel, { once: true });
  try {
    const startup = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
    const setupRequest = { cancellationSignal: startup, stopWaitingOnCancel: true };
    const init = await native.initialize(startup, { elicitation: { form: {}, url: {} } });
    const capabilities = init.agentCapabilities;
    const meta = record(capabilities?._meta?.antigravity);
    if (record(meta.systemPrompt).append !== true) {
      throw new BridgeError('unsupported_runtime', 'Antigravity ACP cannot apply Bridge’s workspace instructions. Update the CLI.');
    }
    if (!capabilities?.sessionCapabilities?.close) {
      throw new BridgeError('unsupported_runtime', 'Antigravity ACP does not advertise verified session closure. Update the CLI.');
    }
    const payload = {
      cwd: conversation.cwd, mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: workerInstructions(conversation) } } },
    };
    const resumeId = conversation.nativeId;
    if (conversation.sessionInitialized && !resumeId) throw new BridgeError('session_not_found', 'The saved Antigravity session ID is missing.');
    if (resumeId && !capabilities?.sessionCapabilities?.resume) {
      throw new BridgeError('unsupported_runtime', 'This Antigravity version does not support native session resume.');
    }
    const session = resumeId
      ? await native.agent.request(methods.agent.session.resume, { ...payload, sessionId: resumeId }, setupRequest)
      : await native.agent.request(methods.agent.session.new, payload, setupRequest);
    const returnedId = record(session).sessionId;
    if (resumeId && returnedId != null && returnedId !== resumeId) {
      throw new BridgeError('session_identity_changed', 'Antigravity returned a different session on resume.');
    }
    sessionId = resumeId ?? returnedId;
    if (!sessionId || typeof sessionId !== 'string') throw new BridgeError('antigravity_protocol', 'Antigravity did not return a session ID.');
    let options = await agySet(native, sessionId, (record(session).configOptions ?? []) as SessionConfigOption[], 'mode', mode, startup);
    if (run.model !== NATIVE_DEFAULT) options = await agySet(native, sessionId, options, 'model', run.model, startup);
    if (run.effort !== NATIVE_DEFAULT) options = await agySet(native, sessionId, options, 'thought_level', run.effort, startup);
    const model = agySelect(options, 'model')?.currentValue;
    const effort = agySelect(options, 'thought_level')?.currentValue;
    if (typeof model !== 'string' || (run.model !== NATIVE_DEFAULT && model !== run.model) ||
      (run.effort !== NATIVE_DEFAULT && effort !== run.effort) || agySelect(options, 'mode')?.currentValue !== mode) {
      throw new BridgeError('configuration_changed', 'Antigravity did not confirm the requested model, effort and mode. No prompt was sent.');
    }
    const checkOutcome = watchAntigravityOutcome(settings.agyGeminiDir, sessionId);
    if (abort.signal.aborted || store.getRun(run.id).cancelRequested || !store.heartbeat(run.id, token)) {
      throw new BridgeError('cancelled', 'Run stopped before sending its Antigravity prompt.');
    }
    store.bindNativeSession(run.id, token, sessionId, model, typeof effort === 'string' ? effort : null);
    store.appendEvent(run.id, 'started', { runtime: 'antigravity', sessionId, model, effortApplied: effort ?? null, permissionModeApplied: mode, scope: conversation.scope ?? 'workspace' });
    saveDiagnostics(store, run.id, token, { dispatch: 'sent', transcript: 'unverified' });
    active = dispatched = true;
    const outcome = await native.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: run.prompt }] });
    active = false;
    clearTimeout(cancelTimer);
    flush();
    if (abort.signal.reason instanceof BridgeError) throw abort.signal.reason;
    if (callbackError) throw callbackError;
    settled = true;
    await closeSession(); // Let agy finish persisting this turn before inspecting it.
    const reason = outcome.stopReason;
    const providerError = reason === 'end_turn' ? checkOutcome() : reason === 'refusal' ? 'allowance_exhausted' : null;
    if (reason === 'end_turn' && providerError === undefined && !store.getRun(run.id).cancelRequested) {
      throw new BridgeError('unknown_outcome', 'Antigravity ended the turn without a verifiable native result.', answerText || undefined);
    }
    verifiedOutcome = providerError !== undefined;
    const success = providerError === null && !cancelledApproval && reason === 'end_turn' && Boolean(answerText.trim() || toolCompleted);
    const cancelled = reason === 'cancelled' || (!success && store.getRun(run.id).cancelRequested);
    const errorCode = success ? null : cancelled ? 'cancelled' : providerError ?? (reason === 'max_turn_requests' ? 'error_max_turns' : 'runtime_error');
    const promptUsage = record(record(outcome).usage);
    const tokens = { input: count(promptUsage.inputTokens), output: count(promptUsage.outputTokens),
      cacheRead: count(promptUsage.cachedReadTokens), cacheWrite: count(promptUsage.cachedWriteTokens),
      reasoning: count(promptUsage.thoughtTokens), total: count(promptUsage.totalTokens) };
    if (Object.values(tokens).some(value => value !== null)) {
      usage = {
        runtime: 'antigravity', source: 'antigravity.session/prompt', observedAt: new Date().toISOString(),
        status: 'partial', reason: null, turn: { scope: 'main-agent-loop', tokens }, lastReported: null,
        cumulative: usage?.cumulative ?? { scope: 'session', tokens: null, estimatedCostUsd: null, models: null },
        modelContextWindow: usage?.modelContextWindow ?? null, contextTokensUsed: usage?.contextTokensUsed ?? null,
      };
    }
    if (usage) saveUsage(store, run.id, token, { ...usage, status: success ? 'reported' : 'partial' });
    store.appendEvent(run.id, 'result', { nativeCode: reason, isError: !success });
    saveDiagnostics(store, run.id, token, { stopReason: stopReason(errorCode, success), nativeCode: reason, terminalResultAt: Date.now() });
    return { success, errorCode, text: answerText || (success ? '' : `Antigravity ended without a result (${reason}).`) };
  } catch (error) {
    if (!dispatched && abort.signal.aborted) throw new BridgeError('cancelled', 'Run stopped before sending its Antigravity prompt.');
    const failure = agyError(error);
    if (dispatched && !settled && !['auth_required', 'allowance_exhausted', 'rate_limited', 'capacity'].includes(failure.code)) {
      throw new BridgeError('unknown_outcome', 'Antigravity did not finish with a verified outcome. Inspect its native session before continuing.', answerText || undefined);
    }
    throw failure;
  } finally {
    active = false;
    clearTimeout(cancelTimer);
    abort.signal.removeEventListener('abort', cancel);
    if (!dispatched || settled) await closeSession();
    const closed = await native.close();
    await pending;
    const exited = await waitForExit();
    saveDiagnostics(store, run.id, token, { shutdown: closed && exited ? 'clean' : 'unverified',
      transcript: verifiedOutcome && sessionClosed && exited ? 'runtime_reported' : dispatched ? 'unverified' : 'not_started' });
    if (settled && (!closed || !exited || !sessionClosed)) {
      throw new BridgeError('unknown_outcome', 'Antigravity returned a result, but Bridge could not verify session closure.', answerText || undefined);
    }
  }
}
