'use strict';
// Model backup (PRD §4.19, 3.4.0): WHAT a backup holds and WHERE it goes.
//
// A backup of a model is its parts, the mmproj files beside it, and every file
// a profile of that model points at (drafter, chat template, any path-valued
// arg — AD-1: no hardcoded flag list), copied into a backup folder in the
// library's own publisher\repo\file layout, plus a settings file beside it
// that holds the profiles and a ready-to-paste llama-server command line.
// This module decides the set, the relative paths and the settings file; the
// copying is backup-jobs.js, the orchestration model-backup.js.
//
// Paths read back from a settings file are untrusted (hard rule 7's spirit):
// every relPath and linkOf passes safeBackupRel before anything uses it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getDb, getSetting, setSetting, safeJsonParse } = require('./db');
const gguf = require('./gguf-meta');
const { renameRetry } = require('./disk-utils');
const { stripShardSuffix } = require('./shared/model-names.js');
const { DRAFT_MODEL_FLAGS } = require('./shared/draft-flag.js');
const { isNetworkOrDevicePath, networkPathInProfile } = require('./shared/network-path.js');

const SETTINGS_SUFFIX = '.sindri-backup.json';
const FORMAT = 1;
const OUTSIDE = '_outside';
const SETTING_DIR = 'model_backup_dir';
const SETTING_INDEX = 'model_backups';
const WALK_DEPTH = 6;

const lower = (p) => path.resolve(String(p)).toLowerCase();
function isInside(p, dir) {
  const base = lower(dir);
  return lower(p).startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}
const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };

