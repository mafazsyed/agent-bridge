import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store, type CreateRunInput } from '../src/store.js';
import type { Conversation } from '../src/types.js';
import type { RunUsage } from '../src/usage.js';
import { LEDGER_SCHEMA_VERSION, LedgerReadError, LedgerReader, VIEWER_LIMITS } from '../src/viewer-reader.js';

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function stateDir() {
  const root = mkdtempSync(join(tmpdir(), 'agent-bridge-viewer-'));
  roots.push(root);
  return join(root, 'state');
}

class Clock { t = 1_000; now = () => this.t; }

const conversation = (id: string = randomUUID(), extra: Partial<Conversation> = {}): Conversation => ({
  id, runtime: 'claude', nativeId: null, cwd: '/work', sourceCwd: '/src', mode: 'review', model: 'claude-opus-5-5', effort: 'high',
  baseCommit: null, branch: null, sessionInitialized: false, createdAt: 1_000, ...extra,
});

let counter = 0;
function request(c: Conversation, extra: Partial<CreateRunInput> = {}): CreateRunInput {
  counter++;
  return {
    conversation: c, requestKey: `key-${counter}`, fingerprint: `fp-${counter}`, prompt: `prompt ${counter}`,
    model: 'claude-opus-5-5', effort: 'high', timeoutMs: 60_000, maxTurns: 8, ...extra,
  };
}

function queue(store: Store, c: Conversation, extra: Partial<CreateRunInput> = {}) {
  const { run } = store.createRun(request(c, extra));
  const token = randomUUID();
  assert.equal(store.attachWorker(run.id, token, process.pid, 'identity-secret'), true);
  return { id: run.id, token };
}

const code = (expected: string) => (error: unknown) => error instanceof LedgerReadError && error.code === expected;
const ledger = (dir: string) => join(dir, 'bridge.sqlite');
const hash = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// Every table row plus schema and version, read through a separate read-only connection.
function dump(dir: string) {
  const db = new DatabaseSync(ledger(dir), { readOnly: true });
  try {
    const schema = db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
    const tables = Object.fromEntries(['conversations', 'runs', 'events', 'permissions']
      .map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
    return JSON.stringify({ version: db.prepare('PRAGMA user_version').get(), schema, tables });
  } finally { db.close(); }
}

const usage: RunUsage = {
  runtime: 'claude', observedAt: '2026-10-20T00:00:00.000Z', source: 'claude.result', status: 'reported', reason: null,
  turn: { scope: 'main-agent-loop', tokens: { input: 10, output: 20 } as never }, lastReported: null,
  cumulative: { scope: 'session', tokens: null, estimatedCostUsd: 0.25, models: null }, modelContextWindow: 200_000,
};

test('schema version matches the Store source', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/store.ts', import.meta.url)), 'utf8');
  assert.equal(Number(/const SCHEMA_VERSION = (\d+);/.exec(source)?.[1]), LEDGER_SCHEMA_VERSION);
  const dir = stateDir();
  new Store(dir).close();
  const db = new DatabaseSync(ledger(dir), { readOnly: true });
  try { assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, LEDGER_SCHEMA_VERSION); } finally { db.close(); }
});

test('a missing ledger fails cleanly without creating directories or files', () => {
  const missing = stateDir();
  assert.throws(() => new LedgerReader(missing), code('ledger_missing'));
  assert.equal(existsSync(missing), false);
  const empty = stateDir();
  mkdirSync(empty);
  assert.throws(() => new LedgerReader(empty), code('ledger_missing'));
  assert.deepEqual(readdirSync(empty), []);
  assert.throws(() => new LedgerReader(''), code('invalid_argument'));
});

