import test from 'node:test';
import { execFile, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { CodexClient } from '../src/codex-client.js';
import { codexModels, discoverCodexModels } from '../src/codex-models.js';
const fixture = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
test('Codex RPC errors retain the native code independently of message wording', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-rpc-'));
  const client = new CodexClient(process.execPath, root, { args: [fixture, 'discovery', join(root, 'rpc.jsonl')] });
  try { await client.initialize(); await assert.rejects(client.request('configRequirements/read', undefined), { code: 'codex_rpc', rpcCode: -32601 }); }
  finally { await client.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
test('real stdio model probe uses initialize then paginated model/list, no turns or account data', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-rpc-')); const record = join(root, 'rpc.jsonl');
  const client = new CodexClient(process.execPath, root, { args: [fixture, 'discovery', record], requestTimeoutMs: 1000 });
  try {
    await client.initialize(); const models = await codexModels(client); assert.equal(models[0]?.defaultReasoningEffort, 'high');
    const messages = readFileSync(record, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    assert.deepEqual(messages.map(m => m.method), ['initialize', 'initialized', 'model/list', 'model/list']);
    assert.equal(messages[3].params.cursor, 'page2');
  } finally { await client.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
test('a protocol timeout does not leave a native child alive', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-rpc-'));
  const client = new CodexClient(process.execPath, root, { args: ['-e', 'setInterval(()=>{},1000)'], requestTimeoutMs: 50 });
  const pid = client.child.pid!;
  try { await assert.rejects(client.initialize(), { code: 'codex_timeout' }); }
  finally { await client.close(); rmSync(root, { recursive: true, force: true }); }
  assert.throws(() => process.kill(pid, 0));
});

test('Codex model discovery has an overall deadline and stops its child', async () => {
  const { discoverCodexModels } = await import('../src/codex-models.js');
  let client: CodexClient | undefined;
  await assert.rejects(discoverCodexModels({ stateDir: 'unused', executable: '', codexExecutable: process.execPath, maxActive: 1, staleMs: 120_000 }, {
    timeoutMs: 80,
    open: (exe, cwd) => client = new CodexClient(exe, cwd, { args: ['-e', 'setInterval(()=>{},1000)'], requestTimeoutMs: 10_000 }),
  }), { code: 'model_discovery_timeout' });
  assert.ok(client?.child.pid); assert.throws(() => process.kill(client!.child.pid!, 0));
});

test('a hard owner exit kills its detached Codex process tree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-exit-')); const record = join(root, 'rpc.jsonl');
  const owner = fileURLToPath(new URL('./fixtures/codex-owner-exit.ts', import.meta.url));
  try {
    const code = await new Promise<number | null>(resolve => {
      const child = execFile(process.execPath, ['--import', 'tsx', owner, fixture, record], { timeout: 15_000 });
      child.on('exit', resolve);
    });
    assert.equal(code, 17);
    const pid = readFileSync(record, 'utf8').trim().split('\n').map(s => JSON.parse(s)).find(e => e.grandchild)?.grandchild;
    assert.ok(pid);
    const executing = () => {
      try { process.kill(pid, 0); } catch { return false; }
      if (process.platform !== 'win32') {
        try { return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().startsWith('Z'); } catch { return false; }
      }
      return true;
    };
    for (let n = 0; n < 100 && executing(); n++) await delay(20);
    assert.equal(executing(), false);
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});


test('Codex discovery refreshes all pages and automatically exposes new model IDs, efforts and speed tiers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-catalogue-refresh-'));
  const record = join(root, 'rpc.jsonl'), catalogFile = record + '.models.json';
  const settings = { stateDir: 'unused', executable: '', codexExecutable: process.execPath, maxActive: 1, staleMs: 120_000 };
  const clients: CodexClient[] = [], directories: string[] = [];
  const model = (id: string, efforts: string[], tiers: string[] = []) => ({ id, model: id, displayName: id, description: 'Runtime metadata', isDefault: false,
    defaultReasoningEffort: efforts[0], supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
    serviceTiers: tiers.map(tier => ({ id: tier, name: tier, description: 'Native speed' })) });
  let supportsServiceTier = true;
  const probe = () => discoverCodexModels(settings, { open: (exe, cwd) => {
    directories.push(cwd);
    const client = new CodexClient(exe, cwd, { args: [fixture, 'catalogue-refresh', record] });
    client.supportsServiceTierForTurn = async () => supportsServiceTier;
    clients.push(client);
    return client;
  } });
  try {
    writeFileSync(catalogFile, JSON.stringify([model('gpt-6.1-sol', ['low', 'high'])]));
    assert.deepEqual((await probe()).models.map(m => m.value), ['gpt-6.1-sol']);
    writeFileSync(catalogFile, JSON.stringify([model('gpt-6.2-sol', ['low', 'high', 'ultra'], ['priority', 'ultrafast']), model('gpt-6.2-astra', ['medium', 'max'], ['priority'])]));
    const updated = await probe();
    assert.deepEqual(updated.models.map(m => m.value), ['gpt-6.2-sol', 'gpt-6.2-astra']);
    assert.deepEqual(updated.models.map(m => m.supportedEffortLevels), [['low', 'high', 'ultra'], ['medium', 'max']]);
    assert.deepEqual(updated.models.map(m => m.serviceTiers.map(tier => tier.id)), [['default', 'priority', 'ultrafast'], ['default', 'priority']]);
    // No release-specific model or effort allowlist: future runtime metadata also passes through.
    writeFileSync(catalogFile, JSON.stringify([model('future-runtime-model', ['new-runtime-effort'], ['native-new-tier'])]));
    const future = await probe();
    assert.equal(future.models[0]!.value, 'future-runtime-model');
    assert.equal(future.models[0]!.defaultEffort, 'new-runtime-effort');
    assert.deepEqual(future.models[0]!.serviceTiers.map(tier => tier.id), ['default', 'native-new-tier']);
    supportsServiceTier = false;
    const legacy = await probe();
    assert.equal(legacy.supportsServiceTierForTurn, false);
    assert.deepEqual(legacy.models[0]!.serviceTiers, []);
    assert.deepEqual(future.models[0]!.supportedEffortLevels, ['new-runtime-effort']);
    const messages = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(messages.filter(m => m.method === 'initialize').length, 4);
    assert.deepEqual(messages.filter(m => m.method === 'model/list').map(m => m.params.cursor), [null, null, '1', null, null]);
    assert.equal(messages.some(m => /^(turn|thread|account)\//.test(m.method)), false, 'Discovery sends no prompts, creates no history and reads no account details');
    assert.ok(directories.every(dir => !existsSync(dir)), 'Each neutral discovery directory is cleaned up');
  } finally { await Promise.all(clients.map(client => client.close())); rmSync(root, { recursive: true, force: true }); }
});
