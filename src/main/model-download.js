'use strict';
// Model downloads from Hugging Face (PRD §4.11 — a deliberate amendment,
// 2026-11-16): fetching and removing model files was the one thing another
// program still had to be opened for.
//
// What this is: a repo the user named, the GGUF files they picked, fetched
// over plain HTTPS into <model folder>\<publisher>\<repo>\ — LM Studio's
// layout, so the library stays one folder whichever app wrote a file.
// What it is not: a registry, a catalog or a naming scheme (PRD §1.2).
//
// Network: huggingface.co and the CDN it redirects to, on a click, never on
// a timer. No token is sent, so a gated or private repo is refused by name.
//
// How a download behaves:
//   - Bytes go to `<final name>.part`. The model scan reads only `*.gguf`,
//     so an unfinished file is never offered as a model.
//   - Resume is an HTTP Range request from the size of the .part file
//     (live-verified 2026-11-16: 206 at byte 0 and mid-file on a 28 GB GGUF,
//     through the redirect to the CDN). Redirects are followed by hand so
//     the Range header is known to reach the last hop. A server that ignores
//     the range (200) restarts the file; one that answers with a different
//     total is a hard stop.
//   - The URL is pinned to the commit the listing was read at, so a repo
//     updated mid-download cannot splice two versions into one file.
//   - A finished .part is hashed (SHA-256, from the same listing) BEFORE it
//     is renamed. A mismatch deletes it: no resume can repair a wrong byte.
//   - A job with several files (a sharded model, a model plus its mmproj)
//     places them all at the end, together. A paused or failed job leaves
//     only .part files, never three shards of five under their real names.
//   - Nothing resumes without a click: a job found mid-flight at boot reads
//     as paused.
//
// The transfer is one function (fetchInto). If plain HTTP ever stops being
// enough, a second transport — the `hf` tool in its own venv — replaces that
// function and nothing around it (queue, .part files, hash, placement).

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');
const { handle } = require('./ipc-handle');
const { send } = require('./ipc-send');
const { getSetting, setSetting, safeJsonParse } = require('./db');
const { nowIso } = require('./util');
const { SHARD_RE, stripShardSuffix } = require('./shared/model-names.js');
const gguf = require('./gguf-meta');
const splitParts = require('./split-parts');
const disk = require('./disk-utils');

const UA = { 'User-Agent': 'sindri-model-downloader' };
const SETTING_JOBS = 'model_downloads';
const SETTING_DIR = 'model_download_dir';
const PART = '.part';
const GB = 1024 ** 3;
const LIST_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const PROGRESS_EVERY_MS = 400;
const KEEP_FINISHED = 20;
// publisher\repo\[one folder\]file.gguf — the scan walks four levels below a
// model folder, so anything nested deeper would download and never be listed.
const MAX_SEGMENTS = 3;

const ACTIVE_STATES = ['queued', 'downloading', 'verifying'];
const RESUMABLE_STATES = ['paused', 'failed'];
const FINISHED_STATES = ['done', 'cancelled'];

// Everything a gate replaces. Production never calls configure().
const config = {
  baseUrl: 'https://huggingface.co',
  // Waits between attempts that made no progress; any byte received resets
  // the count. Five dry attempts in a row end the job as failed (resumable).
  retryDelaysMs: [2000, 5000, 15_000, 30_000, 60_000],
  stallMs: 60_000, // no bytes for this long ends the attempt
  // The header peek (3.3.2): how much of a candidate table is read to tell
  // whether it is a later part of a split model. Theirs are a few hundred bytes.
  peekBytes: 65536,
  // The free-space rule lives in disk-utils.js (floorFor). Kept as config keys:
  // they are the gate's seams.
  freeBytes: (dir) => disk.freeBytes(dir),
  minFreeBytes: (dir) => disk.minFreeBytes(dir),
  rescan: () => require('./models').scanModels(),
  modelDirs: () => require('./models').getModelDirs(),
};
function configure(overrides) { Object.assign(config, overrides); }

let jobs = [];
let loaded = false;
let current = null; // { job, controller, intent: 'pause' | 'cancel' | null }

class DownloadError extends Error {
  constructor(message, { fatal = false } = {}) {
    super(message);
    this.fatal = fatal;
  }
}

// --- names and paths -------------------------------------------------------

function samePath(a, b) {
  return path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= GB) return `${(v / GB).toFixed(1)} GB`;
  if (v >= 1024 * 1024) return `${Math.round(v / 1024 / 1024)} MB`;
  return v > 0 ? `${Math.max(1, Math.round(v / 1024))} KB` : 'the start';
}

// A network error in words: Node's fetch says only "fetch failed" and keeps
// the reason (ECONNRESET, ENOTFOUND, a timeout) on `cause`.
function describeError(e) {
  if (!e) return 'the connection kept ending early';
  const cause = e.cause && (e.cause.code || e.cause.message);
  return cause && !String(e.message).includes(cause) ? `${e.message} (${cause})` : e.message;
}

