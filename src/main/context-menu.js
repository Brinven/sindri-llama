'use strict';
// Right-click edit menu (field ask 2026-07-27: copy/paste in the profile-name
// and path fields).
//
// Electron ships NO context menu — a bare BrowserWindow has no cut/copy/paste on
// right-click, and Ctrl+C/V only work because the default menu bar carries the
// edit accelerators (Sindri hides it, so they survive but are invisible).
//
// Built in the MAIN process on purpose, same reasoning as app:confirm/app:alert
// (lessons.md #13): renderer-side menus are HTML that has to track focus and
// selection itself, and anything renderer-blocking on Windows risks the same
// keyboard-focus wound that broke the rename box. Menu + webContents.cut/copy/
// paste are native and touch renderer focus not at all.

const { Menu } = require('electron');

// params.editFlags reports what the focused element can actually do right now,
// so a read-only field offers Copy but not Paste, and nothing offers Paste with
// an empty clipboard. Enabled-but-inert menu items are their own small lie.
function buildMenu(contents, params) {
  const { editFlags = {}, isEditable, selectionText } = params;
  const hasSelection = !!(selectionText && selectionText.trim());
  const items = [];

  if (isEditable) {
    items.push(
      { label: 'Undo', enabled: !!editFlags.canUndo, click: () => contents.undo() },
      { label: 'Redo', enabled: !!editFlags.canRedo, click: () => contents.redo() },
      { type: 'separator' },
      { label: 'Cut', enabled: !!editFlags.canCut, click: () => contents.cut() },
      { label: 'Copy', enabled: !!editFlags.canCopy, click: () => contents.copy() },
      { label: 'Paste', enabled: !!editFlags.canPaste, click: () => contents.paste() },
      { type: 'separator' },
      { label: 'Select all', enabled: !!editFlags.canSelectAll, click: () => contents.selectAll() },
    );
  } else if (hasSelection) {
    // Non-editable areas still need Copy: generated arg strings, log lines, and
    // the requested-vs-actual table are all read-and-copy surfaces.
    items.push({ label: 'Copy', enabled: !!editFlags.canCopy, click: () => contents.copy() });
  }

  return items.length ? Menu.buildFromTemplate(items) : null;
}

function attach(contents) {
  if (!contents || contents.isDestroyed()) return;
  contents.on('context-menu', (_event, params) => {
    const menu = buildMenu(contents, params);
    if (menu) menu.popup({ window: require('electron').BrowserWindow.fromWebContents(contents) || undefined });
  });
}

module.exports = { attach };