// --- untrusted relative paths ------------------------------------------------

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
function okSegment(seg) {
  if (typeof seg !== 'string' || !seg.length || seg.length > 255) return false;
  if (seg === '.' || seg === '..') return false;
  if (/[<>:"|?*\\/]/.test(seg) || /[. ]$/.test(seg) || RESERVED.test(seg)) return false;
  for (let i = 0; i < seg.length; i++) if (seg.charCodeAt(i) < 32) return false;
  return true;
}

// The segments of a relative path that stays inside whatever folder it is
// joined to, or null. A drive letter (`:`), a UNC or rooted path (an empty
// first segment), `.`/`..` steps and reserved device names are refused. A
// name with `..` inside it ("v1..5") is a name, not a step.
function safeBackupRel(relPath) {
  if (typeof relPath !== 'string' || !relPath.length || relPath.length > 1000) return null;
  const segs = relPath.split(/[\\/]/);
  return segs.every(okSegment) ? segs : null;
}

// `base` joined with a relPath that passed safeBackupRel, checked to resolve
// inside `base`. Null when it would not.
function resolveInside(base, relPath) {
  const segs = safeBackupRel(relPath);
  if (!segs) return null;
  const root = path.resolve(base);
  const p = path.resolve(root, ...segs);
  // A drive root resolves with its separator already on ("O:\"): adding
  // another made every backup into O:\ itself fail (final review, 2026-12-08).
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return p.length > prefix.length && p.toLowerCase().startsWith(prefix.toLowerCase()) ? p : null;
}

// --- the files a profile points at -------------------------------------------

const isAbsPath = (s) => /^[A-Za-z]:[\\/]/.test(s) || /^\\\\[^\\]/.test(s);

// Every absolute path to an existing file or folder in a profile's args and
// unrecognized bucket, whatever the flag. Case is kept.
function pathArgsOf(args, unrecognized) {
  const files = [];
  const dirs = [];
  const seen = new Set();
  const visit = (flag, v) => {
    if (v == null) return;
    if (Array.isArray(v)) { v.forEach((x) => visit(flag, x)); return; }
    if (typeof v === 'object') { Object.values(v).forEach((x) => visit(flag, x)); return; }
    if (typeof v !== 'string') return;
    const s = v.trim();
    if (!s || !isAbsPath(s) || seen.has(lower(s))) return;
    let st;
    try { st = fs.statSync(s); } catch { return; }
    seen.add(lower(s));
    if (st.isDirectory()) dirs.push({ flag, path: s });
    else if (st.isFile()) files.push({ flag, path: s });
  };
  for (const [flag, v] of Object.entries(args || {})) visit(flag, v);
  for (const u of unrecognized || []) visit('(unrecognized)', u);
  return { files, dirs };
}

// --- where a file goes in the backup -----------------------------------------

// Inside a model folder: its path relative to that folder (the library's own
// publisher\repo\file layout). Outside every one: _outside\<parent>\<file>,
// with a short hash of the source path when another source already holds that
// name. `taken` maps lowercased relPath -> lowercased source path, and is
// filled as names are handed out.
function relPathFor(absPath, modelDirs, taken = new Map()) {
  const root = (modelDirs || []).find((d) => isInside(absPath, d)) || null;
  if (root) return { relPath: path.relative(path.resolve(root), path.resolve(absPath)), root };
  const src = lower(absPath);
  let parent = path.basename(path.dirname(path.resolve(absPath)));
  if (!okSegment(parent)) parent = 'files';
  let relPath = path.join(OUTSIDE, parent, path.basename(absPath));
  const owner = taken.get(relPath.toLowerCase());
  if (owner && owner !== src) {
    const h = crypto.createHash('sha1').update(src).digest('hex').slice(0, 8);
    const ext = path.extname(relPath);
    relPath = `${relPath.slice(0, relPath.length - ext.length)}-${h}${ext}`;
  }
  taken.set(relPath.toLowerCase(), src);
  return { relPath, root: null };
}

// --- the set ------------------------------------------------------------------

// The profiles that launch this model (its first shard), read now.
function profilesOf(modelPath) {
  const key = lower(gguf.firstShardPath(String(modelPath || '')));
  return require('./profiles').listProfiles()
    .filter((p) => p.modelPath && lower(gguf.firstShardPath(p.modelPath)) === key);
}

// Everything a backup of this model holds. `taken` (see relPathFor) lets the
// caller hand out _outside names that do not clash with the backup's own.
function collectBackupSet(modelPath, { taken = new Map() } = {}) {
  const models = require('./models');
  const dirs = models.getModelDirs();
  const key = gguf.firstShardPath(String(modelPath || ''));
  // 3.5.3, review B7: a backup records where each file came from and what its
  // profiles point at, and a settings file that names a network or device
  // path is one Sindri refuses to read (unreadableIn). So a model on a
  // share, or with a profile that points at one, is not backed up — said
  // here, before anything is copied, and for a model on a share before the
  // share is looked at. (A profile's own path may have been: the Profiles
  // page asks whether each profile's files exist, and the user typed those.)
  if (isNetworkOrDevicePath(key)) {
    return { ok: false, reason: 'network-path', detail: `${path.basename(key)} is on a network or device path (${shownPath(key)}), and Sindri does not back up a model from one. Map the share to a drive letter and add that as the model folder, then back up again. Nothing was copied.` };
  }
  const row = getDb().prepare('SELECT path FROM models WHERE path = ?').get(key);
  if (!row) return { ok: false, reason: 'unknown-model', detail: `${path.basename(key)} is not a model the scan lists — press Rescan` };
  const root = dirs.find((d) => isInside(key, d));
  if (!root) return { ok: false, reason: 'outside-model-folders', detail: `${key} is not inside a folder the Models page scans` };
  const profiles = profilesOf(key);
  const bad = unreadableIn({ profiles });
  if (bad) {
    return bad.reason === 'unsafe-path'
      ? { ok: false, reason: 'network-path', detail: `${bad.what}, and Sindri does not back up a model whose profile points at one — ${NETWORK_PATH_ADVICE}, then back up again. Nothing was copied.` }
      : { ok: false, reason: 'bad-shape', detail: `${bad.what}, and a backup's settings file may not hold that. Nothing was copied.` };
  }

  const files = [];
  const skipped = [];
  const seen = new Set();
  const add = (p, role) => {
    if (seen.has(lower(p))) return true;
    const { relPath } = relPathFor(p, dirs, taken);
    if (!safeBackupRel(relPath)) {
      skipped.push({ path: p, why: 'its name cannot be stored safely in a backup' });
      return false;
    }
    seen.add(lower(p));
    files.push({ path: p, role, relPath });
    return true;
  };

  const shards = gguf.shardSiblings(key).filter(exists);
  if (!shards.length) return { ok: false, reason: 'already-gone', detail: `${path.basename(key)} is not on disk any more — press Rescan` };
  shards.forEach((p, i) => {
    let role = 'model';
    if (i > 0) {
      let facts = null;
      try { facts = gguf.readPartFacts(p); } catch { /* unreadable part: still a part */ }
      // gguf-meta names the table tensor's facts `ngram` (3.3.2).
      role = facts && facts.ngram ? 'table' : 'part';
    }
    add(p, role);
  });
  if (!files.length || files[0].role !== 'model') {
    return { ok: false, reason: 'unsafe-name', detail: `${path.basename(key)}: its name cannot be stored safely in a backup` };
  }
  // A table part is often a hard link to the table under its own name (the
  // ngram\ copy a repo ships, 3.3.2). That name comes along — it costs a link,
  // and it is the name Pair offers the next quant.
  const tableParts = files.filter((f) => f.role === 'table');
  if (tableParts.length) {
    let groups = [];
    try { groups = require('./split-parts').findTables(dirs); } catch (e) { console.error('[backup] reading the tables on disk failed:', e.message); }
    for (const t of tableParts) {
      const g = groups.find((x) => x.names.some((nm) => lower(nm) === lower(t.path)));
      for (const nm of g ? g.names : []) add(nm, 'table');
    }
  }
  for (const s of models.findMmprojSiblings(key)) add(s.path, 'mmproj');

  for (const p of profiles) {
    const { files: pf, dirs: pd } = pathArgsOf(p.args, p.unrecognized);
    for (const f of pf) {
      if (DRAFT_MODEL_FLAGS.includes(f.flag)) {
        for (const s of gguf.shardSiblings(gguf.firstShardPath(f.path)).filter(exists)) add(s, 'drafter');
      } else {
        add(f.path, f.flag === '--mmproj' ? 'mmproj' : 'file');
      }
    }
    for (const x of pd) {
      if (!skipped.some((s) => lower(s.path) === lower(x.path))) {
        skipped.push({ path: x.path, why: `${x.flag} points at a folder, which is not backed up` });
      }
    }
  }

  const segs = files[0].relPath.split(/[\\/]/);
  return {
    ok: true,
    model: {
      path: key, name: stripShardSuffix(path.basename(key)).replace(/\.gguf$/i, ''), root, relPath: files[0].relPath,
      hfRepo: segs.length >= 3 ? `${segs[0]}/${segs[1]}` : null,
    },
    files, profiles, skipped,
  };
}

// --- the command line ---------------------------------------------------------

// The registry of the build the profile was authored on when it is installed,
// else the active build's; [] when neither has one.
function registryFor(shape) {
  try {
    const all = require('./builds').listBuilds();
    let b = shape.buildVersion ? all.find((x) => x.version === shape.buildVersion) : null;
    if (!b) {
      const id = Number(getSetting('active_build_id', ''));
      b = all.find((x) => x.id === id) || null;
    }
    return b ? require('./flag-registry').loadRegistry(b.id) : [];
  } catch (e) {
    console.error('[backup] reading a registry for the command line failed:', e.message);
    return [];
  }
}

// A llama-server command line for a profile, for a person to paste (G2). Args
// the registry does not know are written as `name value`, never dropped; the
// unrecognized bucket goes in verbatim (AD-4). Sindri's own injections
// (-lv, --cache-ram, --port) are not part of it. The writing is arg-parser's
// generateEveryArg, shared with the llama-swap export since 3.5.4: this file
// had its own copy until then, quoting included, and that copy wrote a folder
// ending in a backslash so that its closing quote was read as part of it.
function commandLineFor(shape) {
  const { generateEveryArg } = require('./arg-parser');
  const parsed = {
    args: shape.args || {}, order: shape.order || null,
    boolAliases: shape.boolAliases || {}, unrecognized: shape.unrecognized || [],
  };
  return ['llama-server', generateEveryArg(parsed, registryFor(shape)).line].filter(Boolean).join(' ');
}

// A profile as the settings file keeps it (spec: profiles[]).
function profileEntry(shape) {
  return {
    name: shape.name,
    sindriProfileId: shape.id,
    deletedInSindriAt: null,
    args: shape.args || {},
    order: shape.order || null,
    boolAliases: shape.boolAliases || {},
    unrecognized: shape.unrecognized || [],
    restartOnCrash: !!shape.restartOnCrash,
    proxyEnabled: !!shape.proxyEnabled,
    proxyRoute: shape.proxyRoute || null,
    proxyPinned: !!shape.proxyPinned,
    companion: !!shape.companion,
    buildVersionAuthored: shape.buildVersion || null,
    commandLine: commandLineFor(shape),
  };
}

// --- what Sindri will not read back (3.5.3, review B7) --------------------------

// A settings file is someone else's file until proven otherwise: copied from
// another drive, downloaded, edited. Two kinds of value in it are later
// handed to the disk — where a file came from (a restore asks whether that
// place still exists), and anything in a profile's args or unrecognized
// bucket (AD-1: any flag may carry a path, and the list marks, the Profiles
// page and a launch all open what a profile points at). Two things about
// them make a file one Sindri will not use:
//
//   unsafe-path  a string there is a network or device path
//                (shared/network-path.js): asking whether it exists is
//                enough to contact the host.
//   bad-shape    a value there is not what Sindri writes — text for an
//                original place; text, a number or true/false for a flag, or
//                a list of those (a repeated flag), or a list of such lists
//                (a repeated flag of several values); `{ tokens: [text…],
//                reason, hint }` for a bucket entry. This is not tidiness:
//                Node's file functions take an object shaped like a URL
//                where a path belongs, and turn { protocol: 'file:',
//                hostname: 'host', pathname: '/share/x' } into
//                \\host\share\x. JSON can carry one, and no check of strings
//                sees it (a second reader found this, 2026-12-15).
//
// This returns the first such thing as { reason, what }, or null. The reader
// refuses a file that has one and the writer never writes one: a file Sindri
// wrote and then would not read drops out of every list, and the copies it
// records lose the protection of being recorded (clashFor).
const isPlain = (v) => v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const isFlagValue = (v) => isPlain(v) || (Array.isArray(v) && v.every((x) => isPlain(x) || (Array.isArray(x) && x.every(isPlain))));
const isBucketEntry = (u) => !!u && typeof u === 'object' && !Array.isArray(u)
  && Array.isArray(u.tokens) && u.tokens.every((t) => typeof t === 'string')
  && Object.entries(u).every(([k, v]) => k === 'tokens' || isPlain(v));
const shownPath = (s) => String(s).trim().slice(0, 160);
const NETWORK_PATH_ADVICE = 'map the share to a drive letter, or point the profile at a file on this PC';

function unreadableIn(doc) {
  for (const f of doc.files || []) {
    if (!f) continue;
    const where = `the original place of ${String(f.relPath).slice(0, 80)}`;
    if (f.originalPath != null && typeof f.originalPath !== 'string') return { reason: 'bad-shape', what: `${where} is not text` };
    if (isNetworkOrDevicePath(f.originalPath)) return { reason: 'unsafe-path', what: `${where} is a network or device path (${shownPath(f.originalPath)})` };
  }
  for (const p of doc.profiles || []) {
    if (!p) continue;
    const who = `the profile "${String(p.name).slice(0, 60)}"`;
    const net = networkPathInProfile(p);
    if (net) return { reason: 'unsafe-path', what: `a path in ${who} is a network or device path (${shownPath(net)})` };
    const flag = Object.keys(p.args || {}).find((k) => !isFlagValue(p.args[k]));
    if (flag !== undefined) return { reason: 'bad-shape', what: `${who} holds a value for ${String(flag).slice(0, 60)} that is not text, a number, true or false, or a list of those` };
    if (p.unrecognized != null && !(Array.isArray(p.unrecognized) && p.unrecognized.every(isBucketEntry))) {
      return { reason: 'bad-shape', what: `${who} has an unrecognized bucket that is not a list of text tokens` };
    }
  }
  return null;
}

// --- the settings file --------------------------------------------------------

function settingsPathFor(backupDir, model) {
  return path.join(backupDir, path.dirname(model.relPath), stripShardSuffix(model.name).replace(/\.gguf$/i, '') + SETTINGS_SUFFIX);
}

// A settings file is a backup only where the backup wrote it: beside its
// model's copy, under the model's name (3.5.10). Anywhere else in the backup
// folder it is a copy of one — in the folder a NAS keeps deleted files in, in
// the Recycle Bin of a drive whose root is the backup folder, in a snapshot,
// or moved by hand — and the paths in it still name the files of the backup
// in its place. Restore… listed such a file as a second backup of its model,
// and a later backup of the model wrote to it. The file's own record is asked
// where it belongs, so no list of folder names is kept here.
function settingsInPlace(backupDir, file, doc) {
  const files = doc && Array.isArray(doc.files) ? doc.files : [];
  const me = files.find((f) => f && f.role === 'model') || files[0];
  if (!me || typeof me.relPath !== 'string') return false;
  return lower(file) === lower(settingsPathFor(backupDir, { relPath: me.relPath, name: path.basename(me.relPath) }));
}

const SHA_RE = /^[0-9a-f]{64}$/;

function readSettings(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { ok: false, reason: 'unreadable', detail: `could not read ${path.basename(file)}: ${e.code || e.message}` };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch (e) {
    return { ok: false, reason: 'unreadable', detail: `${path.basename(file)} is not valid JSON (${e.message})` };
  }
  if (!doc || typeof doc !== 'object' || typeof doc.sindriBackup !== 'number') {
    return { ok: false, reason: 'bad-shape', detail: `${path.basename(file)} is not a Sindri backup settings file` };
  }
  if (doc.sindriBackup > FORMAT) {
    return { ok: false, reason: 'newer-format', detail: `${path.basename(file)} was written by a newer Sindri (format ${doc.sindriBackup}); this one reads format ${FORMAT}` };
  }
  if (!Array.isArray(doc.files) || !doc.files.length || !Array.isArray(doc.profiles)) {
    return { ok: false, reason: 'bad-shape', detail: `${path.basename(file)} lists no files` };
  }
  for (const f of doc.files) {
    if (!f || typeof f !== 'object') return { ok: false, reason: 'bad-shape', detail: `${path.basename(file)} has a broken file entry` };
    if (!safeBackupRel(f.relPath)) return { ok: false, reason: 'unsafe-path', detail: `${path.basename(file)} names a file outside the backup folder: ${String(f.relPath).slice(0, 120)}` };
    if (f.linkOf != null && !safeBackupRel(f.linkOf)) return { ok: false, reason: 'unsafe-path', detail: `${path.basename(file)} links to a file outside the backup folder: ${String(f.linkOf).slice(0, 120)}` };
    if (typeof f.size !== 'number' || !SHA_RE.test(String(f.sha256))) return { ok: false, reason: 'bad-shape', detail: `${path.basename(file)}: ${f.relPath} has no size or SHA-256` };
  }
  // One hand-edited entry must make this file unreadable, not break every
  // reader of the list (final review, 2026-12-08).
  for (const p of doc.profiles) {
    if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name || (p.args != null && typeof p.args !== 'object')) {
      return { ok: false, reason: 'bad-shape', detail: `${path.basename(file)} has a broken profile entry` };
    }
  }
  const bad = unreadableIn(doc);
  if (bad) {
    return { ok: false, reason: bad.reason, detail: `${path.basename(file)} cannot be used: ${bad.what}${bad.reason === 'unsafe-path' ? ', and Sindri does not open one that comes from a settings file' : ''}` };
  }
  return { ok: true, doc };
}

// Atomic: a reader sees the old file or the new one, never half of one. The
// rename waits out a scanner's moment on the file (disk-utils.renameRetry); a
// longer hold throws, and the .tmp is removed.
function writeSettings(file, doc) {
  // Never a file readSettings would refuse (see unreadableIn). The backup is
  // refused before it copies anything (collectBackupSet); this is the same
  // rule at the last door, for a profile edited while its model's files were
  // being copied and for the profile hook, which catches it.
  const bad = unreadableIn(doc);
  if (bad) throw new Error(`${bad.what}, and a backup's settings file may not hold ${bad.reason === 'unsafe-path' ? `one — ${NETWORK_PATH_ADVICE}` : 'that'}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try {
    renameRetry(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* leave it; the next write replaces it */ }
    throw e;
  }
}

function listSettingsFiles(backupDir) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > WALK_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(SETTINGS_SUFFIX)) out.push(p);
    }
  };
  if (backupDir) walk(backupDir, 0);
  return out.sort();
}

// --- the index (a cache for the list marks; Restore… reads the backup folder) --

function getIndex() {
  const v = safeJsonParse(getSetting(SETTING_INDEX, '[]'), [], SETTING_INDEX);
  return Array.isArray(v) ? v.filter((e) => e && typeof e.modelPath === 'string' && typeof e.settingsFile === 'string') : [];
}

function setIndex(entries) {
  setSetting(SETTING_INDEX, JSON.stringify(entries || []));
}

// --- the backup folder setting ------------------------------------------------

function getBackupDir() {
  return getSetting(SETTING_DIR, '') || null;
}

// The backup folder may not be inside a scanned model folder (the scan would
// list the copies), and may not contain one (a backup would copy into the
// library).
function setBackupDir(dir) {
  let st = null;
  try { st = fs.statSync(String(dir || '')); } catch { /* not there */ }
  if (!st || !st.isDirectory()) return { ok: false, reason: 'not-a-folder', detail: `${dir} is not a folder` };
  const abs = path.resolve(String(dir));
  for (const d of require('./models').getModelDirs()) {
    if (lower(d) === lower(abs) || isInside(abs, d)) {
      return { ok: false, reason: 'inside-model-folder', detail: `${abs} is inside ${d}, a folder the Models page scans — the copies would show up as models. Pick a folder outside it.` };
    }
    if (isInside(d, abs)) {
      return { ok: false, reason: 'contains-model-folder', detail: `${abs} holds ${d}, a folder the Models page scans. Pick a folder beside it, not above it.` };
    }
  }
  setSetting(SETTING_DIR, abs);
  return { ok: true, dir: abs };
}

module.exports = {
  SETTINGS_SUFFIX, FORMAT, OUTSIDE,
  pathArgsOf, relPathFor, safeBackupRel, resolveInside, collectBackupSet, profilesOf,
  commandLineFor, profileEntry, settingsPathFor, settingsInPlace,
  readSettings, writeSettings, listSettingsFiles, unreadableIn,
  getIndex, setIndex, getBackupDir, setBackupDir,
  lower, isInside,
};