// "owner/name" from an id, a huggingface.co URL (with or without /tree/main,
// /blob/…, a query) or hf.co/owner/name. null when it is not a model repo.
function parseRepoId(input) {
  let s = String(input || '').trim();
  s = s.replace(/^https?:\/\/(www\.)?(huggingface\.co|hf\.co)\//i, '').replace(/^(huggingface\.co|hf\.co)\//i, '');
  s = s.replace(/[?#].*$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, name] = parts;
  if (['datasets', 'spaces', 'api', 'models', 'docs', 'collections'].includes(owner.toLowerCase())) return null;
  const ok = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (!ok.test(owner) || !ok.test(name) || !safeSegment(owner) || !safeSegment(name)) return null;
  return `${owner}/${name}`;
}

// One path segment that is safe to create on Windows. The names come from a
// remote listing, so they are untrusted: no separators, no traversal, no
// reserved device names, nothing Windows would silently rename.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
function safeSegment(seg) {
  if (typeof seg !== 'string' || !seg.length || seg.length > 200) return false;
  if (seg === '.' || seg === '..' || seg.includes('..')) return false;
  if (/[\\/:*?"<>|]/.test(seg) || /[. ]$/.test(seg) || RESERVED.test(seg)) return false;
  for (let i = 0; i < seg.length; i++) if (seg.charCodeAt(i) < 32) return false;
  return true;
}

function safeRelPath(rfilename) {
  const segs = String(rfilename || '').split('/');
  return segs.length && segs.every(safeSegment) ? segs : null;
}

// Where a repo file lands, or null when the name would leave the folder.
function destFor(root, repo, rfilename) {
  const segs = safeRelPath(rfilename);
  const [owner, name] = String(repo || '').split('/');
  if (!segs || !safeSegment(owner) || !safeSegment(name)) return null;
  const base = path.resolve(root);
  const dest = path.resolve(base, owner, name, ...segs);
  // A drive root resolves with its separator already on ("M:\"): adding
  // another refused every download into a model folder that is a drive root.
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return dest.toLowerCase().startsWith(prefix.toLowerCase()) ? dest : null;
}

// --- the download folder ---------------------------------------------------

// Downloads go into one of the scanned model folders, so what arrives is
// listed. The choice is a setting (an app that writes large files lets you say
// where); unset, or pointing at a folder since removed, it is the
// first scanned folder.
function downloadDir() {
  const dirs = config.modelDirs();
  const saved = getSetting(SETTING_DIR, '');
  if (saved && dirs.some((d) => samePath(d, saved))) return dirs.find((d) => samePath(d, saved));
  return dirs[0] || null;
}

function setDownloadDir(dir) {
  const match = config.modelDirs().find((d) => samePath(d, dir));
  if (!match) return { ok: false, reason: 'not-a-model-folder', detail: 'downloads go into a folder the Models page scans — add it there first' };
  setSetting(SETTING_DIR, match);
  return { ok: true, ...dirInfo() };
}

function dirInfo() {
  const dir = downloadDir();
  let freeBytes = null;
  let floorBytes = null;
  if (dir) {
    try { freeBytes = config.freeBytes(dir); floorBytes = config.minFreeBytes(dir); } catch { /* shown as unknown */ }
  }
  return { dir, dirs: config.modelDirs(), freeBytes, floorBytes };
}

// --- job store ---------------------------------------------------------------

function load() {
  if (loaded) return;
  loaded = true;
  const stored = safeJsonParse(getSetting(SETTING_JOBS, '[]'), [], SETTING_JOBS);
  jobs = Array.isArray(stored) ? stored.filter((j) => j && Array.isArray(j.files)) : [];
}

function persist() {
  const finished = jobs.filter((j) => FINISHED_STATES.includes(j.state));
  if (finished.length > KEEP_FINISHED) {
    const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED).map((j) => j.id));
    jobs = jobs.filter((j) => !drop.has(j.id));
  }
  setSetting(SETTING_JOBS, JSON.stringify(jobs.map((j) => ({
    ...j, bps: undefined, verifying: undefined,
    files: j.files.map((f) => ({ ...f, received: undefined })),
  }))));
}

function partSize(file) {
  try { return fs.statSync(file.dest + PART).size; } catch { return 0; }
}

function fileBytesDone(f) {
  if (f.state !== 'pending') return f.size;
  return Math.min(f.size, f.received != null ? f.received : partSize(f));
}

function bytesDone(job) { return job.files.reduce((n, f) => n + fileBytesDone(f), 0); }
function bytesTotal(job) { return job.files.reduce((n, f) => n + f.size, 0); }
function bytesRemaining(job) { return bytesTotal(job) - bytesDone(job); }

function shape(job) {
  return {
    id: job.id, repo: job.repo, name: job.name, state: job.state,
    error: job.error || null, note: job.note || null,
    folder: job.folder, createdAt: job.createdAt, endedAt: job.endedAt || null,
    bytesTotal: bytesTotal(job), bytesDone: bytesDone(job), bps: job.bps || 0,
    verifying: job.verifying || null,
    unverified: job.files.filter((f) => !f.sha256).map((f) => path.basename(f.dest)),
    files: job.files.map((f) => ({ name: path.basename(f.dest), size: f.size, state: f.state })),
    links: (job.links || []).map((l) => ({ name: path.basename(l.dest), table: path.basename(l.target), state: l.state })),
  };
}

function push(job) { send('model-download:progress', shape(job)); }

function setState(job, state, patch = {}) {
  job.state = state;
  Object.assign(job, patch);
  if (FINISHED_STATES.includes(state) || state === 'failed') job.endedAt = nowIso();
  persist();
  push(job);
}

function listJobs() {
  load();
  return { jobs: jobs.map(shape).reverse(), ...dirInfo() };
}

// A job found mid-flight when the app starts was cut off by the last exit.
// It becomes paused, with the reason; the bytes are still in its .part files.
function reconcile() {
  load();
  let changed = false;
  for (const j of jobs) {
    if (ACTIVE_STATES.includes(j.state)) {
      j.state = 'paused';
      j.note = 'Sindri closed while this was downloading — Resume continues from where it stopped';
      changed = true;
    }
  }
  if (changed) persist();
}

// --- listing a repo --------------------------------------------------------

// GGUF files of a listing as pickable entries: a sharded model is one entry,
// an mmproj is marked as such. A name that is unsafe, too deep for the scan
// or has no size is returned in `skipped` with the reason — never dropped
// without a word.
function groupFiles(siblings) {
  const groups = new Map();
  const skipped = [];
  let other = 0;
  for (const s of Array.isArray(siblings) ? siblings : []) {
    const rf = s && s.rfilename;
    if (typeof rf !== 'string' || !/\.gguf$/i.test(rf)) { other++; continue; }
    const segs = safeRelPath(rf);
    if (!segs) { skipped.push({ path: rf, reason: 'a file name Windows cannot hold safely' }); continue; }
    if (segs.length > MAX_SEGMENTS) { skipped.push({ path: rf, reason: `nested ${segs.length - 1} folders deep — the model scan would not find it` }); continue; }
    const size = Number(s.size != null ? s.size : s.lfs && s.lfs.size);
    if (!Number.isFinite(size) || size <= 0) { skipped.push({ path: rf, reason: 'the listing gives no size for it' }); continue; }
    const hash = s.lfs && typeof s.lfs.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(s.lfs.sha256) ? s.lfs.sha256.toLowerCase() : null;
    const shard = rf.match(SHARD_RE);
    const key = shard ? rf.replace(SHARD_RE, '$3') : rf;
    const base = segs[segs.length - 1];
    let g = groups.get(key);
    if (!g) {
      g = {
        key, name: stripShardSuffix(base), folder: segs.slice(0, -1).join('/'),
        kind: /mmproj|projector/i.test(base) ? 'mmproj' : 'model',
        shardsDeclared: shard ? parseInt(shard[2], 10) : 1, files: [],
      };
      groups.set(key, g);
    }
    g.files.push({ path: rf, size, sha256: hash });
  }
  const out = [...groups.values()].map((g) => {
    g.files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      ...g,
      sizeBytes: g.files.reduce((n, f) => n + f.size, 0),
      complete: g.files.length === g.shardsDeclared,
      hashed: g.files.every((f) => f.sha256),
    };
  });
  out.sort((a, b) => (a.kind === b.kind ? a.sizeBytes - b.sizeBytes : a.kind === 'model' ? -1 : 1));
  return { groups: out, skipped, other };
}

// 'yes' every file is on disk at its size · 'partial' some are, or a .part
// exists · 'queued' a job holds it · 'no'.
function onDiskState(root, repo, group) {
  if (!root) return 'no';
  // A part 1 whose later part the repo does not ship (3.3.2): on disk when
  // every part name exists beside it — a part 2 linked to a table counts.
  if (!group.complete && group.shardsDeclared > 1 && group.files.length) {
    const p1 = destFor(root, repo, group.files[0].path);
    if (p1) {
      const names = [];
      for (let k = 1; k <= group.shardsDeclared; k++) names.push(splitParts.partName(p1, k));
      if (names.every((n) => n && fs.existsSync(n))) return 'yes';
    }
  }
  let present = 0;
  let partial = false;
  for (const f of group.files) {
    const dest = destFor(root, repo, f.path);
    if (!dest) continue;
    if (jobs.some((j) => !FINISHED_STATES.includes(j.state) && j.files.some((x) => samePath(x.dest, dest)))) return 'queued';
    try { if (fs.statSync(dest).size === f.size) { present++; continue; } } catch { /* not there */ }
    if (fs.existsSync(dest + PART)) partial = true;
  }
  if (present === group.files.length) return 'yes';
  return present || partial ? 'partial' : 'no';
}

async function fetchListing(repo) {
  let res;
  try {
    res = await fetch(`${config.baseUrl}/api/models/${repo}?blobs=true`, { headers: UA, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (e) {
    return { ok: false, reason: 'network', detail: `could not reach Hugging Face: ${describeError(e)}` };
  }
  // Hugging Face answers 401 both for a repo that does not exist and for one
  // that needs a login (live 2026-11-16), so the two cannot be told apart.
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    return { ok: false, reason: 'not-found', detail: `Hugging Face has no public repo "${repo}" (HTTP ${res.status}) — it does not exist, or it is private. Sindri sends no Hugging Face token.` };
  }
  if (!res.ok) return { ok: false, reason: 'http', detail: `Hugging Face answered HTTP ${res.status} for ${repo}` };
  let info;
  try { info = await res.json(); } catch (e) { return { ok: false, reason: 'bad-listing', detail: `the repo listing was not JSON: ${e.message}` }; }
  if (!info || typeof info.sha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(info.sha) || !Array.isArray(info.siblings)) {
    return { ok: false, reason: 'bad-listing', detail: 'the repo listing has no commit or no file list' };
  }
  const grouped = groupFiles(info.siblings);
  await attachTables(grouped.groups, repo, info.sha);
  return { ok: true, revision: info.sha, gated: !!info.gated, ...grouped };
}

// --- split models whose part 2 ships on its own (3.3.2) ----------------------
// ISTA-DASLab and Abiray ship each Qwen4 quant as part 1 of 2 and the n-gram
// table (part 2) once, in ngram/. groupFiles sees a part 1 with its part 2
// missing; the tables look like single-file models. Which file is a table is
// read from its header — the first 64 KB, by an HTTP Range request on the
// same click as the listing, Hugging Face only, no token — and only when the
// listing has a part 1 missing a part (hard rule 6, PRD §4.11).

// The first `config.peekBytes` of a repo file, or null on any failure (which
// reads as "not a table"). Redirects are followed by hand, as the transfer does.
async function peekHeader(repo, revision, rfilename) {
  const want = config.peekBytes;
  let url = `${config.baseUrl}/${repo}/resolve/${revision}/${rfilename.split('/').map(encodeURIComponent).join('/')}`;
  try {
    let res;
    for (let hop = 0; ; hop++) {
      res = await fetch(url, { headers: { ...UA, Range: `bytes=0-${want - 1}` }, redirect: 'manual', signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (res.status < 300 || res.status >= 400) break;
      const next = res.headers.get('location');
      if (res.body) await res.body.cancel().catch(() => {});
      if (!next || hop >= MAX_REDIRECTS) return null;
      url = new URL(next, url).href;
    }
    if ((res.status !== 206 && res.status !== 200) || !res.body) {
      if (res.body) await res.body.cancel().catch(() => {});
      return null;
    }
    // A server that ignores the range (200) sends the whole file: read what
    // is wanted and hang up.
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    while (n < want) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      n += value.length;
    }
    await reader.cancel().catch(() => {});
    return Buffer.concat(chunks).subarray(0, want);
  } catch (e) {
    console.error(`[model-download] header peek of ${repo}/${rfilename} failed: ${describeError(e)}`);
    return null;
  }
}

// Mark the repo's tables (kind 'table') and give each incomplete part 1 the
// tables that could complete it: the repo's own, and — when shaped exactly
// like one of those — any already on the library (a hard link costs nothing).
const KIND_ORDER = { model: 0, table: 1, mmproj: 2 };
async function attachTables(groups, repo, revision) {
  const incomplete = groups.filter((g) => g.kind === 'model' && !g.complete);
  if (!incomplete.length) return;
  for (const c of groups.filter((g) => g.kind === 'model' && g.complete && g.shardsDeclared === 1)) {
    const f = c.files[0];
    const buf = await peekHeader(repo, revision, f.path);
    const facts = buf ? gguf.readPartFacts(buf, { fileSize: f.size }) : null;
    if (facts && facts.splitNo != null && facts.splitNo >= 1) {
      c.kind = 'table';
      c.precision = facts.ngram ? facts.ngram.precision : null;
      c.ngram = !!facts.ngram;
      c.partFacts = facts;
    }
  }
  const repoTables = groups.filter((g) => g.kind === 'table');
  const root = downloadDir();
  let rootVol = null;
  try { if (root) rootVol = splitParts.volumeOf(root); } catch { /* unreadable: nothing on disk counts as the same drive */ }
  let onDisk = null;
  for (const g of incomplete) {
    const n = g.shardsDeclared;
    const have = new Set(g.files.map((f) => { const m = f.path.match(SHARD_RE); return m ? parseInt(m[1], 10) : 0; }));
    g.missingParts = [];
    for (let k = 1; k <= n; k++) if (!have.has(k)) g.missingParts.push(k);
    g.tables = [];
    g.pairable = false;
    g.defaultTable = null;
    if (g.missingParts.length !== 1 || !have.has(1)) continue;
    const k = g.missingParts[0];
    const fromRepo = repoTables.filter((t) => t.partFacts.splitNo + 1 === k && t.partFacts.splitCount === n);
    if (!fromRepo.length) continue;
    if (onDisk === null) {
      try { onDisk = splitParts.findTables(config.modelDirs()); } catch (e) { console.error('[model-download] reading the tables on disk failed:', e.message); onDisk = []; }
    }
    const diskRows = onDisk
      .filter((t) => fromRepo.some((rt) => splitParts.shapeIdentical(rt.partFacts, t.facts)))
      .map((t) => {
        let sameVolume = false;
        try { sameVolume = rootVol != null && splitParts.volumeOf(t.path) === rootVol; } catch { /* unreadable */ }
        return { source: 'disk', path: t.path, precision: t.facts.ngram ? t.facts.ngram.precision : null, sizeBytes: t.size, sameVolume, usedBy: t.usedBy.length };
      })
      .sort((a, b) => Number(b.sameVolume) - Number(a.sameVolume) || a.sizeBytes - b.sizeBytes);
    const repoRows = fromRepo
      .map((t) => ({ source: 'repo', key: t.key, path: t.files[0].path, precision: t.precision, sizeBytes: t.sizeBytes }))
      .sort((a, b) => a.sizeBytes - b.sizeBytes);
    g.missingFileNo = k;
    g.tables = [...diskRows, ...repoRows];
    g.pairable = true;
    // The default follows the PC's RAM (split-parts.preferredTable): over
    // 32 GB the Q8_0 table, otherwise the smallest; one on disk beats a download.
    const { row, reason } = splitParts.preferredTable([...diskRows.filter((t) => t.sameVolume), ...repoRows]);
    row.recommended = true;
    g.defaultTable = row.source === 'disk' ? { source: 'disk', path: row.path } : { source: 'repo', key: row.key };
    g.recommendReason = reason;
  }
  groups.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || a.sizeBytes - b.sizeBytes);
}

async function listRepo(input) {
  load();
  const repo = parseRepoId(input);
  if (!repo) return { ok: false, reason: 'bad-repo', detail: 'expected a Hugging Face repo — "publisher/name" or its huggingface.co address' };
  const listing = await fetchListing(repo);
  if (!listing.ok) return listing;
  const root = downloadDir();
  return {
    ok: true, repo, revision: listing.revision, gated: listing.gated,
    url: `https://huggingface.co/${repo}`,
    groups: listing.groups.map((g) => ({ ...g, onDisk: onDiskState(root, repo, g) })),
    skipped: listing.skipped, otherFiles: listing.other,
    ...dirInfo(),
  };
}

// --- starting, pausing, cancelling -----------------------------------------

// Free space for `needBytes` on the drive holding `root`, counting what the
// jobs already under way still have to write there.
function spaceCheck(root, needBytes, exceptJobId = null) {
  let free;
  let floor;
  try { free = config.freeBytes(root); floor = config.minFreeBytes(root); } catch (e) {
    return { ok: false, reason: 'no-space-reading', detail: `could not read the free space on ${root}: ${e.message}` };
  }
  const drive = path.parse(path.resolve(root)).root.toLowerCase();
  const committed = jobs
    .filter((j) => j.id !== exceptJobId && ACTIVE_STATES.includes(j.state) && path.parse(path.resolve(j.root)).root.toLowerCase() === drive)
    .reduce((n, j) => n + bytesRemaining(j), 0);
  if (free - committed - needBytes < floor) {
    return {
      ok: false, reason: 'no-space',
      detail: `${fmtBytes(needBytes)} to download, ${fmtBytes(free)} free on ${drive.replace(/\\$/, '')}`
        + (committed ? ` with ${fmtBytes(committed)} of it already spoken for by other downloads` : '')
        + `. ${disk.floorNote(root, fmtBytes(floor))}`,
    };
  }
  return { ok: true, free, floor };
}

// Queue the entries named by `keys` (from listRepo) of one repo. The listing
// is read again here: sizes, hashes and the commit come from Hugging Face at
// the moment of the click, not from what a page was showing.
// `tables` (3.3.2): for a part 1 whose part 2 the repo ships on its own,
// { [groupKey]: { source: 'repo', key } | { source: 'disk', path } } — one of
// the group's listed `tables`, re-checked against this fresh listing.
async function startDownload({ repo: input, keys, tables } = {}) {
  load();
  const repo = parseRepoId(input);
  if (!repo) return { ok: false, reason: 'bad-repo', detail: 'not a Hugging Face repo id' };
  if (!Array.isArray(keys) || !keys.length) return { ok: false, reason: 'nothing-picked', detail: 'no file was picked' };
  const root = downloadDir();
  if (!root) return { ok: false, reason: 'no-model-folder', detail: 'add a model folder on the Models page first — downloads go into it' };
  if (!fs.existsSync(root)) return { ok: false, reason: 'no-model-folder', detail: `the download folder ${root} is not there` };

  const listing = await fetchListing(repo);
  if (!listing.ok) return listing;
  const picked = [];
  const linkSpecs = []; // a part 1 + the table that becomes its missing part
  const pick = (g) => { if (!picked.includes(g)) picked.push(g); };
  for (const key of keys) {
    const g = listing.groups.find((x) => x.key === key);
    if (!g) return { ok: false, reason: 'not-in-repo', detail: `${key} is not in ${repo} any more — open the file list again` };
    if (!g.complete) {
      if (!g.pairable) {
        const missing = g.missingParts && g.missingParts.length ? ` and ships no part ${g.missingParts.join(', ')}` : '';
        return { ok: false, reason: 'incomplete-set', detail: `${g.name}: the repo holds ${g.files.length} of ${g.shardsDeclared} parts${missing} — an incomplete model is not downloaded` };
      }
      const choice = tables && tables[key];
      const t = choice && g.tables.find((x) => x.source === choice.source
        && (x.source === 'repo' ? x.key === choice.key : samePath(x.path, String(choice.path || ''))));
      if (!t) return { ok: false, reason: 'incomplete-set', detail: `${g.name} is part 1 of ${g.shardsDeclared}: pick the n-gram table to go with it` };
      if (t.source === 'disk' && !t.sameVolume) {
        return { ok: false, reason: 'other-volume', detail: `${path.basename(t.path)} is on another drive. A table is linked, not copied, and a link cannot cross drives: pick the repo's own table instead.` };
      }
      pick(g);
      if (t.source === 'repo') pick(listing.groups.find((x) => x.key === t.key));
      linkSpecs.push({ group: g, fileNo: g.missingFileNo, table: t });
      continue;
    }
    pick(g);
  }

  const files = [];
  for (const g of picked) {
    for (const f of g.files) {
      const dest = destFor(root, repo, f.path);
      if (!dest) return { ok: false, reason: 'unsafe-name', detail: `${f.path} would land outside ${root}` };
      const holder = jobs.find((j) => !FINISHED_STATES.includes(j.state) && j.files.some((x) => samePath(x.dest, dest)));
      if (holder) return { ok: false, reason: 'already-queued', detail: `${path.basename(dest)} is already in the downloads list (${holder.state})` };
      let state = 'pending';
      if (fs.existsSync(dest)) {
        const have = fs.statSync(dest).size;
        if (have !== f.size) {
          return { ok: false, reason: 'dest-exists', detail: `a different file is already at ${dest} (${have.toLocaleString()} bytes; Hugging Face's is ${f.size.toLocaleString()}) — delete it first` };
        }
        state = 'present'; // already on disk at the listed size: left alone
      }
      files.push({ path: f.path, size: f.size, sha256: f.sha256, dest, state });
    }
  }
  // The missing part's name, made at placement as a hard link to the table.
  const links = [];
  for (const s of linkSpecs) {
    const part1File = files.findIndex((f) => f.path === s.group.files[0].path);
    const dest = splitParts.partName(files[part1File].dest, s.fileNo);
    if (fs.existsSync(dest)) {
      return { ok: false, reason: 'dest-exists', detail: `a file is already at ${dest}. Sindri never overwrites a file: move or delete it first.` };
    }
    const targetFile = s.table.source === 'repo' ? files.findIndex((f) => f.path === s.table.path) : -1;
    links.push({
      fileNo: s.fileNo, dest, part1File,
      targetFile: targetFile >= 0 ? targetFile : null,
      target: targetFile >= 0 ? files[targetFile].dest : s.table.path,
      state: 'pending',
    });
  }
  if (files.every((f) => f.state === 'present') && !links.length) return { ok: false, reason: 'already-on-disk', detail: 'every picked file is already on disk at the size Hugging Face lists' };

  const need = files.filter((f) => f.state === 'pending').reduce((n, f) => n + f.size - Math.min(f.size, partSize(f)), 0);
  const space = spaceCheck(root, need);
  if (!space.ok) return space;

  const lead = picked.find((g) => g.kind === 'model') || picked[0];
  const job = {
    id: jobs.reduce((m, j) => Math.max(m, j.id), 0) + 1,
    repo, revision: listing.revision, gated: listing.gated, root,
    folder: path.join(root, ...repo.split('/')),
    name: lead.name + (picked.length > 1 ? ` + ${picked.length - 1} more` : ''),
    state: 'queued', error: null, note: null, createdAt: nowIso(), endedAt: null, files, links,
  };
  jobs.push(job);
  persist();
  push(job);
  pump();
  return { ok: true, job: shape(job) };
}

function findJob(id) {
  load();
  return jobs.find((j) => j.id === Number(id)) || null;
}

function pauseDownload(id) {
  const job = findJob(id);
  if (!job) return { ok: false, reason: 'no-such-job' };
  if (current && current.job === job) {
    current.intent = current.intent || 'pause';
    current.controller.abort();
    return { ok: true };
  }
  if (job.state === 'queued') { setState(job, 'paused', { note: null }); return { ok: true }; }
  return { ok: false, reason: 'not-running', detail: `this download is ${job.state}` };
}

function resumeDownload(id) {
  const job = findJob(id);
  if (!job) return { ok: false, reason: 'no-such-job' };
  if (!RESUMABLE_STATES.includes(job.state)) return { ok: false, reason: 'not-resumable', detail: `this download is ${job.state}` };
  if (!fs.existsSync(job.root)) return { ok: false, reason: 'no-model-folder', detail: `the download folder ${job.root} is not there` };
  const space = spaceCheck(job.root, bytesRemaining(job), job.id);
  if (!space.ok) return space;
  setState(job, 'queued', { error: null, note: null, endedAt: null });
  pump();
  return { ok: true };
}

// Remove a .part file; true when it is gone. Every stream on it has been
// awaited closed by the time this runs, so one attempt is the honest number:
// a file that still cannot be deleted is named in the job's row.
function removeFile(file) {
  try { fs.rmSync(file, { force: true }); } catch (e) { console.error(`[model-download] could not delete ${file}:`, e.message); }
  return !fs.existsSync(file);
}

// Delete what a job wrote: its .part files, then any folder it left empty.
// Files that were on disk before the job started are not its to remove, and
// a job that reached 'done' is never passed here.
function discardPartials(job) {
  const left = [];
  for (const f of job.files) {
    if (f.state === 'present' || f.state === 'placed') continue;
    if (!removeFile(f.dest + PART)) left.push(f.dest + PART);
    f.state = 'pending';
    f.received = 0;
  }
  const dirs = [...new Set(job.files.map((f) => path.dirname(f.dest)))].sort((a, b) => b.length - a.length);
  for (const d of [...dirs, job.folder, path.dirname(job.folder)]) {
    if (samePath(d, job.root)) continue;
    try { fs.rmdirSync(d); } catch { /* not empty, or already gone: both fine */ }
  }
  return left;
}

function cancelDownload(id) {
  const job = findJob(id);
  if (!job) return { ok: false, reason: 'no-such-job' };
  if (current && current.job === job) {
    current.intent = 'cancel';
    current.controller.abort();
    return { ok: true };
  }
  if (job.state === 'done' || job.state === 'cancelled') return { ok: false, reason: 'not-cancellable', detail: `this download is ${job.state}` };
  const left = discardPartials(job);
  setState(job, 'cancelled', { error: left.length ? `could not delete ${left.join(', ')}` : null, note: null });
  return { ok: true };
}

// Drop a finished row from the list. A paused or failed job is cancelled
// first, so a row never disappears while its partial files stay behind.
function dismissDownload(id) {
  const job = findJob(id);
  if (!job) return { ok: false, reason: 'no-such-job' };
  if (ACTIVE_STATES.includes(job.state)) return { ok: false, reason: 'still-running', detail: 'cancel it first' };
  if (RESUMABLE_STATES.includes(job.state)) discardPartials(job);
  jobs = jobs.filter((j) => j !== job);
  persist();
  return { ok: true };
}

// --- the transfer ----------------------------------------------------------

const { abortError, closed, sha256Of } = disk;

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(t); reject(abortError()); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function fileUrl(job, file) {
  return `${config.baseUrl}/${job.repo}/resolve/${job.revision}/${file.path.split('/').map(encodeURIComponent).join('/')}`;
}

// One attempt: ask for the file from `offset`, append what arrives to the
// .part file. Returns when the response ends; throws DownloadError (fatal =
// do not retry) or a network error. The caller re-reads the .part size, so
// a stream that ends early is simply the next attempt's starting point.
async function fetchInto(job, file, offset, signal, onBytes) {
  const part = file.dest + PART;
  const attempt = new AbortController();
  const relay = () => attempt.abort();
  signal.addEventListener('abort', relay, { once: true });
  let stalled = false;
  let stallTimer = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => { stalled = true; attempt.abort(); }, config.stallMs);
  };
  let ws = null;
  try {
    armStall();
    let url = fileUrl(job, file);
    let res;
    for (let hop = 0; ; hop++) {
      res = await fetch(url, {
        headers: { ...UA, ...(offset ? { Range: `bytes=${offset}-` } : {}) },
        redirect: 'manual', signal: attempt.signal,
      });
      if (res.status < 300 || res.status >= 400) break;
      const next = res.headers.get('location');
      if (res.body) await res.body.cancel().catch(() => {});
      if (!next) throw new DownloadError(`HTTP ${res.status} with no Location`);
      if (hop >= MAX_REDIRECTS) throw new DownloadError(`more than ${MAX_REDIRECTS} redirects`, { fatal: true });
      url = new URL(next, url).href;
    }

    const name = path.basename(file.dest);
    if (res.status === 401 || res.status === 403) {
      throw new DownloadError(job.gated
        ? `${job.repo} is a gated repo: Hugging Face wants its licence accepted and a login to download ${name} (HTTP ${res.status}). Sindri sends no token.`
        : `Hugging Face refused ${name} (HTTP ${res.status}) — the repo may have gone private or gated. Sindri sends no token.`, { fatal: true });
    }
    if (res.status === 404) throw new DownloadError(`${name} is not in ${job.repo} at the commit that was listed (HTTP 404)`, { fatal: true });
    if (res.status === 416) {
      // The range starts past the end: the .part is not a prefix of this file.
      if (res.body) await res.body.cancel().catch(() => {});
      removeFile(part);
      throw new DownloadError(`the server rejected a resume at byte ${offset} — starting ${name} again`);
    }
    if (res.status !== 200 && res.status !== 206) {
      if (res.body) await res.body.cancel().catch(() => {});
      throw new DownloadError(`HTTP ${res.status} for ${name}`);
    }
    if (!res.body) throw new DownloadError(`HTTP ${res.status} for ${name} with no body`);

    let writeAt = offset;
    if (res.status === 206) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
      if (!m) { await res.body.cancel().catch(() => {}); throw new DownloadError(`a 206 for ${name} with no usable Content-Range`); }
      if (Number(m[3]) !== file.size) {
        await res.body.cancel().catch(() => {});
        throw new DownloadError(`${name} is ${Number(m[3]).toLocaleString()} bytes on the server; the listing said ${file.size.toLocaleString()}`, { fatal: true });
      }
      if (Number(m[1]) !== offset) { await res.body.cancel().catch(() => {}); removeFile(part); throw new DownloadError(`asked for byte ${offset} of ${name}, was sent byte ${m[1]} — starting it again`); }
    } else {
      // 200: the whole file. On a resume that means the range was ignored,
      // and appending would corrupt the file — start it from zero.
      const len = Number(res.headers.get('content-length'));
      if (Number.isFinite(len) && len > 0 && len !== file.size) {
        await res.body.cancel().catch(() => {});
        throw new DownloadError(`${name} is ${len.toLocaleString()} bytes on the server; the listing said ${file.size.toLocaleString()}`, { fatal: true });
      }
      writeAt = 0;
    }

    fs.mkdirSync(path.dirname(part), { recursive: true });
    ws = fs.createWriteStream(part, writeAt > 0 ? { flags: 'r+', start: writeAt } : { flags: 'w' });
    let got = writeAt;
    onBytes(got);
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        got += chunk.length;
        armStall();
        if (got > file.size) { cb(new DownloadError(`the server sent more than the ${file.size.toLocaleString()} bytes ${name} should have`, { fatal: true })); return; }
        onBytes(got);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, ws, { signal: attempt.signal });
  } catch (e) {
    if (signal.aborted) throw abortError();
    if (stalled) throw new DownloadError(`no data for ${Math.round(config.stallMs / 1000)} s`);
    if (e && e.code === 'ENOSPC') throw new DownloadError(`the disk holding ${path.dirname(part)} is full`, { fatal: true });
    throw e;
  } finally {
    clearTimeout(stallTimer);
    signal.removeEventListener('abort', relay);
    if (ws) { ws.destroy(); await closed(ws); }
  }
}

