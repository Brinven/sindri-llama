'use strict';
// Model discovery (M12) and removal (PRD §4.11). Folder scan + GGUF metadata +
// sharded-model grouping; the Hugging Face search; and deleting a model from
// disk (3.3.0, 2026-11-16 — the other half of taking over from LM Studio; the
// download half is model-download.js).

const fs = require('node:fs');
const path = require('node:path');
const { getDb, getSetting, setSetting } = require('./db');
const gguf = require('./gguf-meta');
const { stripShardSuffix, SHARD_RE } = require('./shared/model-names.js');
const { draftModelPathOf } = require('./shared/draft-flag.js');
const { holdersOf, describeHolders } = require('./file-holders');

function getModelDirs() {
  try { return JSON.parse(getSetting('model_dirs', '[]')); } catch { return []; }
}

function setModelDirs(dirs) {
  setSetting('model_dirs', JSON.stringify([...new Set(dirs)]));
  return getModelDirs();
}

function walkGgufs(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkGgufs(p, depth + 1, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith('.gguf')) out.push(p);
  }
  return out;
}

// Scan configured folders. Sharded GGUFs group as ONE model keyed on shard 1;
// mmproj/projector files are excluded from the model list (they are adjuncts).
function scanModels() {
  const db = getDb();
  const found = new Map(); // groupKey -> {path, shardCount}
  for (const dir of getModelDirs()) {
    for (const p of walkGgufs(dir)) {
      if (/mmproj|projector/i.test(path.basename(p))) continue;
      const key = gguf.firstShardPath(p);
      if (!found.has(key)) found.set(key, key);
    }
  }

  const now = new Date().toISOString();
  const upsert = db.prepare(`
    INSERT INTO models (path, sha_or_mtime, metadata_json, last_scanned)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      sha_or_mtime = excluded.sha_or_mtime,
      metadata_json = excluded.metadata_json,
      last_scanned = excluded.last_scanned
  `);

  const results = [];
  for (const p of found.keys()) {
    if (!fs.existsSync(p)) continue;
    const mtime = String(fs.statSync(p).mtimeMs);
    const existing = db.prepare('SELECT sha_or_mtime, metadata_json FROM models WHERE path = ?').get(p);
    let meta;
    // A row stored before 3.3.2 has no ngramBytesOwn / pleWidth (part 1's own
    // n-gram table bytes and width, header facts): read it once more. Otherwise the cached
    // header facts stand and the parts — which change without part 1's mtime
    // changing — are overlaid fresh.
    const cached = existing && existing.sha_or_mtime === mtime && existing.metadata_json ? JSON.parse(existing.metadata_json) : null;
    // Or one whose header was read by an older reading (headerRev, 3.5.1: the
    // quant names from id 27 up were wrong, and the stored row is what the
    // page shows).
    if (cached && 'ngramBytesOwn' in cached && 'pleWidth' in cached && cached.headerRev === gguf.HEADER_REV) {
      meta = gguf.refreshParts(p, cached);
    } else {
      gguf.clearCache();
      meta = gguf.getModelMeta(p);
      // A profile stores its model's quant when it is saved. When a fresh
      // reading names the quant differently, the profiles that launch this
      // file follow it, or the Profiles list keeps the old word until each
      // one is saved again.
      const was = existing && existing.metadata_json ? (JSON.parse(existing.metadata_json) || {}).quantName : null;
      if (meta && meta.quantName && was && was !== meta.quantName) {
        db.prepare('UPDATE profiles SET quant = ? WHERE lower(model_path) = lower(?) AND quant = ?').run(meta.quantName, p, was);
      }
    }
    // A GGUF that is not a model (imatrix calibration data, a LoRA adapter) is
    // not "metadata unreadable" — it is not a model, and listing it offers it
    // to every picker (2026-08-22: an imatrix file ended up as --model-draft).
    // Decided from the header, never the filename: real quants carry
    // "imatrix" in their names all the time.
    if (!meta && !isModelGguf(p)) {
      db.prepare('DELETE FROM models WHERE path = ?').run(p);
      continue;
    }
    upsert.run(p, mtime, meta ? JSON.stringify(meta) : null, now);
    results.push({ path: p, meta });
  }

  // Prune DB rows whose files vanished.
  for (const row of db.prepare('SELECT id, path FROM models').all()) {
    if (!found.has(row.path) || !fs.existsSync(row.path)) {
      db.prepare('DELETE FROM models WHERE id = ?').run(row.id);
    }
  }
  return listModels();
}

