'use strict';
// The notification-area icon (3.3.0, 2026-11-16). Among many open windows
// Sindri was hard to find, and loading a model meant finding it first.
// So: an icon that is always in the same place, a left
// click that brings the window up, and a right-click menu for the three things
// worth doing without the window — unload what is loaded, load a recent
// profile, quit.
//
// Closing the window hides it here instead of quitting (setting
// `close_to_tray`, on by default, Setup page): the proxy and the embedders the
// other apps call live in this process, and an X pressed by habit took them
// all down. Two rules keep that safe (hard rule 1 — nothing runs where the
// user cannot see or kill it):
//   - a window is hidden ONLY while the tray icon exists; if the icon could
//     not be created, X quits as it always did
//   - the icon carries the same dot the taskbar button does (green: a model
//     is on the card, amber: one is loading), because a hidden window has no
//     taskbar button to carry it
//
// The menu is built when it is opened, from the supervisor's own list, so it
// cannot go stale. Load and Unload go through supervisor.startProfile /
// stopRun — the same calls the pages make — and are switched off while a
// sweep or a queue is measuring. What would cut an answer off is asked about
// first (3.5.4, cut-warning.js).

const path = require('node:path');
const { getDb, getSetting, setSetting } = require('./db');
const { SETTINGS } = require('./shared/settings-keys.js');
const { badgeFor, COLORS } = require('./taskbar-badge');
const cutWarning = require('./cut-warning');
const { isInstalledCopy } = require('./installed-copy');

const RECENT_MAX = 15;
const TOOLTIP_MAX = 120; // Windows cuts a tray tooltip at 127 characters
const SIZE = 32;
const LIVE = ['spawning', 'loading', 'running'];
const HINT_KEY = 'tray_hint_shown';

let tray = null;
let hooks = { showWindow: () => {}, navigate: () => {}, getWindow: () => null };
let baseBitmap = null;
let shownKind; // undefined until the first image is set
let shownTip = null;

// --- the icon ----------------------------------------------------------------

// A real file in both layouts: the repo's icon ladder in dev and in the gates,
// a copy beside the app when packaged (electron-builder.yml extraResources).
function iconPath() {
  const { app } = require('electron');
  return app.isPackaged
    ? path.join(process.resourcesPath, 'tray-icon.png')
    : path.join(__dirname, '..', '..', 'assets', 'icon', 'icon-small-32.png');
}

function loadBase() {
  if (baseBitmap) return baseBitmap;
  const { nativeImage } = require('electron');
  const img = nativeImage.createFromPath(iconPath());
  if (img.isEmpty()) throw new Error(`tray icon not found at ${iconPath()}`);
  const bmp = img.resize({ width: SIZE, height: SIZE }).toBitmap();
  if (bmp.length !== SIZE * SIZE * 4) throw new Error(`tray icon bitmap is ${bmp.length} bytes, expected ${SIZE * SIZE * 4}`);
  baseBitmap = bmp;
  return baseBitmap;
}

// The icon, with the state dot in its lower-right corner when `kind` is
// 'running' or 'loading'. BGRA, premultiplied alpha — the same format
// taskbar-badge.js draws its dot in. A dark ring keeps the dot readable on a
// light taskbar.
function iconImage(kind) {
  const { nativeImage } = require('electron');
  const buf = Buffer.from(loadBase());
  if (kind && COLORS[kind]) {
    const [r, g, b] = COLORS[kind];
    const radius = 7;
    const c = SIZE - radius - 2;
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const d = Math.hypot(x - c, y - c);
        const ring = Math.max(0, Math.min(1, radius + 2 - d + 0.5));
        const fill = Math.max(0, Math.min(1, radius - d + 0.5));
        if (ring <= 0) continue;
        const i = (y * SIZE + x) * 4;
        // dark ring over the icon, then the coloured dot over the ring
        const under = [buf[i] * (1 - ring) + 0x0e * ring, buf[i + 1] * (1 - ring) + 0x0b * ring, buf[i + 2] * (1 - ring) + 0x0b * ring, buf[i + 3] * (1 - ring) + 255 * ring];
        buf[i] = Math.round(under[0] * (1 - fill) + b * fill);
        buf[i + 1] = Math.round(under[1] * (1 - fill) + g * fill);
        buf[i + 2] = Math.round(under[2] * (1 - fill) + r * fill);
        buf[i + 3] = Math.round(under[3] * (1 - fill) + 255 * fill);
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: SIZE, height: SIZE });
}

