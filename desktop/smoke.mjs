// Exercises actual Electron windows with an isolated synthetic ledger, not native model inference.
import { _electron as electron } from 'playwright-core';
import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createFixture } from './fixtures.mjs';
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const output = resolve(process.env.AGENT_BRIDGE_SCREENSHOT_DIR ?? join(here, '../output/playwright', process.platform));
mkdirSync(output, { recursive: true });
const fixtureRoot = mkdtempSync(join(tmpdir(), 'agent-bridge-viewer-'));
const stateDir = join(fixtureRoot, 'state'), fixture = createFixture(stateDir);
let baseline = fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]);
let app;
const errors = [], requests = [];
try {
  const launchEnv = { ...process.env, AGENT_BRIDGE_HOME: stateDir, AGENT_BRIDGE_NODE_PATH: process.execPath,
    AGENT_BRIDGE_VIEWER_PROFILE: join(fixtureRoot, 'profile') };
  delete launchEnv.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({
    executablePath: process.env.AGENT_BRIDGE_TEST_ELECTRON ?? require('electron'),
    args: process.env.AGENT_BRIDGE_TEST_ELECTRON ? [] : [here], timeout: 30000,
    env: launchEnv,
  });
  const popup = await app.firstWindow();
  popup.on('pageerror', e => errors.push(e.message));
  popup.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await popup.locator('.task').first().waitFor();
  assert.equal(await popup.locator('.task').count(), 4);
  assert.equal(await popup.locator('.conversation-group').count(), 3);
  await popup.screenshot({ path: join(output, 'tray.png') });
  let nativeDialogProtected;
  {
    await popup.locator(`[data-run-id="${fixture.first.id}"]`).click();
    await popup.getByRole('button', { name: 'Stop', exact: true }).waitFor();
    await app.evaluate(({ dialog }) => {
      globalThis.originalDialog = dialog.showMessageBox;
      dialog.showMessageBox = (parent, options) => {
        globalThis.testDialogController = new AbortController();
        globalThis.releaseTestDialog = () => globalThis.testDialogController.abort();
        return globalThis.originalDialog(parent, { ...options, signal: globalThis.testDialogController.signal });
      };
    });
    await popup.getByRole('button', { name: 'Stop', exact: true }).click();
    const kept = await app.evaluate(async ({ BrowserWindow, app }) => {
      const deadline = Date.now() + 5000;
      while (!globalThis.releaseTestDialog && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      if (!globalThis.releaseTestDialog) throw new Error('Confirmation was not opened');
      const window = BrowserWindow.getAllWindows()[0];
      window.emit('blur');
      app.emit('activate'); // Alternate open paths must keep the dialog's parent visible.
      await new Promise(r => setTimeout(r, 3500));
      return !window.isDestroyed() && window.isVisible();
    });
    assert.equal(kept, true);
    await app.evaluate(({ dialog }) => { globalThis.releaseTestDialog({ response: 0 }); dialog.showMessageBox = globalThis.originalDialog; });
    assert.equal(fixture.store.getRun(fixture.first.id).cancelRequested, false);
    nativeDialogProtected = 'passed';
  }
  let page = popup;
  if (process.platform !== 'linux') {
    const windowPromise = app.waitForEvent('window');
    await popup.getByRole('button', { name: 'Pop out into a window', exact: true }).click();
    page = await windowPromise;
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
    await page.locator('.task').first().waitFor();
  }
  // Linked origins, multiple turns in one row, copy, privacy-safe search and compact filtering.
  await page.locator(`[data-run-id="${fixture.followup.id}"]`).click();
  await page.locator('#detail-label').filter({ hasText: 'Explore a simpler sidebar layout' }).waitFor();
  assert.equal(await page.locator('#turns option').count(), 2);
  const reply = 'Keep the project list first, use one device selector, and move less-used actions into the overflow menu.';
  await page.getByText(reply, { exact: true }).waitFor();
  assert.equal(await page.getByText(reply, { exact: true }).count(), 1);
  assert.match(await page.locator('#detail-route').innerText(), /From Codex chat “Navigation refresh”/);
  await page.getByText('Reading 3 files',{exact:true}).first().waitFor();
  await page.locator('.outcome summary').filter({hasText:'2 files changed · 1 test command passed · 1 open'}).click();
  await page.getByText('Check keyboard navigation in the compact view.',{exact:true}).waitFor();
  await page.locator('.outcome summary').click();
  await app.evaluate(({shell})=>{ shell.openExternal = async url=>{ globalThis.hostUrl=url; }; });
  await page.getByText('Open in Codex',{exact:true}).click();
  assert.equal(await app.evaluate(()=>globalThis.hostUrl),'codex://threads/c6bffd49-ed29-4aa7-9377-fc0cd143a540');
  assert.equal(await app.evaluate(({globalShortcut})=>globalShortcut.isRegistered('Control+Alt+B')),await page.locator('#shortcut').isChecked());
  // Never replace the machine's clipboard (it may contain non-text formats).
  await app.evaluate(({ clipboard }) => {
    let text = '';
    clipboard.readText = () => text;
    clipboard.writeText = value => { text = value; };
  });
  const previousClipboard = await app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await page.getByRole('button', { name: 'Copy reply', exact: true }).click();
    assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), reply);
  } finally { await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), previousClipboard); }
  await page.locator('#turns').selectOption(fixture.completed.id);
  await page.getByText('The simpler layout keeps navigation predictable. All six focused checks passed.', { exact: true }).waitFor();
  assert.equal(await page.locator('.task.selected').getAttribute('data-conversation-id'), fixture.completed.conversation.id);
  await page.locator('#turns').selectOption(fixture.followup.id);
  await page.getByText(reply, { exact: true }).waitFor();
  assert.equal(await page.locator('.prompt .message-text').evaluate(el => el.classList.contains('clamped')), true);
  await page.getByRole('button', { name: 'Show all', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Show less', exact: true }).getAttribute('aria-expanded'), 'true');
  await page.getByRole('button', { name: 'Show less', exact: true }).click();
  assert.equal(await page.locator('.task.selected').getAttribute('aria-current'), 'true');
  await page.screenshot({ animations: 'disabled', path: join(output, 'conversation-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ animations: 'disabled', path: join(output, 'conversation-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.locator('[data-scope="active"]').click();
  assert.equal(await page.locator('.task').count(), 2);
  await page.locator('[data-scope="attention"]').click();
  assert.equal(await page.locator('.task').count(), 1);
  assert.equal(await page.locator('.task').first().isVisible(), true);
  await page.locator('[data-scope="all"]').click();
  await page.locator('#search').fill('Navigation refresh');
  assert.equal(await page.locator('.task').count(), 2);
  await page.locator('#search').fill('');
  await page.getByRole('button', { name: 'Viewer preferences', exact: true }).click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#preferences').isVisible(), false);
  assert.equal(await page.locator('#detail').isVisible(), true);
  await page.locator(`[data-run-id="${fixture.first.id}"]`).click();
  await page.locator('#detail-label').filter({ hasText: 'Review the navigation changes' }).waitFor();
  fixture.store.appendEvent(fixture.first.id, 'text', { text: 'The navigation changes are in place. I’m checking the edge cases next.' });
  await page.getByText('The navigation changes are in place. I’m checking the edge cases next.', { exact: true }).waitFor({ timeout: 15000 });
  // Start with the latest events, even when a run has a long history.
  for (let i = 0; i < 150; i++) fixture.store.appendEvent(fixture.first.id, 'text', { text: `History event ${i}` });
  await page.getByText('History event 149', { exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await page.getByText('History event 0', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Show earlier activity', exact: true }).click();
  await page.getByText('History event 0', { exact: true }).waitFor();
  if (!(await page.locator(`[data-run-id="${fixture.hostile.id}"]`).isVisible())) await page.locator('.conversation-group').filter({ has: page.locator(`[data-run-id="${fixture.hostile.id}"]`) }).locator('summary').first().click();
  await page.locator(`[data-run-id="${fixture.hostile.id}"]`).click();
  await page.locator(`[data-run-id="${fixture.first.id}"]`).click();
  await page.locator('#detail-label').filter({ hasText: 'Review the navigation changes' }).waitFor();
  // Heartbeats must not rebuild the transcript or steal keyboard focus.
  await page.locator('#timeline .message').first().evaluate(el => el.dataset.testIdentity = 'retained');
  await page.locator(`[data-run-id="${fixture.first.id}"]`).focus();
  const beforeHeartbeat = fixture.store.getRun(fixture.first.id).heartbeatAt;
  fixture.store.heartbeat(fixture.first.id, fixture.first.token);
  await page.waitForFunction(async ({ id, before }) => (await window.bridgeViewer.overview()).runs.find(r => r.id === id).heartbeatAt > before, { id: fixture.first.id, before: beforeHeartbeat });
  assert.equal(await page.locator('#timeline .message').first().getAttribute('data-test-identity'), 'retained');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.runId), fixture.first.id);
  // Reading older activity must not jump when a new event arrives.
  await page.locator('#timeline').evaluate(el => { el.scrollTop = 0; });
  fixture.store.appendEvent(fixture.first.id, 'text', { text: 'HISTORY_FROZEN_MARKER' });
  await page.getByRole('button', { name: 'New activity ↓', exact: true }).waitFor({ timeout: 15000 });
  assert.equal(await page.getByText('HISTORY_FROZEN_MARKER', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'New activity ↓', exact: true }).click();
  await page.getByText('HISTORY_FROZEN_MARKER', { exact: true }).waitFor();
  fixture.store.db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(Date.now() - 130000, fixture.first.id);
  await page.locator('#detail-status').filter({ hasText: 'No recent heartbeat' }).waitFor({ timeout: 15000 });
  fixture.store.heartbeat(fixture.first.id, fixture.first.token);
  await page.locator('#detail-status').filter({ hasText: /^Working$/ }).waitFor({ timeout: 15000 });
  const pin = page.getByRole('button', { name: 'Keep window on top', exact: true });
  let pinTest = 'unsupported';
  if (await pin.isEnabled()) {
    await pin.click();
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.isVisible()).some(w => w.isAlwaysOnTop())), true);
    await pin.click();
    pinTest = 'passed';
    await page.waitForFunction(() => document.querySelector('#pin').getAttribute('aria-pressed') === 'false');
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isVisible() && w.isAlwaysOnTop())), false);
    // The development shell hides its generic Electron dock icon. The packaged app keeps its own.
    if (process.platform === 'darwin') assert.equal(await app.evaluate(({ app }) => app.dock.isVisible() === app.isPackaged), true);
  }
  fixture.store.db.prepare("DELETE FROM events WHERE run_id = ? AND (data LIKE '%History event %' OR data LIKE '%HISTORY_FROZEN_MARKER%')").run(fixture.first.id);
  await page.waitForFunction(() => ![...document.querySelectorAll('.message-text')].some(el => el.textContent.startsWith('History event ')));
  await page.getByText('The navigation changes are in place. I’m checking the edge cases next.', { exact: true }).waitFor({ timeout: 15000 });
  await page.screenshot({ animations: 'disabled', path: join(output, 'window.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ animations: 'disabled', path: join(output, 'window-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => w.webContents.session.isSpellCheckerEnabled() === false)), true);
  if (!(await page.locator(`[data-run-id="${fixture.hostile.id}"]`).isVisible())) await page.locator('.conversation-group').filter({ has: page.locator(`[data-run-id="${fixture.hostile.id}"]`) }).locator('summary').first().click();
  await page.locator(`[data-run-id="${fixture.hostile.id}"]`).click();
  await page.locator('.message.result').waitFor();
  assert.equal(await page.locator('.message.result h3').innerText(), 'Renderer review');
  assert.equal(await page.locator('.message.result strong').innerText(), 'Isolation checks passed.');
  assert.equal(await page.locator('.message.result li').count(), 2);
  assert.equal(await page.locator('.message.result pre code').innerText(), 'const sandbox = true;');
  const reading = await page.locator('#timeline').evaluate(el => ({
    offset: el.querySelector('.result').getBoundingClientRect().top - el.getBoundingClientRect().top,
    bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
  }));
  assert.ok(reading.offset >= 0 && reading.offset < 40, `Finished reply should open at its start: ${JSON.stringify(reading)}`);
  assert.ok(reading.bottom > 500, 'Long finished replies should not open at the bottom');
  assert.equal(await page.locator('.turn-picker').isVisible(), false);
  await page.screenshot({ animations: 'disabled', path: join(output, 'reading-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ animations: 'disabled', path: join(output, 'reading-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  fixture.store.appendEvent(fixture.hostile.id, 'text', { text: 'LATE_SAVED_ACTIVITY' });
  await page.getByRole('button', { name: 'New activity ↓', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New activity ↓', exact: true }).click();
  await page.getByText('LATE_SAVED_ACTIVITY', { exact: true }).waitFor();
  assert.ok(await page.locator('#timeline').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 50), 'Explicit New activity follows the end even after a turn finishes');
  assert.equal(await page.locator('#timeline img, #timeline script, #timeline a').count(), 0);
  assert.equal(await page.evaluate(() => window.hacked), undefined);
  await page.getByRole('button', { name: 'Viewer preferences', exact: true }).click();
  // Privacy still applies if the next detail refresh cannot complete.
  await page.getByLabel('Hide conversation content for screen sharing').check();
  await page.getByText('Content hidden for screen sharing.', { exact: true }).first().waitFor();
  assert.equal((await page.locator('#timeline').innerText()).includes('example.invalid'), false);
  assert.equal((await page.locator('#task-list').innerText()).includes('Navigation refresh'), false);
  assert.equal(await page.locator('#copy-reply').isVisible(), false);
  await page.getByLabel('Hide conversation content for screen sharing').uncheck();
  await page.getByRole('button', { name: 'Viewer preferences', exact: true }).click();
  await page.locator('#search').fill('navigation');
  assert.equal(await page.locator('.task').count(), 2);
  await page.locator('#search').fill('');
  // Realistic history: long legacy titles and old failures, not just short demo rows.
  assert.deepEqual(fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]), baseline);
  for (let i = 0; i < 8; i++) {
    const record = fixture.add(i % 2 ? 'codex' : 'claude', `Independently review the ${['authentication migration', 'download handling', 'permission boundaries', 'workspace recovery', 'thread navigation', 'keyboard shortcuts', 'release checklist', 'accessibility fixes'][i]}. Read only. Do not modify files or run builds. Report concrete issues with references.`, i === 7 ? 'failed' : 'succeeded', 'The review is complete.');
    const at = Date.now() - (i + 3) * 86400000;
    fixture.store.db.prepare('UPDATE runs SET created_at = ?, started_at = ?, finished_at = ?, updated_at = ? WHERE id = ?').run(at, at, at, at, record.id);
  }
  baseline = fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]);
  await page.waitForFunction(() => document.querySelectorAll('.task').length === 12);
  const legacyGroup = page.locator('.conversation-group').filter({ has: page.locator(`[data-run-id="${fixture.hostile.id}"]`) });
  await legacyGroup.locator('summary').first().click(); // Explicit close survives future snapshots.
  await page.locator('#search').fill('navigation');
  await page.locator('#search').fill('');
  assert.equal(await legacyGroup.getAttribute('open'), null);
  await legacyGroup.locator('summary').first().click();
  await page.locator(`[data-run-id="${fixture.followup.id}"]`).click();
  await page.locator('#detail-label').filter({ hasText: 'Explore a simpler sidebar layout' }).waitFor();
  await page.screenshot({ animations: 'disabled', path: join(output, 'history-light.png') });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ animations: 'disabled', path: join(output, 'history-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  // An old failure in a user-collapsed group remains visible in Attention.
  await legacyGroup.locator('summary').first().click();
  await page.locator('[data-scope="attention"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.task').length === 2);
  for (const row of await page.locator('.task').all()) assert.equal(await row.isVisible(), true);
  await page.locator('[data-scope="all"]').click();
  assert.equal(await legacyGroup.getAttribute('open'), null);
  const transition = fixture.add('claude', 'Review completion navigation', 'running', null, null, { runtime: 'codex', conversationId: 'completion-check', title: 'Completion check' });
  const transitionRow = page.locator(`[data-run-id="${transition.id}"]`);
  await transitionRow.waitFor(); await transitionRow.click();
  await page.locator('#detail-label').filter({ hasText: 'Review completion navigation' }).waitFor();
  const longReply = '# Completed review\n\n' + Array.from({ length: 40 }, (_, i) => `Finding ${i + 1}: checks passed.`).join('\n\n');
  fixture.store.finishRun(transition.id, transition.token, 'succeeded', longReply);
  await page.locator('.result h3').filter({ hasText: 'Completed review' }).waitFor();
  const transitionOffset = await page.locator('#timeline').evaluate(el => el.querySelector('.result').getBoundingClientRect().top - el.getBoundingClientRect().top);
  assert.ok(transitionOffset >= 0 && transitionOffset < 40, 'Watching a turn finish opens the beginning of its reply');
  // Finishing does not fold a previously open group once the selection moves elsewhere.
  await page.locator(`[data-run-id="${fixture.first.id}"]`).click();
  assert.equal(await transitionRow.isVisible(), true);
  const failed = fixture.add('codex', 'Review failure navigation', 'failed', null, null, { runtime: 'claude', conversationId: 'failed-check', title: 'Failure check' });
  for (let i = 0; i < 20; i++) fixture.store.appendEvent(failed.id, 'text', { text: `Earlier progress ${i}.\n\nMore detail about the investigation.` });
  fixture.store.db.prepare('UPDATE runs SET error_code = ? WHERE id = ?').run('worker_failed', failed.id);
  await page.locator(`[data-run-id="${failed.id}"]`).waitFor();
  await page.locator(`[data-run-id="${failed.id}"]`).click();
  await page.locator('.run-error').waitFor();
  assert.ok(await page.locator('#timeline').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 50), 'Failure without a result opens at the recovery note');
  baseline = fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]);
  const wrapping = fixture.add('claude', 'Review the sidebar layout and report any navigation issues. '.repeat(6), 'succeeded', 'Reviewed.');
  await page.locator('#search').fill('sidebar layout and report');
  await page.locator(`[data-run-id="${wrapping.id}"]`).click();
  await page.locator('#detail-label').filter({ hasText: 'Review the sidebar layout and report any navigation issues' }).waitFor();
  const savedBounds = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find(w => w.isVisible());
    const bounds = window.getBounds(); window.setSize(1100, 660); return bounds;
  });
  await page.waitForFunction(() => document.querySelector('.show-prompt')?.hidden === true);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(520, 660));
  await page.getByRole('button', { name: 'Show all', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Show all', exact: true }).click();
  fixture.store.appendEvent(wrapping.id, 'text', { text: 'PROMPT_EXPANSION_MARKER' });
  // On a short screen an expanded prompt can move the reader away from the bottom.
  await page.waitForFunction(() => !document.querySelector('#jump-latest').hidden || document.querySelector('#timeline').textContent.includes('PROMPT_EXPANSION_MARKER'));
  if (await page.locator('#jump-latest').isVisible()) await page.locator('#jump-latest').click();
  await page.getByText('PROMPT_EXPANSION_MARKER', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Show less', exact: true }).isVisible(), true);
  await page.getByRole('button', { name: 'Show less', exact: true }).click();
  await page.getByRole('button', { name: 'Back to conversations', exact: true }).click();
  fixture.store.appendEvent(wrapping.id, 'text', { text: 'HIDDEN_TRANSCRIPT_UPDATE' });
  await page.waitForFunction(() => document.querySelector('#timeline').textContent.includes('HIDDEN_TRANSCRIPT_UPDATE'));
  await page.locator(`[data-run-id="${wrapping.id}"]`).click();
  await page.getByRole('button', { name: 'Show all', exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setBounds(bounds), savedBounds);
  await page.locator('#search').fill('');
  baseline = fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]);
  // Exercise the actual Stop IPC and CLI; only the confirmation choice is stubbed.
  await page.locator(`[data-run-id="${fixture.second.id}"]`).click();
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  assert.equal(fixture.store.getRun(fixture.second.id).cancelRequested, false);
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByRole('button', { name: 'Stopping…', exact: true }).waitFor();
  assert.equal(fixture.store.getRun(fixture.second.id).cancelRequested, true);
  assert.equal(fixture.store.getRun(fixture.first.id).cancelRequested, false);
  baseline.find(row => row[0] === fixture.second.id)[3] = true;
  if (await page.getByRole('button', { name: 'Hide viewer', exact: true }).isVisible()) await page.getByRole('button', { name: 'Hide viewer', exact: true }).click();
  else await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.isVisible()).forEach(w => w.close()));
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(w => w.isVisible())), false);
  const visibleMetrics = await app.evaluate(({ app }) => app.getAppMetrics().map(p => ({ type: p.type, memory: p.memory, cpu: p.cpu.percentCPUUsage })));
  await new Promise(resolve => setTimeout(resolve, 4500));
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
  const metrics = await app.evaluate(({ app }) => app.getAppMetrics().map(p => ({ type: p.type, memory: p.memory, cpu: p.cpu.percentCPUUsage })));
  const reopened = app.waitForEvent('window');
  await app.evaluate(({ app }) => app.emit('activate'));
  const restored = await reopened;
  await restored.locator('#detail-label').filter({ hasText: 'Check the accessibility fixes' }).waitFor();
  // A failed detail refresh must not leave old content exposed after enabling privacy.
  await app.evaluate(({ ipcMain }) => { ipcMain.removeHandler('viewer:detail'); ipcMain.handle('viewer:detail', () => { throw new Error('Test ledger unavailable'); }); });
  await restored.getByRole('button', { name: 'Viewer preferences', exact: true }).click();
  await restored.getByLabel('Hide conversation content for screen sharing').check();
  await restored.getByText('Content hidden for screen sharing.', { exact: true }).first().waitFor();
  assert.equal((await restored.locator('#timeline').innerText()).includes('Read · src/'), false);
  await app.close(); app = undefined;
  assert.deepEqual(fixture.store.listRuns().map(r => [r.id, r.status, r.prompt, r.cancelRequested]), baseline);
  assert.equal(fixture.store.heartbeat(fixture.first.id, fixture.first.token), true);
  fixture.store.finishRun(fixture.first.id, fixture.first.token, 'succeeded', 'Finished after the viewer closed.');
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
  const evidence = { platform: process.platform, nativeWindows: true, linkedOriginsAndTurns: true, copyReply: true, filters: true, nativeDialogProtected, pin: pinTest, liveLedgerUpdate: true, hostileContentInert: true,
    presentationMode: true, hideAndQuitPreserveRuns: true, noNetworkRequests: true, stopConfirmationAndIsolation: true, selectionRestored: true, privacySurvivesReadFailure: true, heartbeatPreservesContentAndFocus: true, historyReadingPreserved: true, staleStatusHint: true, hiddenRenderersReleased: true, latestActivityDefault: true, finishedReplyOpensAtStart: true, inertMarkdown: true, promptExpansion: true, groupCollapsePreserved: true, realisticLegacyHistory: true, attentionResultsVisible: true, completionGroupStaysOpen: true, liveCompletionOpensAtStart: true, failureRecoveryVisible: true, promptResizeAndExpansionPreserved: true, visibleMetrics, metrics, screenshots: output };
  writeFileSync(join(output, 'smoke.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} finally { await app?.close(); fixture.store.close(); }
