'use strict';
// Split models whose later parts ship separately (3.3.2, PRD §4.11).
//
// Qwen4-35B-A3B ships as two parts: part 1 is the model, part 2 holds one
// tensor, the per-layer n-gram table (11.5 GB at IQ4_NL, 21.8 GB at Q8_0).
// unsloth puts a copy of the table beside every quant; ISTA-DASLab and Abiray
// ship it once, in `ngram/`, for the user to place as
// `<quant>-00002-of-00002.gguf` beside the part 1 they chose. llama.cpp has no
// flag for a separate table: the file name is the only way it finds part 2
// (b13042 help, 2026-12-07).
//
// Sindri places it with an NTFS HARD LINK: the table stays where it is, the
// part-2 name points at the same bytes, so one copy serves every quant on the
// drive, across repos. Never a copy (11–41 GB per quant), a move (the table
// would belong to one quant) or a symlink (admin or Developer Mode).
// Live 2026-12-07: unsloth's UD-Q4_K_M part 1 hard-linked with Abiray's
// IQ4_NL table loaded on b13042 and answered.
//
// Whether a file is a part, and whether it fits, is read from the headers —
// never from a file name (the imatrix lesson, CLAUDE.md §5).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gguf = require('./gguf-meta');
const { SHARD_RE } = require('./shared/model-names.js');
const { sameFile } = require('./disk-utils');

const config = { volumeOf: null, totalRamBytes: null };
const defaultVolumeOf = (p) => fs.statSync(p).dev;
// The gate's seams: a table "on another drive" without a second drive, and a
// PC of any RAM size. Only the keys given change.
function configure(opts = {}) {
  if ('volumeOf' in opts) config.volumeOf = opts.volumeOf || null;
  if ('totalRamBytes' in opts) config.totalRamBytes = opts.totalRamBytes || null;
}
const volumeOf = (p) => (config.volumeOf || defaultVolumeOf)(p);
const totalRamBytes = () => (config.totalRamBytes || os.totalmem)();

// Which table to offer first (2026-12-07). The table sits in
// system RAM, not on the card, and its precision trades RAM for answer
// quality — the Abiray card measured Q8_0 better on facts and called IQ4_NL
// the low-RAM fallback for 16–32 GB machines. So: more than 32 GB of RAM, the
// Q8_0 table (or, without one, the largest that is not 16/32-bit — a 41 GB
// BF16 is never the default); 32 GB or less, the smallest. A "32 GB" PC shows
// Windows ~31.7 GB and lands on the smaller table. Among tables of the chosen
// precision, one already on disk beats a download. `rows` are the eligible
// choices ({ precision, sizeBytes | size, source?, sameVolume? }).
const BIG_RAM_BYTES = 32 * 1024 ** 3;
const WIDE_PRECISION = /^(F16|BF16|F32|F64)$/;
function preferredTable(rows) {
  if (!rows || !rows.length) return { row: null, reason: null };
  const sz = (r) => (r.sizeBytes != null ? r.sizeBytes : r.size) || 0;
  const ram = totalRamBytes();
  const gb = Math.round(ram / 1024 ** 3);
  const big = ram > BIG_RAM_BYTES;
  let precision;
  if (big) {
    const narrow = rows.filter((r) => !WIDE_PRECISION.test(r.precision || ''));
    if (rows.some((r) => r.precision === 'Q8_0')) precision = 'Q8_0';
    else precision = [...(narrow.length ? narrow : rows)].sort((a, b) => sz(b) - sz(a))[0].precision;
  } else {
    precision = [...rows].sort((a, b) => sz(a) - sz(b))[0].precision;
  }
  const same = rows.filter((r) => r.precision === precision).sort((a, b) => Number(b.source !== 'repo') - Number(a.source !== 'repo') || sz(a) - sz(b));
  const row = same[0] || rows[0];
  const reason = big
    ? `this PC has ${gb} GB of RAM, so the ${row.precision || 'larger'} table — better answers. It sits in system RAM, not on the card; with 32 GB or less Sindri offers the smallest.`
    : `this PC has ${gb} GB of RAM, so the smallest table (${row.precision || 'smallest'}) — it sits in system RAM, not on the card. With more than 32 GB Sindri offers Q8_0 for better answers.`;
  return { row, reason };
}

const lower = (p) => path.resolve(String(p)).toLowerCase();

// The name part `fileNo` (1-based, as in the file names) of a model has, given
// its part 1.
function partName(part1Path, fileNo) {
  const key = gguf.firstShardPath(part1Path);
  const m = key.match(SHARD_RE);
  if (!m) return null;
  return key.replace(SHARD_RE, `-${String(fileNo).padStart(5, '0')}-of-${m[2]}$3`);
}

