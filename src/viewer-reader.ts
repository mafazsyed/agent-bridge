import { commandKind, liveLabel } from './activity-summary.js';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { DelegationOrigin, Mode, RunStatus, Runtime } from './types.js';
import type { RunUsage } from './usage.js';

// Read-only view of the Agent Bridge ledger for desktop display. It never constructs a Store: no directory
// or ledger creation, chmod, migration, reconciliation, lease probing or permission expiry. Every query names
// its columns explicitly, so worker tokens, process identity, fingerprints, request keys and native session
// identifiers are never returned in the viewer's task feed. SQLite may create WAL/SHM sidecars when opening an existing WAL ledger. Stale heartbeats and past-due permissions are shown as stored, not classified.

// Must equal SCHEMA_VERSION in store.ts (a test enforces this). Ledger schema history, from Store migrations:
//   v1  base tables: conversations, runs, events, permissions (all v1 conversations were Claude sessions).
//   v2  conversations.runtime (DEFAULT 'claude'), conversations.native_id.
//   v3  runs.permissions_json, conversations.permissions_json (not displayed here).
//   v4  runs.usage_json.
//   v5  conversations.fork_json.
// Each supported version's columns are verified before use; absent features read as their documented value
// (runtime 'claude', usage null, fork null). Version 0 is a ledger whose first Store open has not committed.
// v6 adds diagnostics (only stopReason is read); v7 adds steering and v8 coordination.
// v9–13 add workspace, model and native history fields. v14 adds debate groups.
export const LEDGER_SCHEMA_VERSION = 14;

export const VIEWER_LIMITS = {
  overviewRuns: { default: 100, max: 500 },
  // Active runs are always listed in full up to this safety bound, independent of the history limit.
  activeRuns: 1_000,
  events: { default: 100, max: 500 },
  permissions: 50,
  overviewText: 2_000,
  detailText: 100_000,
  // Event/permission JSON at most this long is parsed and pruned; longer values become a text preview.
  jsonParse: 1_000_000,
  jsonPreview: 8_000,
  // Approximate characters of event content per detail page; at least one event is always returned.
  pageBudget: 2_000_000,
} as const;

export type LedgerReadErrorCode =
  'ledger_missing' | 'ledger_not_ready' | 'schema_too_new' | 'schema_unsupported' | 'ledger_unavailable' | 'invalid_argument' | 'not_found' | 'closed';

// Messages are safe to show: they never include paths, SQL or stored content.
export class LedgerReadError extends Error {
  constructor(readonly code: LedgerReadErrorCode, message: string) { super(message); this.name = 'LedgerReadError'; }
}

// Lengths are Unicode characters as counted by SQLite; text holds at most the cap.
export interface ViewerText { text: string; truncated: boolean; length: number }

export interface ViewerRun {
  id: string;
  conversationId: string;
  prompt: ViewerText;
  model: string;
  effort: string;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  // Last worker heartbeat, for display only. Liveness is decided by the Bridge, not the viewer.
  heartbeatAt: number | null;
  cancelRequested: boolean;
  result: ViewerText | null;
  errorCode: string | null;
  stopReason: string | null;
  // Native telemetry as recorded; null before schema v4, when not reported, or when unreadable.
  usage: RunUsage | null;
}

export interface ViewerFork {
  conversationId: string;
  runId: string;
  cwd: string;
  branch: string | null;
  sourceBaseCommit: string | null;
  turnId: string | null;
  snapshotTree: string | null;
}

export interface ViewerConversation {
  title: string;
  runCount: number;
  origin: DelegationOrigin | null;
  id: string;
  runtime: Runtime;
  cwd: string;
  sourceCwd: string;
  mode: Mode;
  model: string;
  effort: string;
  baseCommit: string | null;
  branch: string | null;
  sessionInitialized: boolean;
  createdAt: number;
  fork: ViewerFork | null;
}

export type ViewerJsonFormat = 'json' | 'preview';