test('newer, uninitialized and mismatched schemas are refused without changes', () => {
  const dir = stateDir();
  new Store(dir).close();
  const raw = new DatabaseSync(ledger(dir));
  raw.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION + 1}`);
  raw.close();
  const before = hash(ledger(dir));
  assert.throws(() => new LedgerReader(dir), code('schema_too_new'));
  assert.equal(hash(ledger(dir)), before);

  const blank = stateDir();
  mkdirSync(blank);
  writeFileSync(ledger(blank), '');
  assert.throws(() => new LedgerReader(blank), code('ledger_not_ready'));
  assert.equal(statSync(ledger(blank)).size, 0);

  const lying = stateDir();
  new Store(lying).close();
  const db = new DatabaseSync(ledger(lying));
  db.exec('DROP INDEX conversations_fork_source; ALTER TABLE conversations DROP COLUMN fork_json');
  db.close();
  assert.throws(() => new LedgerReader(lying), code('schema_unsupported'));
});

test('reading never migrates, reconciles, expires permissions or exposes worker secrets', () => {
  const dir = stateDir(), clock = new Clock(), store = new Store(dir, clock.now);
  const secrets: string[] = [];
  let staleId: string, waitingId: string, permissionId: string;
  try {
    // Heartbeats and expiry are far in the past relative to the real clock the viewer runs under.
    const stale = queue(store, conversation());
    assert.equal(store.claimRun(stale.id, stale.token, 'unlimited'), true);
    const waiting = queue(store, conversation());
    assert.equal(store.claimRun(waiting.id, waiting.token, 'unlimited'), true);
    const permission = store.requestPermission(waiting.id, waiting.token, 'Bash', { command: 'ls' }, 'list files', 1);
    queue(store, conversation());
    const done = queue(store, conversation());
    store.finishRun(done.id, done.token, 'succeeded', 'ok');
    [staleId, waitingId, permissionId] = [stale.id, waiting.id, permission.id];
    for (const run of store.listRuns(10)) secrets.push(run.workerToken!, run.fingerprint, run.requestKey, 'identity-secret');
  } finally { store.close(); }

  const before = { rows: dump(dir), file: hash(ledger(dir)) };
  const reader = new LedgerReader(dir);
  try {
    const overview = reader.overview();
    assert.equal(overview.runs.find(r => r.id === staleId)?.status, 'running');
    const detail = reader.detail(waitingId);
    assert.equal(detail.run.status, 'needs_input');
    assert.deepEqual(detail.permissions.map(p => [p.id, p.decision, p.tool, p.reason.text, p.input]), [[permissionId, 'pending', 'Bash', 'list files', { command: 'ls' }]]);
    assert.ok(detail.permissions[0]!.expiresAt < Date.now());
    const everything = JSON.stringify([overview, ...overview.runs.map(r => reader.detail(r.id))]);
    for (const secret of secrets) assert.equal(everything.includes(secret), false);
    for (const key of ['workerToken', 'workerPid', 'workerIdentity', 'fingerprint', 'requestKey', 'nativeId', 'answers']) {
      assert.equal(everything.includes(`"${key}"`), false, key);
    }
    reader.dataVersion();
  } finally { reader.close(); }
  assert.equal(hash(ledger(dir)), before.file);
  assert.equal(dump(dir), before.rows);
  // At most SQLite's WAL shared-memory sidecars may appear; nothing else is created.
  assert.deepEqual(readdirSync(dir).filter(f => !['bridge.sqlite', 'bridge.sqlite-wal', 'bridge.sqlite-shm'].includes(f)), []);
});

test('returns prompts, results, usage and fork lineage', () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const source = conversation(randomUUID(), { branch: 'main', baseCommit: 'a'.repeat(40) });
    const first = queue(store, source, { prompt: 'Review the parser' });
    assert.equal(store.claimRun(first.id, first.token), true);
    store.markSessionInitialized(source.id);
    assert.equal(store.recordUsage(first.id, first.token, usage), true);
    assert.equal(store.finishRun(first.id, first.token, 'succeeded', 'Parser looks good'), true);
    const fork = { conversationId: source.id, runId: first.id, nativeId: source.id, cwd: '/work', branch: 'fork-branch', sourceBaseCommit: null, turnId: 'turn-1', snapshotTree: null };
    const child = conversation(randomUUID(), { mode: 'write', fork });
    const forked = store.createRun(request(child, { prompt: 'Try the alternative' })).run;

    const reader = new LedgerReader(dir);
    try {
      const { runs, conversations } = reader.overview();
      const done = runs.find(r => r.id === first.id)!;
      assert.deepEqual(done.prompt, { text: 'Review the parser', truncated: false, length: 17 });
      assert.deepEqual(done.result, { text: 'Parser looks good', truncated: false, length: 17 });
      assert.deepEqual(done.usage, usage);
      assert.equal(done.status, 'succeeded');
      assert.ok(done.startedAt && done.finishedAt && done.heartbeatAt);
      assert.equal(runs[0]!.id, forked.id);
      assert.equal(runs[0]!.result, null);
      const viewed = conversations.find(c => c.id === child.id)!;
      assert.deepEqual(viewed.fork, { conversationId: source.id, runId: first.id, cwd: '/work', branch: 'fork-branch', sourceBaseCommit: null, turnId: 'turn-1', snapshotTree: null });
      assert.deepEqual([viewed.runtime, viewed.mode, viewed.cwd, viewed.sourceCwd], ['claude', 'write', '/work', '/src']);
      const original = conversations.find(c => c.id === source.id)!;
      assert.deepEqual([original.fork, original.branch, original.sessionInitialized], [null, 'main', true]);
      const detail = reader.detail(forked.id);
      assert.equal(detail.conversation.fork?.runId, first.id);
      assert.equal(detail.run.prompt.text, 'Try the alternative');
    } finally { reader.close(); }
  } finally { store.close(); }
});

test('caps huge prompts, results, events and permission input with explicit flags', () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const huge = 'p'.repeat(1_000_000);
    const job = queue(store, conversation(), { prompt: huge });
    assert.equal(store.claimRun(job.id, job.token), true);
    const small = store.appendEvent(job.id, 'small', JSON.parse('{"a": [1, "two", {"three": true}], "__proto__": "kept"}'));
    store.appendEvent(job.id, 'wide', { big: 'x'.repeat(300_000), n: 1 });
    store.appendEvent(job.id, 'huge', 'y'.repeat(2_000_000));
    store.appendEvent(job.id, 'array', Array.from({ length: 10_000 }, (_, i) => i));
    let deep: unknown = 'leaf';
    for (let i = 0; i < 50; i++) deep = { child: deep };
    store.appendEvent(job.id, 'deep', deep);
    store.requestPermission(job.id, job.token, 'Write', { content: 'c'.repeat(500_000), path: '/f' }, 'r'.repeat(10_000));
    store.finishRun(job.id, job.token, 'failed', 'e'.repeat(300_000), 'boom');

    const reader = new LedgerReader(dir);
    try {
      const listed = reader.overview().runs[0]!;
      assert.deepEqual([listed.prompt.text.length, listed.prompt.truncated, listed.prompt.length], [VIEWER_LIMITS.overviewText, true, 1_000_000]);
      assert.deepEqual([listed.result?.text.length, listed.result?.truncated, listed.errorCode], [VIEWER_LIMITS.overviewText, true, 'boom']);
      const detail = reader.detail(job.id);
      assert.deepEqual([detail.run.prompt.text.length, detail.run.prompt.truncated], [VIEWER_LIMITS.detailText, true]);
      const [smallEvent, wide, hugeEvent, array, deepEvent] = detail.events;
      assert.equal(smallEvent!.seq, small.seq);
      assert.deepEqual(smallEvent!.data, small.data);
      assert.equal(Object.getPrototypeOf(smallEvent!.data), Object.prototype);
      assert.equal(smallEvent!.truncated, false);
      const wideData = wide!.data as { big: string; n: number };
      assert.deepEqual([wide!.dataFormat, wide!.truncated, wideData.n], ['json', true, 1]);
      assert.ok(wideData.big.startsWith('xxx') && wideData.big.length < 21_000 && wideData.big.includes('truncated'));
      assert.deepEqual([hugeEvent!.dataFormat, hugeEvent!.truncated, hugeEvent!.dataLength], ['preview', true, 2_000_002]);
      assert.equal((hugeEvent!.data as string).length, VIEWER_LIMITS.jsonPreview);
      assert.deepEqual([(array!.data as number[]).length, array!.truncated], [200, true]);
      assert.equal(deepEvent!.truncated, true);
      assert.ok(JSON.stringify(deepEvent!.data).length < 400);
      const [permission] = detail.permissions;
      assert.deepEqual([permission!.decision, permission!.inputFormat, permission!.inputTruncated], ['expired', 'json', true]);
      assert.equal((permission!.input as { path: string }).path, '/f');
      assert.ok((permission!.input as { content: string }).content.length < 5_000);
      assert.deepEqual([permission!.reason.text.length, permission!.reason.truncated, permission!.reason.length], [4_000, true, 10_000]);
    } finally { reader.close(); }
  } finally { store.close(); }
});

test('pages events with clamped limits and cursors and verifies run IDs', () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const job = queue(store, conversation());
    for (let i = 0; i < 250; i++) store.appendEvent(job.id, 'progress', { i });
    const other = queue(store, conversation());
    store.appendEvent(other.id, 'progress', { other: true });
    const reader = new LedgerReader(dir);
    try {
      const seen: number[] = [];
      let cursor = 0;
      const pages: [number, boolean][] = [];
      for (;;) {
        const page = reader.detail(job.id, cursor, 100);
        pages.push([page.events.length, page.mayHaveMore]);
        seen.push(...page.events.map(e => (e.data as { i: number }).i));
        cursor = page.nextCursor;
        if (!page.mayHaveMore) break;
      }
      assert.deepEqual(pages, [[100, true], [100, true], [50, false]]);
      assert.deepEqual(seen, Array.from({ length: 250 }, (_, i) => i));
      assert.deepEqual(reader.detail(job.id, cursor).events, []);
      assert.equal(reader.detail(job.id, cursor).nextCursor, cursor);

      assert.equal(reader.detail(job.id, 0, 1e9).events.length, 250);
      assert.equal(reader.detail(job.id, 0, 0).events.length, 1);
      assert.equal(reader.detail(job.id, 0, Number.NaN).events.length, VIEWER_LIMITS.events.default);
      assert.equal(reader.detail(job.id, 0, '5' as never).events.length, VIEWER_LIMITS.events.default);
      assert.deepEqual(reader.detail(job.id, -50, 10).events.map(e => e.seq), reader.detail(job.id, 0, 10).events.map(e => e.seq));
      assert.equal(reader.detail(job.id, 2.9, 1).events[0]!.seq, reader.detail(job.id, 2, 1).events[0]!.seq);
      const end = reader.detail(job.id, 1e300, 10);
      assert.deepEqual([end.events.length, end.nextCursor, end.mayHaveMore], [0, Number.MAX_SAFE_INTEGER, false]);

      assert.throws(() => reader.detail(randomUUID()), code('not_found'));
      assert.throws(() => reader.detail("' OR 1=1 --"), code('not_found'));
      assert.throws(() => reader.detail(''), code('invalid_argument'));
      assert.throws(() => reader.detail('x'.repeat(1_000)), code('invalid_argument'));
      assert.throws(() => reader.detail(42 as never), code('invalid_argument'));
    } finally { reader.close(); }
  } finally { store.close(); }
});

test('the page budget stops early on very large events', () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const job = queue(store, conversation());
    const chunk = 'z'.repeat(50_000);
    for (let i = 0; i < 30; i++) store.appendEvent(job.id, 'bulk', { a: chunk, b: chunk, c: chunk, d: chunk, e: chunk });
    const reader = new LedgerReader(dir);
    try {
      const first = reader.detail(job.id, 0, 100);
      assert.ok(first.events.length >= 1 && first.events.length < 30);
      assert.equal(first.mayHaveMore, true);
      const rest = reader.detail(job.id, first.nextCursor, 100);
      assert.equal(first.events.length + rest.events.length, 30);
      assert.equal(rest.mayHaveMore, false);
    } finally { reader.close(); }
  } finally { store.close(); }
});

test('active runs are listed ahead of, and never hidden behind, recent history', () => {
  const dir = stateDir(), clock = new Clock(), store = new Store(dir, clock.now);
  try {
    const queued = queue(store, conversation());
    const running = queue(store, conversation());
    assert.equal(store.claimRun(running.id, running.token, 'unlimited'), true);
    const waiting = queue(store, conversation());
    assert.equal(store.claimRun(waiting.id, waiting.token, 'unlimited'), true);
    store.requestPermission(waiting.id, waiting.token, 'Bash', { command: 'pwd' }, 'where');
    const history: string[] = [];
    for (let i = 0; i < 150; i++) {
      clock.t += 10;
      const done = queue(store, conversation());
      store.finishRun(done.id, done.token, i % 2 ? 'succeeded' : 'failed', `r${i}`);
      history.unshift(done.id);
    }
    const reader = new LedgerReader(dir);
    try {
      const { runs, conversations } = reader.overview(10);
      assert.deepEqual(runs.map(r => r.id), [waiting.id, running.id, queued.id, ...history.slice(0, 10)]);
      assert.deepEqual(new Set(conversations.map(c => c.id)), new Set(runs.map(r => r.conversationId)));
      assert.deepEqual(reader.overview(-1).runs.map(r => r.status), ['needs_input', 'running', 'queued']);
      assert.equal(reader.overview(1e9).runs.length, 153);
      assert.equal(reader.overview(Number.NaN).runs.length, 3 + VIEWER_LIMITS.overviewRuns.default);
    } finally { reader.close(); }
  } finally { store.close(); }
});

// Writes events from a separate Node process so SQLite WAL locking is exercised for real.
const root = fileURLToPath(new URL('..', import.meta.url));
const storeUrl = new URL('../src/store.ts', import.meta.url).href;
function writer(dir: string, runId: string, count: number): Promise<void> {
  const script = `const { Store } = await import(${JSON.stringify(storeUrl)});
const [dir, runId, count] = process.argv.slice(1);
const store = new Store(dir);
try { for (let i = 0; i < Number(count); i++) store.appendEvent(runId, 'progress', { i, text: 'w'.repeat(2000) }); } finally { store.close(); }`;
  return new Promise((resolve, reject) => execFile(
    process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, dir, runId, String(count)], { cwd: root },
    error => error ? reject(error) : resolve(),
  ));
}

test('reads stay consistent while Store connections write concurrently', async () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const job = queue(store, conversation());
    assert.equal(store.claimRun(job.id, job.token), true);
    const reader = new LedgerReader(dir);
    try {
      const version = reader.dataVersion();
      const extra = store.createRun(request(conversation())).run;
      assert.notEqual(reader.dataVersion(), version);
      assert.ok(reader.overview().runs.some(r => r.id === extra.id));

      let finished = false;
      const writing = writer(dir, job.id, 400).finally(() => { finished = true; });
      const seen: number[] = [];
      let cursor = 0, midWrite = 0;
      while (!finished || seen.length < 400) {
        const page = reader.detail(job.id, cursor, 37);
        seen.push(...page.events.map(e => (e.data as { i: number }).i));
        if (!finished && page.events.length && seen.length < 400) midWrite++;
        cursor = page.nextCursor;
        reader.overview(5);
        if (!page.mayHaveMore) await new Promise(resolve => setTimeout(resolve, 2));
        if (finished && !page.events.length && seen.length < 400) break;
      }
      await writing;
      assert.deepEqual(seen, Array.from({ length: 400 }, (_, i) => i));
      assert.ok(midWrite > 0, 'expected reads to interleave with the writer');
      // The Store keeps writing normally while the reader is open.
      assert.equal(store.finishRun(job.id, job.token, 'succeeded', 'done'), true);
      assert.equal(reader.detail(job.id, cursor).run.status, 'succeeded');
    } finally { reader.close(); }
  } finally { store.close(); }
});

test('reads older documented schemas without guessing absent columns', () => {
  const v4 = stateDir(), v1 = stateDir();
  for (const dir of [v4, v1]) {
    const store = new Store(dir);
    try {
      const job = queue(store, conversation());
      assert.equal(store.claimRun(job.id, job.token), true);
      store.recordUsage(job.id, job.token, usage);
      store.finishRun(job.id, job.token, 'succeeded', 'old');
    } finally { store.close(); }
  }
  let db = new DatabaseSync(ledger(v4));
  db.exec(`DROP INDEX conversations_fork_source; ALTER TABLE conversations DROP COLUMN fork_json; PRAGMA user_version = 4`);
  db.close();
  db = new DatabaseSync(ledger(v1));
  db.exec(`DROP INDEX conversations_fork_source; DROP INDEX conversations_native;
    ALTER TABLE conversations DROP COLUMN fork_json; ALTER TABLE conversations DROP COLUMN permissions_json;
    ALTER TABLE conversations DROP COLUMN native_id; ALTER TABLE conversations DROP COLUMN runtime;
    ALTER TABLE runs DROP COLUMN usage_json; ALTER TABLE runs DROP COLUMN permissions_json; PRAGMA user_version = 1`);
  db.close();

  for (const [dir, expectUsage] of [[v4, true], [v1, false]] as const) {
    const before = dump(dir);
    const reader = new LedgerReader(dir);
    try {
      const { runs, conversations } = reader.overview();
      assert.deepEqual([runs[0]!.result?.text, conversations[0]!.runtime, conversations[0]!.fork], ['old', 'claude', null]);
      assert.deepEqual(runs[0]!.usage, expectUsage ? usage : null);
    } finally { reader.close(); }
    assert.equal(dump(dir), before);
  }
});

test('a newer Bridge upgrading the ledger while open is refused safely', () => {
  const dir = stateDir();
  new Store(dir).close();
  const reader = new LedgerReader(dir);
  try {
    assert.deepEqual(reader.overview(), { runs: [], conversations: [] });
    const raw = new DatabaseSync(ledger(dir));
    raw.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION + 1}`);
    raw.close();
    assert.throws(() => reader.overview(), code('schema_too_new'));
  } finally { reader.close(); }
});