function tooltipFor(runs) {
  const live = runs.filter((r) => LIVE.includes(r.state));
  if (!live.length) return 'Sindri — nothing loaded';
  const text = `Sindri — ${live.map((r) => r.profileName + (r.state === 'running' ? '' : ` (${r.state})`)).join(', ')}`;
  return text.length > TOOLTIP_MAX ? `${text.slice(0, TOOLTIP_MAX - 1)}…` : text;
}

// Called by the supervisor wherever a run's status is pushed, with the status
// payloads. The icon and tooltip are touched only when the answer changes.
function update(runs) {
  if (!tray || tray.isDestroyed()) return;
  try {
    const kind = badgeFor(runs);
    if (kind !== shownKind) { tray.setImage(iconImage(kind)); shownKind = kind; }
    const tip = tooltipFor(runs);
    if (tip !== shownTip) { tray.setToolTip(tip); shownTip = tip; }
  } catch (e) {
    console.error('[tray] update failed:', e);
  }
}

// --- the menu ----------------------------------------------------------------

// The profiles worth offering in a menu: the ones launched most recently
// (sweep and test candidates do not count — a night of sweeps is not use),
// topped up with the most recently edited when history is short.
function recentProfiles(limit = RECENT_MAX) {
  const db = getDb();
  const used = db.prepare(`
    SELECT p.id, p.name, MAX(r.started_at) AS last
      FROM profiles p JOIN runs r ON r.profile_id = p.id
     WHERE r.sweep_id IS NULL
     GROUP BY p.id ORDER BY last DESC, p.id DESC LIMIT ?
  `).all(limit);
  if (used.length >= limit) return used.map((r) => ({ id: r.id, name: r.name }));
  const have = new Set(used.map((r) => r.id));
  const rest = db.prepare('SELECT id, name FROM profiles ORDER BY updated_at DESC, id DESC').all()
    .filter((r) => !have.has(r.id)).slice(0, limit - used.length);
  return [...used, ...rest].map((r) => ({ id: r.id, name: r.name }));
}

function menuState() {
  const residents = require('./supervisor').listResident();
  let busy = null;
  try { busy = require('./proxy').busyReason(); } catch { /* proxy unavailable: nothing is measuring */ }
  let held = null;
  try { held = require('./hold-state').readHold(); } catch { /* no hold state: not held */ }
  return { residents, recent: recentProfiles(), busy, held };
}

// The menu as an Electron template. Pure: the state comes in, the actions are
// called with ids. While a sweep or queue runs (`busy`), Load and Unload are
// disabled and a line says why — either would corrupt a measurement.
function buildTemplate({ residents = [], recent = [], busy = null, held = null }, actions) {
  const residentIds = new Set(residents.map((r) => r.profileId));
  const items = [{ label: 'Open Sindri', click: () => actions.open() }, { type: 'separator' }];

  if (busy) items.push({ label: `${busy.replace(/ — .*$/, '')} — load and unload are off until it ends`, enabled: false });
  if (held) items.push({ label: `GPU held ${held.reason ? `for ${held.reason}` : `by ${held.by || 'another program'}`} — only CPU profiles load`, enabled: false });

  if (!residents.length) {
    items.push({ label: 'Nothing loaded', enabled: false });
  } else {
    for (const r of residents) {
      const tags = [r.companion ? 'companion' : null, r.cpuOnly ? 'CPU' : null, r.state !== 'running' ? r.state : null].filter(Boolean);
      items.push({
        label: `Unload ${r.profileName}${tags.length ? ` (${tags.join(', ')})` : ''}`,
        enabled: !busy, click: () => actions.unload(r.runId),
      });
    }
    const onGpu = residents.filter((r) => !r.cpuOnly);
    if (onGpu.length > 1) {
      items.push({ label: `Unload all ${onGpu.length} on the GPU`, enabled: !busy, click: () => actions.unloadAll(onGpu.map((r) => r.runId)) });
    }
  }

  items.push({ type: 'separator' });
  items.push({
    label: 'Load',
    enabled: !busy,
    submenu: [
      ...(recent.length ? recent.map((p) => ({
        label: residentIds.has(p.id) ? `${p.name} (loaded)` : p.name,
        enabled: !residentIds.has(p.id),
        click: () => actions.load(p.id, p.name),
      })) : [{ label: 'No profiles yet', enabled: false }]),
      { type: 'separator' },
      { label: 'All profiles…', click: () => actions.openPage('profiles') },
    ],
  });
  items.push({ type: 'separator' });
  items.push({ label: 'Quit Sindri', click: () => actions.quit() });
  return items;
}