// A file's .part, complete: resumed and retried until it holds file.size
// bytes, or the attempts stop making progress.
async function downloadFile(job, file, signal, onProgress) {
  const part = file.dest + PART;
  const name = path.basename(file.dest);
  let dry = 0;
  for (;;) {
    if (signal.aborted) throw abortError();
    let offset = partSize(file);
    if (offset > file.size) { removeFile(part); offset = 0; }
    file.received = offset;
    if (offset === file.size) return;
    let lastError = null;
    try {
      await fetchInto(job, file, offset, signal, (n) => { file.received = n; onProgress(); });
    } catch (e) {
      if (e.aborted || e.fatal) throw e;
      lastError = e;
    }
    const now = partSize(file);
    file.received = now;
    if (now === file.size) return;
    if (now > offset) dry = 0; else dry++;
    if (dry >= config.retryDelaysMs.length) {
      throw new DownloadError(`${name}: ${dry} attempts in a row without a byte — ${describeError(lastError)}. Resume tries again from ${fmtBytes(now)}.`, { fatal: true });
    }
    job.note = lastError ? `retrying ${name}: ${describeError(lastError)}` : null;
    onProgress(true);
    await sleepAbortable(dry ? config.retryDelaysMs[dry - 1] : 250, signal);
    job.note = null;
  }
}

