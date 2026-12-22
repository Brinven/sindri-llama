'use strict';
// The one main → renderer push (hygiene session 3, 2026-09-05). Six modules
// kept their own `send`, and two of the copies (proxy, llama-update) lacked
// the webContents guard, so a push during window teardown could throw. The
// window getter is set by whoever registers a module — index.js in the app,
// a tool such as ui-shot, or nobody (the gates, where every push is a no-op).

let getWindow = () => null;

function setWindowGetter(fn) {
  if (typeof fn === 'function') getWindow = fn;
}

function send(channel, payload) {
  const win = getWindow();
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

module.exports = { setWindowGetter, send };
