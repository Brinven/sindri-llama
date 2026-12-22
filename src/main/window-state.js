'use strict';
// Window bounds persistence (out of index.js, session 8, 2026-09-06). The
// previous session's bounds are restored on the next start; the position is
// only reused when it still intersects a connected display's work area — a
// monitor that went away must not strand the window offscreen; the size
// survives regardless.

const { screen } = require('electron');
const { getSetting, setSetting } = require('./db');

const KEY = 'win_bounds';

function loadWindowBounds() {
  try {
    const saved = JSON.parse(getSetting(KEY, 'null'));
    if (!saved || !(saved.width > 0) || !(saved.height > 0)) return null;
    const onScreen = Number.isFinite(saved.x) && Number.isFinite(saved.y) &&
      screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return saved.x < a.x + a.width && saved.x + saved.width > a.x &&
               saved.y < a.y + a.height && saved.y + saved.height > a.y;
      });
    return onScreen ? saved : { width: saved.width, height: saved.height, maximized: saved.maximized };
  } catch { return null; }
}

// Persist bounds debounced on resize/move and once more on close.
// getNormalBounds so a maximized session restores to its pre-maximize size.
function trackWindowBounds(win) {
  let boundsTimer = null;
  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    setSetting(KEY, JSON.stringify({
      ...win.getNormalBounds(),
      maximized: win.isMaximized(),
    }));
  };
  const saveBoundsSoon = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(saveBounds, 500);
  };
  win.on('resize', saveBoundsSoon);
  win.on('move', saveBoundsSoon);
  win.on('close', () => { clearTimeout(boundsTimer); saveBounds(); });
}

module.exports = { loadWindowBounds, trackWindowBounds };
