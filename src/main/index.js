'use strict';
// Sindri app bootstrap. Main stays thin (CLAUDE.md §8): process supervision, DB,
// filesystem, and llama.cpp interaction live in the modules; this file wires
// them together. One function per concern since session 8 (2026-09-06): the
// backstops and the single-instance guard here, then the module registration,
// the window (its bounds in window-state.js), the startup housekeeping and
// the quit hooks — in the order they ran as one body before.

const { app, BrowserWindow, dialog, session } = require('electron');
const path = require('node:path');

let mainWindow = null;
const getWindow = () => mainWindow;
// True from the first before-quit on. The window's close handler reads it:
// with close-to-tray on, a close that is not part of a quit hides the window
// instead (tray.js).
let appQuitting = false;

// Two Sindri instances would fight over the runs table and the residency policy.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main() {
  // Backstops first, before anything that can reject: an unhandled rejection
  // or uncaught exception in main is logged (console + logs/main-errors.log)
  // and shown in the renderer — never a silent death that takes every
  // llama-server with it through the Job Object (hard rule 1's spirit).
  // Every other module is required after this point, on purpose.
  const mainErrors = require('./main-errors');
  mainErrors.init(getWindow);
  mainErrors.installProcessHandlers();
  require('./installed-copy').claimAppId(app);

  // Starting Sindri again while it runs brings its window up — including
  // from the tray, where the window is hidden rather than minimized.
  // (Not before ready: a second launch during startup would otherwise try
  // to create the window early; startup is about to create it anyway.)
  app.on('second-instance', () => { if (app.isReady()) showWindow(); });

  app.whenReady().then(async () => {
    // Opening the database and registering the handlers can throw: a database
    // that is damaged, locked, or written by a newer Sindri. Before 3.5.1 that
    // left a process with no window and no tray icon holding the
    // single-instance lock — starting Sindri again opened a window with no
    // handlers behind it. Now it says what happened and exits.
    try {
      registerModules();
    } catch (e) {
      console.error('[startup] failed:', e);
      let logDir = '';
      try { logDir = require('./paths').logsDir(); } catch { /* the message goes without it */ }
      // A database upgrade that stopped part-way says so itself (db.js sets
      // dataChanged when earlier steps had landed); "nothing was changed"
      // would be false under it.
      dialog.showErrorBox('Sindri could not start',
        `${e && e.message ? e.message : String(e)}\n\n`
        + `${e && e.dataChanged ? '' : 'Nothing was changed. '}Sindri keeps its data in:\n${app.getPath('userData')}`
        + (logDir ? `\n\nLogs: ${logDir}` : ''));
      app.exit(1);
      return;
    }
    createWindow();
    // The tray icon comes after the window exists and before housekeeping
    // launches the companions, so their first status reaches it.
    require('./tray').create({
      showWindow, getWindow,
      navigate: (page) => require('./ipc-send').send('app:navigate', { page }),
    });
    require('./installed-copy').repairShortcut();
    await runStartupHousekeeping();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  installQuitHooks();
}

// The DB, then every module's IPC, in dependency order: the proxy before the
// sweep (reconcile may re-enable it), the sweep before the queue (queue
// reconcile follows sweep reconcile).
function registerModules() {
  require('./db').getDb();
  require('./ipc').registerIpc(getWindow);
  require('./supervisor').registerSupervisor(getWindow);
  require('./proxy').registerProxy(getWindow);
  require('./hold').registerHold();
  require('./sweep').registerSweep(getWindow);
  require('./queue').registerQueue(getWindow);
  require('./llama-update').registerUpdater(getWindow);
  require('./gpu-notices').registerGpuNotices();
  require('./model-download').registerModelDownload();
  require('./model-backup').registerModelBackup(getWindow);
  require('./model-list').registerModelList(getWindow);
}

// Bring the window to the front, whatever state it is in: hidden to the tray,
// minimized or behind other windows. A window that no longer exists is made
// again rather than assumed.
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  // No spell checker. For a language Windows has no speller for, Electron fetches
  // a dictionary from Google when the window opens, without a click (hard rule 6).
  // No languages is what stops it: its two "off" switches still fetch.
  session.defaultSession.setSpellCheckerLanguages([]);
  const { loadWindowBounds, trackWindowBounds } = require('./window-state');
  const saved = loadWindowBounds();
  mainWindow = new BrowserWindow({
    width: saved ? saved.width : 1360,
    height: saved ? saved.height : 880,
    ...(saved && saved.x != null ? { x: saved.x, y: saved.y } : {}),
    minWidth: 1000,
    minHeight: 660,
    // Packaged builds get the icon from the exe (electron-builder win.icon);
    // this covers the dev taskbar, where the app path is the repo root.
    ...(!app.isPackaged ? { icon: path.join(app.getAppPath(), 'build', 'icon.ico') } : {}),
    backgroundColor: '#0b0b0e',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (saved && saved.maximized) mainWindow.maximize();
  // Electron gives a window no right-click menu at all; attach per window so a
  // re-created window (macOS 'activate', or a future second window) also has one.
  require('./context-menu').attach(mainWindow.webContents);
  // The window shows Sindri's own page and nothing else: no page it loads may
  // take it somewhere else or open another window with the bridge attached.
  // (A reload of the page it is on is not a navigation away.)
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow.webContents.getURL()) e.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
  trackWindowBounds(mainWindow);
  require('./tray').attachCloseToTray(mainWindow, { isQuitting: () => appQuitting });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// Startup housekeeping — assume the previous session died badly (§4.8):
// close stranded runs rows, re-probe build versions, then report orphans, then
// re-try models whose metadata failed to parse in a previous session (a parser
// fix should heal old scan results without a manual re-scan). Each step is
// its own try: one failing must not skip the rest. The pushes go through
// ipc-send, whose window getter registerModules set.
async function runStartupHousekeeping() {
  const orphans = require('./orphans');
  const builds = require('./builds');
  const { send } = require('./ipc-send');
  try { orphans.reconcileRunsTable(); } catch (e) { console.error('reconcile failed:', e); }
  try {
    const { changed, missing } = await builds.refreshAll();
    if (changed.length || missing.length) send('builds:changed', { changed, missing });
  } catch (e) { console.error('build refresh failed:', e); }
  let orphansFound;
  try {
    const found = await orphans.scanForOrphans();
    orphansFound = found.length;
    if (found.length) send('proc:orphans:found', { orphans: found });
  } catch (e) { console.error('orphan scan failed:', e); orphansFound = -1; }
  // Companions other apps depend on load first, then stay in dedicated
  // VRAM (2026-10-15). An orphan scan that failed counts as "maybe found".
  try {
    const watch = require('./companion-watch');
    await watch.startPinnedCompanions({ orphansFound: orphansFound !== 0 ? Math.max(orphansFound, 1) : 0 });
    watch.startWatch();
  } catch (e) { console.error('companion start / watch failed:', e); }
  try {
    const { checked, healed } = require('./models').healNullMetadata();
    if (checked) console.log(`model metadata heal: ${healed}/${checked} rows recovered`);
    if (healed) send('models:healed', { checked, healed });
  } catch (e) { console.error('metadata heal failed:', e); }
}

// Clean exit path: a queue or sweep in flight restores its settings snapshot
// before the children go (queue first — it owns the snapshot when both are
// live), then the children are stopped gracefully. The unclean path (Task
// Manager kill) needs no code — the Job Object handles it, and that's the M7
// gate.
function installQuitHooks() {
  let quitting = false;
  // Quitting stops every server: asked first when one is in the middle of an
  // answer (cut-warning.js). A quit that came from the X of the last window
  // and was declined gets its window back — servers are running, and nothing
  // else would show them if there is no tray icon (hard rule 1).
  const quitAllowed = require('./cut-warning').quitGate({
    box: (o) => require('./tray').cutBox(o),
    quit: () => app.quit(),
    stay: () => { if (!getWindow()) showWindow(); },
  });
  app.on('before-quit', (e) => {
    if (quitAllowed() === 'wait') { e.preventDefault(); return; }
    appQuitting = true;
    if (quitting) return;
    try { require('./model-download').onAppQuit(); } catch (err) { console.error('download quit hook failed:', err); }
    try { require('./queue').onAppQuit(); } catch (err) { console.error('queue quit hook failed:', err); }
    try { require('./sweep').onAppQuit(); } catch (err) { console.error('sweep quit hook failed:', err); }
    try { require('./companion-watch').stopWatch(); } catch (err) { console.error('companion watch stop failed:', err); }
    const supervisor = require('./supervisor');
    const active = supervisor.listActive();
    if (active.length) {
      e.preventDefault();
      quitting = true;
      supervisor.stopAll('app-quit').finally(() => app.quit());
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  // Take the icon out of the notification area with the app; Windows
  // otherwise leaves a dead one until the pointer passes over it.
  app.on('will-quit', () => {
    try { require('./tray').destroy(); } catch (err) { console.error('tray destroy failed:', err); }
  });
}