// format 'json': data keeps the stored shape, with long strings clipped (and suffixed), long arrays/objects
// shortened and deep nesting emptied. format 'preview': data is a clipped string of the stored JSON text.
export interface ViewerEvent {
  seq: number;
  type: string;
  at: number;
  data: unknown;
  dataFormat: ViewerJsonFormat;
  truncated: boolean;
  dataLength: number;
}

export interface ViewerPermission {
  id: string;
  tool: string;
  reason: ViewerText;
  createdAt: number;
  expiresAt: number;
  decision: 'pending' | 'allow' | 'deny' | 'expired';
  input: unknown;
  inputFormat: ViewerJsonFormat;
  inputTruncated: boolean;
}

export interface ViewerOverview { runs: ViewerRun[]; conversations: ViewerConversation[] }

export interface ViewerDetail {
  // Latest 100 submissions, newest first; results and permission payloads omitted.
  turns: ViewerRun[];
  run: ViewerRun;
  conversation: ViewerConversation;
  events: ViewerEvent[];
  // Pass as afterSeq to read the next page. Equals afterSeq when the page is empty.
  nextCursor: number;
  // True when this page stopped at its limit or budget. In latest mode it indicates older events; otherwise later events.
  mayHaveMore: boolean;
  limitedByBudget: boolean;
  // The most recent permissions for this run, oldest first.
  permissions: ViewerPermission[];
}

