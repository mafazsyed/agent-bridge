import { lstatSync, realpathSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { agyProviderError } from './antigravity-client.js';

const errorStep = 17; // CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.

function statIfPresent(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function trajectoryFile(root: string, sessionId: string) {
  const dataDir = join(root, 'antigravity-cli');
  const conversations = join(dataDir, 'conversations');
  for (const directory of [dataDir, conversations]) {
    const info = statIfPresent(directory);
    if (!info) return undefined;
    if (!info.isDirectory() || realpathSync.native(directory) !== directory) throw new Error('Invalid trajectory directory');
  }
  const path = join(conversations, `${sessionId}.db`);
  const info = statIfPresent(path);
  if (!info) return undefined;
  for (const [file, stat] of [[path, info], ...['-wal', '-shm', '-journal'].map(suffix => {
    const sidecar = path + suffix;
    return [sidecar, statIfPresent(sidecar)] as const;
  })] as const) {
    if (stat && (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(file) !== file)) throw new Error('Invalid trajectory file');
  }
  return { path, info };
}

function readSteps<T>(path: string, read: (database: DatabaseSync) => T): T | undefined {
  const database = new DatabaseSync(path, { readOnly: true, timeout: 100 });
  try {
    database.exec('PRAGMA trusted_schema = OFF');
    if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'steps'").get()) return read(database);
  } finally { database.close(); }
}

function sameFile(before: Stats, after: Stats) {
  return before.dev === after.dev && before.ino === after.ino;
}

// agy can return an API failure as assistant text followed by end_turn. Like
// T3, check the native session's final step after the pre-prompt cursor.
// Never classify an error from model prose or from a previous turn.
export function watchAntigravityOutcome(geminiDir: string | undefined, sessionId: string): () => string | null | undefined {
  const unavailable = () => undefined;
  if (!/^[\w-]+$/.test(sessionId)) return unavailable;
  try {
    const root = realpathSync.native(geminiDir ?? join(homedir(), '.gemini'));
    const before = trajectoryFile(root, sessionId);
    const cursor = before ? readSteps(before.path, db =>
      Number(db.prepare('SELECT max(idx) AS idx FROM steps').get()?.idx ?? -1)) : -1;
    if (cursor === undefined) return unavailable;
    return () => {
      try {
        const after = trajectoryFile(root, sessionId);
        if (!after || (before && !sameFile(before.info, after.info))) return undefined;
        const last = readSteps(after.path, db => db.prepare(
          'SELECT step_type, substr(step_payload, 1, 16384) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1',
        ).get(cursor));
        if (typeof last?.step_type !== 'number') return undefined;
        if (last.step_type !== errorStep) return null;
        const payload = last.payload instanceof Uint8Array ? new TextDecoder().decode(last.payload) : String(last.payload ?? '');
        return agyProviderError(payload)?.code ?? 'runtime_error';
      } catch { return undefined; }
    };
  } catch { return unavailable; }
}

// ACP session/list has no busy flag. Only accept an observed final response
// or error, never a pending user/tool step or an unreadable trajectory.
export function antigravityCheckpoint(geminiDir: string | undefined, sessionId: string) {
  if (!/^[\w-]+$/.test(sessionId)) return;
  const root = realpathSync.native(geminiDir ?? join(homedir(), '.gemini'));
  const file = trajectoryFile(root, sessionId);
  if (!file) return;
  return readSteps(file.path, db => {
    const last = db.prepare('SELECT idx, step_type FROM steps ORDER BY idx DESC LIMIT 1').get();
    if (last && (last.step_type === 15 || last.step_type === errorStep)) return String(last.idx);
  });
}
