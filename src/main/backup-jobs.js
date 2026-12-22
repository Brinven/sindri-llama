'use strict';
// Model backup (PRD §4.19, 3.4.0): the copy engine.
//
// One job at a time — backup and restore share the queue, because both are
// long sequential reads and writes and two at once only make each slower.
// Every file is copied to `<dest>.part` while the bytes read are hashed, then
// the .part is read back and hashed again; it takes its real name only when
// the two match (and match the expected hash, when one is given). Cancel and
// any failure delete the .part. Jobs are not remembered across an exit: a
// local copy is minutes, not hours, and a .part an exit leaves behind is
// cleared the next time that file is copied.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const disk = require('./disk-utils');
const { send } = require('./ipc-send');
const { nowIso } = require('./util');

const PART = '.part';
const CHUNK = 4 * 1024 * 1024;
const PROGRESS_EVERY_MS = 400;
const KEEP_FINISHED = 20;

// The gate's seams. Production never calls configure().
const defaults = {
  freeBytes: (dir) => disk.freeBytes(dir),
  minFreeBytes: (dir) => disk.minFreeBytes(dir),
  corruptAtByte: null, // flip the byte written at this offset (read-back must catch it)
  chunkDelayMs: 0, // pause between chunks (so a cancel lands mid-copy)
};
const config = { ...defaults };
function configure(overrides) {
  for (const [k, v] of Object.entries(overrides || {})) config[k] = v == null && typeof defaults[k] === 'function' ? defaults[k] : v;
}

class CopyError extends Error {}

const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
const removeQuiet = (p) => {
  try { fs.rmSync(p, { force: true }); } catch (e) { console.error(`[backup] could not remove ${p}:`, e.message); }
};

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= disk.GB) return `${(v / disk.GB).toFixed(1)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(0)} MB`;
  return `${v} bytes`;
}

// A read or write failure in words. A source another program holds open is
// named, the way a refused delete is (3.3.1, file-holders.js).
function copyErrorFor(e, src, dest) {
  const code = e && e.code ? e.code : null;
  const onSource = e && e.path && path.resolve(e.path).toLowerCase() === path.resolve(src).toLowerCase();
  if (onSource && ['EPERM', 'EBUSY', 'EACCES'].includes(code)) {
    let who = null;
    try {
      const fh = require('./file-holders');
      who = fh.describeHolders(fh.holdersOf([src]));
    } catch { /* the lookup is a courtesy */ }
    return new CopyError(`${who || 'Another program'} has ${path.basename(src)} open, so it cannot be read. Close it there, or wait until it is done with the file, then try again. (${code}: ${e.message})`);
  }
  if (code === 'ENOSPC') return new CopyError(`the drive holding ${path.basename(dest)} is full (${code})`);
  return new CopyError(`${path.basename(dest)}: ${code ? `${code}: ` : ''}${e && e.message ? e.message : e}`);
}