type Row = Record<string, unknown>;
function metadata(raw: unknown): Row {
  if (typeof raw !== 'string') return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

interface JsonLimits { string: number; items: number; depth: number; nodes: number; chars: number }
const EVENT_JSON: JsonLimits = { string: 20_000, items: 200, depth: 16, nodes: 5_000, chars: 100_000 };
const INPUT_JSON: JsonLimits = { string: 4_000, items: 100, depth: 12, nodes: 2_000, chars: 20_000 };
const USAGE_JSON: JsonLimits = { string: 256, items: 100, depth: 8, nodes: 2_000, chars: 20_000 };
const SHORT = 256, PATH = 4_096, ID = 128;

const ACTIVE = `('queued', 'running', 'needs_input')`;

const REQUIRED: Record<string, readonly string[]> = {
  conversations: ['ord', 'id', 'cwd', 'source_cwd', 'mode', 'model', 'effort', 'base_commit', 'branch', 'session_initialized', 'created_at'],
  runs: ['ord', 'id', 'conversation_id', 'prompt', 'model', 'effort', 'status', 'created_at', 'updated_at', 'started_at', 'finished_at',
    'heartbeat_at', 'cancel_requested', 'result', 'error_code'],
  events: ['seq', 'run_id', 'at', 'type', 'data'],
  permissions: ['ord', 'id', 'run_id', 'tool', 'input', 'reason', 'created_at', 'expires_at', 'decision'],
};
const ADDED = [
  { version: 2, table: 'conversations', column: 'runtime' },
  { version: 4, table: 'runs', column: 'usage_json' },
  { version: 5, table: 'conversations', column: 'fork_json' },
  { version: 6, table: 'runs', column: 'diagnostics_json' },
] as const;

interface Statements {
  activeRuns: StatementSync;
  recentRuns: StatementSync;
  activeSummaries: StatementSync;
  recentSummaries: StatementSync;
  run: StatementSync;
  turns: StatementSync;
  conversations: StatementSync;
  conversation: StatementSync;
  events: StatementSync;
  latestEvents: StatementSync;
  permissions: StatementSync;
}

// Clamp an untrusted count/cursor to a safe integer range; non-numbers fall back.
const clampInt = (value: unknown, fallback: number, min: number, max: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;

// Slice without splitting a UTF-16 surrogate pair.
const clip = (text: string, max: number) => {
  if (text.length <= max) return text;
  const end = max > 0 && /[\uD800-\uDBFF]/.test(text[max - 1]!) ? max - 1 : max;
  return text.slice(0, end);
};
const short = (value: unknown, max = SHORT) => typeof value === 'string' ? clip(value, max) : '';
const shortOrNull = (value: unknown, max = SHORT) => typeof value === 'string' ? clip(value, max) : null;
const num = (value: unknown) => typeof value === 'number' ? value : Number(value ?? 0);
const numOrNull = (value: unknown) => value == null ? null : num(value);

const text = (value: unknown, length: unknown, cap: number): ViewerText => {
  const total = num(length), body = typeof value === 'string' ? value : '';
  return { text: clip(body, cap), truncated: total > cap || body.length > cap, length: total };
};

interface Budget { nodes: number; chars: number; truncated: boolean }

function prune(value: unknown, depth: number, budget: Budget, limits: JsonLimits): unknown {
  if (budget.nodes-- <= 0) { budget.truncated = true; return null; }
  if (typeof value === 'string') {
    const allowed = Math.max(0, Math.min(limits.string, budget.chars));
    if (value.length <= allowed) { budget.chars -= value.length; return value; }
    budget.truncated = true;
    const kept = clip(value, allowed);
    budget.chars -= kept.length;
    return `${kept}… [truncated ${value.length - kept.length} characters]`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= limits.depth) { budget.truncated = true; return Array.isArray(value) ? [] : {}; }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (out.length >= limits.items || budget.nodes <= 0) { budget.truncated = true; break; }
      out.push(prune(item, depth + 1, budget, limits));
    }
    return out;
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count++ >= limits.items || budget.nodes <= 0) { budget.truncated = true; break; }
    const name = clip(key, SHORT);
    if (name !== key) budget.truncated = true;
    budget.chars -= name.length;
    // defineProperty keeps a stored "__proto__" key as plain data.
    Object.defineProperty(out, name, { value: prune(item, depth + 1, budget, limits), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

// raw holds the full JSON text when length <= jsonParse, otherwise a preview prefix.
function readJson(raw: unknown, length: unknown, limits: JsonLimits): { data: unknown; format: ViewerJsonFormat; truncated: boolean; cost: number } {
  const total = num(length), source = typeof raw === 'string' ? raw : '';
  if (total <= VIEWER_LIMITS.jsonParse) {
    try {
      const budget: Budget = { nodes: limits.nodes, chars: limits.chars, truncated: false };
      const data = prune(JSON.parse(source), 0, budget, limits);
      return { data, format: 'json', truncated: budget.truncated, cost: limits.chars - budget.chars };
    } catch { /* stored text is not JSON: show it as a preview */ }
  }
  const preview = clip(source, VIEWER_LIMITS.jsonPreview);
  return { data: preview, format: 'preview', truncated: total > preview.length, cost: preview.length };
}

function readUsage(raw: unknown, length: unknown): RunUsage | null {
  if (typeof raw !== 'string' || num(length) > VIEWER_LIMITS.jsonPreview * 8) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return prune(parsed, 0, { nodes: USAGE_JSON.nodes, chars: USAGE_JSON.chars, truncated: false }, USAGE_JSON) as RunUsage;
  } catch { return null; }
}

function readFork(raw: unknown): ViewerFork | null {
  if (typeof raw !== 'string' || raw.length > 64_000) return null;
  try {
    const f = JSON.parse(raw);
    if (f === null || typeof f !== 'object' || typeof f.conversationId !== 'string' || typeof f.runId !== 'string') return null;
    return {
      conversationId: short(f.conversationId, ID), runId: short(f.runId, ID), cwd: short(f.cwd, PATH),
      branch: shortOrNull(f.branch), sourceBaseCommit: shortOrNull(f.sourceBaseCommit), turnId: shortOrNull(f.turnId), snapshotTree: shortOrNull(f.snapshotTree),
    };
  } catch { return null; }
}

const toRun = (r: Row): ViewerRun => ({
  id: short(r.id, ID),
  conversationId: short(r.conversation_id, ID),
  prompt: text(r.prompt, r.prompt_length, num(r.text_cap)),
  model: short(r.model),
  effort: short(r.effort),
  status: r.status as RunStatus,
  createdAt: num(r.created_at),
  updatedAt: num(r.updated_at),
  startedAt: numOrNull(r.started_at),
  finishedAt: numOrNull(r.finished_at),
  heartbeatAt: numOrNull(r.heartbeat_at),
  cancelRequested: num(r.cancel_requested) === 1,
  result: r.result == null ? null : text(r.result, r.result_length, num(r.text_cap)),
  errorCode: shortOrNull(r.error_code),
  stopReason: shortOrNull(r.stop_reason),
  usage: readUsage(r.usage_json, r.usage_length),
});

function readOrigin(raw: unknown): DelegationOrigin | null {
  if (typeof raw !== 'string' || raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || !['claude', 'codex', 'antigravity'].includes(value.runtime)) return null;
    return { runtime: value.runtime, ...(typeof value.conversationId === 'string' ? { conversationId: short(value.conversationId, 200) } : {}),
      ...(typeof value.title === 'string' ? { title: short(value.title, 200) } : {}) };
  } catch { return null; }
}
const toConversation = (r: Row): ViewerConversation => ({
  title: short(r.first_prompt, 200), runCount: num(r.run_count), origin: readOrigin(r.origin_json),
  id: short(r.id, ID),
  runtime: r.runtime as Runtime,
  cwd: short(r.cwd, PATH),
  sourceCwd: short(r.source_cwd, PATH),
  mode: r.mode as Mode,
  model: short(r.model),
  effort: short(r.effort),
  baseCommit: shortOrNull(r.base_commit),
  branch: shortOrNull(r.branch),
  sessionInitialized: num(r.session_initialized) === 1,
  createdAt: num(r.created_at),
  fork: readFork(r.fork_json),
});

const toPermission = (r: Row): ViewerPermission => {
  const input = readJson(r.input, r.input_length, INPUT_JSON);
  return {
    id: short(r.id, ID), tool: short(r.tool), reason: text(r.reason, r.reason_length, num(r.text_cap)),
    createdAt: num(r.created_at), expiresAt: num(r.expires_at), decision: r.decision as ViewerPermission['decision'],
    input: input.data, inputFormat: input.format, inputTruncated: input.truncated,
  };
};

// SQLite truncates text before it reaches JavaScript, so huge prompts/results are never fully copied.
const runColumns = (usage: boolean, includeResults = true, diagnostics = false) => `r.id, r.conversation_id, substr(r.prompt, 1, :textCap) AS prompt, length(r.prompt) AS prompt_length,
  r.model, r.effort, r.status, r.created_at, r.updated_at, r.started_at, r.finished_at, r.heartbeat_at, r.cancel_requested,
  ${includeResults ? 'substr(r.result, 1, :textCap)' : 'NULL'} AS result, ${includeResults ? 'length(r.result)' : 'NULL'} AS result_length, r.error_code, :textCap AS text_cap,
  ${diagnostics ? `CASE WHEN json_valid(r.diagnostics_json) THEN substr(json_extract(r.diagnostics_json, '$.stopReason'), 1, 100) END` : 'NULL'} AS stop_reason,
  ${usage ? 'substr(r.usage_json, 1, 65536) AS usage_json, length(r.usage_json) AS usage_length' : 'NULL AS usage_json, NULL AS usage_length'}`;

const conversationColumns = (runtime: boolean, fork: boolean) => `c.ord, c.id, ${runtime ? 'c.runtime' : `'claude' AS runtime`}, c.cwd, c.source_cwd,
  c.mode, c.model, c.effort, c.base_commit, c.branch, c.session_initialized, c.created_at, ${fork ? 'substr(c.fork_json, 1, 65536) AS fork_json' : 'NULL AS fork_json'},
  (SELECT substr(prompt, 1, 200) FROM runs WHERE conversation_id = c.id ORDER BY ord LIMIT 1) AS first_prompt,
  (SELECT count(*) FROM runs WHERE conversation_id = c.id) AS run_count,
  (SELECT substr(data, 1, 4096) FROM events WHERE run_id = (SELECT id FROM runs WHERE conversation_id = c.id ORDER BY ord LIMIT 1)
    AND type = 'delegation_origin' ORDER BY seq LIMIT 1) AS origin_json`;

const jsonColumn = (column: string) =>
  `CASE WHEN length(${column}) <= ${VIEWER_LIMITS.jsonParse} THEN ${column} ELSE substr(${column}, 1, ${VIEWER_LIMITS.jsonPreview}) END`;

export class LedgerReader {
  private db: DatabaseSync | null;
  private version = -1;
  private statements: Statements | null = null;

  constructor(stateDir: string) {
    if (typeof stateDir !== 'string' || !stateDir || stateDir.includes('\0')) throw new LedgerReadError('invalid_argument', 'A state directory path is required.');
    const file = join(stateDir, 'bridge.sqlite');
    try {
      if (!statSync(file).isFile()) throw new LedgerReadError('ledger_unavailable', 'The ledger path is not a regular file.');
    } catch (error) {
      if (error instanceof LedgerReadError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new LedgerReadError('ledger_missing', 'No Agent Bridge ledger exists in this state directory yet.');
      throw new LedgerReadError('ledger_unavailable', 'The ledger could not be accessed.');
    }
    try {
      // readOnly opens without SQLITE_OPEN_CREATE, so a file removed since the check is not recreated.
      this.db = new DatabaseSync(file, { readOnly: true, timeout: 250 });
    } catch {
      throw new LedgerReadError('ledger_unavailable', 'The ledger could not be opened for reading.');
    }
    try {
      this.db.exec('PRAGMA query_only = ON');
      this.read(() => undefined);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // Changes whenever another connection commits; poll this to decide when to refresh.
  dataVersion(): number {
    return this.guard(() => num(this.open().prepare('PRAGMA data_version').get()?.data_version));
  }

  schemaVersion(): number { return this.read(() => this.version); }

  link(runtime: Runtime, nativeId: string) {
    return this.read(() => {
      if (this.version < 2) return null;
      const row = this.open().prepare(`SELECT c.id, c.mode,
        (SELECT id FROM runs WHERE conversation_id=c.id ORDER BY ord DESC LIMIT 1) AS runId,
        EXISTS(SELECT 1 FROM runs WHERE conversation_id=c.id AND status IN ${ACTIVE}) AS busy
        FROM conversations c WHERE runtime=? AND (native_id=? OR (runtime='claude' AND c.id=?))`)
        .get(runtime, nativeId, nativeId);
      return row ? { conversationId: row.id as string, runId: row.runId as string, busy: Boolean(row.busy), mode: row.mode as Mode } : null;
    });
  }

  // Only fetch these for the selected run. No tokens, native IDs or raw permissions.
  controls(id: string) {
    return this.read(() => {
      if (this.version < 14) return {};
      return this.open().prepare(`SELECT r.steering_open AS steeringOpen, d.debate_id AS debateId,
        (SELECT status FROM steering_requests WHERE run_id=r.id ORDER BY ord DESC LIMIT 1) AS steeringStatus,
        c.scope, c.permissions_json IS NOT NULL AS customPermissions, c.additional_folders_json AS folders
        FROM runs r JOIN conversations c ON c.id=r.conversation_id LEFT JOIN debate_turns d ON d.run_id=r.id
        WHERE r.id=?`).get(id) ?? {};
    });
  }

  debateRuns(ids: string[]) {
    return this.read(() => this.version < 14 ? [] : this.open().prepare(
      'SELECT run_id FROM debate_turns WHERE run_id IN (SELECT value FROM json_each(?))'
    ).all(JSON.stringify(ids)).map(r => r.run_id as string));
  }

  // Bound the feed to recent work, plus every active debate. No reviewer prompts or responses.
  debateGroups() {
    return this.read(() => {
      if (this.version < 14) return [];
      const db = this.open();
      const turns = db.prepare(`SELECT t.round, r.id, r.status, c.runtime FROM debate_turns t
        JOIN runs r ON r.id=t.run_id JOIN conversations c ON c.id=r.conversation_id
        WHERE t.debate_id=? ORDER BY t.round,t.seat LIMIT 10`);
      return db.prepare(`SELECT id, substr(spec,1,65536) AS spec, created_at, finished_at, error_code FROM debates
        WHERE finished_at IS NULL OR id IN (SELECT id FROM debates ORDER BY created_at DESC LIMIT 30)
          OR EXISTS (SELECT 1 FROM debate_turns t JOIN runs r ON t.run_id=r.id WHERE t.debate_id=debates.id AND r.status IN ${ACTIVE})
        ORDER BY created_at DESC LIMIT 1000`).all().map(row => {
        const spec = metadata(row.spec);
        const participants = Array.isArray(spec.participants) ? spec.participants.slice(0,3).map(p => short(p?.runtime,20)) : [];
        return {id: String(row.id), topic: short(spec.topic,200), participants, rounds: num(spec.rounds),
          createdAt: num(row.created_at), finishedAt: numOrNull(row.finished_at), errorCode: shortOrNull(row.error_code),
          turns: turns.all(String(row.id)).map(t => ({id:String(t.id), runtime:short(t.runtime), round:num(t.round), status:short(t.status)}))};
      });
    });
  }

  activity(ids: string[]) {
    if (!ids.length) return {};
    return this.read(() => {
      const latest = this.open().prepare(`SELECT type, CASE WHEN type IN ('tool','activity') THEN substr(data,1,4096) END AS data
        FROM events WHERE run_id=? ORDER BY seq DESC LIMIT 12`);
      return Object.fromEntries(ids.map(id => [id,liveLabel(latest.all(id).map(e => ({type:String(e.type),data:metadata(e.data)})))]));
    });
  }

  // Checkpoints are snapshots of the workspace, not an attribution of every edit to the agent.
  completion(id: string) {
    return this.read(() => {
      if (this.version < 14) return null;
      const row = this.open().prepare(`SELECT substr(checkpoint_json,1,262144) AS files, substr(handoff_json,1,262144) AS note
        FROM runs WHERE id=? AND status NOT IN ${ACTIVE}`).get(id);
      if (!row) return null;
      const snapshot = metadata(row.files), note = metadata(row.note);
      const files = snapshot.status === 'observed' && Array.isArray(snapshot.dirtyFiles)
        ? snapshot.dirtyFiles.slice(0,200).map(f=>short(f?.path,512)) : null;
      const checks = Array.isArray(note.checks) ? note.checks.slice(0,30).map(c=>({
        description:short(c?.description,300), status:short(c?.status,30)
      })) : [];
      const pending = Array.isArray(note.unfinishedWork) ? note.unfinishedWork.slice(0,30).map(s=>short(s,500)) : [];
      const tests = {passed:0,failed:0,unknown:0};
      const rows = this.open().prepare(`SELECT type, substr(data,1,8192) AS data FROM events WHERE run_id=?
        AND type IN ('command_result','tool') ORDER BY seq DESC LIMIT 501`).all(id);
      for (const event of rows.slice(0,500)) {
        const d = metadata(event.data);
        if ((event.type !== 'command_result' && d.tool !== 'commandExecution') || d.truncated || commandKind(d.command) !== 'test') continue;
        if (!Number.isInteger(d.exitCode)) tests.unknown++;
        else if (d.exitCode === 0) tests.passed++;
        else tests.failed++;
      }
      return { files, truncated:snapshot.truncated === true, checks, pending, tests, limited:rows.length > 500 };
    });
  }

  overview(limit: number = VIEWER_LIMITS.overviewRuns.default, includeResults = true): ViewerOverview {
    const recentLimit = clampInt(limit, VIEWER_LIMITS.overviewRuns.default, 0, VIEWER_LIMITS.overviewRuns.max);
    return this.read(s => {
      const textCap = VIEWER_LIMITS.overviewText;
      const runs = [
        ...(includeResults ? s.activeRuns : s.activeSummaries).all({ textCap, limit: VIEWER_LIMITS.activeRuns }),
        ...(includeResults ? s.recentRuns : s.recentSummaries).all({ textCap, limit: recentLimit }),
      ].map(toRun);
      const ids = [...new Set(runs.map(run => run.conversationId))];
      const conversations = ids.length ? s.conversations.all({ ids: JSON.stringify(ids) }).map(toConversation) : [];
      return { runs, conversations };
    });
  }

  detail(runId: string, afterSeq = 0, limit: number = VIEWER_LIMITS.events.default, latest = false, includePermissions = true): ViewerDetail {
    if (typeof runId !== 'string' || !runId || runId.length > ID) throw new LedgerReadError('invalid_argument', 'A valid run ID is required.');
    const cursor = clampInt(afterSeq, 0, 0, Number.MAX_SAFE_INTEGER);
    const pageLimit = clampInt(limit, VIEWER_LIMITS.events.default, 1, VIEWER_LIMITS.events.max);
    return this.read(s => {
      const textCap = VIEWER_LIMITS.detailText;
      const runRow = s.run.get({ id: runId, textCap });
      if (!runRow) throw new LedgerReadError('not_found', 'Run not found.');
      const run = toRun(runRow);
      const conversationRow = s.conversation.get({ id: run.conversationId });
      if (!conversationRow) throw new LedgerReadError('not_found', 'Conversation for this run not found.');
      const events: ViewerEvent[] = [];
      let mayHaveMore = false, limitedByBudget = false, spent = 0;
      const rows = latest ? s.latestEvents.iterate({ id: runId, limit: pageLimit + 1 })
        : s.events.iterate({ id: runId, after: cursor, limit: pageLimit + 1 });
      for (const row of rows) {
        if (events.length >= pageLimit || (events.length > 0 && spent >= VIEWER_LIMITS.pageBudget)) { mayHaveMore = true; limitedByBudget = spent >= VIEWER_LIMITS.pageBudget; break; }
        const data = readJson(row.data, row.data_length, EVENT_JSON);
        spent += data.cost;
        events.push({
          seq: num(row.seq), type: short(row.type), at: num(row.at),
          data: data.data, dataFormat: data.format, truncated: data.truncated, dataLength: num(row.data_length),
        });
      }
      if (latest) events.reverse();
      const permissions = includePermissions ? s.permissions.all({ id: runId, textCap: 4_000, limit: VIEWER_LIMITS.permissions }).reverse().map(toPermission) : [];
      return {
        run, conversation: toConversation(conversationRow), events,
        turns: s.turns.all({ id: run.conversationId, textCap: VIEWER_LIMITS.overviewText }).map(toRun),
        nextCursor: events.length ? events[events.length - 1]!.seq : cursor, mayHaveMore, limitedByBudget, permissions,
      };
    });
  }

  close(): void {
    const db = this.db;
    this.db = null;
    this.statements = null;
    if (db?.isOpen) db.close();
  }

  private open(): DatabaseSync {
    if (!this.db) throw new LedgerReadError('closed', 'The ledger reader is closed.');
    return this.db;
  }

  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof LedgerReadError) throw error;
      throw new LedgerReadError('ledger_unavailable', 'The ledger could not be read; retry shortly.');
    }
  }

  // One deferred read transaction per call, so every result is a single consistent WAL snapshot.
  private read<T>(fn: (statements: Statements) => T): T {
    return this.guard(() => {
      const db = this.open();
      db.exec('BEGIN');
      try {
        return fn(this.prepare(db));
      } finally {
        if (db.isTransaction) db.exec('COMMIT');
      }
    });
  }

  // Re-checked on every read: a Store may migrate (or a newer Bridge upgrade) the ledger while we are open.
  private prepare(db: DatabaseSync): Statements {
    const version = num(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version === this.version && this.statements) return this.statements;
    this.statements = null;
    if (version > LEDGER_SCHEMA_VERSION) throw new LedgerReadError('schema_too_new', 'This ledger was upgraded by a newer Agent Bridge. Update the viewer.');
    if (!Number.isSafeInteger(version) || version < 1) throw new LedgerReadError('ledger_not_ready', 'The ledger has not been initialized by Agent Bridge yet.');
    const columns = (table: string) => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r => r.name as string));
    for (const [table, names] of Object.entries(REQUIRED)) {
      const present = columns(table);
      const expected = [...names, ...ADDED.filter(a => a.table === table && a.version <= version).map(a => a.column)];
      if (expected.some(name => !present.has(name))) throw new LedgerReadError('schema_unsupported', `The ledger does not match schema version ${version}.`);
    }
    const has = (v: number) => version >= v;
    const runs = runColumns(has(4), true, has(6)), conversations = conversationColumns(has(2), has(5));
    this.statements = {
      activeRuns: db.prepare(`SELECT ${runs} FROM runs r WHERE r.status IN ${ACTIVE}
        ORDER BY CASE r.status WHEN 'needs_input' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, r.created_at DESC, r.ord DESC LIMIT :limit`),
      recentRuns: db.prepare(`SELECT ${runs} FROM runs r WHERE r.status NOT IN ${ACTIVE} ORDER BY r.updated_at DESC, r.ord DESC LIMIT :limit`),
      activeSummaries: db.prepare(`SELECT ${runColumns(has(4), false, has(6))} FROM runs r WHERE r.status IN ${ACTIVE}
        ORDER BY CASE r.status WHEN 'needs_input' THEN 0 WHEN 'running' THEN 1 ELSE 2 END, r.created_at DESC, r.ord DESC LIMIT :limit`),
      recentSummaries: db.prepare(`SELECT ${runColumns(has(4), false, has(6))} FROM runs r WHERE r.status NOT IN ${ACTIVE} ORDER BY r.updated_at DESC, r.ord DESC LIMIT :limit`),
      run: db.prepare(`SELECT ${runs} FROM runs r WHERE r.id = :id`),
      turns: db.prepare(`SELECT ${runColumns(has(4), false, has(6))} FROM runs r WHERE r.conversation_id = :id ORDER BY r.ord DESC LIMIT 100`),
      conversations: db.prepare(`SELECT ${conversations} FROM conversations c WHERE c.id IN (SELECT value FROM json_each(:ids))
        ORDER BY c.created_at DESC, c.ord DESC`),
      conversation: db.prepare(`SELECT ${conversations} FROM conversations c WHERE c.id = :id`),
      events: db.prepare(`SELECT seq, at, substr(type, 1, ${SHORT}) AS type, ${jsonColumn('data')} AS data, length(data) AS data_length
        FROM events WHERE run_id = :id AND seq > :after ORDER BY seq LIMIT :limit`),
      latestEvents: db.prepare(`SELECT seq, at, substr(type, 1, ${SHORT}) AS type, ${jsonColumn('data')} AS data, length(data) AS data_length
        FROM events WHERE run_id = :id ORDER BY seq DESC LIMIT :limit`),
      permissions: db.prepare(`SELECT id, tool, substr(reason, 1, :textCap) AS reason, length(reason) AS reason_length, :textCap AS text_cap,
        created_at, expires_at, decision, ${jsonColumn('input')} AS input, length(input) AS input_length
        FROM permissions WHERE run_id = :id ORDER BY ord DESC LIMIT :limit`),
    };
    this.version = version;
    return this.statements;
  }
}
