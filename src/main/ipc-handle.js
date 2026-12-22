'use strict';
// ipcMain.handle with a paper trail. Electron forwards a handler's throw to
// the renderer as a rejection (message only) and logs NOTHING in main — so
// the stack that explains "Error invoking remote method 'profiles:list'" was
// gone by the time anyone read the message (hygiene review 2026-09-05).
// The throw is logged with its channel and stack, then rethrown unchanged:
// the renderer still gets its rejection, and shows it once (its own global
// unhandledrejection toast), which is why this does NOT also notify.

const { ipcMain } = require('electron');
const { reportMainError } = require('./main-errors');

function handle(channel, fn) {
  ipcMain.handle(channel, async (...args) => {
    try {
      return await fn(...args);
    } catch (e) {
      reportMainError(`ipc ${channel}`, e, { notify: false });
      throw e;
    }
  });
}

module.exports = { handle };