// Load a profile from the menu. The same two-step the profile editor does:
// under exclusive residency a launch that would displace something asks
// first. A launch that fails, or a run that ends before it is ready, says so
// in a dialog — a tray click must never be a click that silently did nothing.
// Its box also says when what would be stopped is in the middle of an answer
// (3.5.4, cut-warning.js).
async function loadProfile(profileId, name, deps) {
  let res = await deps.startProfile(profileId, {});
  if (!res.ok && res.reason === 'exclusive-conflict') {
    const names = (res.active || []).map((a) => a.profileName).join(', ');
    const cut = await cutWarning.cutLinesFor((res.active || []).map((a) => a.runId));
    if (!(await deps.confirm(`Stop "${names}" and load "${name}"?${cut ? `\n\n${cut}` : ''}`, 'Stop and load'))) return { ok: false, reason: 'declined' };
    res = await deps.startProfile(profileId, { stopActive: true });
  }
  if (!res.ok) {
    await deps.error(`Could not load "${name}": ${res.detail || res.reason || 'unknown reason'}`);
    return res;
  }
  try {
    await deps.waitForRun(res.runId);
  } catch (e) {
    // Stopped on purpose (by the user, or displaced by another launch) is not a failure to report.
    if (e && e.state === 'stopped') return { ok: false, reason: 'stopped', runId: res.runId };
    const what = e && e.card && e.card.title ? e.card.title : (e && e.message) || 'it ended before it was ready';
    await deps.error(`"${name}" did not load: ${what}. The Servers page has the details.`);
    return { ok: false, reason: 'did-not-load', runId: res.runId };
  }
  return res;
}

// The Unload clicks. They stop at once — no 30 s, unlike a program's unload —
// so a model in the middle of an answer is asked about first (3.5.4).
async function unloadRuns(runIds, box = cutBox) {
  if (!(await cutWarning.okToCut(runIds, 'Unload anyway', box))) return;
  await Promise.all(runIds.map((id) => require('./supervisor').stopRun(id, 'user-stop')));
}

function dialogParent() {
  const win = hooks.getWindow();
  return win && !win.isDestroyed() && win.isVisible() && !win.isMinimized() ? win : null;
}

function messageBox(opts) {
  const { dialog } = require('electron');
  const parent = dialogParent();
  return parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts);
}

