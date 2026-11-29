// Opt-in: two real native model turns, using only an isolated local MCP fixture.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../../dist/config.js';
import { Bridge } from '../../dist/service.js';
import { CodexClient, CODEX_CONFIG } from '../../dist/codex-client.js';
import { runClaude } from '../../dist/runtime.js';
import { runCodex } from '../../dist/codex-runtime.js';
import { discoverModels } from '../../dist/models.js';
import { discoverCodexModels } from '../../dist/codex-models.js';
import { MCP_FORM_QUESTION } from '../../dist/elicitation.js';
if (process.env.AGENT_BRIDGE_LIVE !== '1') throw new Error('Set AGENT_BRIDGE_LIVE=1 to authorize native test turns.');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-native-capabilities-live-')));
const settings = { ...config(false), stateDir: join(root, 'state') };
const bridge = new Bridge(settings, () => {});
const evidence = { root, results: [] };
const serverFile = fileURLToPath(new URL('../fixtures/native-capabilities-mcp.mjs', import.meta.url));
try {
  for (const runtime of ['claude', 'codex'].filter(r => !process.env.AGENT_BRIDGE_TEST_RUNTIME || r === process.env.AGENT_BRIDGE_TEST_RUNTIME)) {
    const cwd = join(root, runtime); mkdirSync(cwd);
    const marker = `NATIVE_MCP_${randomUUID()}`, markerFile = join(root, `${runtime}-marker.txt`), record = join(root, `${runtime}-mcp.log`);
    writeFileSync(markerFile, marker);
    const mcp = { command: process.execPath, args: [serverFile, markerFile, record] };
    if (runtime === 'claude') {
      writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { bridge_native_fixture: mcp } }));
      mkdirSync(join(cwd, '.claude')); writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ enableAllProjectMcpServers: true }));
    }
    const models = runtime === 'claude' ? await discoverModels(settings) : await discoverCodexModels(settings);
    const model = runtime === 'claude' ? models.models.find(m => /sonnet/i.test(m.value)) : models.models.find(m => m.isDefault) ?? models.models[0];
    assert.ok(model, 'Native model catalogue');
    const start = bridge.start({ runtime, requestKey: runtime, cwd, model: model.value,
      effort: runtime === 'claude' ? 'high' : model.defaultEffort,
      prompt: 'Call the bridge_native_fixture MCP read_marker tool exactly once. Complete its requested test form through the host. Reply with only the marker returned by that tool. Do not read files, run shell commands, use other tools or delegate.' });
    const token = randomUUID(); bridge.store.attachWorker(start.run.id, token, process.pid); bridge.store.claimRun(start.run.id, token);
    const run = bridge.store.getRun(start.run.id), abort = new AbortController();
    const decisions = []; let hostError;
    const timer = setInterval(() => {
      try {
        for (const pending of bridge.store.pendingPermissions(run.id)) {
          const elicitation = pending.tool === `${runtime}.mcpElicitation`;
          const allowed = elicitation || (runtime === 'claude' && (pending.tool.startsWith('mcp__bridge_native_fixture__') || pending.tool === 'ToolSearch'));
          bridge.store.answerPermission(pending.id, allowed ? 'allow' : 'deny', elicitation ? { [MCP_FORM_QUESTION]: '{"count":2,"enabled":false}' } : undefined);
          decisions.push({ tool: pending.tool, allowed });
        }
      } catch (error) { hostError = error; abort.abort(); }
    }, 100);
    const deadline = setTimeout(() => abort.abort(), 150_000);
    const openCodex = (executable, path) => {
      const client = new CodexClient(executable, path, { args: ['app-server', '--stdio', ...Object.entries(CODEX_CONFIG).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]), '-c', `mcp_servers.bridge_native_fixture={command=${JSON.stringify(mcp.command)},args=${JSON.stringify(mcp.args)},default_tools_approval_mode="approve"}`] });
      let handle = client.onRequest;
      Object.defineProperty(client, 'onRequest', { set: value => { handle = value; }, get: () => async (method, params, id) => {
        if (params?.serverName === 'bridge_native_fixture') writeFileSync(join(root, 'fixture-request.json'), JSON.stringify({ method, params }, null, 2));
        return handle(method, params, id);
      } });
      return client;
    };
    try {
      const result = runtime === 'claude' ? await runClaude(settings, bridge.store, run, start.conversation, token, abort) : await runCodex(settings, bridge.store, run, start.conversation, token, abort,
        openCodex);
      if (hostError) throw hostError;
      const text = runtime === 'claude' ? result.result : result.text;
      assert.ok(runtime === 'claude' ? !result.is_error : result.success);
      assert.ok(text.includes(marker), 'Actual fixture marker returned');
      const log = readFileSync(record, 'utf8'); assert.equal(log.split('\n').filter(l => l === 'called').length, 1);
      assert.ok(decisions.some(d => d.tool === `${runtime}.mcpElicitation` && d.allowed), 'Real native MCP form was forwarded');
      bridge.store.finishRun(run.id, token, 'succeeded', text);
      evidence.results.push({ runtime, model: run.model, passed: true, decisions, tools: log.trim().split('\n') });
      console.log(`${runtime}: configured MCP discovery, actual tool call and typed form forwarding passed`);
    } finally { clearInterval(timer); clearTimeout(deadline); abort.abort(); }
    await delay(100);
  }
} finally {
  bridge.close(); mkdirSync(resolve('.local'), { recursive: true });
  writeFileSync(resolve('.local/native-capabilities-acceptance.json'), JSON.stringify(evidence, null, 2));
  console.log(`Evidence: ${root}`);
}
