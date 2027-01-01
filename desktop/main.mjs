import { app, BrowserWindow, Menu, Tray, globalShortcut, shell, nativeImage, ipcMain, screen, Notification, dialog, nativeTheme, clipboard } from 'electron';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve, dirname, delimiter } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { LedgerReader, LedgerReadError, LEDGER_SCHEMA_VERSION } from '../dist/viewer-reader.js';
import { ACTIVE, dashboardItems, hostTarget, pinSupported, popupBounds, pollDelay, restoreBounds, isStale, shouldOpenPopup, TransitionTracker } from './window-policy.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const stateDir = resolve(process.env.AGENT_BRIDGE_HOME ?? join(homedir(), '.agent-bridge'));
if (Number(process.env.AGENT_BRIDGE_DELEGATION_DEPTH || 0) !== 0) throw new Error('Only a host can open AgentBridge.');
const node = process.env.AGENT_BRIDGE_NODE_PATH || process.execPath;
function helperEnv() {
  const extra = process.platform === 'win32' ? [] : [join(homedir(), '.local/bin'), join(homedir(), '.local/node24/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return { ...process.env, AGENT_BRIDGE_HOME: stateDir, ELECTRON_RUN_AS_NODE: node === process.execPath ? '1' : undefined,
    PATH: [process.env.PATH, ...extra].filter(Boolean).join(delimiter) };
}
app.setPath('userData', process.env.AGENT_BRIDGE_VIEWER_PROFILE ? resolve(process.env.AGENT_BRIDGE_VIEWER_PROFILE)
  : join(app.getPath('appData'), 'agent-bridge-viewer', createHash('sha256').update(stateDir).digest('hex').slice(0, 16)));
app.setName('Agent Bridge');
app.disableHardwareAcceleration();
app.setAppUserModelId('com.agentbridge.viewer');
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
let tray, popup, viewer, reader, timer, overview = { runs: [], conversations: [] }, lastVersion, fileIdentity;
let error = null, quitting = false, polling = false, notifications = false, presentation = false, pinned = false;
let savedBounds, saveTimer, selectedRunId, lastPopupBlur = 0, healthKey = '';
const dialogs = new Set(), liveNotices = new Set(), trayImages = new Map();
const readyWindows = new WeakSet(), showRequested = new WeakSet(), pinStates = new WeakMap();
const retirementTimers = new Map();
const alive = window => window && !window.isDestroyed();
const tracker = new TransitionTracker();
const canPin = pinSupported();
const profilesFile = () => join(app.getPath('userData'), 'viewer.json');
const trustedWindows = new Set();
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const canNotify = () => Notification.isSupported() && (process.platform === 'linux' || app.isPackaged);
const accelerator = 'Control+Alt+B';
let shortcut = false, shortcutConflict = false, wantsShortcut = true;
const settings = () => ({ shortcut, shortcutConflict, separate: process.env.AGENT_BRIDGE_DESKTOP_SEPARATE === '1', notifications, presentation, pinned, canPin, canNotify: canNotify(), platform: process.platform });
const state = () => ({ ...overview, staleRunIds: overview.runs.filter(r => isStale(r)).map(r => r.id), error, settings: settings() });

function savePreferences() {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(profilesFile(), JSON.stringify({ notifications, shortcut: wantsShortcut, presentation, pinned, bounds: savedBounds }), { mode: 0o600 });
  } catch { console.warn('Viewer preferences could not be saved.'); }
}
function broadcast() {
  for (const window of trustedWindows) if (!window.isDestroyed()) window.webContents.send('viewer:update', state());
}
function imageForTray(attention = false) {
  // A small vector-style bridge mark, rasterized without external resources.
  const scale = 2, size = (process.platform === 'darwin' ? 22 : 32) * scale;
  const cacheKey = `${attention}:${nativeTheme.shouldUseDarkColors}`;
  if (trayImages.has(cacheKey)) return trayImages.get(cacheKey);
  const pixels = Buffer.alloc(size * size * 4);
  const color = process.platform === 'darwin' ? 0 : nativeTheme.shouldUseDarkColors ? 235 : 65;
  const set = (x, y, rgb = [color, color, color]) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const at = (y * size + x) * 4;
    pixels[at] = rgb[2]; pixels[at + 1] = rgb[1]; pixels[at + 2] = rgb[0]; pixels[at + 3] = 255;
  };
  const a = Math.round(size * .22), b = Math.round(size * .76), mid = Math.round(size * .5);
  for (let y = a; y < b; y++) for (let x = 0; x < 2 * scale; x++) { set(a + x, y); set(b - x, y); }
  for (let x = a; x <= b; x++) { for (let y = 0; y < 2 * scale; y++) set(x, mid + y); }
  if (attention) for (let y = scale; y < 5 * scale; y++) for (let x = size - 6 * scale; x < size - 2 * scale; x++) set(x, y, [218, 139, 41]);
  const icon = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: scale });
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  trayImages.set(cacheKey, icon);
  return icon;
}
function refreshTray() {
  if (!tray) return;
  const items = dashboardItems(overview.runs,overview.debates ?? [],overview.debateRuns);
  const active = new Set(items.filter(r => ACTIVE.has(r.status) || r.active).map(r => r.conversationId ?? r.id)).size;
  const attention = items.some(r => r.status === 'needs_input');
  tray.setImage(imageForTray(attention));
  tray.setToolTip(`Agent Bridge · ${active} active${attention ? ' · needs your attention' : ''}`);
  if (process.platform === 'darwin') tray.setTitle(active ? String(active) : '');
}
function notify(run) {
  if (!notifications || presentation || !canNotify()) return;
  const titles = { needs_input: 'An agent needs your input', failed: 'Agent task failed', unknown: 'Agent task needs checking' };
  const notice = new Notification({ title: 'Agent Bridge', body: run.debateId ? (run.status === 'needs_input' ? 'A debate needs your input' : 'A debate needs checking') : titles[run.status], silent: true });
  liveNotices.add(notice);
  notice.on('click', () => { run.debateId ? openViewer(undefined,run.debateId) : openViewer(run.id); liveNotices.delete(notice); });
  notice.on('close', () => liveNotices.delete(notice));
  notice.on('failed', () => { liveNotices.delete(notice); console.warn('Desktop notification could not be delivered.'); });
  notice.show();
}
function dropReader() { try { reader?.close(); } catch {} reader = undefined; lastVersion = undefined; fileIdentity = undefined; }
async function poll() {
  if (polling || quitting) return;
  polling = true;
  try {
    const file = statSync(join(stateDir, 'bridge.sqlite'));
    const identity = `${file.dev}:${file.ino}:${file.birthtimeMs}`;
    if (fileIdentity && identity !== fileIdentity) dropReader();
    if (!reader) { reader = new LedgerReader(stateDir); fileIdentity = identity; }
    const version = reader.dataVersion();
    if (version !== lastVersion || error) {
      const data = reader.overview(100, false);
      overview = { ...data, legacy:reader.schemaVersion() < LEDGER_SCHEMA_VERSION,
        activity:reader.activity(data.runs.filter(r=>r.status==='running').map(r=>r.id)),
        debates:reader.debateGroups(), debateRuns:reader.debateRuns(data.runs.map(r => r.id)) };
      lastVersion = version;
      error = null;
      tracker.update(dashboardItems(overview.runs,overview.debates,overview.debateRuns)).forEach(notify);
      refreshTray(); broadcast();
    }
    const health = JSON.stringify(overview.runs.filter(r => isStale(r)).map(r => r.id));
    if (health !== healthKey) { healthKey = health; broadcast(); }
  } catch (cause) {
    const message = cause?.code === 'ENOENT'
      ? 'Start a task or open a native chat to begin.'
      : cause instanceof LedgerReadError ? cause.message : 'Saved activity is temporarily unavailable. Check the state directory and try again.';
    if (message !== error) { overview = { runs: [], conversations: [] }; error = message; refreshTray(); broadcast(); }
    dropReader();
  } finally {
    polling = false;
    clearTimeout(timer);
    if (!quitting) timer = setTimeout(poll, pollDelay({
      visible: [...trustedWindows].some(w => !w.isDestroyed() && w.isVisible()),
      active: overview.runs.some(r => ACTIVE.has(r.status)),
    }));
  }
}
function refreshSoon() { clearTimeout(timer); void poll(); }
function makeWindow(kind) {
  const isPopup = kind === 'popup';
  const window = new BrowserWindow({
    width: isPopup ? 380 : 1080, height: isPopup ? 510 : Math.min(820, screen.getPrimaryDisplay().workArea.height),
    ...(!isPopup ? restoreBounds(savedBounds, screen.getAllDisplays().map(d => d.workArea)) : {}),
    minWidth: isPopup ? 320 : 520, minHeight: 360, show: false,
    title: 'Agent Bridge', backgroundColor: nativeTheme.shouldUseDarkColors ? '#202020' : '#ffffff',
    frame: !isPopup, resizable: !isPopup, skipTaskbar: isPopup,
    maximizable: !isPopup, minimizable: !isPopup, fullscreenable: !isPopup, autoHideMenuBar: true,
    ...(process.platform === 'darwin' && !isPopup ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } } : {}),
    webPreferences: { preload: join(root, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
  });
  trustedWindows.add(window);
  if (isPopup) {
    window.setAlwaysOnTop(true, 'pop-up-menu');
    if (process.platform === 'darwin') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.session.setSpellCheckerEnabled(false);
  window.webContents.session.setPermissionCheckHandler(() => false);
  window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  window.on('closed', () => {
    trustedWindows.delete(window); clearTimeout(retirementTimers.get(window)); retirementTimers.delete(window);
  });
  // Release hidden Chromium renderers. The tray and single ledger reader keep monitoring.
  window.on('hide', () => {
    showRequested.delete(window);
    if (dialogs.has(window)) return;
    clearTimeout(retirementTimers.get(window));
    retirementTimers.set(window, setTimeout(() => {
      retirementTimers.delete(window);
      if (alive(window) && !window.isVisible() && !dialogs.has(window)) {
        if (!isPopup) { savedBounds = window.getNormalBounds(); savePreferences(); }
        window.destroy();
      }
    }, 3000));
    refreshSoon();
  });
  if (!isPopup) {
    const savePosition = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => { if (!window.isDestroyed()) { savedBounds = window.getNormalBounds(); savePreferences(); } }, 500);
    };
    window.on('move', savePosition); window.on('resize', savePosition);
  }
  window.on('close', event => { if (!quitting) { event.preventDefault(); if (!dialogs.has(window)) window.hide(); } });
  window.on('show', () => { clearTimeout(retirementTimers.get(window)); retirementTimers.delete(window); refreshSoon(); });
  window.once('ready-to-show', () => { readyWindows.add(window); if (showRequested.has(window)) { window.show(); window.focus(); } });
  window.webContents.on('did-finish-load', broadcast);
  window.loadFile(join(root, 'index.html'), { query: { mode: kind, platform: process.platform } });
  return window;
}
function showReady(window) {
  showRequested.add(window);
  if (readyWindows.has(window)) { window.show(); window.focus(); }
}
// Only the same local profile receives a second launch. Never interpret arbitrary
// launch arguments as URLs, file paths, prompts or commands.
function sendTarget(window, target) {
  const deliver = () => {
    if (alive(window)) window.webContents.send('viewer:update', { ...state(), ...target });
  };
  if (window.webContents.isLoading()) window.webContents.once('did-finish-load', deliver);
  else deliver();
}
function launchDashboard(argv) {
  const target = argv.find(arg => arg.startsWith('--dashboard='))?.slice('--dashboard='.length);
  if (target === 'window' || argv.includes('--window') || (!target && pinned)) return openViewer();
  const [type, id] = (target || 'overview').split(':');
  if (type === 'debate' && uuid.test(id)) return openViewer(undefined, id);
  const request = type === 'run' && uuid.test(id) ? {selectRunId:id} :
    {dashboardScope:['active','attention'].includes(type) ? type : 'all'};
  if (process.platform === 'linux') {
    openViewer(request.selectRunId);
    if (request.dashboardScope) sendTarget(viewer, request);
    return;
  }
  if (dialogs.size) { showReady([...dialogs][0]); return; }
  showPopup();
  sendTarget(popup, request);
}
function toggleDashboard() {
  if (dialogs.size) { showReady([...dialogs][0]); return; }
  const current = process.platform === 'linux' ? viewer : popup;
  if (alive(current) && current.isVisible()) current.hide();
  else showPopup();
}
function setShortcut(enable) {
  wantsShortcut = enable;
  if (shortcut) globalShortcut.unregister(accelerator);
  try { shortcut = enable && globalShortcut.register(accelerator, toggleDashboard); }
  catch { shortcut = false; }
  shortcutConflict = enable && !shortcut;
}
function showPopup() {
  if (!tray || process.platform === 'linux') { openViewer(); return; }
  if (!popup || popup.isDestroyed()) {
    popup = makeWindow('popup');
    const current = popup;
    current.on('blur', () => { if (alive(current) && !dialogs.has(current)) { lastPopupBlur = Date.now(); current.hide(); } });
  }
  const anchor = tray.getBounds();
  popup.setBounds(popupBounds(anchor, screen.getDisplayMatching(anchor).workArea));
  showReady(popup);
}
function applyPin() {
  if (!viewer || viewer.isDestroyed()) return;
  if (pinStates.get(viewer) === pinned) return;
  pinStates.set(viewer, pinned);
  viewer.setAlwaysOnTop(pinned && canPin, 'floating');
  if (process.platform === 'darwin') viewer.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: pinned, skipTransformProcessType: true });
}
function openViewer(runId, debateId) {
  if (alive(popup) && dialogs.has(popup)) { showReady(popup); return; }
  if (!viewer || viewer.isDestroyed()) viewer = makeWindow('viewer');
  if (runId) selectedRunId = runId;
  applyPin(); if (alive(popup)) popup.hide(); showReady(viewer);
  if (debateId) sendTarget(viewer, { selectDebateId: debateId });
  else if (runId || (selectedRunId && viewer.webContents.isLoading())) sendTarget(viewer, { selectRunId: selectedRunId });
}
function ipc(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!trustedWindows.has(window) || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted viewer');
    return handler(window, ...args);
  });
}
function validRun(id) { if (typeof id !== 'string' || !uuid.test(id)) throw new Error('Invalid task'); return id; }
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
if (locked) {
  let pendingLaunch;
  app.on('second-instance', (_event, argv) => {
    if (!tray) pendingLaunch = argv;
    else launchDashboard(argv);
  });
  app.on('window-all-closed', () => {}); // Tray remains available; workers have their own lifecycle.
  app.on('activate', () => openViewer());
  app.on('before-quit', () => { quitting = true; if (shortcut) globalShortcut.unregister(accelerator); clearTimeout(timer); clearTimeout(saveTimer);
    if (viewer && !viewer.isDestroyed()) { savedBounds = viewer.getNormalBounds(); savePreferences(); }
    for (const timeout of retirementTimers.values()) clearTimeout(timeout);
    dropReader(); });
  app.whenReady().then(async () => {
    let prefs = {};
    try { prefs = JSON.parse(readFileSync(profilesFile(), 'utf8')) ?? {}; } catch {}
    notifications = prefs.notifications === true && canNotify();
    presentation = prefs.presentation === true;
    pinned = canPin && prefs.pinned === true;
    savedBounds = prefs.bounds;
    setShortcut(prefs.shortcut !== false);
    if (process.platform === 'darwin' && !app.isPackaged) app.dock?.hide();
    ipc('viewer:overview', () => state());
    ipc('viewer:separate', () => {
      if (!overview.legacy) return;
      const sibling = stateDir + '-desktop';
      const executable = process.execPath;
      const child = spawn(executable, [...(app.isPackaged ? [] : [root]), '--window'], {
        detached:true, stdio:'ignore', env:{...process.env, AGENT_BRIDGE_HOME:sibling, AGENT_BRIDGE_DESKTOP_SEPARATE:'1', AGENT_BRIDGE_VIEWER_PROFILE:undefined}
      });
      child.on('error', () => dialog.showErrorBox('AgentBridge', 'The separate window could not start.'));
      child.unref();
    });
    ipc('viewer:folder', async window => {
      const result = await dialog.showOpenDialog(window, {properties:['openDirectory'], title:'Choose a project folder'});
      return result.filePaths[0] || null;
    });
    ipc('viewer:action', async (window, action, args) => {
      if (presentation) throw new Error('Turn off screen sharing mode to use controls.');
      if (!['models','search','read','native','start','follow','fork','steer','answer','pending','debate','debates','showDebate','stopDebate','upgrade'].includes(action))
        throw new Error('Unknown action');
      if (action === 'upgrade' || action === 'stopDebate') {
        const upgrade = action === 'upgrade';
        if (upgrade && (!overview.legacy || overview.runs.some(r => ACTIVE.has(r.status)))) throw new Error('Finish active runs before upgrading.');
        const choice = await dialog.showMessageBox(window, {type:'warning', defaultId:0, cancelId:0,
          message:upgrade ? 'Upgrade the shared AgentBridge history?' : 'Stop all remaining debate runs?',
          detail:upgrade ? 'Older MCP installations will stop working with this database. Back it up and update all clients before continuing.\n' + stateDir : 'Completed answers will remain available.',
          buttons:['Cancel',upgrade ? 'Upgrade history' : 'Stop debate']});
        if (choice.response !== 1) return null;
      }
      const data = await control(action, args);
      if (action === 'upgrade') dropReader();
      if (!['models','search','read','debates','showDebate','pending'].includes(action)) refreshSoon();
      return data;
    });
    ipc('viewer:detail', (_w, id, count = 80) => {
      validRun(id);
      if (!Number.isSafeInteger(count) || count < 1 || count > 500) throw new Error('Invalid page size');
      if (!reader) throw new Error(error ?? 'Waiting for Agent Bridge');
      selectedRunId = id;
      return { ...reader.detail(id, 0, count, true, false), controls: reader.controls(id), completion: reader.completion(id) };
    });
    ipc('viewer:host', async (_w, id) => {
      if (presentation || !reader) throw new Error('Host link unavailable');
      const target = hostTarget(reader.detail(validRun(id), 0, 1, false, false).conversation.origin);
      if (!target) throw new Error('No supported host link for this task.');
      if (target.url) {
        try { await shell.openExternal(target.url); return 'Opened'; }
        catch { /* Codex CLI users may have no desktop URL handler. */ }
      }
      clipboard.writeText(target.copy);
      return target.url ? 'Resume command copied' : 'Copied';
    });
    ipc('viewer:debate', (_w, id) => {
      if (presentation || !overview.debates?.some(d=>d.id===id)) throw new Error('Debate unavailable');
      openViewer(undefined,validRun(id));
    });
    ipc('viewer:pop-out', (_w, id) => { if (id != null) validRun(id); openViewer(id); return settings(); });
    ipc('viewer:copy', (_w, text) => { if (typeof text !== 'string' || text.length > 100000) throw new Error('Invalid reply'); clipboard.writeText(text); });
    ipc('viewer:pin', () => { if (!canPin) return settings(); pinned = !pinned; applyPin(); savePreferences(); broadcast(); return settings(); });
    ipc('viewer:hide', window => { if (!dialogs.has(window)) window.hide(); });
    ipc('viewer:quit', () => { setImmediate(() => app.quit()); });
    ipc('viewer:preferences', (_w, value) => {
      if (!value || typeof value !== 'object') throw new Error('Invalid preferences');
      if (typeof value.shortcut === 'boolean') setShortcut(value.shortcut);
      if (typeof value.notifications === 'boolean') notifications = value.notifications && canNotify();
      if (typeof value.presentation === 'boolean') presentation = value.presentation;
      savePreferences(); broadcast(); return settings();
    });
    ipc('viewer:cancel', async (window, id) => {
      validRun(id);
      if (presentation || overview.legacy) throw new Error('Controls unavailable in read-only mode.');
      if (!reader) throw new Error('Saved activity is unavailable. Check this task in your host chat.');
      const current = reader.detail(id, 0, 1, false, false).run;
      if (!current || !ACTIVE.has(current.status)) return { alreadyFinished: true };
      if (dialogs.has(window)) return { busy: true };
      dialogs.add(window);
      clearTimeout(retirementTimers.get(window));
      let choice;
      try { choice = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['Keep running', 'Stop task'], defaultId: 0, cancelId: 0,
        message: 'Stop this task?', detail: 'Completed edits and commands will remain. Other tasks will keep running.',
      }); } finally {
        dialogs.delete(window);
        if (alive(window) && !window.isVisible()) window.emit('hide');
        if (window === popup) setTimeout(() => {
          if (alive(window) && !dialogs.has(window) && !window.isFocused()) window.hide();
        }, 250);
      }
      if (choice.response !== 1) return { dismissed: true };
      const result = await cancelViaCli(id); refreshSoon(); return result;
    });
    tray = new Tray(imageForTray());
    const trayMenu = Menu.buildFromTemplate([
      { label: 'Open Agent Bridge', click: () => openViewer() },
      { label: 'Quick view', click: showPopup },
      { type: 'separator' },
      { label: 'Quit viewer', click: () => app.quit() },
    ]);
    if (process.platform === 'linux') tray.setContextMenu(trayMenu);
    else tray.on('right-click', () => tray.popUpContextMenu(trayMenu));
    tray.on('click', () => {
      if (alive(popup) && dialogs.has(popup)) return;
      if (alive(popup) && popup.isVisible()) popup.hide();
      else if (shouldOpenPopup(false, lastPopupBlur)) showPopup();
    });
    nativeTheme.on('updated', refreshTray);
    await poll();
    launchDashboard(pendingLaunch ?? process.argv);
  }).catch(error => { console.error(error); app.exit(1); });
}
