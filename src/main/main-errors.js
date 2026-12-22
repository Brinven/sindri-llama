'use strict';
// One place for "something in the main process failed and nobody caught it"
// (hygiene review 2026-09-05, session 1). Three outlets, always all three:
//   - console.error (the dev terminal),
//   - logs/main-errors.log in userData (survives the session — an overnight
//     queue that stopped at 03:00 leaves its reason here),
//   - an `app:main-error` push so the renderer shows it as a toast.
// Never exits the process: a dying main takes every llama-server with it
// through the Job Object, which is the failure this file exists to avoid.

const fs = require('node:fs');
const path = require('node:path');
const { send, setWindowGetter } = require('./ipc-send');

let logPath = null;

function init(windowGetter) {
  setWindowGetter(windowGetter);
  try {
    logPath = path.join(require('./paths').logsDir(), 'main-errors.log');
  } catch (e) {
    console.error('[main-errors] no log file (userData unavailable?):', e.message);
    logPath = null;
  }
}

function describe(err) {
  if (err instanceof Error) return { message: err.message, stack: err.stack || null };
  if (err && typeof err === 'object') {
    try { return { message: JSON.stringify(err), stack: null }; } catch { /* fall through */ }
  }
  return { message: String(err), stack: null };
}

// kind: a short label for where it came from ('unhandledRejection',
// 'uncaughtException', 'ipc profiles:list', ...). notify=false keeps it out
// of the renderer toast — used for IPC handler throws, which the renderer
// already receives as its own rejection and shows once.
function reportMainError(kind, err, { notify = true } = {}) {
  const { message, stack } = describe(err);
  const at = new Date().toISOString();
  console.error(`[main-error] ${kind}: ${message}`);
  if (stack) console.error(stack);
  if (logPath) {
    try {
      fs.appendFileSync(logPath, `${at} ${kind}: ${message}\n${stack ? stack + '\n' : ''}`);
    } catch (e) {
      console.error('[main-errors] could not append to', logPath, e.message);
    }
  }
  if (notify) {
    try {
      send('app:main-error', { kind, message, at });
    } catch (e) {
      console.error('[main-errors] could not notify the renderer:', e.message);
    }
  }
}

// Process-level backstops. Installed once, as early as possible.
function installProcessHandlers() {
  process.on('unhandledRejection', (reason) => reportMainError('unhandledRejection', reason));
  process.on('uncaughtException', (err) => reportMainError('uncaughtException', err));
}

function mainErrorLogPath() { return logPath; }

module.exports = { init, reportMainError, installProcessHandlers, mainErrorLogPath };