// Copy `src` to `dest.part`, proven by a read-back hash, and stop there: the
// .part carries the source's modified time and waits for placeStaged. Refuses
// when `dest` exists. Resolves { sha256, bytes, part }. A restore stages every
// file this way before any of them takes its name (3.5.2).
async function stageVerified(src, dest, { expectedSha = null, signal, onBytes = () => {}, onPhase = () => {} } = {}) {
  const part = dest + PART;
  if (exists(dest)) throw new CopyError(`${path.basename(dest)} is already there — Sindri never overwrites a file`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  removeQuiet(part);

  onPhase('copying');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk, enc, cb) {
      const start = bytes;
      hash.update(chunk);
      bytes += chunk.length;
      onBytes(chunk.length);
      let outChunk = chunk;
      const at = config.corruptAtByte;
      if (at != null && at >= start && at < bytes) {
        outChunk = Buffer.from(chunk);
        outChunk[at - start] ^= 0xff;
      }
      if (config.chunkDelayMs) setTimeout(() => cb(null, outChunk), config.chunkDelayMs);
      else cb(null, outChunk);
    },
  });
  try {
    await pipeline(
      fs.createReadStream(src, { highWaterMark: CHUNK }),
      tap,
      fs.createWriteStream(part),
      ...(signal ? [{ signal }] : []),
    );
  } catch (e) {
    removeQuiet(part);
    if (signal && signal.aborted) throw disk.abortError();
    throw copyErrorFor(e, src, dest);
  }
  const readSha = hash.digest('hex');
  if (expectedSha && readSha !== expectedSha) {
    removeQuiet(part);
    throw new CopyError(`${path.basename(src)}: its SHA-256 (${readSha.slice(0, 12)}…) is not the one recorded (${expectedSha.slice(0, 12)}…) — the file changed or the drive returned different bytes. Nothing was placed.`);
  }

  onPhase('checking');
  let backSha;
  try {
    backSha = await disk.sha256Of(part, signal, onBytes);
  } catch (e) {
    removeQuiet(part);
    if (signal && signal.aborted) throw disk.abortError();
    throw copyErrorFor(e, src, dest);
  }
  if (backSha !== readSha) {
    removeQuiet(part);
    throw new CopyError(`${path.basename(dest)}: the copy read back differently from what was written (SHA-256 ${backSha.slice(0, 12)}… against ${readSha.slice(0, 12)}…). Nothing was kept — the drive may be failing; try again.`);
  }
  try {
    const st = fs.statSync(src);
    // seconds as a fraction: a Date would drop everything under a millisecond
    fs.utimesSync(part, st.atimeMs / 1000, st.mtimeMs / 1000);
  } catch (e) {
    console.error(`[backup] could not carry ${path.basename(src)}'s modified time over:`, e.message);
  }
  return { sha256: readSha, bytes, part };
}

// A staged .part takes its name. Never overwrites: a `dest` that has appeared
// since is refused. Either way the .part is gone afterwards.
function placeStaged(part, dest, src = dest) {
  if (exists(dest)) {
    removeQuiet(part);
    throw new CopyError(`${path.basename(dest)} appeared while it was being copied — Sindri never overwrites a file`);
  }
  try {
    disk.renameRetry(part, dest);
  } catch (e) {
    removeQuiet(part);
    throw copyErrorFor(e, src, dest);
  }
}

// Copy `src` to `dest` through `dest.part`, proven by a read-back hash. Never
// overwrites `dest`. Resolves { sha256, bytes }.
async function copyVerified(src, dest, opts = {}) {
  const staged = await stageVerified(src, dest, opts);
  placeStaged(staged.part, dest, src);
  return { sha256: staged.sha256, bytes: staged.bytes };
}

// The free-space rule (disk-utils.js floorFor), checked before a job writes
// anything.
function spaceFor(dir, needBytes) {
  let free;
  let floor;
  try { free = config.freeBytes(dir); floor = config.minFreeBytes(dir); } catch (e) {
    return { ok: false, reason: 'no-space-reading', detail: `could not read the free space on ${dir}: ${e.message}` };
  }
  if (free - needBytes < floor) {
    const drive = path.parse(path.resolve(dir)).root.replace(/\\$/, '');
    return { ok: false, reason: 'no-space', detail: `${fmtBytes(needBytes)} to write, ${fmtBytes(free)} free on ${drive}. ${disk.floorNote(dir, fmtBytes(floor))}` };
  }
  return { ok: true, free, floor };
}

// --- the queue -----------------------------------------------------------------

let jobs = [];
let running = null;
let seq = 0;

function shape(j) {
  return {
    id: j.id, kind: j.kind, model: j.model, path: j.path, state: j.state, phase: j.phase, file: j.file,
    bytesDone: j.bytesDone, bytesTotal: j.bytesTotal, bps: j.bps, error: j.error, result: j.result,
    createdAt: j.createdAt, endedAt: j.endedAt || null,
  };
}

function push(job, force = false) {
  const now = Date.now();
  if (!force && now - (job.lastPush || 0) < PROGRESS_EVERY_MS) return;
  job.lastPush = now;
  send('model-backup:progress', shape(job));
}