function listModels() {
  // profile_count: how many profiles launch this model — the picker badges it so
  // models with no profile yet stand out. Same exact-path predicate listProfiles
  // uses for its models join, so the two surfaces can't disagree.
  return getDb().prepare(`
    SELECT models.*,
           (SELECT COUNT(*) FROM profiles p WHERE p.model_path = models.path) AS profile_count
    FROM models ORDER BY path
  `).all().map((r) => {
    let meta = r.metadata_json ? JSON.parse(r.metadata_json) : null;
    // A split model's parts are read fresh (3.3.2): a Pair, a deleted link or
    // a swapped table changes them without touching part 1, so the stored
    // copy can be stale. A few stats per split model.
    if (meta && SHARD_RE.test(r.path)) meta = gguf.refreshParts(r.path, meta);
    const name = stripShardSuffix(path.basename(r.path));
    return {
      id: r.id,
      path: r.path,
      name,
      meta,
      kind: classifyModelKind(meta, name),
      hidden: !!r.hidden,
      profileCount: r.profile_count,
      lastScanned: r.last_scanned,
      splitCount: meta && meta.splitCount ? meta.splitCount : 1,
      missingParts: meta && Array.isArray(meta.missingParts) ? meta.missingParts : [],
      ngramTableBytes: meta && meta.ngramTableBytes ? meta.ngramTableBytes : 0,
    };
  });
}

// --- what the scan does not list, and why (3.3.2) ----------------------------
// The scan used to drop a GGUF that is not a model without a word: two Qwen4
// n-gram tables lay in the folder and nothing said why they were not listed.
// Every GGUF in the scanned folders is now either a listed model, a part or
// projector of one, or an entry here with its reason.

const statBig = (p) => { try { return fs.statSync(p, { bigint: true }); } catch { return null; } };
const fileId = (st) => `${st.dev}:${st.ino}`;

// The present parts of every listed model: path -> stat, and file id -> the
// part 1s whose models include that file (a hard-linked table can be part 2
// of several).
function listedParts() {
  const parts = new Map();
  const usersById = new Map();
  for (const r of getDb().prepare('SELECT path FROM models').all()) {
    const m = r.path.match(SHARD_RE);
    const n = m ? parseInt(m[2], 10) : 1;
    for (let i = 1; i <= n; i++) {
      const p = i === 1 ? r.path : r.path.replace(SHARD_RE, `-${String(i).padStart(5, '0')}-of-${m[2]}$3`);
      const st = statBig(p);
      if (!st) continue;
      parts.set(p.toLowerCase(), { path: p, st });
      if (i > 1) {
        const id = fileId(st);
        if (!usersById.has(id)) usersById.set(id, []);
        usersById.get(id).push(r.path);
      }
    }
  }
  return { parts, usersById };
}

const NOT_LISTED_REASON = {
  'split-part': (pr) => `part ${pr.splitNo + 1} of ${pr.splitCount} of a split model whose part 1 is not beside it — never loaded on its own.`,
  imatrix: () => 'importance-matrix calibration data the quantizer used — not a model.',
  adapter: () => 'a LoRA adapter — applied to a model with --lora, never loaded on its own.',
  'no-architecture': () => 'a GGUF with no architecture key — llama-server cannot load it as a model.',
  unreadable: (pr) => `could not be read as a GGUF (${pr.error}) — an unfinished or damaged file.`,
  model: () => 'a model the last scan has not seen — press Rescan.',
};

function listNotListed() {
  const { parts, usersById } = listedParts();
  const out = [];
  for (const dir of getModelDirs()) {
    for (const p of walkGgufs(dir)) {
      if (/mmproj|projector/i.test(path.basename(p)) || parts.has(p.toLowerCase())) continue;
      const st = statBig(p);
      if (!st) continue;
      const probe = gguf.probeGgufKind(p, { asIs: true });
      const users = (usersById.get(fileId(st)) || []).map((u) => ({ path: u, name: stripShardSuffix(path.basename(u)) }));
      let kind = probe.kind === 'model' ? 'not-scanned' : probe.kind;
      let reason;
      if (probe.kind === 'split-part' && probe.ngram) {
        kind = 'ngram-table';
        reason = `part ${probe.splitNo + 1} of ${probe.splitCount} of a split model: its n-gram table, not a model on its own.`
          + (users.length
            ? ` Used as part ${probe.splitNo + 1} by ${users.map((u) => u.name).join(', ')}.`
            : ' No model uses it yet — Pair it from a model that needs it, or delete it.');
      } else {
        reason = (NOT_LISTED_REASON[probe.kind] || (() => 'not a model.'))(probe);
      }
      const size = Number(st.size);
      out.push({ path: p, size, kind, reason, usedBy: users, freesBytes: st.nlink > 1n ? 0 : size });
    }
  }
  return out;
}

// The library's size with every file counted once — a table hard-linked into
// three models is one file (3.3.2). modelBytes: the listed models' parts;
// notListedBytes: the rest, less anything already counted.
function librarySummary() {
  const seen = new Set();
  let modelBytes = 0;
  for (const { st } of listedParts().parts.values()) {
    const id = fileId(st);
    if (seen.has(id)) continue;
    seen.add(id);
    modelBytes += Number(st.size);
  }
  const notListed = listNotListed();
  let notListedBytes = 0;
  for (const x of notListed) {
    const st = statBig(x.path);
    if (!st || seen.has(fileId(st))) continue;
    seen.add(fileId(st));
    notListedBytes += Number(st.size);
  }
  return { modelBytes, notListed: notListed.length, notListedBytes };
}

