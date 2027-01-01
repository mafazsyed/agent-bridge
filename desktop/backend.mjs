// The main process owns the history reader and control helpers. The renderer
// never gets a database handle, worker tokens or a generic process launcher.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { LedgerReader, LEDGER_SCHEMA_VERSION } from '../dist/viewer-reader.js';

export const actions = new Set(['models','search','read','native','start','follow','fork','steer','answer','pending','debate','debates','showDebate','stopDebate','upgrade']);

export function openHistory(stateDir) {
  let reader, fileIdentity, lastVersion;
  function close() {
    try { reader?.close(); } catch {}
    reader = undefined; lastVersion = undefined; fileIdentity = undefined;
  }
  function read() {
    const file = statSync(join(stateDir, 'bridge.sqlite'));
    const identity = `${file.dev}:${file.ino}:${file.birthtimeMs}`;
    if (fileIdentity && identity !== fileIdentity) close();
    if (!reader) { reader = new LedgerReader(stateDir); fileIdentity = identity; }
    const version = reader.dataVersion();
    if (version !== lastVersion) {
      const data = reader.overview(100, false);
      const overview = { ...data, legacy:reader.schemaVersion() < LEDGER_SCHEMA_VERSION,
        activity:reader.activity(data.runs.filter(r=>r.status==='running').map(r=>r.id)),
        debates:reader.debateGroups(), debateRuns:reader.debateRuns(data.runs.map(r => r.id)) };
      lastVersion = version;
      return overview;
    }
  }
  return { read, close, get reader() { return reader; } };
}

export function operations(root, node, helperEnv) {
  function cancelViaCli(id) {
    return new Promise((resolveResult, reject) => {
      execFile(node, [join(root, '../dist/cli.js'), 'cancel', id, '--compact'], {
        env: helperEnv(),
        timeout: 15000, maxBuffer: 256_000, windowsHide: true,
      }, (error, stdout) => {
        if (error) { reject(new Error('Could not request Stop. Use the host agent and check the task status.')); return; }
        try { resolveResult(JSON.parse(stdout)); }
        catch { reject(new Error('Stop returned an unreadable response. Check the task in your host chat.')); }
      });
    });
  }
  function control(action, args) {
    const payload = JSON.stringify({action, args});
    if (payload.length > 500000) throw new Error('Request too long.');
    return new Promise((resolve, reject) => {
      const child = execFile(node, [join(root,'helper.mjs')], { env:helperEnv(), windowsHide:true,
        timeout:65000, maxBuffer:8*1024*1024 }, (error, out) => {
        if (error) return reject(new Error('AgentBridge did not confirm the operation. Check activity before retrying.'));
        try {
          const response = JSON.parse(out);
          if (response.error) reject(new Error(response.error));
          else resolve(response.data);
        } catch { reject(new Error('Could not read the response. Check activity before retrying.')); }
      });
      child.stdin.on('error', () => {}); // execFile reports early exits.
      child.stdin.end(payload);
    });
  }
  return { cancelViaCli, control };
}