test('close is idempotent and later calls fail cleanly', () => {
  const dir = stateDir();
  new Store(dir).close();
  const reader = new LedgerReader(dir);
  reader.close();
  reader.close();
  assert.throws(() => reader.overview(), code('closed'));
  assert.throws(() => reader.dataVersion(), code('closed'));
  assert.throws(() => reader.detail(randomUUID()), code('closed'));
});

test('latest activity opens at the tail of a long run and remains in chronological order', () => {
  const dir = stateDir(), store = new Store(dir), reader = new LedgerReader(dir);
  try {
    const { id } = queue(store, conversation());
    for (let i = 0; i < 160; i++) store.appendEvent(id, 'text', { text: `event ${i}` });
    const tail = reader.detail(id, 0, 80, true);
    assert.equal(tail.events.length, 80);
    assert.equal((tail.events[0]!.data as {text:string}).text, 'event 80');
    assert.equal((tail.events.at(-1)!.data as {text:string}).text, 'event 159');
    assert.equal(tail.mayHaveMore, true);
    assert.equal(tail.nextCursor, tail.events.at(-1)!.seq);
    const expanded = reader.detail(id, 0, 500, true);
    assert.equal(expanded.mayHaveMore, false);
    assert.equal((expanded.events[0]!.data as {text:string}).text, 'event 0');
    assert.deepEqual(reader.detail(id, tail.nextCursor).events, []);
  } finally { reader.close(); store.close(); }
});