// 'drafter' | 'model' (2026-08-22). A companion drafter is a model GGUF —
// it belongs in the scan and in the --model-draft suggestions — but nobody
// profiles one on its own, so the picker hides the kind by default. Decided
// from the HEADER where there is one: the `*-assistant` family, the
// standalone-drafter architectures llama.cpp ships (dflash / dspark /
// eagle*), or a multi-token-prediction head small enough to be a head
// (≤ 8 layers). The filename is a fallback only for small or unreadable files
// — a 70B quant with "draft" in its name is a model.
const DRAFTER_ARCH = /(-assistant$|^dflash$|^dspark$|^eagle)/i;
const DRAFTER_NAME = /(^|[-_. ])(assistant|draft(?:er)?|dspark|dflash)([-_. ]|$)/i;
const DRAFTER_MAX_LAYERS = 8;
function classifyModelKind(meta, name) {
  if (meta) {
    if (meta.architecture && DRAFTER_ARCH.test(meta.architecture)) return 'drafter';
    if (meta.hasMtp && meta.numLayers != null && meta.numLayers <= DRAFTER_MAX_LAYERS) return 'drafter';
    if (DRAFTER_NAME.test(name || '') && meta.numLayers != null && meta.numLayers <= DRAFTER_MAX_LAYERS) return 'drafter';
    return 'model';
  }
  return DRAFTER_NAME.test(name || '') ? 'drafter' : 'model';
}

function setModelHidden(modelPath, hidden) {
  const key = gguf.firstShardPath(modelPath);
  const info = getDb().prepare('UPDATE models SET hidden = ? WHERE path = ?').run(hidden ? 1 : 0, key);
  return { ok: info.changes > 0, path: key, hidden: !!hidden };
}

function getModelByPath(p) {
  const key = gguf.firstShardPath(p);
  const row = getDb().prepare('SELECT * FROM models WHERE path = ?').get(key);
  if (row) {
    // The stored row's parts can be stale (3.3.2): overlay them fresh.
    const meta = row.metadata_json ? JSON.parse(row.metadata_json) : null;
    return { path: row.path, meta: meta ? gguf.refreshParts(row.path, meta) : null };
  }
  return { path: key, meta: gguf.getModelMeta(key) };
}

// Heal rows whose metadata failed to parse in an EARLIER session. Observed
// 2026-07-19: a scan ran 34 minutes before the hybrid-attention parser fix
// landed, leaving 29 "metadata unreadable" fossils that the fixed parser reads
// fine — and nothing re-tried them until a manual re-scan. Called at startup so
// a parser improvement heals old scan results automatically. Files that still
// fail stay null and keep showing "metadata unreadable" (honest, not sticky).
function healNullMetadata() {
  const db = getDb();
  const rows = db.prepare('SELECT id, path FROM models WHERE metadata_json IS NULL').all();
  let healed = 0;
  if (!rows.length) return { checked: 0, healed };
  gguf.clearCache();
  const upd = db.prepare('UPDATE models SET metadata_json = ?, sha_or_mtime = ?, last_scanned = ? WHERE id = ?');
  const now = new Date().toISOString();
  let pruned = 0;
  for (const r of rows) {
    try {
      if (!fs.existsSync(r.path)) continue; // prune is the scan's job, not ours
      const meta = gguf.getModelMeta(r.path);
      if (meta) {
        upd.run(JSON.stringify(meta), String(fs.statSync(r.path).mtimeMs), now, r.id);
        healed++;
      } else if (!isModelGguf(r.path)) {
        // Not a parser failure to retry — the file is not a model. Retrying it
        // at every startup forever is how a row becomes a fossil (lesson #11).
        db.prepare('DELETE FROM models WHERE id = ?').run(r.id);
        pruned++;
      }
    } catch { /* per-file: one unreadable file must not abort the sweep */ }
  }
  return { checked: rows.length, healed, pruned };
}

// Header says it is a model (or cannot say): true. Header says it is an imatrix
// file / adapter / has no architecture: false. Unreadable files stay "maybe a
// model" so the scan keeps its existing "metadata unreadable" behaviour for
// genuinely broken downloads rather than silently dropping them.
function isModelGguf(p) {
  const probe = gguf.probeGgufKind(p);
  return !probe.readable || probe.isModel;
}