// Hash a complete .part against the listing. A mismatch deletes it.
async function verifyFile(job, file, signal, onProgress) {
  const part = file.dest + PART;
  const name = path.basename(file.dest);
  if (partSize(file) !== file.size) throw new DownloadError(`${name}: ${partSize(file).toLocaleString()} bytes on disk, ${file.size.toLocaleString()} expected`);
  if (!file.sha256) return; // nothing to check against; the job row says so
  job.verifying = { file: name, done: 0, total: file.size };
  const got = await sha256Of(part, signal, (n) => { job.verifying.done += n; onProgress(); });
  job.verifying = null;
  if (got !== file.sha256) {
    // Say "deleted" only when it is: a scanner holding the bad file open
    // leaves it there at full size, and Resume would then skip the download
    // and fail this same check for ever.
    const gone = removeFile(part);
    file.received = 0;
    throw new DownloadError(`${name}: SHA-256 does not match Hugging Face's (${got.slice(0, 12)}… against ${file.sha256.slice(0, 12)}…). `
      + (gone ? 'The file was deleted — Resume downloads it again.' : `The bad file could not be deleted (another program has it open): delete ${path.basename(part)} by hand, then Resume.`), { fatal: true });
  }
}

async function runJob(job) {
  const controller = new AbortController();
  current = { job, controller, intent: null };
  const { signal } = controller;
  let lastPush = 0;
  let lastBytes = bytesDone(job);
  let lastT = Date.now();
  const onProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastPush < PROGRESS_EVERY_MS) return;
    const done = bytesDone(job);
    const dt = (now - lastT) / 1000;
    if (dt >= 0.3) {
      const inst = Math.max(0, done - lastBytes) / dt;
      job.bps = job.bps ? job.bps * 0.7 + inst * 0.3 : inst;
      lastBytes = done;
      lastT = now;
    }
    lastPush = now;
    push(job);
  };

  try {
    setState(job, 'downloading', { error: null, bps: 0 });
    for (const file of job.files) {
      // A file hashed before a pause is trusted again only while its .part is
      // still there at full size.
      if (file.state === 'verified' && partSize(file) !== file.size) file.state = 'pending';
      if (file.state !== 'pending') continue;
      if (job.state !== 'downloading') setState(job, 'downloading');
      await downloadFile(job, file, signal, onProgress);
      setState(job, 'verifying', { bps: 0 });
      await verifyFile(job, file, signal, onProgress);
      file.state = 'verified';
      file.received = undefined;
      persist();
    }
    // Every file is whole and checked. A missing part made from a table
    // (3.3.2) is first checked against part 1's header ON DISK — the listing
    // only matched the table's split — and then everything is named and
    // linked together, or nothing is (hard rule 7).
    const onDiskPath = (f) => (f.state === 'present' ? f.dest : f.dest + PART);
    for (const l of job.links || []) {
      if (l.state === 'placed') continue;
      const target = l.targetFile != null ? onDiskPath(job.files[l.targetFile]) : l.target;
      const tname = path.basename(l.target);
      if (!fs.existsSync(target)) {
        throw new DownloadError(`the n-gram table ${tname} is not there any more (${l.target}). Nothing was placed; the downloaded files wait as .part files.`, { fatal: true });
      }
      const p1 = job.files[l.part1File];
      const fit = splitParts.fits(gguf.readPartFacts(onDiskPath(p1)), gguf.readPartFacts(target), l.fileNo);
      if (!fit.ok) {
        throw new DownloadError(`${tname} does not fit ${path.basename(p1.dest)}: ${fit.reason} Nothing was placed; the downloaded files wait as .part files.`, { fatal: true });
      }
      if (fs.existsSync(l.dest)) throw new DownloadError(`${l.dest} appeared while this was downloading — nothing was overwritten`, { fatal: true });
    }
    const placed = [];
    const linked = [];
    try {
      for (const file of job.files) {
        if (file.state !== 'verified') continue;
        if (fs.existsSync(file.dest)) throw new DownloadError(`${file.dest} appeared while this was downloading — nothing was overwritten`, { fatal: true });
        fs.renameSync(file.dest + PART, file.dest);
        file.state = 'placed';
        placed.push(file);
      }
      for (const l of job.links || []) {
        if (l.state === 'placed') continue;
        const target = l.targetFile != null ? job.files[l.targetFile].dest : l.target;
        try {
          fs.linkSync(target, l.dest);
        } catch (e) {
          throw new DownloadError(`could not make ${path.basename(l.dest)} a link to the table ${path.basename(l.target)} (${e.code || 'error'}: ${e.message}). Nothing was placed.`, { fatal: true });
        }
        l.state = 'placed';
        linked.push(l);
      }
    } catch (e) {
      // Undo what this job named, so a failed job leaves only .part files.
      for (const l of linked) {
        try { fs.rmSync(l.dest, { force: true }); l.state = 'pending'; } catch (err) { console.error(`[model-download] could not remove the link ${l.dest}:`, err.message); }
      }
      for (const f of placed) {
        try { fs.renameSync(f.dest, f.dest + PART); f.state = 'verified'; } catch (err) { console.error(`[model-download] could not return ${f.dest} to .part:`, err.message); }
      }
      throw e;
    }
    persist();
    job.verifying = null;
    try { config.rescan(); } catch (e) { job.note = `downloaded; the model rescan failed: ${e.message} — press Rescan`; }
    setState(job, 'done', { bps: 0, error: null });
  } catch (e) {
    job.verifying = null;
    job.bps = 0;
    if (e && e.aborted) {
      if (current.intent === 'cancel') {
        const left = discardPartials(job);
        setState(job, 'cancelled', { error: left.length ? `could not delete ${left.join(', ')}` : null, note: null });
      } else {
        setState(job, 'paused', { note: null });
      }
    } else {
      console.error(`[model-download] job ${job.id} (${job.repo}) failed:`, e);
      setState(job, 'failed', { error: e && e.message ? e.message : String(e), note: null });
    }
  } finally {
    current = null;
    pump();
  }
}

