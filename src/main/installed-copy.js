'use strict';
// Which copy of Sindri this is, and what Windows is told about it (3.5.5, B25).
//
// Three kinds of copy run: the installed one, a packaged one that was never
// installed (dist\win-unpacked, after a build), and Sindri from source. The
// installer gives the installed one a Start menu entry with the app's id on it.
// Electron makes another, by itself, for whichever copy first touches Windows'
// notices: "Sindri.lnk" in the user's Start menu folder (EnsureShortcut in its
// windows_toast_activator.cc, read at v44.5.0). On 2026-12-16 that one opened a
// build folder. Windows' search found it, and pinning the running, installed
// Sindri pinned the build folder: Windows takes the shortcut that has the id.
// So only the installed copy uses the id and Windows' notices, and at start it
// puts right a shortcut some other copy left. What Electron wrote goes with the
// uninstall (build/installer.nsh).
const fs = require('node:fs');
const path = require('node:path');

// The id Windows knows the installed app by: electron-builder.yml's appId.
const APP_ID = 'com.axlyscustoms.sindri';

// The installer leaves its uninstaller beside the exe; nothing else does.
function isInstalledCopy(app = require('electron').app, exe = process.execPath) {
  return !!app.isPackaged && fs.existsSync(path.join(path.dirname(exe), 'Uninstall Sindri.exe'));
}

// A notice is filed under this id, with the entry's name and icon. Left to
// itself Electron makes one up — "electron.app.Sindri" in Windows' own list,
// read 2026-12-16 — and the notices belong to no app.
function claimAppId(app, exe = process.execPath) {
  if (isInstalledCopy(app, exe)) app.setAppUserModelId(APP_ID);
}

const samePath = (a, b) => path.resolve(String(a || '')).toLowerCase() === path.resolve(String(b || '')).toLowerCase();

// Put right, not deleted: installed for one user, this very file is the
// installer's own entry. Only one that carries the id is Sindri's to change.
function repairShortcut({
  installed = isInstalledCopy(), exe = process.execPath,
  programs = path.join(require('electron').app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
} = {}) {
  if (!installed) return 'left';
  const lnk = path.join(programs, 'Sindri.lnk');
  if (!fs.existsSync(lnk)) return 'none';
  try {
    const { shell } = require('electron');
    const now = shell.readShortcutLink(lnk);
    if (now.appUserModelId !== APP_ID || samePath(now.target, exe)) return 'left';
    if (!shell.writeShortcutLink(lnk, 'update', { target: exe, icon: exe, iconIndex: 0 })) throw new Error('Windows did not write it');
    console.log(`[installed-copy] the Start menu shortcut opened ${now.target}; it opens this copy now`);
    return 'repaired';
  } catch (e) {
    console.error(`[installed-copy] the Start menu shortcut ${lnk} could not be put right:`, e.message);
    return 'failed';
  }
}

module.exports = { APP_ID, isInstalledCopy, claimAppId, repairShortcut };
