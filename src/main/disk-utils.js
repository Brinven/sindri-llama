'use strict';
// Disk helpers shared by the downloader, split-parts and the model backup
// (3.4.0): hash a file, tell whether two names are one file, and the
// free-space rule. Moved here from model-download.js unchanged, so the rule
// lives in one place.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const GB = 1024 ** 3;

function abortError() {
  const e = new Error('aborted');
  e.aborted = true;
  return e;
}

function closed(stream) {
  return new Promise((resolve) => {
    if (stream.closed || stream.destroyed) { resolve(); return; }
    stream.once('close', resolve);
  });
}

// SHA-256 of a whole file, lowercase hex, read in 4 MB chunks. `onBytes` is
// called with each chunk's length (progress); an aborted `signal` rejects with
// an error carrying `aborted: true`.
async function sha256Of(file, signal, onBytes) {
  const hash = crypto.createHash('sha256');
  const rs = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024, ...(signal ? { signal } : {}) });
  try {
    for await (const chunk of rs) {
      hash.update(chunk);
      if (onBytes) onBytes(chunk.length);
    }
  } catch (e) {
    if (signal && signal.aborted) throw abortError();
    throw e;
  } finally {
    rs.destroy();
    await closed(rs);
  }
  return hash.digest('hex');
}

function freeBytes(dir) {
  const s = fs.statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

function isSystemDrive(dir) {
  const sys = (process.env.SystemDrive || 'C:').toLowerCase();
  return path.resolve(dir).toLowerCase().startsWith(sys);
}

// The free-space rule. Any drive keeps a small reserve, so a copy or a download
// never runs a disk to zero. The system drive keeps an eighth of itself, 100 GB
// at most (3.5.5): it was 100 GB whatever its size, and a
// 256 GB laptop was refused every download for a rule made on a 1 TB drive.
const RESERVE_GB = 5;
const SYSTEM_MAX_GB = 100;
function floorFor(system, driveBytes) {
  if (!system) return RESERVE_GB * GB;
  return Math.min(SYSTEM_MAX_GB * GB, Math.max(RESERVE_GB * GB, driveBytes / 8));
}

// The size is asked of the drive, not of `dir`, which need not exist yet.
function minFreeBytes(dir) {
  if (!isSystemDrive(dir)) return floorFor(false);
  const s = fs.statfsSync(path.parse(path.resolve(dir)).root);
  return floorFor(true, Number(s.blocks) * Number(s.bsize));
}

// The end of a refusal: whose rule it is, the number, and the way out. The
// download and the copy job each said "Sindri keeps 100 GB free", which reads
// like a fact about the drive. `floorText`: the caller's own formatting.
function floorNote(dir, floorText) {
  const rule = isSystemDrive(dir)
    ? `Sindri's own rule keeps ${floorText} free on the Windows drive (an eighth of it, ${SYSTEM_MAX_GB} GB at most)`
    : `Sindri's own rule keeps ${floorText} free on that drive`;
  return `${rule}. Free some space, or use a folder on another drive.`;
}

// "<dev>:<ino>" — one file's identity whatever its name. Read as BigInt: NTFS
// file ids exceed 2^53 (one read 34621422136684800, 2026-12-07).
function fileKey(p) {
  try {
    const st = fs.statSync(p, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function sameFile(a, b) {
  const ka = fileKey(a);
  return ka !== null && ka === fileKey(b);
}

// Rename, waiting out a moment's hold. Windows refuses to rename over (or
// from) a file another program has open without delete sharing — an antivirus
// or indexer glancing at a file just written does exactly that, for a fraction
// of a second (the backup gate's own second run, 2026-12-08; the 3.3.2
// installer build's win-unpacked.tmp). EPERM/EACCES/EBUSY are retried with a
// growing pause for up to `budgetMs`; anything else, or a hold that outlasts
// the budget, throws the OS's error.
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const pauseSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function renameRetry(from, to, budgetMs = 3000) {
  const t0 = Date.now();
  for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (!RETRY_CODES.has(e.code) || Date.now() - t0 + wait > budgetMs) throw e;
      pauseSync(wait);
    }
  }
}

module.exports = { GB, sha256Of, freeBytes, isSystemDrive, floorFor, minFreeBytes, floorNote, fileKey, sameFile, abortError, closed, renameRetry };
