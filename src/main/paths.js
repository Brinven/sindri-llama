'use strict';
// Path resolution for dev vs packaged, plus userData locations.

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

// Shipped resources: <repo>/resources in dev, process.resourcesPath when packaged.
function resolveResource(name) {
  if (app.isPackaged) return path.join(process.resourcesPath, name);
  return path.join(__dirname, '..', '..', 'resources', name);
}

function userDataDir() {
  return app.getPath('userData');
}

function dbPath() {
  return path.join(userDataDir(), 'sindri.db');
}

// The overlay the app actually reads. Shipped copy is the seed; the userData copy
// is user-editable without a rebuild and always wins.
function overlayPath() {
  return path.join(userDataDir(), 'flag-overlay.json');
}

function shippedOverlayPath() {
  return resolveResource('flag-overlay.json');
}

function logsDir() {
  const dir = path.join(userDataDir(), 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runLogPath(runId) {
  return path.join(logsDir(), `run-${runId}.log`);
}

// Pre-write snapshots of user data a bulk action is about to change (the
// --load-mode convert, 2026-09-06). One JSON per apply, never pruned by the app.
function backupsDir() {
  const dir = path.join(userDataDir(), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  resolveResource,
  userDataDir,
  dbPath,
  overlayPath,
  shippedOverlayPath,
  logsDir,
  runLogPath,
  backupsDir,
};