// Does `partFacts` complete `part1Facts` as its part `missingFileNo`? From
// the headers: position, same split, same total, the tensor counts adding up
// (exact for a two-part model), and the n-gram table's width. Each refusal is
// one sentence a person can act on.
function fits(part1Facts, partFacts, missingFileNo) {
  const no = (reason) => ({ ok: false, reason });
  if (!part1Facts) return no('the model\'s part 1 could not be read as a GGUF.');
  if (!partFacts) return no('this file could not be read as a GGUF.');
  if (part1Facts.splitNo !== 0 || !part1Facts.splitCount) return no('the model\'s part 1 does not say it is split into parts.');
  if (partFacts.splitNo == null || partFacts.splitNo < 1) return no('this file is not a later part of a split model.');
  const have = partFacts.splitNo + 1;
  if (have !== missingFileNo) return no(`this file is part ${have}; part ${missingFileNo} is the one missing.`);
  if (partFacts.splitCount !== part1Facts.splitCount) {
    return no(`this file belongs to a model split into ${partFacts.splitCount} parts; this model is split into ${part1Facts.splitCount}.`);
  }
  if (partFacts.splitTensorsCount !== part1Facts.splitTensorsCount) {
    return no(`this file belongs to a model of ${partFacts.splitTensorsCount} tensors; this model has ${part1Facts.splitTensorsCount}.`);
  }
  const sum = part1Facts.nTensors + partFacts.nTensors;
  if (part1Facts.splitCount === 2 ? sum !== part1Facts.splitTensorsCount : sum > part1Facts.splitTensorsCount) {
    return no(`the tensor counts do not add up: part 1 has ${part1Facts.nTensors}, this file ${partFacts.nTensors}, the model ${part1Facts.splitTensorsCount}.`);
  }
  if (partFacts.ngram) {
    if (part1Facts.pleWidth == null) return no('this file is an n-gram table, and this model has none.');
    const width = partFacts.ngram.dims[0];
    if (width !== part1Facts.pleWidth) return no(`the table's width is ${width}; this model expects ${part1Facts.pleWidth}.`);
  }
  return { ok: true };
}

// Two tables of the same shape: same tensor and dims, same split. A table on
// disk from another repo is offered for download only when it is shaped like
// one the repo ships, so a different model's table is never the default.
function shapeIdentical(a, b) {
  if (!a || !b || !a.ngram || !b.ngram) return false;
  return a.ngram.tensor === b.ngram.tensor
    && a.ngram.dims.length === b.ngram.dims.length
    && a.ngram.dims.every((d, i) => d === b.ngram.dims[i])
    && a.splitCount === b.splitCount
    && a.splitTensorsCount === b.splitTensorsCount;
}

// Every later part on the library (any name: an `ngram/` table, or the part 2
// of another model), one entry per file on disk — a hard-linked file has
// several names and is ONE file. `usedBy` is the part 1 of each model one of
// those names completes. Files the scan lists as models are part 1s and are
// not read again.
function findTables(dirs) {
  const { walkGgufs } = require('./models');
  let listed = new Set();
  try { listed = new Set(require('./db').getDb().prepare('SELECT path FROM models').all().map((r) => lower(r.path))); } catch { /* no DB: read every file */ }
  const byFile = new Map();
  for (const dir of dirs || []) {
    for (const p of walkGgufs(dir)) {
      if (/mmproj|projector/i.test(path.basename(p)) || listed.has(lower(p))) continue;
      let st;
      try { st = fs.statSync(p, { bigint: true }); } catch { continue; }
      const facts = gguf.readPartFactsCached(p);
      if (!facts || facts.splitNo == null || facts.splitNo < 1) continue;
      const id = `${st.dev}:${st.ino}`;
      let t = byFile.get(id);
      if (!t) {
        t = { path: p, names: [], size: Number(st.size), dev: String(st.dev), ino: String(st.ino), nlink: Number(st.nlink), facts, usedBy: [] };
        byFile.set(id, t);
      }
      if (!t.names.some((n) => lower(n) === lower(p))) t.names.push(p);
    }
  }
  for (const t of byFile.values()) {
    for (const n of t.names) {
      const m = n.match(SHARD_RE);
      if (!m || parseInt(m[1], 10) < 2) continue;
      const p1 = gguf.firstShardPath(n);
      if (fs.existsSync(p1)) t.usedBy.push(p1);
    }
    // The name to show: the table's own (e.g. ngram/…), not a part-2 alias.
    t.path = t.names.find((n) => !SHARD_RE.test(n)) || t.names[0];
  }
  return [...byFile.values()];
}

