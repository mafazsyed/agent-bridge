import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Bridge } from '../src/service.js';
import { evaluateTool } from '../src/policy.js';
import { assertAdditionalFolders, codexFolderProfile, normalizeAdditionalFolders } from '../src/folder-access.js';
import { claudePermissionPolicy } from '../src/runtime.js';
import { codexPermissionOptions, validatePermissions } from '../src/permission-options.js';
import { verifySandbox } from '../src/codex-runtime.js';
import { workerInstructions } from '../src/worker-scope.js';
import type { Conversation } from '../src/types.js';
function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-approved-folders-')));
  const cwd = join(root, 'review'), brief = join(root, 'brief'), output = join(root, 'output'), outside = join(root, 'outside');
  for (const path of [cwd, brief, output, outside]) mkdirSync(path);
  const folders = [{ path: brief, access: 'read-only' }, { path: output, access: 'read-write' }] as const;
  const settings = { stateDir: join(root, 'state'), executable: 'fixture', codexExecutable: 'fixture', maxActive: 'unlimited' as const, staleMs: 120000 };
  const c = { id: 'fixture', mode: 'review', runtime: 'codex', cwd, additionalFolders: [...folders] } as Conversation;
  return { root, cwd, brief, output, outside, folders: [...folders], c, settings, clean() { rmSync(root, { recursive: true, force: true }); } };
}

test('folder grants are explicit, canonical, separate from cwd and non-overlapping', () => {
  const f = fixture();
  try {
    assert.deepEqual(normalizeAdditionalFolders(f.folders, f.cwd), f.folders);
    writeFileSync(join(f.root, 'file.txt'), 'x');
    mkdirSync(join(f.root, '.codex'));
    for (const path of ['relative', join(f.root, 'missing'), join(f.root, 'file.txt'), f.cwd, f.root, join(f.root, '.codex')]) {
      assert.throws(() => normalizeAdditionalFolders([{ path, access: 'read-write' }], f.cwd), { code: 'invalid_folders' });
    }
    assert.throws(() => normalizeAdditionalFolders([f.folders[0]!, f.folders[0]!], f.cwd), { code: 'invalid_folders' });
    mkdirSync(join(f.output, 'nested'));
    assert.throws(() => normalizeAdditionalFolders([...f.folders, { path: join(f.output, 'nested'), access: 'read-only' }], f.cwd), { code: 'invalid_folders' });
  } finally { f.clean(); }
});

for (const runtime of ['claude', 'codex'] as const) test(`${runtime} review grants persist and follow turns/forks without granting writes to cwd`, () => {
  const f = fixture(), bridge = new Bridge(f.settings, () => {});
  try {
    const input = { requestKey: 'first', prompt: 'Read the brief and write the report', runtime, cwd: f.cwd, additionalFolders: f.folders };
    const first = bridge.start(input);
    assert.equal(first.conversation.mode, 'review'); assert.equal(first.conversation.cwd, f.cwd);
    assert.deepEqual(first.conversation.additionalFolders, f.folders);
    assert.equal(bridge.start(input).run.id, first.run.id);
    const next = bridge.start({ conversationId: first.conversation.id, requestKey: 'next', prompt: 'Continue' });
    assert.deepEqual(next.conversation.additionalFolders, f.folders);
    assert.throws(() => bridge.start({ conversationId: first.conversation.id, requestKey: 'widen', prompt: 'x', additionalFolders: [] }), { code: 'immutable_conversation' });
    assert.throws(() => bridge.start({ ...input, additionalFolders: [] }), { code: 'idempotency_conflict' });
    bridge.store.attachWorker(first.run.id, 'test', process.pid); bridge.store.claimRun(first.run.id, 'test', 'unlimited');
    if (runtime === 'codex') bridge.store.bindNativeSession(first.run.id, 'test', 'native-fixture', 'fixture', 'high');
    else bridge.store.markSessionInitialized(first.conversation.id);
    bridge.store.finishRun(first.run.id, 'test', 'succeeded', 'done');
    bridge.store.attachWorker(next.run.id, 'next', process.pid); bridge.store.claimRun(next.run.id, 'next', 'unlimited');
    bridge.store.finishRun(next.run.id, 'next', 'succeeded', 'done again');
    const child = bridge.fork({ sourceConversationId: first.conversation.id, requestKey: 'fork', prompt: 'Review again' });
    assert.deepEqual(child.conversation.additionalFolders, f.folders);
    assert.equal(child.conversation.cwd, f.cwd);
    const second = new Bridge(f.settings, () => {});
    try { assert.deepEqual(second.store.getConversation(first.conversation.id).additionalFolders, f.folders); } finally { second.close(); }
  } finally { bridge.close(); f.clean(); }
});