test('desktop summaries omit unused result text and permission payloads', () => {
  const dir = stateDir(), store = new Store(dir), reader = new LedgerReader(dir);
  try {
    const { id, token } = queue(store, conversation());
    store.claimRun(id, token, 'unlimited');
    store.requestPermission(id, token, 'Write', { content: 'private payload'.repeat(1000) }, 'Confirm edit');
    assert.equal(reader.detail(id).permissions.length, 1);
    assert.deepEqual(reader.detail(id, 0, 80, true, false).permissions, []);
    store.finishRun(id, token, 'succeeded', 'Large result'.repeat(1000));
    assert.ok(reader.overview().runs[0]!.result);
    assert.equal(reader.overview(100, false).runs[0]!.result, null);
    assert.ok(reader.detail(id, 0, 80, true, false).run.result);
  } finally { reader.close(); store.close(); }
});

test('conversation titles, host links and turn history survive a limited overview without exposing results', () => {
  const dir = stateDir(), clock = new Clock(), store = new Store(dir, clock.now);
  const c = conversation();
  const origin = { runtime: 'codex' as const, conversationId: 'host', title: 'Navigation refresh' };
  try {
    const first = store.createRun(request(c, { prompt: 'Original title', origin })).run;
    store.finishRun(first.id, null, 'succeeded', 'PRIVATE RESULT');
    clock.t++;
    const second = store.createRun(request(c, { prompt: 'Follow up' })).run;
    store.finishRun(second.id, null, 'succeeded', 'SECOND RESULT');
    const before = dump(dir), reader = new LedgerReader(dir);
    try {
      const overview = reader.overview(1, false);
      assert.equal(overview.runs.length, 1);
      assert.equal(overview.conversations[0]!.title, 'Original title');
      assert.deepEqual(overview.conversations[0]!.origin, origin);
      assert.equal(overview.conversations[0]!.runCount, 2);
      const detail = reader.detail(second.id);
      assert.deepEqual(detail.turns.map(r => [r.id, r.result]), [[second.id, null], [first.id, null]]);
      assert.equal(JSON.stringify(detail.turns).includes('RESULT'), false);
    } finally { reader.close(); }
    assert.equal(dump(dir), before);
    store.prune(clock.t + 1);
    const pruned = new LedgerReader(dir);
    try { assert.equal(pruned.overview().conversations[0]!.origin, null); } finally { pruned.close(); }
  } finally { store.close(); }
});

test('reads only the stop reason from diagnostics, not runtime process identity', () => {
  const dir = stateDir(), store = new Store(dir);
  try {
    const run = queue(store, conversation());
    store.claimRun(run.id, run.token, 'unlimited');
    store.recordDiagnostics(run.id, run.token, { stopReason: 'allowance_exhausted', runtime: { pid: 123, identity: 'PRIVATE_PROCESS_ID', state: 'exited', observedAt: 123 } });
    const reader = new LedgerReader(dir);
    try { const value = reader.overview(); assert.equal(value.runs[0]!.stopReason, 'allowance_exhausted'); assert.equal(JSON.stringify(value).includes('PRIVATE_PROCESS_ID'), false); } finally { reader.close(); }
  } finally { store.close(); }
});