// Tables that could complete this model's missing part, best first. Only
// files split the same way are offered (and, for a model with an n-gram
// table, only n-gram tables) — a library full of other models' parts would
// otherwise bury the two that matter; those listed still carry `fit` with the
// reason when they do not fit.
function pairCandidates(part1Path) {
  const key = gguf.firstShardPath(String(part1Path || ''));
  if (!SHARD_RE.test(key)) return { ok: false, reason: 'not-split', detail: 'this model is one file, not split into parts' };
  const p1 = gguf.readPartFacts(key);
  if (!p1) return { ok: false, reason: 'unreadable', detail: `${path.basename(key)} could not be read as a GGUF` };
  const { missingParts } = gguf.refreshParts(key, {});
  if (!missingParts.length) return { ok: false, reason: 'nothing-missing', detail: 'every part of this model is on disk' };
  const missingFileNo = missingParts[0];
  let home;
  try { home = volumeOf(key); } catch { home = null; }
  const dirs = require('./models').getModelDirs();
  const candidates = findTables(dirs)
    .filter((t) => t.facts.splitCount === p1.splitCount && (p1.pleWidth == null || t.facts.ngram))
    .map((t) => {
      let sameVolume = false;
      try { sameVolume = home != null && volumeOf(t.path) === home; } catch { /* unreadable: not offered as same drive */ }
      return {
        path: t.path, names: t.names, size: t.size,
        precision: t.facts.ngram ? t.facts.ngram.precision : null,
        usedBy: t.usedBy, sameVolume, fit: fits(p1, t.facts, missingFileNo),
      };
    })
    .sort((a, b) => (Number(b.fit.ok && b.sameVolume) - Number(a.fit.ok && a.sameVolume)) || a.size - b.size);
  // The one to pick, by the PC's RAM (preferredTable), first in the list.
  const { row, reason } = preferredTable(candidates.filter((c) => c.fit.ok && c.sameVolume));
  if (row) {
    row.recommended = true;
    candidates.sort((a, b) => Number(!!b.recommended) - Number(!!a.recommended));
  }
  return { ok: true, path: key, missingFileNo, candidates, recommendReason: reason };
}

// Make `tablePath` this model's missing part, as a hard link. Never
// overwrites: a name already taken is refused, whatever is there.
function pair(part1Path, tablePath) {
  const key = gguf.firstShardPath(String(part1Path || ''));
  if (!SHARD_RE.test(key)) return { ok: false, reason: 'not-split', detail: 'this model is one file, not split into parts' };
  const tf = gguf.readPartFacts(String(tablePath || ''));
  if (!tf || tf.splitNo == null || tf.splitNo < 1) {
    return { ok: false, reason: 'no-fit', detail: `${path.basename(String(tablePath))} is not a later part of a split model` };
  }
  const fileNo = tf.splitNo + 1;
  const dest = partName(key, fileNo);
  if (fs.existsSync(dest)) {
    // An unreadable name is treated as a different file.
    if (sameFile(dest, tablePath)) return { ok: true, linked: dest, already: true };
    // The table is a part this model already has, while another part is the
    // one missing: say which, never "delete the part you have" (review
    // finding, 2026-12-07 — a 3-part model missing part 3, offered a part 2).
    const { missingParts } = gguf.refreshParts(key, {});
    if (missingParts.length && !missingParts.includes(fileNo)) {
      const why = fits(gguf.readPartFacts(key), tf, missingParts[0]).reason;
      return { ok: false, reason: 'no-fit', detail: `${path.basename(String(tablePath))} does not fit this model: ${why}` };
    }
    const destFits = fits(gguf.readPartFacts(key), gguf.readPartFacts(dest), fileNo).ok;
    return destFits
      ? { ok: false, reason: 'nothing-missing', detail: `this model already has its part ${fileNo} (${path.basename(dest)}). Sindri does not swap one table for another: delete that part first.` }
      : { ok: false, reason: 'dest-exists', detail: `a different file is already at ${dest}. Sindri never overwrites a file: move or delete it first.` };
  }
  try {
    if (volumeOf(tablePath) !== volumeOf(key)) {
      return { ok: false, reason: 'other-volume', detail: `${path.basename(String(tablePath))} is on another drive. A table is linked, not copied, and a link cannot cross drives: put the table on the model's drive, or download the repo's own table.` };
    }
  } catch (e) {
    return { ok: false, reason: 'link-failed', detail: e.message };
  }
  const fit = fits(gguf.readPartFacts(key), tf, fileNo);
  if (!fit.ok) return { ok: false, reason: 'no-fit', detail: `${path.basename(String(tablePath))} does not fit this model: ${fit.reason}` };
  try {
    fs.linkSync(tablePath, dest);
  } catch (e) {
    if (e.code === 'EXDEV') return { ok: false, reason: 'other-volume', detail: `a link cannot cross drives (${e.message})` };
    return { ok: false, reason: 'link-failed', detail: `${e.code || 'error'}: ${e.message}` };
  }
  gguf.clearCache();
  return { ok: true, linked: dest };
}

module.exports = { configure, volumeOf, totalRamBytes, preferredTable, partName, fits, shapeIdentical, findTables, pairCandidates, pair };
