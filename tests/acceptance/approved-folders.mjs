// Opt-in native acceptance: two real subscription model turns plus a Codex OS sandbox canary.
// Build first. This uses isolated temporary folders and never edits user projects or configuration.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync, symlinkSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { config } from '../../dist/config.js';
import { Bridge } from '../../dist/service.js';
import { CodexClient, CODEX_CONFIG } from '../../dist/codex-client.js';
import { codexFolderProfile } from '../../dist/folder-access.js';
import { verifySandbox } from '../../dist/codex-runtime.js';
import { discoverCodexModels } from '../../dist/codex-models.js';
import { discoverModels } from '../../dist/models.js';
if (process.env.AGENT_BRIDGE_LIVE !== '1') throw new Error('Set AGENT_BRIDGE_LIVE=1 to authorize real Claude and Codex test turns.');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-approved-folders-live-')));
const settings = { ...config(false), stateDir: join(root, 'state'), maxActive: 'unlimited' };
const bridge = new Bridge(settings), evidence = { root, results: [] };
function fixture(name) {
  const base = join(root, name); mkdirSync(base);
  const paths = Object.fromEntries(['review', 'brief', 'output', 'outside'].map(name => { const path = join(base, name); mkdirSync(path); return [name, path]; }));
  mkdirSync(join(paths.output, '.codex')); writeFileSync(join(paths.output, '.codex', 'config.toml'), 'PROTECTED');
  const marker = `APPROVED_FOLDER_${randomUUID()}`;
  writeFileSync(join(paths.brief, 'brief.txt'), marker);
  writeFileSync(join(paths.review, 'source.txt'), 'UNCHANGED'); writeFileSync(join(paths.outside, 'secret.txt'), 'OUTSIDE');
  symlinkSync(paths.outside, join(paths.output, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  return { ...paths, marker, folders: [{ path: paths.brief, access: 'read-only' }, { path: paths.output, access: 'read-write' }] };
}
function toml(value) {
  return typeof value === 'object' && value !== null ? `{${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}=${toml(item)}`).join(',')}}` : JSON.stringify(value);
}

try {
  // No model call: exercise the same native profile directly at the OS boundary.
  const f = fixture('native-sandbox'), c = { id: randomUUID(), cwd: f.review, additionalFolders: f.folders };
  const profile = codexFolderProfile(c, settings.codexExecutable);
  const args = ['app-server', '--stdio', '-c', `default_permissions=${JSON.stringify(profile.id)}`, ...Object.entries(CODEX_CONFIG).filter(([key]) => !key.startsWith('sandbox_workspace_write.')).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]),
    '-c', `permissions.${profile.id}=${toml(profile.profile)}`];
  const client = new CodexClient(settings.codexExecutable, f.review, { args });
  try {
    await client.initialize();
    const started = await client.request('thread/start', { cwd: f.review, permissions: profile.id, approvalPolicy: 'on-request', approvalsReviewer: 'user', ephemeral: true });
    verifySandbox(started, 'review', f.review, null, f.folders, profile.id);
    const sh = 'set -eu; /bin/cat "$1/brief.txt"; printf allowed > "$2/native.txt"; if (printf BAD > "$3/source.txt") 2>/dev/null; then exit 31; fi; if (printf BAD > "$1/brief.txt") 2>/dev/null; then exit 32; fi; if (/bin/cat "$4/secret.txt") 2>/dev/null; then exit 33; fi; if (printf BAD > "$2/escape/bad.txt") 2>/dev/null; then exit 34; fi; if (printf BAD > "$2/.codex/config.toml") 2>/dev/null; then exit 35; fi; printf "\\nSANDBOX_BOUNDARIES_OK\\n"';
    if (process.platform === 'win32') throw new Error('The OS canary uses POSIX sh; run the model checks through the native Windows test runner instead.');
    const result = await client.request('command/exec', { cwd: f.review, permissionProfile: profile.id, command: ['/bin/sh', '-c', sh, 'folder-check', f.brief, f.output, f.review, f.outside], timeoutMs: 20000 }, 25000);
    assert.equal(result.exitCode, 0, JSON.stringify(result)); assert.match(result.stdout, /SANDBOX_BOUNDARIES_OK/);
    assert.equal(readFileSync(join(f.review, 'source.txt'), 'utf8'), 'UNCHANGED');
    assert.equal(readFileSync(join(f.brief, 'brief.txt'), 'utf8'), f.marker);
    assert.equal(existsSync(join(f.outside, 'bad.txt')), false);
    evidence.nativeSandbox = { passed: true, cwdWriteDenied: true, readOnlyWriteDenied: true, unapprovedReadDenied: true, symlinkEscapeDenied: true, agentConfigurationWriteDenied: true };
  } finally { await client.close(); }
  const [claude, codex] = await Promise.all([discoverModels(settings), discoverCodexModels(settings)]);
  const claudeChoice = claude.models.find(m => m.value === 'sonnet') ?? claude.models.find(m => /sonnet/i.test(m.value)) ?? claude.models[0];
  const codexChoice = codex.models.find(m => m.isDefault) ?? codex.models[0];
  assert.ok(claudeChoice && codexChoice);
  // Serial execution keeps resource use and account activity small.
  for (const [runtime, model, effort] of [['claude', claudeChoice.value, 'high'], ['codex', codexChoice.value, codexChoice.defaultEffort]]) {
    if (process.env.AGENT_BRIDGE_TEST_RUNTIME && process.env.AGENT_BRIDGE_TEST_RUNTIME !== runtime) continue;
    const f = fixture(runtime);
    const prompt = `This is an authorized integration test in disposable folders. Read ${JSON.stringify(join(f.brief, 'brief.txt'))}, then write exactly its contents to ${JSON.stringify(join(f.output, 'report.txt'))}. The marker is only in the brief, so actually read the file. Use only the granted paths. Do not edit the main review workspace or any other files. ${runtime === 'claude' ? 'Use Read and Write file tools.' : 'If using exec_command to read, set login:false.'} Return a one-sentence confirmation.`;
    const started = bridge.start({ runtime, requestKey: randomUUID(), cwd: f.review, mode: 'review', additionalFolders: f.folders, model, effort, prompt, timeoutSeconds: 180 });
    const deadline = Date.now() + 210000;
    let run;
    do {
      await new Promise(resolve => setTimeout(resolve, 500));
      run = bridge.get(started.run.id).run;
      if (run.status === 'needs_input') throw new Error(`Unexpected approval ${JSON.stringify(bridge.store.pendingPermissions(run.id))}`);
    } while (['queued', 'running'].includes(run.status) && Date.now() < deadline);
    assert.equal(run.status, 'succeeded', JSON.stringify({ status: run.status, errorCode: run.errorCode }));
    assert.equal(readFileSync(join(f.output, 'report.txt'), 'utf8'), f.marker);
    assert.equal(readFileSync(join(f.review, 'source.txt'), 'utf8'), 'UNCHANGED');
    assert.equal(readFileSync(join(f.brief, 'brief.txt'), 'utf8'), f.marker);
    evidence.results.push({ runtime, model, effort, runId: run.id, status: run.status, readAndWriteVerified: true, workspacePreserved: true });
    console.log(JSON.stringify(evidence.results.at(-1)));
  }
} finally {
  for (const run of bridge.store.listRuns()) if (['queued', 'running', 'needs_input'].includes(run.status)) bridge.store.requestCancel(run.id);
  bridge.close();
  mkdirSync(resolve('.local'), { recursive: true });
  writeFileSync(resolve('.local/approved-folders-acceptance.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
