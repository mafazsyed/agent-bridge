import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { getSessionInfo, getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { client, methods } from '@agentclientprotocol/sdk';
import { z } from 'zod';
import { AntigravityClient, agyArguments, agyError } from './antigravity-client.js';
import { antigravityCheckpoint } from './antigravity-outcome.js';
import { CodexClient, CodexRpcError } from './codex-client.js';
import { runtimeExecutable, runtimeSetup, type Config } from './config.js';
import type { Store } from './store.js';
import { BridgeError, EFFORT_ID, RUNTIMES, type Runtime, type Conversation } from './types.js';

const workspace = z.string().min(1).max(4096).refine(isAbsolute, 'Use the absolute directory of the native conversation.');
export const nativeTarget = z.object({ runtime: z.enum(RUNTIMES), cwd: workspace, nativeId: z.string().uuid().toLowerCase() }).strict();
export type NativeTarget = z.infer<typeof nativeTarget>;
export const searchNativeSchema = z.object({
  runtime: z.enum(RUNTIMES), cwd: workspace.optional(), query: z.string().trim().min(1).max(300).optional(),
  offset: z.number().int().min(0).max(1_000_000).default(0), limit: z.number().int().min(1).max(50).default(20),
}).strict();
export const readNativeSchema = nativeTarget.extend({
  cursor: z.string().min(1).max(4096).optional(), limit: z.number().int().min(1).max(30).default(10),
});
type ThreadMetadata = { reasoningEffort?: string | null };
type Entry = NativeTarget & ThreadMetadata & { title: string; updatedAt: number | null };
type Message = { role: 'user' | 'assistant'; text: string; truncated: boolean };
type Page = ThreadMetadata & { messages: Message[]; nextCursor: string | null };
function codexMetadata(thread: { reasoningEffort?: unknown }) {
  const effort = thread.reasoningEffort;
  return { reasoningEffort: typeof effort === 'string' && EFFORT_ID.test(effort) ? effort : null };
}
export function nativeDirectory(path: string) {
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new BridgeError('invalid_workspace', 'The native workspace must be an existing absolute directory.');
  return realpathSync.native(path);
}
function matches(path: unknown, cwd: string) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  try { return relative(realpathSync.native(path), cwd) === ''; } catch { return false; }
}
function verify(target: NativeTarget, id: unknown, cwd: unknown) {
  if (id !== target.nativeId || !matches(cwd, target.cwd)) throw new BridgeError('session_not_found', 'No matching native chat in this exact workspace and local profile. Search again.');
}
function binary(settings: Config, runtime: Runtime) {
  const path = runtimeExecutable(settings, runtime);
  if (!path) throw new BridgeError('cli_missing', runtimeSetup(runtime));
  return path;
}