// mmproj files live next to their model in practice (observed: always, so far).
// Given a model path, list sibling mmproj/projector .gguf files so the --mmproj
// field can offer them one-click instead of making the user hunt every time.
// Same name test the scanner uses to EXCLUDE them from the model list.
function findMmprojSiblings(modelPath) {
  try {
    const dir = path.dirname(String(modelPath));
    return fs.readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.gguf') && /mmproj|projector/i.test(n))
      .map((n) => {
        const p = path.join(dir, n);
        let sizeBytes = null;
        try { sizeBytes = fs.statSync(p).size; } catch { /* listed but unreadable — still offer it */ }
        return { path: p, name: n, sizeBytes };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// Draft-model siblings (v3.1, PRD §9.5 SD-1): companion drafters ship next to
// their model the same way mmproj files do (observed: Gemma4's *-assistant,
// 0.33 GB, its own GGUF). Same shape as findMmprojSiblings, different filename
// test — and a size cap, because a 20 GB file named "*-draft-*" is a model
// variant, not a drafter.
const DRAFTER_MAX_FRACTION = 0.3; // of the target's size; drafters are tiny
function findDraftSiblings(modelPath) {
  try {
    const dir = path.dirname(String(modelPath));
    const self = path.resolve(String(modelPath)).toLowerCase();
    let targetSize = null;
    try { targetSize = fs.statSync(modelPath).size; } catch { /* size cap degrades to name-only */ }
    return fs.readdirSync(dir)
      .filter((n) => n.toLowerCase().endsWith('.gguf'))
      .filter((n) => /assistant|draft/i.test(n))
      .filter((n) => !/mmproj|projector/i.test(n))
      .map((n) => {
        const p = path.join(dir, n);
        let sizeBytes = null;
        try { sizeBytes = fs.statSync(p).size; } catch { /* unreadable: excluded below */ }
        return { path: p, name: n, sizeBytes };
      })
      .filter((s) => path.resolve(s.path).toLowerCase() !== self)
      .filter((s) => s.sizeBytes != null &&
        (targetSize == null || s.sizeBytes <= targetSize * DRAFTER_MAX_FRACTION))
      // Header, not name: a `*-draft*.imatrix.gguf` passes the name test and the
      // size cap and is still not a model (2026-08-22). Unreadable stays offered
      // — the validator and the crash card will say so if it is chosen.
      .filter((s) => isModelGguf(s.path))
      .sort((a, b) => a.sizeBytes - b.sizeBytes); // smallest first — drafter cost matters
  } catch {
    return [];
  }
}

// Drafter suggestions for --model-draft (2026-08-22), best first. A browse
// dialog is what picked an imatrix calibration file as a drafter; the app
// already knows better — the scan has seen every companion head on disk and
// the profiles table knows which one each model family actually runs with.
//   1. sibling  — a drafter-named .gguf next to the model (findDraftSiblings)
//   2. family   — a drafter that OTHER profiles on the same architecture AND
//                 the same embedding width already use (the 26B-A4B assistant
//                 and the 12B assistant are both `gemma4-assistant`; the
//                 target's embedding width is what tells them apart)
//   3. arch     — used by profiles on the same architecture, other sizes
//   4. on-disk  — drafter-shaped files the scan knows whose architecture
//                 extends the target's (`gemma4` → `gemma4-assistant`)
// A target that carries its own MTP head gets tiers 1-3 only: it needs no
// drafter, and "drafters on disk" would be noise there. Every path is checked
// to exist and to be a model — a profile's own --model-draft may be the very
// mistake this exists to prevent.
const DRAFT_SUGGEST_MAX = 6;
// Tiers 2/3: what the profiles table says this family runs with, as
// draftPath -> { family, arch } counts. "Family" is arch + embedding width +
// layer count — two different 27Bs can share an architecture string and a
// width, and one's standalone drafter is trained against the other's hidden
// states for nothing.
function draftersByProfileUse(db, target) {
  const sameFamily = (meta) => meta.embeddingLength != null && meta.embeddingLength === target.embeddingLength &&
    meta.numLayers != null && meta.numLayers === target.numLayers;
  const tally = new Map();
  const rows = db.prepare(`
    SELECT p.args_json, m.metadata_json
    FROM profiles p LEFT JOIN models m ON m.path = p.model_path
  `).all();
  for (const r of rows) {
    let args, meta;
    try { args = JSON.parse(r.args_json || '{}'); meta = r.metadata_json ? JSON.parse(r.metadata_json) : null; } catch { continue; }
    // Profiles store canonical names; Sindri canonicalizes to the last long
    // alias, which is --model-draft on every build seen so far — the other
    // spelling is checked so a profile authored on an odd build still counts.
    const draft = draftModelPathOf(args);
    if (!draft || !meta || meta.architecture !== target.architecture) continue;
    const t = tally.get(draft) || { family: 0, arch: 0 };
    if (sameFamily(meta)) t.family++;
    else t.arch++;
    tally.set(draft, t);
  }
  return tally;
}

// Tier 4: drafter-shaped files the scan knows whose architecture extends the
// target's (`gemma4` -> `gemma4-assistant`), smallest first.
function draftersOnDisk(db, target) {
  return db.prepare('SELECT path, metadata_json FROM models WHERE metadata_json IS NOT NULL').all()
    .map((r) => { try { return { path: r.path, meta: JSON.parse(r.metadata_json) }; } catch { return null; } })
    .filter((m) => m && m.meta && m.meta.architecture && m.meta.architecture !== target.architecture &&
      m.meta.architecture.startsWith(target.architecture) &&
      (/-assistant$/.test(m.meta.architecture) || (m.meta.hasMtp && (m.meta.numLayers || 99) <= 8)))
    .sort((a, b) => (a.meta.sizeBytes || 0) - (b.meta.sizeBytes || 0));
}

function findDraftCandidates(modelPath) {
  if (!modelPath) return [];
  const db = getDb();
  let target;
  try { target = gguf.getModelMeta(modelPath); } catch { target = null; }
  const self = path.resolve(String(modelPath)).toLowerCase();
  const out = [];
  const seen = new Set([self]);
  const push = (p, why, detail) => {
    if (out.length >= DRAFT_SUGGEST_MAX || typeof p !== 'string' || !p) return;
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    try {
      if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) return;
      if (/mmproj|projector/i.test(path.basename(p))) return;
      if (!isModelGguf(p)) return;
      out.push({ path: p, name: path.basename(p), sizeBytes: fs.statSync(p).size, why, detail });
    } catch { /* unreadable: not offered */ }
  };

  for (const s of findDraftSiblings(modelPath)) push(s.path, 'sibling', 'found next to the model');

  // A target with its own MTP head drafts for itself; offering it other models'
  // drafters invites breaking a config that is already right. Siblings only —
  // a repo that ships a drafter beside such a model did so on purpose.
  if (target && target.hasMtp) return out;

  if (target && target.architecture) {
    const tally = draftersByProfileUse(db, target);
    const byCount = (k) => [...tally.entries()].filter(([, t]) => t[k] > 0).sort((a, b) => b[1][k] - a[1][k]);
    for (const [p, t] of byCount('family')) push(p, 'family', `used by ${t.family} profile${t.family === 1 ? '' : 's'} of this model family`);
    for (const [p, t] of byCount('arch')) push(p, 'arch', `used by ${t.arch} other ${target.architecture} profile${t.arch === 1 ? '' : 's'} (different size)`);
    for (const m of draftersOnDisk(db, target)) push(m.path, 'on-disk', `${m.meta.architecture}, ${m.meta.numLayers} layers — a companion drafter the scan found on disk`);
  }
  return out;
}

// --- delete a model from disk (PRD §4.11, 3.3.0) ----------------------------
// Permanent, on purpose (2026-11-16): a 30 GB file sent to the
// Recycle Bin frees nothing, and freeing the space is why a model is deleted.
// So the plan is the feature — it says exactly which files go, which profiles
// point at them and what else leaves with the folder, before anything does.

const lowerPath = (p) => path.resolve(String(p)).toLowerCase();
function isInside(p, dir) {
  const base = lowerPath(dir);
  return lowerPath(p).startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

// Every profile's file references: the model (as its first shard), the draft
// model and the mmproj.
function profileFileRefs() {
  return getDb().prepare('SELECT id, name, model_path, args_json FROM profiles').all().map((r) => {
    let args = {};
    try { args = JSON.parse(r.args_json || '{}') || {}; } catch { /* a corrupt row references nothing we can read */ }
    const modelPath = r.model_path || (typeof args['--model'] === 'string' ? args['--model'] : null);
    const model = modelPath ? lowerPath(gguf.firstShardPath(modelPath)) : null;
    const others = [];
    const draft = draftModelPathOf(args);
    if (draft) others.push(lowerPath(gguf.firstShardPath(draft)));
    if (typeof args['--mmproj'] === 'string' && args['--mmproj'].trim()) others.push(lowerPath(args['--mmproj']));
    return { id: r.id, name: r.name, model, others };
  });
}

const sizeOf = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };

// A file with its hard-link count (3.3.2). Deleting a name whose file has
// other names frees nothing: the bytes stay for the other names (a Qwen4
// n-gram table linked into several quants).
function withLinks(p) {
  const st = statBig(p);
  const size = st ? Number(st.size) : 0;
  const nlink = st ? Number(st.nlink) : 1;
  return { path: p, size, nlink, freed: nlink <= 1 };
}

// The other names of a shared file, in words: "part 2 of X (X-00002-of-00002.gguf)"
// for a listed model's part, the file name for anything else.
function otherNamesOf(p, exclude) {
  const st = statBig(p);
  if (!st) return [];
  const id = fileId(st);
  const names = [];
  const { parts } = listedParts();
  for (const { path: q, st: qs } of parts.values()) {
    if (fileId(qs) !== id || exclude.has(lowerPath(q))) continue;
    const m = q.match(SHARD_RE);
    names.push(m ? `part ${parseInt(m[1], 10)} of ${stripShardSuffix(path.basename(q))} (${path.basename(q)})` : path.basename(q));
  }
  for (const x of listNotListed()) {
    if (exclude.has(lowerPath(x.path)) || names.some((n) => n.includes(path.basename(x.path)))) continue;
    const xs = statBig(x.path);
    if (xs && fileId(xs) === id) names.push(path.basename(x.path));
  }
  return names;
}

function sharedWhy(p, exclude) {
  const names = otherNamesOf(p, exclude);
  return names.length
    ? `its bytes stay — it is also ${names.join(', ')}`
    : 'its bytes stay — it has another name outside the scanned folders';
}

// Why a delete cannot run right now: a sweep or queue measuring, or a
// profile that uses one of the files loaded.
function blockersFor(touchingIds, { residents, busy }) {
  const blockedBy = [];
  const busyNow = busy !== undefined ? busy : (() => { try { return require('./proxy').busyReason(); } catch { return null; } })();
  if (busyNow) blockedBy.push(busyNow.replace(/ — .*$/, ''));
  const live = residents !== undefined ? residents : (() => { try { return require('./supervisor').listResident(); } catch { return []; } })();
  for (const r of live) {
    if (touchingIds.has(r.profileId)) blockedBy.push(`${r.profileName} is ${r.state === 'running' ? 'loaded' : r.state} — stop it first`);
  }
  return blockedBy;
}

// A GGUF the scan does not list (an n-gram table, an imatrix file …), deleted
// on a plan of its own (3.3.2). Only a file listNotListed names, inside a
// scanned folder; its folder is left alone.
function planRemoveFile(p, opts) {
  const notFound = { ok: false, reason: 'unknown-model', detail: 'only a model the scan lists, or a file it names as not listed, can be deleted here — press Rescan' };
  const entry = listNotListed().find((x) => lowerPath(x.path) === lowerPath(p));
  if (!entry) return notFound;
  const root = getModelDirs().find((d) => isInside(entry.path, d));
  if (!root) return notFound;
  const file = withLinks(entry.path);
  const kept = file.freed ? [] : [{ path: entry.path, size: file.size, why: sharedWhy(entry.path, new Set([lowerPath(entry.path)])) }];
  const refs = profileFileRefs();
  const me = lowerPath(entry.path);
  const users = refs.filter((r) => r.model === me);
  const userIds = new Set(users.map((r) => r.id));
  const draftUsers = refs.filter((r) => !userIds.has(r.id) && r.others.includes(me));
  return {
    ok: true, kind: 'file', path: entry.path, name: path.basename(entry.path), root, folder: path.dirname(entry.path), removeFolder: false,
    files: [file], extras: [], kept, left: [],
    totalBytes: file.freed ? file.size : 0,
    profiles: users.map((r) => ({ id: r.id, name: r.name })),
    draftUsers: draftUsers.map((r) => ({ id: r.id, name: r.name })),
    blockedBy: blockersFor(new Set([...users, ...draftUsers].map((r) => r.id)), opts),
    backup: backupOf(entry.path),
  };
}

// What deleting this model would do. Read-only.
//   files       the model's own files (every shard on disk)
//   extras      what leaves with it when it was its folder's last model:
//               its projector (mmproj), and nothing else
//   kept        files left behind, each with why
//   left        names of whatever else is in that folder; none is touched
//   profiles    profiles that launch this model
//   draftUsers  profiles of OTHER models that use it as --model-draft
//   blockedBy   why it cannot be deleted right now (loaded, sweep running)
// `residents` and `busy` are injectable for the gate.
function planRemove(modelPath, { residents, busy } = {}) {
  if (typeof modelPath !== 'string' || !modelPath) return { ok: false, reason: 'no-model' };
  const key = gguf.firstShardPath(modelPath);
  const row = getDb().prepare('SELECT path FROM models WHERE path = ?').get(key);
  if (!row) return planRemoveFile(modelPath, { residents, busy });
  const root = getModelDirs().find((d) => isInside(key, d));
  if (!root) return { ok: false, reason: 'outside-model-folders', detail: `${key} is not inside a folder the Models page scans` };
  const files = gguf.shardSiblings(key).filter((p) => fs.existsSync(p)).map(withLinks);
  if (!files.length) return { ok: false, reason: 'already-gone', detail: `${key} is not on disk any more — press Rescan` };

  const mine = new Set(files.map((f) => lowerPath(f.path)));
  const refs = profileFileRefs();
  const users = refs.filter((r) => r.model && mine.has(r.model));
  const userIds = new Set(users.map((r) => r.id));
  const draftUsers = refs.filter((r) => !userIds.has(r.id) && r.others.some((o) => mine.has(o)));

  // What else leaves, and what stays. Sindri deletes a model's own files and
  // its projector, never another file: until 3.5.2 the last model of a folder
  // took every plain file beside it — a config.json, and just as readily
  // someone's notes or a dataset (review B1). A projector (mmproj) leaves
  // with the folder's LAST model — no other .gguf that is a model there (a
  // drafter counts: other profiles may run with it) — when no other profile
  // uses it and the folder holds no subfolder and no download in progress.
  // Whatever else is in that folder is named in `left` and stays, the folder
  // with it. The folder goes only when the delete empties it; the scan root
  // never goes, and nothing beside a model in the root is looked at.
  const folder = path.dirname(key);
  const extras = [];
  const kept = [];
  const left = [];
  let removeFolder = false;
  let entries = null;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { /* unreadable: nothing extra is touched, and the folder stays */ }
  const rest = (entries || []).filter((e) => !mine.has(lowerPath(path.join(folder, e.name))));
  const isProjector = (e) => e.isFile() && /\.gguf$/i.test(e.name) && /mmproj|projector/i.test(e.name);
  const otherModels = rest.filter((e) => e.isFile() && /\.gguf$/i.test(e.name) && !isProjector(e));
  if (entries && !otherModels.length && lowerPath(folder) !== lowerPath(root)) {
    const undisturbed = !rest.some((e) => !e.isFile() || /\.part$/i.test(e.name));
    for (const e of rest) {
      const p = path.join(folder, e.name);
      const usedBy = isProjector(e) ? refs.filter((r) => !userIds.has(r.id) && r.others.includes(lowerPath(p))) : [];
      if (usedBy.length) kept.push({ path: p, size: sizeOf(p), why: `used by ${usedBy.map((r) => r.name).join(', ')}` });
      else if (isProjector(e) && undisturbed) extras.push(withLinks(p));
      else left.push(e.isDirectory() ? e.name + path.sep : e.name);
    }
    left.sort();
    removeFolder = !kept.length && !left.length;
  }

  // A part shared with another model by a hard link loses this name only.
  for (const x of [...files, ...extras]) {
    if (!x.freed) kept.push({ path: x.path, size: x.size, why: sharedWhy(x.path, mine) });
  }
  const blockedBy = blockersFor(new Set([...users, ...draftUsers].map((r) => r.id)), { residents, busy });

  return {
    ok: true, kind: 'model', path: key, name: stripShardSuffix(path.basename(key)), root, folder, removeFolder,
    files, extras, kept, left,
    totalBytes: [...files, ...extras].reduce((n, f) => n + (f.freed === false ? 0 : f.size), 0),
    profiles: users.map((r) => ({ id: r.id, name: r.name })),
    draftUsers: draftUsers.map((r) => ({ id: r.id, name: r.name })),
    blockedBy,
    backup: backupOf(key),
  };
}

// The backup of this model, when there is one (3.4.0): the delete confirm
// says it can be brought back. From the backup index — a cache, so the
// settings file must still exist.
function backupOf(modelPath) {
  try {
    // A settings file on a drive or share known not to answer is not looked
    // at (backup-reach.js): the confirm then says nothing of a backup, as it
    // does while the backup drive is unplugged. A model can be recorded
    // twice, the older entry under a folder that is gone: the first entry
    // whose settings file is there is the backup.
    const reach = require('./backup-reach');
    const e = require('./backup-files').getIndex()
      .filter((x) => lowerPath(x.modelPath) === lowerPath(modelPath))
      .find((x) => reach.known(x.settingsFile) !== false && fs.existsSync(x.settingsFile));
    return e ? { settingsFile: e.settingsFile, backedUpAt: e.backedUpAt } : null;
  } catch (err) {
    console.error('[models] reading the backup index failed:', err.message);
    return null;
  }
}

// Why a file would not go, in words (3.3.1). Windows will not delete a file
// another program has open: Node reports that as EPERM/EBUSY "permission
// denied", which names neither the program nor what to do (2026-12-02: a delete
// failed so, on a GGUF that a backup program had open). The Restart Manager
// names a program holding an open handle; it cannot see a model a llama-server
// has loaded, because llama.cpp closes its handle once the file is
// memory-mapped, so that case is named in words.
function whyNotDeleted({ error, code, holders }) {
  const who = describeHolders(holders);
  if (who) {
    return `${who} has the file open. Close it there, or wait until it is done with the file (a backup program reads a large file for a long time — or leave the model folder out of the backup), then delete again.\n\n(${code || 'error'}: ${error})`;
  }
  if (['EPERM', 'EACCES', 'EBUSY'].includes(code)) {
    return `Windows refused to delete it, which usually means another program has it open or loaded: a backup or antivirus scan, LM Studio, or a llama-server that Sindri did not start. Close that program, then delete again.\n\n(${code}: ${error})`;
  }
  return error;
}

// What was confirmed against what would be deleted now (B1, 3.5.2). The page
// shows a plan and sends back what it listed — the files, and the profiles
// when their box was ticked. The plan is rebuilt at apply, and the delete
// goes ahead only when the two are the same: a projector that finished
// downloading, or a profile saved, between the confirm and the click used to
// be deleted unseen. Any difference refuses and names it; a delete that
// carries no list at all is refused too.
function confirmedMismatch(plan, { deleteProfiles, confirmedFiles, confirmedProfiles }) {
  if (!Array.isArray(confirmedFiles) || (deleteProfiles && !Array.isArray(confirmedProfiles))) {
    return { ok: false, reason: 'not-confirmed', detail: 'the request did not say which files were confirmed, so nothing was deleted' };
  }
  const now = [...plan.files, ...plan.extras].map((f) => f.path);
  const seen = new Set(confirmedFiles.map(lowerPath));
  const current = new Set(now.map(lowerPath));
  const notes = [];
  const added = now.filter((p) => !seen.has(lowerPath(p)));
  const gone = confirmedFiles.filter((p) => !current.has(lowerPath(p)));
  if (added.length) notes.push(`not in the list you confirmed: ${added.map((p) => path.basename(p)).join(', ')}`);
  if (gone.length) notes.push(`no longer part of it: ${gone.map((p) => path.basename(String(p))).join(', ')}`);
  if (deleteProfiles) {
    const seenIds = new Set(confirmedProfiles.map(Number));
    const nowIds = new Set(plan.profiles.map((p) => p.id));
    const newUsers = plan.profiles.filter((p) => !seenIds.has(p.id));
    const dropped = [...seenIds].filter((id) => !nowIds.has(id));
    if (newUsers.length) notes.push(`${newUsers.length === 1 ? 'a profile' : 'profiles'} not in the list you confirmed: ${newUsers.map((p) => p.name).join(', ')}`);
    if (dropped.length) notes.push(`${dropped.length} of the profiles you confirmed no longer ${dropped.length === 1 ? 'launches' : 'launch'} this model`);
  }
  if (!notes.length) return null;
  return {
    ok: false, reason: 'plan-changed',
    detail: `What this delete would remove changed after you confirmed it — ${notes.join('; ')}. Nothing was deleted. Delete again to see the list as it is now.`,
  };
}

// Delete what planRemove listed and the page confirmed. The plan is rebuilt
// here and must still be the one that was shown (confirmedMismatch). Stops at
// the first file that will not go and says which went.
function applyRemove({ path: modelPath, deleteProfiles = false, confirmedFiles, confirmedProfiles } = {}, opts = {}) {
  const plan = planRemove(modelPath, opts);
  if (!plan.ok) return plan;
  if (plan.blockedBy.length) return { ok: false, reason: 'in-use', detail: plan.blockedBy.join('; ') };
  const mismatch = confirmedMismatch(plan, { deleteProfiles, confirmedFiles, confirmedProfiles });
  if (mismatch) return mismatch;
  const deleted = [];
  let freedBytes = 0;
  let failed = null;
  for (const f of [...plan.files, ...plan.extras]) {
    try {
      fs.rmSync(f.path);
      deleted.push(f.path);
      if (f.freed !== false) freedBytes += f.size;
    } catch (e) {
      failed = { path: f.path, error: e.message, code: e.code || null, holders: holdersOf([f.path]) };
      break;
    }
  }
  let folderRemoved = false;
  if (!failed && plan.removeFolder) {
    try {
      fs.rmdirSync(plan.folder);
      folderRemoved = true;
      // the publisher folder, when that was its last repo
      const parent = path.dirname(plan.folder);
      if (lowerPath(parent) !== lowerPath(plan.root) && isInside(parent, plan.root)) {
        try { fs.rmdirSync(parent); } catch { /* still holds other repos */ }
      }
    } catch (e) {
      console.error(`[models] could not remove the emptied folder ${plan.folder}:`, e.message);
    }
  }
  gguf.clearCache();
  if (!fs.existsSync(plan.path)) getDb().prepare('DELETE FROM models WHERE path = ?').run(plan.path);
  let profilesDeleted = 0;
  if (!failed && deleteProfiles) {
    const { deleteProfile } = require('./profiles');
    for (const p of plan.profiles) { deleteProfile(p.id); profilesDeleted++; }
  }
  if (failed) {
    const detail = `${deleted.length} of ${plan.files.length + plan.extras.length} files were deleted, then ${path.basename(failed.path)} would not go.\n\n${whyNotDeleted(failed)}`;
    try {
      require('./main-errors').reportMainError('models delete',
        `${failed.path}: ${failed.code || '?'} ${failed.error}; holders: ${failed.holders === null ? 'lookup unavailable' : (describeHolders(failed.holders) || 'none found')}`,
        { notify: false });
    } catch (e) { console.error('[models] could not log the failed delete:', e.message); }
    return { ok: false, reason: 'delete-failed', deleted, freedBytes, code: failed.code, holders: failed.holders, detail };
  }
  return { ok: true, deleted, freedBytes, folderRemoved, profilesDeleted, name: plan.name };
}

// The delete's two ways in from the page (ipc.js). The plan asks the backup
// index whether the model can be brought back, and the delete tells the
// backup of every profile it removes: both look at the backup folder, so both
// ask first whether it answers (model-backup.js settle), and never fail for it.
async function backupSettle() {
  try { await require('./model-backup').settle(); } catch (e) { console.error('[models] asking after the backup folder failed:', e.message); }
}
async function planRemoveAsked(modelPath, opts) {
  await backupSettle();
  return planRemove(modelPath, opts);
}
async function applyRemoveAsked(spec, opts) {
  await backupSettle();
  return applyRemove(spec, opts);
}

// Hugging Face search (PRD §4.11): repos that carry GGUF files, most
// downloaded first. One call, on a click. A pasted huggingface.co address is
// searched by its repo id.
async function searchHuggingFace(query) {
  const raw = String(query || '').trim();
  const pasted = raw.match(/^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/?#]+\/[^/?#]+)/i);
  const q = pasted ? pasted[1] : raw;
  const url = `https://huggingface.co/api/models?search=${encodeURIComponent(q)}&filter=gguf&sort=downloads&direction=-1&limit=25`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, error: `HF API ${res.status}` };
    const rows = await res.json();
    return {
      ok: true,
      results: rows.map((r) => ({
        id: r.id,
        downloads: r.downloads,
        likes: r.likes,
        updated: r.lastModified,
        url: `https://huggingface.co/${r.id}`,
        downloadCommand: `hf download ${r.id}`,
      })),
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Pairing a split model's missing part (3.3.2) lives in split-parts.js; the
// Models page reaches it through this module's namespace.
function pairCandidates(modelPath) { return require('./split-parts').pairCandidates(modelPath); }
function pairPart({ path: modelPath, table } = {}) { return require('./split-parts').pair(modelPath, table); }

module.exports = {
  getModelDirs, setModelDirs, scanModels, listModels, getModelByPath,
  findMmprojSiblings, findDraftSiblings, findDraftCandidates, healNullMetadata, searchHuggingFace,
  classifyModelKind, setModelHidden, planRemove, applyRemove, planRemoveAsked, applyRemoveAsked,
  walkGgufs, pairCandidates, pairPart, listNotListed, librarySummary,
};