function ctxFor(job) {
  let lastT = Date.now();
  let lastBytes = 0;
  return {
    signal: job.controller.signal,
    progress({ file, phase, bytesDone, bytesTotal } = {}) {
      if (file !== undefined) job.file = file;
      if (phase !== undefined && phase !== job.phase) { job.phase = phase; lastBytes = 0; lastT = Date.now(); }
      if (bytesTotal !== undefined) job.bytesTotal = bytesTotal;
      if (bytesDone !== undefined) {
        const now = Date.now();
        if (now - lastT >= 1000) {
          job.bps = Math.max(0, Math.round((bytesDone - lastBytes) / ((now - lastT) / 1000)));
          lastT = now;
          lastBytes = bytesDone;
        }
        job.bytesDone = bytesDone;
      }
      push(job, phase !== undefined || file !== undefined);
    },
  };
}

function trimFinished() {
  const finished = jobs.filter((j) => !['queued', 'running'].includes(j.state));
  if (finished.length <= KEEP_FINISHED) return;
  const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((j) => j.id));
  jobs = jobs.filter((j) => !drop.has(j.id));
}

async function pump() {
  if (running) return;
  const job = jobs.find((j) => j.state === 'queued');
  if (!job) return;
  running = job;
  job.state = 'running';
  push(job, true);
  try {
    job.result = await job.run(ctxFor(job));
    job.state = job.controller.signal.aborted ? 'cancelled' : 'done';
  } catch (e) {
    if (job.controller.signal.aborted || (e && e.aborted)) {
      job.state = 'cancelled';
    } else {
      job.state = 'failed';
      job.error = e && e.message ? e.message : String(e);
      console.error(`[backup] ${job.kind} of ${job.model} failed:`, e);
    }
  } finally {
    job.phase = null;
    job.endedAt = nowIso();
    running = null;
    push(job, true);
    send('model-backup:changed', { id: job.id, kind: job.kind, state: job.state });
    trimFinished();
    setImmediate(pump);
  }
}

// Queue a job. `run(ctx)` does the work; ctx = { signal, progress(…) }.
// `model` is the name shown; `path` says which model it is (a row on the
// Models page is a path, and two models can share a name).
function enqueue({ kind, model, path: modelPath = null, run }) {
  const job = {
    id: `${kind}-${Date.now().toString(36)}-${++seq}`, kind, model, path: modelPath,
    state: 'queued', phase: null, file: null, bytesDone: 0, bytesTotal: 0, bps: 0,
    error: null, result: null, createdAt: nowIso(),
    controller: new AbortController(), run,
  };
  jobs.push(job);
  push(job, true);
  setImmediate(pump);
  return job.id;
}

// The backup of this model that waits or is being made, or null. One that is
// being cancelled does not count: a click after Cancel asks for a new one.
function pendingBackup(modelPath) {
  const key = path.resolve(modelPath).toLowerCase();
  const job = jobs.find((j) => j.kind === 'backup' && ['queued', 'running'].includes(j.state)
    && !j.controller.signal.aborted && j.path && path.resolve(j.path).toLowerCase() === key);
  return job ? job.id : null;
}

function cancel(id) {
  const job = jobs.find((j) => j.id === id);
  if (!job) return { ok: false, reason: 'no-such-job' };
  if (job.state === 'queued') {
    job.state = 'cancelled';
    job.endedAt = nowIso();
    push(job, true);
    send('model-backup:changed', { id: job.id, kind: job.kind, state: job.state });
    return { ok: true };
  }
  if (job.state === 'running') {
    job.controller.abort();
    return { ok: true };
  }
  return { ok: false, reason: 'finished' };
}

function list() { return jobs.map(shape); }

function busy() { return !!running || jobs.some((j) => j.state === 'queued'); }

// Resolves once nothing is queued or running (the gate's wait).
function idle() {
  return new Promise((resolve) => {
    const check = () => (busy() ? setTimeout(check, 20) : resolve());
    setTimeout(check, 0);
  });
}

module.exports = { configure, copyVerified, stageVerified, placeStaged, spaceFor, enqueue, pendingBackup, cancel, list, idle, busy, CopyError, PART, fmtBytes };