test('Claude review tools distinguish read-only/write grants and deny the main workspace, siblings and configuration', () => {
  const f = fixture();
  try {
    const policy = claudePermissionPolicy({ ...f.c, runtime: 'claude' });
    assert.deepEqual(policy.tools, { type: 'preset', preset: 'claude_code' });
    assert.equal(policy.evaluate('Bash', { command: 'echo no' }).kind, 'deny');
    for (const root of [f.cwd, f.brief, f.output]) assert.equal(policy.evaluate('Read', { file_path: join(root, 'x') }).kind, 'allow');
    assert.equal(policy.evaluate('Grep', { path: f.brief, pattern: 'x' }).kind, 'allow');
    assert.equal(policy.evaluate('Glob', { path: f.output, pattern: '**/*.txt' }).kind, 'allow');
    for (const tool of ['Write', 'Edit']) {
      assert.equal(policy.evaluate(tool, { file_path: join(f.output, 'x') }).kind, 'allow');
      for (const root of [f.cwd, f.brief, f.outside]) assert.equal(policy.evaluate(tool, { file_path: join(root, 'x') }).kind, 'deny');
      for (const name of ['.git', '.claude', '.codex', '.agents', '.mcp.json']) assert.equal(policy.evaluate(tool, { file_path: join(f.output, 'nested', name, 'x') }).kind, 'deny');
    }
    assert.equal(policy.evaluate('Bash', {}).kind, 'deny');
    for (const tool of ['Agent', 'mcp__other']) assert.equal(policy.evaluate(tool, {}).kind, 'ask');
    assert.equal(policy.evaluate('Read', { file_path: join(f.outside, 'x') }).kind, 'deny');
    symlinkSync(f.outside, join(f.output, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const tool of ['Read', 'Write', 'Edit']) assert.equal(policy.evaluate(tool, { file_path: join(f.output, 'escape', 'x') }).kind, 'deny');
  } finally { f.clean(); }
});

test('changed approved roots fail before dispatch rather than following a new symlink target', () => {
  const f = fixture();
  try {
    assertAdditionalFolders(f.c);
    renameSync(f.output, f.output + '-old');
    symlinkSync(f.outside, f.output, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assertAdditionalFolders(f.c), { code: 'approved_folder_changed' });
    assert.equal(evaluateTool(f.cwd, 'review', 'Write', { file_path: join(f.output, 'x') }, 'workspace', f.folders).kind, 'deny');
  } finally { f.clean(); }
});

test('review permission validation honors explicit read-only choices and never enables broad approval bypass', () => {
  const f = fixture();
  try {
    assert.equal(codexPermissionOptions('review', null, f.folders).sandbox, 'workspace-write');
    for (const sandbox of ['read-only', 'danger-full-access'] as const) assert.throws(() => validatePermissions({ runtime: 'codex', sandbox, approvalPolicy: 'never', approvalsReviewer: 'user' }, 'codex', 'review', f.folders), { code: 'invalid_permissions' });
    validatePermissions({ runtime: 'codex', sandbox: 'workspace-write', approvalPolicy: 'never', approvalsReviewer: 'user' }, 'codex', 'review', f.folders);
    validatePermissions({ runtime: 'claude', permissionMode: 'acceptEdits' }, 'claude', 'review', f.folders);
    for (const permissionMode of ['plan', 'auto', 'bypassPermissions'] as const) assert.throws(() => validatePermissions({ runtime: 'claude', permissionMode }, 'claude', 'review', f.folders), { code: 'invalid_permissions' });
    assert.equal(codexPermissionOptions('review', null, [f.folders[0]!]).sandbox, 'read-only');
  } finally { f.clean(); }
});

test('Codex verifies a named profile with only approved writable roots and refuses silent fallback or wider roots', () => {
  const f = fixture();
  try {
    const p = codexFolderProfile(f.c)!;
    assert.equal(p.profile.filesystem[f.cwd], 'read');
    assert.equal(p.profile.filesystem[':root'], undefined);
    assert.equal(p.profile.network.enabled, false);
    const response = { cwd: f.cwd, activePermissionProfile: { id: p.id, extends: null }, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite', writableRoots: [f.output], networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } };
    verifySandbox(response, 'review', f.cwd, null, f.folders, p.id);
    for (const change of [{ activePermissionProfile: null }, { activePermissionProfile: { id: p.id, extends: ':workspace' } }, { sandbox: { ...response.sandbox, writableRoots: [f.cwd, f.output] } }, { sandbox: { ...response.sandbox, networkAccess: true } }, { sandbox: { ...response.sandbox, excludeSlashTmp: false } }]) {
      assert.throws(() => verifySandbox({ ...response, ...change }, 'review', f.cwd, null, f.folders, p.id), { code: 'sandbox_unavailable' });
    }
    const readOnly = { ...f.c, additionalFolders: [f.folders[0]!] };
    const readProfile = codexFolderProfile(readOnly)!;
    verifySandbox({ ...response, activePermissionProfile: { id: readProfile.id, extends: null }, sandbox: { type: 'readOnly', networkAccess: false } }, 'review', f.cwd, null, readOnly.additionalFolders, readProfile.id);
    assert.equal(claudePermissionPolicy({ ...readOnly, runtime: 'claude' }).evaluate('Write', { file_path: join(f.cwd, 'no') }).kind, 'deny');
    const instructions = workerInstructions(f.c);
    assert.match(instructions, /main review workspace is read-only/); assert.match(instructions, /read-write/); assert.match(instructions, /explicitly approved/);
  } finally { f.clean(); }
});

test('native folder profiles allow only the selected executable, without exposing its containing directory', () => {
  const f = fixture();
  try {
    const executable = join(f.outside, 'native-codex'); writeFileSync(executable, 'fixture');
    const p = codexFolderProfile(f.c, executable)!;
    assert.equal(p.profile.filesystem[executable], 'read');
    assert.equal(p.profile.filesystem[f.outside], undefined);
    assert.equal(p.profile.filesystem[join(f.outside, 'secret')], undefined);
    assert.equal(p.profile.filesystem[':root'], undefined);
    assert.equal(p.profile.filesystem[f.cwd], 'read');
  } finally { f.clean(); }
});

test('old ledgers migrate to no additional grants and exact old requests retain their receipts', () => {
  const f = fixture(), bridge = new Bridge(f.settings, () => {});
  const input = { requestKey: 'old', prompt: 'Review', cwd: f.cwd };
  const first = bridge.start(input); bridge.close();
  const db = new DatabaseSync(join(f.settings.stateDir, 'bridge.sqlite'));
  db.exec('ALTER TABLE conversations DROP COLUMN additional_folders_json; PRAGMA user_version=8'); db.close();
  const upgraded = new Bridge(f.settings, () => { throw new Error('must not dispatch'); });
  try { assert.equal(upgraded.start(input).run.id, first.run.id); assert.deepEqual(upgraded.store.getConversation(first.conversation.id).additionalFolders, []); }
  finally { upgraded.close(); f.clean(); }
});