async function codex<T>(settings: Config, work: (rpc: CodexClient) => Promise<T>) {
  const rpc = new CodexClient(binary(settings, 'codex'), settings.stateDir, {
    config: { 'features.apps': false, 'features.plugins': false },
  });
  try { await rpc.initialize(); return await work(rpc); } finally { await rpc.close(); }
}
const requestOptions = (signal: AbortSignal) => ({ cancellationSignal: signal, stopWaitingOnCancel: true });
async function agy<T>(settings: Config, work: (rpc: AntigravityClient, signal: AbortSignal, load: boolean) => Promise<T>, app = client()) {
  const rpc = new AntigravityClient(binary(settings, 'antigravity'), settings.stateDir, app, {
    args: agyArguments({ agyGeminiDir: settings.agyGeminiDir, isolateNativeConfig: true }),
  });
  try {
    const signal = AbortSignal.timeout(30_000);
    const { agentCapabilities: caps } = await rpc.initialize(signal);
    if (!caps?.sessionCapabilities?.list) throw new BridgeError('unsupported_runtime', 'Antigravity does not advertise session/list.');
    return await work(rpc, signal, !!(caps.loadSession && caps.sessionCapabilities.close));
  } catch (error) { throw agyError(error); } finally { await rpc.close(); }
}
// agy 1.5.x sends the path portion of a file URI, including escaped spaces.
function agyPath(raw: string) {
  const path = process.platform === 'win32' ? raw.replace(/^\/([a-z]:)/i, '$1') : raw;
  try { return decodeURIComponent(path); } catch { return path; }
}
async function* agyEntries(rpc: AntigravityClient, signal: AbortSignal, cwd?: string) {
  // Some versions ignore the cwd filter. Always verify it locally.
  let cursor: string | undefined;
  do {
    const page = await rpc.agent.request(methods.agent.session.list, { cwd, cursor }, requestOptions(signal));
    for (const row of page.sessions) yield { ...row, cwd: agyPath(row.cwd) };
    if (cursor && page.nextCursor === cursor) throw new BridgeError('antigravity_protocol', 'Repeated native cursor.');
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}
async function* codexEntries(rpc: CodexClient, cwd?: string) {
  let cursor: string | null = null;
  do {
    const page = await rpc.request('thread/list', { cwd, cursor, limit: 100, sortKey: 'updated_at', modelProviders: [],
      sourceKinds: ['cli', 'vscode', 'appServer', 'exec'], archived: false });
    yield* page.data;
    if (cursor && page.nextCursor === cursor) throw new BridgeError('codex_protocol', 'Repeated native cursor.');
    cursor = page.nextCursor;
  } while (cursor);
}
export async function searchNative(settings: Config, raw: z.input<typeof searchNativeSchema>) {
  const input = searchNativeSchema.parse(raw);
  const { runtime, offset, limit } = input;
  if (!input.query && !input.cwd) throw new BridgeError('invalid_input', 'Supply a chat name or an exact project directory.');
  const cwd = input.cwd && nativeDirectory(input.cwd);
  const entries: Entry[] = [];
  const query = input.query?.toLowerCase();
  // Offset counts native records, so even sparse searches can page without a persistent index.
  let scanned = 0;
  function take(id: unknown, path: unknown, title: unknown, time: number, metadata?: ThreadMetadata) {
    if (scanned++ < offset) return false;
    const label = typeof title === 'string' ? title : '';
    if (typeof path === 'string' && isAbsolute(path) && (!cwd || matches(path, cwd)) &&
        z.string().uuid().safeParse(id).success && (!query || label.toLowerCase().includes(query))) {
      entries.push({ runtime, nativeId: String(id), cwd: path, title: label.slice(0, 300), updatedAt: Number.isFinite(time) ? time : null, ...metadata });
    }
    return entries.length >= limit || scanned - offset >= 1000;
  }
  let more = false;
  if (runtime === 'claude') {
    const rows = await listSessions({ dir: cwd, includeWorktrees: false, limit: 1000, offset });
    scanned = offset;
    for (const s of rows) if (take(s.sessionId, s.cwd, s.customTitle || s.summary || s.firstPrompt, s.lastModified)) { more = true; break; }
  } else if (runtime === 'codex') {
    await codex(settings, async rpc => {
      for await (const t of codexEntries(rpc, cwd)) if (take(t.id, t.cwd, t.name || t.preview, t.updatedAt * 1000, codexMetadata(t))) { more = true; break; }
    });
  } else {
    await agy(settings, async (rpc, signal) => {
      for await (const s of agyEntries(rpc, signal, cwd)) if (take(s.sessionId, s.cwd, s.title, Date.parse(s.updatedAt ?? ''))) { more = true; break; }
    });
  }
  return { conversations: entries, nextOffset: more ? scanned : null, supportsFork: runtime !== 'antigravity' };
}

function message(role: Message['role'], value: unknown): Message | null {
  const text = typeof value === 'string' ? value : Array.isArray(value)
    ? value.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n') : '';
  return text ? { role, text: text.slice(0, 8000), truncated: text.length > 8000 } : null;
}
const present = (m: Message | null): m is Message => m !== null;
function windowOf(messages: Message[], cursor: string | undefined, limit: number): Page {
  if (cursor && !/^\d{1,10}$/.test(cursor)) throw new BridgeError('invalid_cursor', 'Use the cursor returned for this chat.');
  const end = Math.max(0, messages.length - Number(cursor ?? 0));
  return { messages: messages.slice(Math.max(0, end - limit), end), nextCursor: end > limit ? String(messages.length - end + limit) : null };
}
function codexMessages(items: any[]) {
  return items.map(i => i.type === 'agentMessage' ? message('assistant', i.text)
    : i.type === 'userMessage' ? message('user', i.content) : null).filter(present);
}
async function claudeMessages(t: NativeTarget) {
  const info = await getSessionInfo(t.nativeId, { dir: t.cwd });
  verify(t, info?.sessionId, info?.cwd);
  return getSessionMessages(t.nativeId, { dir: t.cwd });
}
async function codexThread(rpc: CodexClient, t: NativeTarget, includeTurns = false) {
  const { thread } = await rpc.request('thread/read', { threadId: t.nativeId, includeTurns });
  verify(t, thread?.id, thread?.cwd);
  return thread;
}
async function verifyAgy(rpc: AntigravityClient, signal: AbortSignal, t: NativeTarget) {
  for await (const row of agyEntries(rpc, signal, t.cwd)) {
    if (row.sessionId === t.nativeId) return verify(t, row.sessionId, row.cwd);
  }
  throw new BridgeError('session_not_found', 'Antigravity did not list that session in this profile.');
}
export async function readNative(settings: Config, raw: z.input<typeof readNativeSchema>): Promise<Page> {
  const t = readNativeSchema.parse(raw);
  t.cwd = nativeDirectory(t.cwd);
  if (t.runtime === 'claude') {
    const rows = await claudeMessages(t);
    return windowOf(rows.map(m => m.type === 'system' ? null : message(m.type, (m.message as any)?.content)).filter(present), t.cursor, t.limit);
  }
  if (t.runtime === 'codex') return codex(settings, async rpc => {
    const thread = await codexThread(rpc, t);
    try {
      const page = await rpc.request('thread/items/list', { threadId: t.nativeId, sortDirection: 'desc', limit: t.limit, cursor: t.cursor });
      return { ...codexMetadata(thread), messages: codexMessages(page.data.reverse().map((row: any) => row.item ?? row)), nextCursor: page.nextCursor ?? null };
    } catch (e) {
      if (!(e instanceof CodexRpcError && (e.rpcCode === -32601 || /not supported|unsupported/i.test(e.message)))) throw e;
      const full = await codexThread(rpc, t, true);
      return { ...codexMetadata(thread), ...windowOf(codexMessages(full.turns.flatMap((turn: any) => turn.items)), t.cursor, t.limit) };
    }
  });
  const messages: Message[] = [];
  const app = client().onNotification(methods.client.session.update, ({ params }) => {
    if (params.sessionId !== t.nativeId) return;
    const u = params.update;
    if ((u.sessionUpdate === 'user_message_chunk' || u.sessionUpdate === 'agent_message_chunk') && u.content.type === 'text') {
      const m = message(u.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant', u.content.text);
      if (m) messages.push(m);
    }
  });
  return agy(settings, async (rpc, signal, load) => {
    if (!load) throw new BridgeError('unsupported_runtime', 'Antigravity lacks session/load or session/close.');
    await verifyAgy(rpc, signal, t);
    const sessionId = t.nativeId;
    // Loading an ACP session can update its metadata. Avoid opening a known active chat.
    if (!antigravityCheckpoint(settings.agyGeminiDir, sessionId)) busy();
    const loaded = await rpc.agent.request(methods.agent.session.load, { cwd: t.cwd, sessionId, mcpServers: [] }, requestOptions(signal));
    if ('sessionId' in loaded && loaded.sessionId !== sessionId) throw new BridgeError('session_identity_changed', 'Antigravity loaded a different session.');
    await rpc.agent.request(methods.agent.session.close, { sessionId }, requestOptions(signal));
    return windowOf(messages, t.cursor, t.limit);
  }, app);
}

function busy(): never { throw new BridgeError('native_busy', 'The native chat appears active or incomplete. Wait for it to finish before continuing.'); }
export async function nativeCheckpoint(settings: Config, t: NativeTarget): Promise<string> {
  if (nativeDirectory(t.cwd) !== t.cwd) throw new BridgeError('workspace_conflict', 'Native workspace changed.');
  if (t.runtime === 'claude') {
    const last = (await claudeMessages(t)).at(-1);
    if (!last?.uuid || last.type !== 'assistant' || (last.message as any)?.stop_reason === 'tool_use') busy();
    return last.uuid;
  }
  if (t.runtime === 'codex') return codex(settings, async rpc => {
    const thread = await codexThread(rpc, t);
    if (thread.status?.type === 'active') busy();
    let last;
    try {
      const page = await rpc.request('thread/turns/list', { threadId: t.nativeId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' });
      last = page.data[0];
    } catch (e) {
      if (!(e instanceof CodexRpcError && (e.rpcCode === -32601 || /not supported|unsupported/i.test(e.message)))) throw e;
      last = (await codexThread(rpc, t, true)).turns.at(-1);
    }
    if (typeof last?.id !== 'string' || !last.id || !['completed', 'failed', 'interrupted'].includes(last.status)) busy();
    return last.id;
  });
  return agy(settings, async (rpc, signal) => {
    await verifyAgy(rpc, signal, t);
    return antigravityCheckpoint(settings.agyGeminiDir, t.nativeId) ?? busy();
  });
}

/** Verify again when the queued worker acquires its lease. Native applications
 * don't share the Bridge writer lock. A later deliberate follow-up may use a
 * newer completed turn, but the first job must see exactly its selected source. */
export async function verifyNativeHistory(settings: Config, store: Store, conversation: Conversation, runId: string) {
  const source = !conversation.sessionInitialized ? conversation.fork : null;
  const revision = source?.nativeRevision ?? conversation.nativeRevision;
  if (!revision) return;
  const current = await nativeCheckpoint(settings, { runtime: conversation.runtime,
    nativeId: source?.nativeId ?? conversation.nativeId ?? conversation.id, cwd: source?.cwd ?? conversation.cwd });
  if (store.firstRun(conversation.id) === runId && current !== revision) {
    throw new BridgeError('session_changed', 'The native chat changed while waiting. Inspect it before continuing.');
  }
}