// One download at a time, in the order they were queued.
function pump() {
  if (current) return;
  const next = jobs.find((j) => j.state === 'queued');
  if (next) runJob(next);
}

// Resolves once nothing is downloading (the gates wait on it).
async function idle() {
  while (current || jobs.some((j) => j.state === 'queued')) await new Promise((r) => setTimeout(r, 20));
}

// A clean exit stops the transfer where it is; the next start shows it paused.
function onAppQuit() {
  if (!current) return;
  current.intent = current.intent || 'pause';
  current.controller.abort();
}

function registerModelDownload({ reconcile: doReconcile = true } = {}) {
  if (doReconcile) reconcile();
  handle('model-download:repo:list', (e, repo) => listRepo(repo));
  handle('model-download:job:start', (e, spec) => startDownload(spec || {}));
  handle('model-download:job:pause', (e, id) => pauseDownload(id));
  handle('model-download:job:resume', (e, id) => resumeDownload(id));
  handle('model-download:job:cancel', (e, id) => cancelDownload(id));
  handle('model-download:job:dismiss', (e, id) => dismissDownload(id));
  handle('model-download:job:list', () => listJobs());
  handle('model-download:dir:set', (e, dir) => setDownloadDir(dir));
}

module.exports = {
  registerModelDownload, onAppQuit,
  listRepo, startDownload, pauseDownload, resumeDownload, cancelDownload, dismissDownload, listJobs,
  downloadDir, setDownloadDir,
  // pure pieces and seams, for the gate
  parseRepoId, safeSegment, safeRelPath, destFor, groupFiles, spaceCheck, reconcile, configure, idle,
  _reset: () => { jobs = []; loaded = false; current = null; },
  PART,
};