// "This cuts an answer off": Cancel is the default, as for anything that
// cannot be undone.
async function cutBox({ message, okLabel }) {
  const r = await messageBox({ type: 'warning', title: 'Sindri', message, buttons: [okLabel, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
  return r.response === 0;
}

function realDeps() {
  const supervisor = require('./supervisor');
  const box = messageBox;
  return {
    startProfile: supervisor.startProfile,
    waitForRun: supervisor.waitForRun,
    confirm: async (message, okLabel) => (await box({ type: 'question', title: 'Sindri', message, buttons: [okLabel, 'Cancel'], defaultId: 0, cancelId: 1, noLink: true })).response === 0,
    error: async (message) => {
      const r = await box({ type: 'error', title: 'Sindri', message, buttons: ['Open Sindri', 'Close'], defaultId: 1, cancelId: 1, noLink: true });
      if (r.response === 0) hooks.showWindow();
    },
  };
}

function realActions() {
  const { app } = require('electron');
  const guard = (what, fn) => async (...args) => {
    try { await fn(...args); } catch (e) { require('./main-errors').reportMainError(`tray ${what}`, e); }
  };
  return {
    open: () => hooks.showWindow(),
    openPage: (page) => { hooks.showWindow(); hooks.navigate(page); },
    unload: guard('unload', (runId) => unloadRuns([runId])),
    unloadAll: guard('unload all', (runIds) => unloadRuns(runIds)),
    load: guard('load', (id, name) => loadProfile(id, name, realDeps())),
    quit: () => app.quit(),
  };
}

// --- close to tray -------------------------------------------------------------

function closeToTrayEnabled() {
  return getSetting(SETTINGS.closeToTray, '1') !== '0';
}

// Hide instead of close? Only with an icon to come back through.
function shouldHideOnClose({ quitting, hasTray = !!(tray && !tray.isDestroyed()) }) {
  return !quitting && hasTray && closeToTrayEnabled();
}

// A notice Windows shows over whatever is open and keeps in its notification
// list, so that somebody who was away still finds it; a click opens the window.
// (The icon's own balloon is not kept: Windows files it as "banner only", and
// it is gone in seconds — measured 2026-12-15. It stays the fallback, for a PC
// where notifications are not to be had, and for any copy that is not the
// installed one: asking isSupported() is already what makes Electron write a
// Start menu shortcut to the copy that asks — installed-copy.js.)
// false = nothing could show it.
const shownNotices = new Set(); // held until they are dealt with, or a click finds nobody listening
function notify({ title, content }, { installed = isInstalledCopy(), Notification = require('electron').Notification } = {}) {
  if (!installed || !Notification.isSupported()) return balloon({ iconType: 'warning', title, content });
  const n = new Notification({ title, body: content });
  shownNotices.add(n);
  n.on('click', () => { shownNotices.delete(n); hooks.showWindow(); });
  n.on('close', () => shownNotices.delete(n));
  n.on('failed', (e, error) => {
    console.error('[tray] notification failed:', error);
    shownNotices.delete(n);
    balloon({ iconType: 'warning', title, content });
  });
  n.show();
  return true;
}

// Windows takes 63 characters of title and 255 of text in a balloon.
const clipped = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
function balloon({ title, content, ...rest }) {
  try {
    if (!tray || tray.isDestroyed() || typeof tray.displayBalloon !== 'function') return false;
    tray.displayBalloon({ ...rest, title: clipped(title, 63), content: clipped(content, 255) });
    return true;
  } catch (e) {
    console.error('[tray] balloon failed:', e);
    return false;
  }
}

function showBalloon() {
  balloon({
    title: 'Sindri is still running',
    content: 'Models stay loaded and the proxy keeps answering. Right-click this icon to load, unload or quit. Setup → Window changes what the X does.',
  });
}

// Said once per install: the first time the window is hidden, a balloon says
// where it went. (`show` is injectable so a gate does not put a balloon on
// the desktop.)
function hintOnce(show = showBalloon) {
  if (getSetting(HINT_KEY, '') === '1') return false;
  setSetting(HINT_KEY, '1');
  show();
  return true;
}

function attachCloseToTray(win, { isQuitting, hint = hintOnce }) {
  win.on('close', (e) => {
    if (!shouldHideOnClose({ quitting: isQuitting() })) return;
    e.preventDefault();
    win.hide();
    hint();
  });
}

// --- lifecycle -------------------------------------------------------------------

// Create the icon. Returns false (and logs) when it cannot be made: the app
// then behaves exactly as it did before there was a tray.
function create({ showWindow, navigate, getWindow } = {}) {
  if (tray && !tray.isDestroyed()) return true;
  hooks = { showWindow: showWindow || hooks.showWindow, navigate: navigate || hooks.navigate, getWindow: getWindow || hooks.getWindow };
  try {
    const { Tray, Menu } = require('electron');
    tray = new Tray(iconImage(null));
    shownKind = null;
    shownTip = tooltipFor([]);
    tray.setToolTip(shownTip);
    const actions = realActions();
    tray.on('click', () => hooks.showWindow());
    tray.on('double-click', () => hooks.showWindow());
    tray.on('right-click', () => {
      try { tray.popUpContextMenu(Menu.buildFromTemplate(buildTemplate(menuState(), actions))); }
      catch (e) { require('./main-errors').reportMainError('tray menu', e); }
    });
    try { update(require('./supervisor').listActive()); } catch { /* no supervisor yet (a gate): the idle icon stands */ }
    return true;
  } catch (e) {
    console.error('[tray] could not create the tray icon — closing the window will quit, as before:', e);
    tray = null;
    return false;
  }
}

function destroy() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
  shownKind = undefined;
  shownTip = null;
}

module.exports = {
  create, destroy, update, attachCloseToTray, shouldHideOnClose, hintOnce,
  notify, cutBox, unloadRuns,
  // pure pieces, for the gate
  buildTemplate, recentProfiles, loadProfile, tooltipFor, iconImage, iconPath,
};
