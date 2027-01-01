// Explicit opt-in: performs two real inference turns with the signed-in native CLIs.
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Bridge } from '../dist/service.js';
import { config } from '../dist/config.js';
import { discoverModels } from '../dist/models.js';
import { discoverCodexModels } from '../dist/codex-models.js';
if (process.env.AGENT_BRIDGE_LIVE !== '1') throw new Error('Set AGENT_BRIDGE_LIVE=1 to authorize the two real-model test turns.');
const here = dirname(fileURLToPath(import.meta.url)), require = createRequire(import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'agent-bridge-viewer-live-'));
const stateDir = join(root, 'state'), workspace = join(root, 'workspace');
mkdirSync(workspace);
const output = resolve(process.env.AGENT_BRIDGE_SCREENSHOT_DIR ?? join(here, '../output/playwright', process.platform));
mkdirSync(output, { recursive: true });
const settings = { ...config(false), stateDir, maxActive: 'unlimited' };
const bridge = new Bridge(settings);
let app; const runs = [];
const launch = async () => {
  const env = { ...process.env, AGENT_BRIDGE_HOME: stateDir, AGENT_BRIDGE_NODE_PATH: process.execPath,
    AGENT_BRIDGE_VIEWER_PROFILE: join(root, 'profile') };
  delete env.ELECTRON_RUN_AS_NODE;
  return electron.launch({ executablePath: process.env.AGENT_BRIDGE_TEST_ELECTRON ?? require('electron'), args: [here, '--window'], env });
};
try {
  const claude = (await discoverModels(settings)).models;
  const codex = (await discoverCodexModels(settings)).models;
  const c = claude.find(m => m.value === 'claude-opus-5-5' || m.resolvedModel === 'claude-opus-5-5') ?? claude[0];
  const x = codex.find(m => m.value === 'gpt-6.1-sol') ?? codex.find(m => m.isDefault) ?? codex[0];
  assert.ok(c && x, 'Both native model catalogues must be available');
  const choices = [
    { runtime: 'claude', model: c.value, effort: c.supportedEffortLevels?.includes('high') ? 'high' : c.supportedEffortLevels?.[0] ?? 'high' },
    { runtime: 'codex', model: x.value, effort: x.supportedEffortLevels.includes('high') ? 'high' : x.defaultEffort },
  ];
  for (const choice of choices) {
    const marker = `VIEWER_LIVE_${choice.runtime.toUpperCase()}_OK`;
    const started = bridge.start({ ...choice, requestKey: randomUUID(), cwd: workspace, mode: 'review', timeoutSeconds: 180,
      prompt: `This is a short UI integration check. Do not use any tools. Reply with exactly: ${marker}` });
    runs.push({ id: started.run.id, marker, ...choice });
  }
  app = await launch();
  const initial = await app.firstWindow();
  await initial.locator('.task').first().waitFor();
  const activeAtQuit = runs.filter(r => ['queued','running','needs_input'].includes(bridge.store.getRun(r.id).status)).map(r => r.runtime);
  await app.close(); app = undefined;
  const deadline = Date.now() + 200000;
  while (Date.now() < deadline && runs.some(r => ['queued','running','needs_input'].includes(bridge.store.getRun(r.id).status))) {
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const results = runs.map(r => {
    const saved = bridge.store.getRun(r.id);
    return { runtime: r.runtime, model: r.model, effort: r.effort, status: saved.status, result: saved.result, usageReported: saved.usage !== null, errorCode: saved.errorCode };
  });
  writeFileSync(join(output, 'live-progress.json'), JSON.stringify({ root, results, activeAtQuit }, null, 2));
  for (const [i, r] of results.entries()) { assert.equal(r.status, 'succeeded', `${r.runtime}: ${r.errorCode} ${r.result}`); assert.equal(r.result.trim(), runs[i].marker); }
  app = await launch(); const page = await app.firstWindow();
  for (const run of runs) {
    await page.locator(`[data-run-id="${run.id}"]`).click();
    await page.locator('.message.result .message-text').filter({ hasText: run.marker }).waitFor();
    await page.screenshot({ path: join(output, `live-${run.runtime}.png`) });
  }
  const evidence = { platform: process.platform, results, activeAtQuit, displayedRealResults: true, viewerQuitDidNotStopJobs: activeAtQuit.length > 0 };
  writeFileSync(join(output, 'live-smoke.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await app?.close();
  for (const r of runs) if (['queued','running','needs_input'].includes(bridge.store.getRun(r.id).status)) bridge.store.requestCancel(r.id);
  bridge.close();
}
