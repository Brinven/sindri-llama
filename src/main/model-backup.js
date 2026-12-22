'use strict';
// Model backup and restore (PRD §4.19, 3.4.0): the orchestration.
//
// The models that matter are kept on another drive as well, so that a model
// pulled from Hugging Face — or a library lost with its drive — is not
// gone. A backup copies one model and every file its profiles need, proven by
// a read-back hash (backup-jobs.js), into the library's own layout, with a
// settings file beside it (backup-files.js). Identical bytes are stored once:
// a later name is a hard link to the first copy. Restore puts it all back and
// never overwrites a file or a profile. Nothing here touches the network.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bf = require('./backup-files');
const bj = require('./backup-jobs');
const disk = require('./disk-utils');
const gguf = require('./gguf-meta');
const reach = require('./backup-reach');
const { nowIso } = require('./util');

const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
// A path whose drive or share is known not to answer (backup-reach.js) is
// never handed to the disk: a host that is switched off holds a file call for
// 21 s, and the calls in this file are made on the main thread. Every way in
// asks first (`settle`, and the doors at the end of this file); a path nobody
// asked about is looked at as before.
const away = (p) => reach.known(p) === false;
const NO_ANSWER = 'its drive or network share did not answer; Sindri writes them when it does, while it stays open';
const removeQuiet = (p) => {
  try { fs.rmSync(p, { force: true }); } catch (e) { console.error(`[backup] could not remove ${p}:`, e.message); }
};
const { lower } = bf;

// The names Sindri works under while it replaces a copy in the backup folder
// (3.5.2). They were `.new` and `.old` for a day, until a second reader
// pointed out what that meant: `chat.jinja.new` is a good name for a file a
// profile points at, and `M.gguf.old` for a copy someone keeps by hand, and
// the clean-up below removed both as leftovers. Nothing but Sindri names a
// file like these.
const SWAP_NEW = '.sindri-new';
const SWAP_OLD = '.sindri-old';
// Every name Sindri may write, or remove, beside a backup copy `<name>`.
const WORKING = [bj.PART, SWAP_NEW, SWAP_NEW + bj.PART, SWAP_OLD];

// Every path in the backup folder that some settings file records, lowercased.
// A recorded file is a backed-up file, whatever it is called.
function recordedPaths(dir, docs) {
  const out = new Set();
  for (const { doc } of docs) {
    for (const f of doc.files) {
      const p = bf.resolveInside(dir, f.relPath);
      if (p) out.add(lower(p));
    }
  }
  return out;
}

function sindriVersion() {
  try { return require('electron').app.getVersion(); } catch { return null; }
}

function backupDirOrRefusal() {
  const dir = bf.getBackupDir();
  if (!dir) return { ok: false, reason: 'no-backup-dir', detail: 'pick a backup folder first (Models page → Backups)' };
  if (away(dir) || !exists(dir)) return { ok: false, reason: 'backup-dir-unreachable', detail: `the backup folder ${dir} is not reachable — is its drive connected?` };
  return { ok: true, dir };
}

// Every place on the backup side that this file may hand to the disk: the
// folder that is set, and the settings file of every index entry. An entry
// keeps the folder it was made under, so after the setting was changed (a
// share by its letter, then by its address) the two can be on different roots.
function backupPlaces() {
  const out = [];
  try {
    const dir = bf.getBackupDir();
    if (dir) out.push(dir);
    for (const e of bf.getIndex()) out.push(e.settingsFile);
  } catch (e) {
    console.error('[backup] reading the backup folder setting failed:', e.message);
  }
  return out;
}

// Ask whether those places answer, and wait for it (2.5 s at most). What
// follows reads the answers through `away`.
async function settle() {
  await reach.ask(backupPlaces());
}

// Every readable settings file in the backup folder that lies where its
// backup wrote it (backup-files.js settingsInPlace): a copy of one in a folder
// of deleted files is no backup, and is neither read from nor written to.
function readAll(dir) {
  const out = [];
  for (const file of bf.listSettingsFiles(dir)) {
    const r = bf.readSettings(file);
    if (r.ok && bf.settingsInPlace(dir, file, r.doc)) out.push({ file, doc: r.doc });
  }
  return out;
}

// _outside names already handed out: lowercased relPath -> lowercased source.
function takenFrom(docs) {
  const taken = new Map();
  for (const { doc } of docs) {
    for (const f of doc.files) {
      if (f.relPath.toLowerCase().startsWith(bf.OUTSIDE.toLowerCase() + path.sep) && f.originalPath) {
        taken.set(f.relPath.toLowerCase(), lower(f.originalPath));
      }
    }
  }
  return taken;
}

// What the backup already records per relPath (lowercased): the entry. The
// model's own settings file wins over another model's record of the name.
function knownFiles(docs, preferFile = null) {
  const known = new Map();
  const ordered = preferFile ? [...docs.filter((x) => lower(x.file) !== lower(preferFile)), ...docs.filter((x) => lower(x.file) === lower(preferFile))] : docs;
  for (const { doc } of ordered) for (const f of doc.files) known.set(f.relPath.toLowerCase(), f);
  return known;
}

// sha256 -> relPath of a file whose bytes are in the backup (G6). Built at
// job start, so a job queued behind another sees what that one wrote. Only a
// file whose size on the backup drive is the recorded size counts: a
// truncated copy is never linked to (final review, 2026-12-08).
function shaIndex(dir, docs = readAll(dir)) {
  const idx = new Map();
  for (const { doc } of docs) {
    for (const f of doc.files) {
      if (f.linkOf || idx.has(f.sha256)) continue;
      const p = bf.resolveInside(dir, f.relPath);
      let st = null;
      try { st = p ? fs.statSync(p) : null; } catch { /* not there */ }
      if (st && st.size === f.size) idx.set(f.sha256, f.relPath);
    }
  }
  return idx;
}

// The profiles a settings file keeps: every current profile of the model, and
// earlier entries for profiles deleted in Sindri (kept, marked, so a model
// deleted together with its profiles can bring them back). A profile that now
// launches another model leaves: that is an edit, not a delete. A name is
// unique in Sindri, so an earlier entry with the name of a current profile is
// that profile's past and goes (a restore re-creates a profile under a new id).
function mergeProfiles(prevProfiles, currentShapes, existingIds) {
  const out = currentShapes.map((s) => bf.profileEntry(s));
  const have = new Set(out.map((p) => p.sindriProfileId));
  const names = new Set(out.map((p) => p.name));
  for (const p of prevProfiles || []) {
    if (have.has(p.sindriProfileId) || names.has(p.name)) continue;
    if (p.deletedInSindriAt) { out.push(p); names.add(p.name); continue; }
    if (!existingIds.has(p.sindriProfileId)) { out.push({ ...p, deletedInSindriAt: nowIso() }); names.add(p.name); }
  }
  return out;
}

// Whether another model's record of this name is the same source file as
// ours: the same path, or a path that is gone (the library moved — a restore
// onto a new drive) and so cannot be a second, different file.
function sameSource(recordPath, sourcePath) {
  if (!recordPath) return true;
  if (lower(recordPath) === lower(sourcePath)) return true;
  if (!exists(recordPath)) return true;
  return disk.sameFile(recordPath, sourcePath);
}

// Another model's settings file that records a DIFFERENT, still-existing
// source file under this relPath — two model folders with the same
// publisher\repo\file, say. Its bytes are never replaced (final review,
// 2026-12-08).
function clashFor(docs, settingsFile, relPath, sourcePath) {
  for (const { file, doc } of docs) {
    if (lower(file) === lower(settingsFile)) continue;
    const f = doc.files.find((x) => !x.linkOf && x.relPath.toLowerCase() === relPath.toLowerCase());
    if (f && !sameSource(f.originalPath, sourcePath)) return { file, originalPath: f.originalPath };
  }
  return null;
}

// After new bytes replaced a name other models' settings files also record
// for the same source (an mmproj beside two models), their records follow:
// the backup holds one copy per name, the latest (final review, 2026-12-08).
function followReplaced(docs, settingsFile, relPath, sourcePath, entry) {
  for (const { file, doc } of docs) {
    if (lower(file) === lower(settingsFile)) continue;
    const f = doc.files.find((x) => !x.linkOf && x.relPath.toLowerCase() === relPath.toLowerCase() && sameSource(x.originalPath, sourcePath));
    if (!f) continue;
    Object.assign(f, { sha256: entry.sha256, size: entry.size, mtimeMs: entry.mtimeMs });
    doc.settingsUpdatedAt = nowIso();
    try {
      bf.writeSettings(file, doc);
      const idx = bf.getIndex();
      const e = idx.find((x) => lower(x.settingsFile) === lower(file));
      if (e) {
        for (const s of e.files || []) if (lower(s.sourcePath) === lower(sourcePath)) Object.assign(s, { size: entry.size, mtimeMs: entry.mtimeMs });
        bf.setIndex(idx);
      }
    } catch (err) {
      console.error(`[backup] could not update ${file} after ${relPath} was replaced:`, err.message);
    }
  }
}

function existingProfileIds() {
  try { return new Set(require('./db').getDb().prepare('SELECT id FROM profiles').all().map((r) => r.id)); } catch { return new Set(); }
}

function upsertIndex(entry) {
  const idx = bf.getIndex().filter((e) => lower(e.modelPath) !== lower(entry.modelPath));
  idx.push(entry);
  bf.setIndex(idx);
}

function indexEntryFor(doc, modelPath, settingsFile) {
  return {
    modelPath, settingsFile, backedUpAt: doc.backedUpAt,
    bytes: doc.files.filter((f) => !f.linkOf).reduce((n, f) => n + f.size, 0),
    profileIds: doc.profiles.map((p) => p.sindriProfileId).filter((x) => x != null),
    files: doc.files.map((f) => ({ sourcePath: f.originalPath, size: f.size, mtimeMs: f.mtimeMs })),
  };
}

// Put a hard link to `target` at `dest`. When `dest` already exists and is a
// different file (an older copy), the link goes in beside it first and then
// takes its place, so nothing is missing in between.
function placeLink(target, dest) {
  if (exists(dest) && disk.sameFile(dest, target)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!exists(dest)) { fs.linkSync(target, dest); return; }
  const fresh = dest + SWAP_NEW;
  removeQuiet(fresh);
  fs.linkSync(target, fresh);
  swapIn(fresh, dest);
}

// `fresh` replaces `dest`: the old one is renamed aside, then removed.
function swapIn(fresh, dest) {
  const old = dest + SWAP_OLD;
  removeQuiet(old);
  disk.renameRetry(dest, old);
  try {
    disk.renameRetry(fresh, dest);
  } catch (e) {
    disk.renameRetry(old, dest); // put the old copy back
    throw e;
  }
  removeQuiet(old);
}

// What a backup that was cut off left beside a recorded copy (3.5.2, review
// B4). Replacing an older copy goes: the new copy to `<name>.sindri-new`, the
// old one aside as `<name>.sindri-old`, the new one into the name, the old one
// removed. A kill part-way — or an old copy a scanner held open at the last
// step — left multi-GB working files that nothing removed, and with the name
// empty a restore read the model as missing from the backup folder.
//
// Only Sindri's own working names beside a recorded file are looked at; a
// path that is itself recorded is never touched (an older backup may hold a
// file under one of these names); and only while no other job runs — a
// running job's working copy is not a leftover.
//   <name>.sindri-new (+ .part), <name>.part   an unfinished copy: removed
//   <name>.sindri-old, the name empty          the copy takes its name back
//   <name>.sindri-old, the name taken          whichever of the two is the
//                                  recorded file (size, then hash) keeps the
//                                  name and the other goes; when neither is,
//                                  both stay — the next backup sorts it out
async function recoverSwaps(dir, docs) {
  const recorded = recordedPaths(dir, docs);
  const leftover = (p) => exists(p) && !recorded.has(lower(p));
  const seen = new Set();
  for (const { doc } of docs) {
    for (const f of doc.files) {
      const dest = bf.resolveInside(dir, f.relPath);
      if (!dest || seen.has(lower(dest))) continue;
      seen.add(lower(dest));
      for (const p of [dest + SWAP_NEW, dest + SWAP_NEW + bj.PART, dest + bj.PART]) if (leftover(p)) removeQuiet(p);
      const old = dest + SWAP_OLD;
      if (!leftover(old)) continue;
      try {
        if (!exists(dest)) { disk.renameRetry(old, dest); continue; }
        const isRecorded = async (p) => fs.statSync(p).size === f.size && (await disk.sha256Of(p)) === f.sha256;
        if (await isRecorded(dest)) removeQuiet(old);
        else if (await isRecorded(old)) { removeQuiet(dest); disk.renameRetry(old, dest); }
        else console.warn(`[backup] ${dest} and its ${SWAP_OLD} are both unlike the recorded file; left as they are`);
      } catch (e) {
        console.error(`[backup] could not tidy ${old}:`, e.message);
      }
    }
  }
}

// A name Sindri works under must not be a file the backup holds, or is about
// to hold: the working copy would overwrite it (3.5.2 — since 3.4.0 a model
// whose profiles pointed at both `x` and `x.part` lost one of the two copies,
// by the order they were written in). Held: what other models' settings
// files record, and this job's own set. This model's earlier record does not
// count — it is rewritten when the job ends, so a file it no longer lists
// would otherwise stop every later backup of the model.
function workingNameClash(dir, docs, set, settingsFile) {
  const held = new Map(); // lowercased path in the backup -> { relPath, where }
  const hold = (relPath, where) => {
    const p = bf.resolveInside(dir, relPath);
    if (p) held.set(lower(p), { relPath, where });
  };
  for (const { file, doc } of docs) {
    if (lower(file) === lower(settingsFile)) continue;
    for (const f of doc.files) hold(f.relPath, `the backup of ${doc.model} holds it`);
  }
  for (const f of set.files) hold(f.relPath, 'it is part of this backup');
  for (const f of set.files) {
    const dest = bf.resolveInside(dir, f.relPath);
    if (!dest) continue;
    for (const w of WORKING) {
      const hit = held.get(lower(dest + w));
      if (hit) return { relPath: f.relPath, held: hit.relPath, where: hit.where };
    }
  }
  return null;
}

// --- backup ----------------------------------------------------------------------

async function runBackup(ctx, dir, modelPath, settingsFile) {
  // The folder answered when the job was queued; it may have stopped since.
  await reach.ask([dir]);
  if (away(dir)) throw new Error(`the backup folder ${dir} is not reachable any more — is its drive connected? Nothing was written.`);
  // Everything is read now, at job start, not when the job was queued: a job
  // behind another must see its _outside names and its copies (final review,
  // 2026-12-08: two queued jobs once handed out the same name).
  const docs = readAll(dir);
  await recoverSwaps(dir, docs);
  const set = bf.collectBackupSet(modelPath, { taken: takenFrom(docs) });
  if (!set.ok) throw new Error(set.detail || set.reason);
  const taken = workingNameClash(dir, docs, set, settingsFile);
  if (taken) {
    throw new Error(`${taken.held} cannot be in the backup together with ${taken.relPath}: ${taken.where}, and ${path.basename(taken.held)} is also the name Sindri works under while it writes ${path.basename(taken.relPath)}, so one would overwrite the other. `
      + 'Give one of the two files another name and point its profile at it, then back up again. Nothing was written.');
  }
  const recorded = recordedPaths(dir, docs);
  const known = knownFiles(docs, settingsFile);
  const index = shaIndex(dir, docs);
  const byKey = new Map(); // source file identity -> { relPath, sha256 } in this job
  const out = [];
  const result = { settingsFile, written: [], linked: [], unchanged: [], bytesWritten: 0 };

  for (const f of set.files) {
    const dest = bf.resolveInside(dir, f.relPath);
    if (!dest) throw new Error(`${f.relPath} cannot be stored safely in the backup folder`);
    // Working copies an earlier job left for this file — never a path that is
    // itself recorded (this model's own stale record included).
    for (const p of [dest + bj.PART, dest + SWAP_NEW + bj.PART]) if (!recorded.has(lower(p))) removeQuiet(p);
    const st = fs.statSync(f.path);
    const entry = { relPath: f.relPath, role: f.role, size: st.size, mtimeMs: st.mtimeMs, sha256: null, originalPath: f.path };
    const name = path.basename(f.path);
    let done = 0;
    const onBytes = (n) => { done += n; ctx.progress({ bytesDone: done }); };

    // Another name of a file this job already placed: link to it.
    const key = disk.fileKey(f.path);
    const twin = key && byKey.get(key);
    if (twin) {
      placeLink(path.join(dir, twin.relPath), dest);
      Object.assign(entry, { sha256: twin.sha256, linkOf: twin.relPath });
      result.linked.push(f.relPath);
      out.push(entry);
      continue;
    }

    ctx.progress({ file: name, phase: 'hashing', bytesDone: 0, bytesTotal: st.size });
    const sha = await disk.sha256Of(f.path, ctx.signal, onBytes);
    entry.sha256 = sha;
    if (key) byKey.set(key, { relPath: f.relPath, sha256: sha });

    // Already in the backup under this name with these bytes. The copy on the
    // backup drive must still be the recorded size — a truncated or damaged
    // copy is written again, never passed as verified (final review).
    if (exists(dest)) {
      const k = known.get(f.relPath.toLowerCase());
      const destSize = fs.statSync(dest).size;
      let destSha = null;
      if (destSize === st.size) destSha = k && k.size === destSize ? k.sha256 : await disk.sha256Of(dest, ctx.signal, () => {});
      if (destSha === sha) {
        if (k && k.linkOf) entry.linkOf = k.linkOf;
        result.unchanged.push(f.relPath);
        out.push(entry);
        continue;
      }
      const clash = clashFor(docs, settingsFile, f.relPath, f.path);
      if (clash) {
        throw new Error(`${f.relPath}: another model's backup (${path.basename(clash.file)}) holds a different file under this name, from ${clash.originalPath}. Sindri does not replace it; nothing of it was changed.`);
      }
    }

    // The same bytes under another name in the backup: link to them.
    const other = index.get(sha);
    if (other && other.toLowerCase() !== f.relPath.toLowerCase()) {
      placeLink(path.join(dir, other), dest);
      entry.linkOf = other;
      byKey.set(key, { relPath: other, sha256: sha });
      result.linked.push(f.relPath);
      out.push(entry);
      continue;
    }

    // Copy, proven. An older copy under this name is replaced only once the
    // new one is.
    done = 0;
    ctx.progress({ file: name, phase: 'copying', bytesDone: 0, bytesTotal: st.size });
    const target = exists(dest) ? dest + SWAP_NEW : dest;
    if (target !== dest) removeQuiet(target);
    await bj.copyVerified(f.path, target, {
      expectedSha: sha, signal: ctx.signal, onBytes,
      onPhase: (p) => { done = 0; ctx.progress({ phase: p, bytesDone: 0 }); },
    });
    if (target !== dest) {
      swapIn(target, dest);
      // The name holds new bytes now: no older hash may point at it, and the
      // other models recording this same source follow.
      for (const [s, r] of index) if (r.toLowerCase() === f.relPath.toLowerCase() && s !== sha) index.delete(s);
      followReplaced(docs, settingsFile, f.relPath, f.path, entry);
    }
    index.set(sha, f.relPath);
    result.written.push(f.relPath);
    result.bytesWritten += st.size;
    out.push(entry);
  }

  // The profiles as they are NOW — a copy can take minutes, and a profile
  // edited meanwhile (its hook rewrote this file) must not be undone by the
  // job's own write (final review, 2026-12-08).
  const prevR = exists(settingsFile) ? bf.readSettings(settingsFile) : null;
  const prev = prevR && prevR.ok ? prevR.doc : null;
  const prevProfiles = prev ? prev.profiles : [];
  // One of them may have been pointed at a network path while the files were
  // copied (3.5.3, review B7). The writer refuses a settings file with such a
  // profile, and so is every later backup while the profile stays as it is —
  // but the copies are made, some in place of older ones, and a settings file
  // left as it was would record them under hashes no restore accepts. So the
  // files are recorded, and such a profile is kept as the settings file had
  // it (the profile hook left it so), or as it was when this job started. The
  // result names it.
  const current = bf.profilesOf(set.model.path);
  const unfit = current.filter((p) => bf.unreadableIn({ profiles: [p] }));
  const profilesNow = mergeProfiles(prevProfiles, current.filter((p) => !unfit.includes(p)), existingProfileIds());
  const kept = [];
  for (const p of unfit) {
    const atStart = set.profiles.find((x) => x.id === p.id);
    const was = prevProfiles.find((x) => x.sindriProfileId === p.id) || (atStart ? bf.profileEntry(atStart) : null);
    // (A profile made during the copy has no earlier self: it is not in this backup.)
    if (was && !profilesNow.some((x) => x.name === was.name)) { profilesNow.push(was); kept.push(p.name); }
  }
  if (kept.length) result.profilesKept = kept;
  const now = nowIso();
  const doc = {
    sindriBackup: bf.FORMAT,
    model: set.model.name,
    hfRepo: set.model.hfRepo,
    backedUpAt: now,
    settingsUpdatedAt: now,
    sindriVersion: sindriVersion(),
    sourceFolder: set.model.root,
    files: out,
    profiles: profilesNow,
  };
  bf.writeSettings(settingsFile, doc);
  upsertIndex(indexEntryFor(doc, set.model.path, settingsFile));
  return result;
}

// Queue a backup of one model. Refused up front when there is no folder, the
// model is unknown, or the bytes that may need writing do not fit. A model
// whose backup already waits or runs gets no second job, which would read it
// all again to find it unchanged: the answer is the job there is (3.5.4).
function startBackup(modelPath) {
  const d = backupDirOrRefusal();
  if (!d.ok) return d;
  const docs = readAll(d.dir);
  const set = bf.collectBackupSet(modelPath, { taken: takenFrom(docs) });
  if (!set.ok) return set;
  const pending = bj.pendingBackup(set.model.path);
  if (pending) return { ok: true, jobId: pending, skipped: [] }; // what is skipped was said the first time
  const settingsFile = bf.settingsPathFor(d.dir, set.model);
  const known = knownFiles(docs);
  const need = set.files.reduce((n, f) => {
    const dest = bf.resolveInside(d.dir, f.relPath);
    const k = known.get(f.relPath.toLowerCase());
    let st = null;
    try { st = fs.statSync(f.path); } catch { /* gone since the set was read */ }
    if (!st) return n;
    const unchanged = k && dest && exists(dest) && k.size === st.size && k.mtimeMs === st.mtimeMs;
    return n + (unchanged ? 0 : st.size);
  }, 0);
  const sp = bj.spaceFor(d.dir, need);
  if (!sp.ok) return sp;
  const jobId = bj.enqueue({ kind: 'backup', model: set.model.name, path: set.model.path, run: (ctx) => runBackup(ctx, d.dir, set.model.path, settingsFile) });
  return { ok: true, jobId, skipped: set.skipped };
}

// --- the list marks ---------------------------------------------------------------

// Per backed-up model: 'backed-up', or 'out-of-date' with the reasons — a
// source file whose size or modified time moved, or a profile now pointing at
// a file the backup does not hold. Cheap: stats only, no hashing.
function backupStates() {
  const dir = bf.getBackupDir();
  if (!dir || away(dir) || !exists(dir)) return { dir, reachable: false, states: {} };
  const idx = bf.getIndex();
  const keep = [];
  const silent = new Set();
  const states = {};
  let profs = [];
  try { profs = require('./profiles').listProfiles(); } catch (e) { console.error('[backup] reading profiles for the marks failed:', e.message); }
  for (const e of idx) {
    // No answer is not "gone": the entry stays, with no mark, until its drive
    // or share answers again. (An entry can be on another root than the
    // folder: see `backupPlaces`.)
    if (away(e.settingsFile)) { keep.push(e); silent.add(e); continue; }
    if (!exists(e.settingsFile)) continue; // removed by hand: the mark goes with it
    keep.push(e);
    const reasons = [];
    for (const f of e.files || []) {
      let st = null;
      try { st = fs.statSync(f.sourcePath); } catch { /* gone from the library */ }
      if (st && (st.size !== f.size || st.mtimeMs !== f.mtimeMs)) reasons.push(`${path.basename(f.sourcePath)} changed since the backup`);
    }
    const have = new Set((e.files || []).map((f) => lower(f.sourcePath)));
    for (const p of profs.filter((x) => x.modelPath && lower(gguf.firstShardPath(x.modelPath)) === lower(e.modelPath))) {
      for (const f of bf.pathArgsOf(p.args, p.unrecognized).files) {
        if (!have.has(lower(f.path))) reasons.push(`${p.name} now uses ${path.basename(f.path)}, which is not in the backup`);
      }
    }
    states[lower(e.modelPath)] = { state: reasons.length ? 'out-of-date' : 'backed-up', backedUpAt: e.backedUpAt, settingsFile: e.settingsFile, reasons };
  }
  // A silent entry of a model that another entry accounts for is given up:
  // the folder was set anew (another letter, or the share's address) and the
  // model was found or backed up there. The mark comes from the entry that
  // answers; the old one, kept, would be asked after and reported as not
  // updated at every save of a profile of that model.
  const kept = keep.filter((e) => !(silent.has(e) && states[lower(e.modelPath)]));
  if (kept.length !== idx.length) bf.setIndex(kept);
  return { dir, reachable: true, states };
}

// --- the profile hooks ------------------------------------------------------------

// Called after every write to a profile row (profiles.js, the llama-swap
// import). Rewrites the settings file of any backed-up model the profile
// launches or launched — no click, no bytes copied: a new file a profile now
// points at shows as "out of date" instead. Never throws; a write that fails
// (the backup drive unplugged, the file read-only) is reported once per file
// and never fails the profile save.
const warnedFiles = new Set();

// The index entries a write to profile `id` reaches, from the index and the
// database alone: nothing here looks at the backup folder.
function hookHits(id, { deleted = false } = {}) {
  let idx;
  try { idx = bf.getIndex(); } catch (e) { console.error('[backup] profile hook: no index:', e.message); return null; }
  if (!idx.length) return null;
  let shape = null;
  if (!deleted) {
    try { shape = require('./profiles').getProfile(id); } catch (e) { console.error('[backup] profile hook: reading the profile failed:', e.message); }
  }
  const modelKey = shape && shape.modelPath ? lower(gguf.firstShardPath(shape.modelPath)) : null;
  const hits = idx.filter((e) => (e.profileIds || []).includes(id) || (modelKey && lower(e.modelPath) === modelKey));
  return { shape, modelKey, hits };
}

// Ask whether the settings files a write to this profile reaches are on a
// drive or share that answers. Only those: a profile whose model has no
// backup waits for nothing. Asked BEFORE a delete, while the profile can
// still say which model it launches.
async function askForProfile(id, opts) {
  const h = hookHits(id, opts);
  if (h && h.hits.length) await reach.ask(h.hits.map((e) => e.settingsFile));
}

// The hook for a caller that can wait: ask, then write.
async function profileChangedAsked(id, opts) {
  await askForProfile(id, opts);
  profileChanged(id, opts);
}

// The writes that were not made because a settings file's drive or share did
// not answer: lowercased root -> Map(profile id -> the hook's options). A NAS
// waking its disks answers a few seconds after the patience, and a save made
// in between would leave the settings file as it was under a row that says
// "backed up". So the hook is run again for those profiles when the place
// answers (it reads the profile anew, so the latest write is the one made).
// Kept in memory only: after an exit, the next save or backup catches up, as
// it does for a drive that was unplugged.
const missed = new Map();
function rememberMissed(file, id, deleted) {
  const key = reach.rootOf(file).toLowerCase();
  if (!missed.has(key)) missed.set(key, new Map());
  missed.get(key).set(id, { deleted });
}
reach.onBack((root) => {
  const ids = missed.get(root.toLowerCase());
  if (!ids) return;
  missed.delete(root.toLowerCase());
  for (const [id, opts] of ids) profileChanged(id, opts);
});

function profileChanged(id, { deleted = false } = {}) {
  const h = hookHits(id, { deleted });
  if (!h) return;
  const { shape, modelKey, hits } = h;
  for (const e of hits) {
    try {
      if (away(e.settingsFile)) {
        rememberMissed(e.settingsFile, id, deleted);
        throw new Error(NO_ANSWER);
      }
      const r = bf.readSettings(e.settingsFile);
      if (!r.ok) throw new Error(r.detail);
      const doc = r.doc;
      const i = doc.profiles.findIndex((p) => p.sindriProfileId === id);
      if (deleted) {
        if (i < 0 || doc.profiles[i].deletedInSindriAt) continue;
        doc.profiles[i] = { ...doc.profiles[i], deletedInSindriAt: nowIso() };
      } else if (shape && modelKey === lower(e.modelPath)) {
        // One entry per name: a name is unique in Sindri, so an older entry
        // with this name (the same profile before a restore re-created it
        // under a new id) is replaced, not kept beside it (final review).
        const entry = bf.profileEntry(shape);
        const at = i >= 0 ? i : doc.profiles.findIndex((p) => p.name === shape.name);
        doc.profiles = doc.profiles.filter((p, k) => k === at || (p.sindriProfileId !== id && p.name !== shape.name));
        const pos = doc.profiles.findIndex((p) => p.sindriProfileId === id || p.name === shape.name);
        if (pos >= 0) doc.profiles[pos] = entry;
        else doc.profiles.push(entry);
      } else if (i >= 0) {
        doc.profiles.splice(i, 1); // it launches another model now: an edit, not a delete
      } else {
        continue;
      }
      doc.settingsUpdatedAt = nowIso();
      bf.writeSettings(e.settingsFile, doc);
      upsertIndex({ ...e, profileIds: doc.profiles.map((p) => p.sindriProfileId).filter((x) => x != null) });
      warnedFiles.delete(e.settingsFile);
    } catch (err) {
      const msg = `could not update the backup's settings for ${path.basename(e.modelPath)} (${e.settingsFile}): ${err.message}. The profile itself was saved.`;
      if (warnedFiles.has(e.settingsFile)) {
        console.error(`[backup] ${msg}`);
      } else {
        warnedFiles.add(e.settingsFile);
        try { require('./main-errors').reportMainError('model backup', msg, { notify: true }); } catch { console.error(`[backup] ${msg}`); }
      }
    }
  }
}

// --- restore ------------------------------------------------------------------------

// A restored file's modified time is carried from the backup copy, which can
// land a millisecond or so off the recorded one (and a FAT/exFAT backup drive
// keeps 2 s at best) — so "the same file" in the list is size + mtime within
// this, and the restore itself checks the hash.
const MTIME_SLACK_MS = 2000;
const sameStat = (st, f) => st.size === f.size && Math.abs(st.mtimeMs - f.mtimeMs) <= MTIME_SLACK_MS;
const isOutsideRel = (rel) => rel.toLowerCase().startsWith(bf.OUTSIDE.toLowerCase() + path.sep);

function downloadDirOrNull() {
  try { return require('./model-download').downloadDir(); } catch { return null; }
}

const modelEntryOf = (doc) => doc.files.find((f) => f.role === 'model') || doc.files[0];
const bytesOf = (doc) => doc.files.filter((f) => !f.linkOf).reduce((n, f) => n + f.size, 0);

// Every settings file in the backup folder with its model's state on disk:
// 'missing', 'on-disk', 'different' (a file of that name that is not the
// backed-up one) or 'unreadable' (with the reason). Read from the backup
// folder, never from the index, so it works on a fresh install. A readable
// settings file that is not where its backup wrote it is not an item: it is
// named in `elsewhere`, so the page can say what it left out and why.
function restoreList() {
  const dir = bf.getBackupDir();
  if (!dir || away(dir) || !exists(dir)) return { ok: true, dir, reachable: false, items: [], elsewhere: [] };
  const root = downloadDirOrNull();
  const items = [];
  const elsewhere = [];
  const idx = bf.getIndex();
  let refill = false;
  for (const file of bf.listSettingsFiles(dir)) {
    const r = bf.readSettings(file);
    if (!r.ok) {
      items.push({ settingsFile: file, model: path.basename(file).slice(0, -bf.SETTINGS_SUFFIX.length), hfRepo: null, backedUpAt: null, bytes: 0, profileCount: 0, state: 'unreadable', detail: r.detail });
      continue;
    }
    const doc = r.doc;
    if (!bf.settingsInPlace(dir, file, doc)) { elsewhere.push(file); continue; }
    const me = modelEntryOf(doc);
    const dest = root ? bf.resolveInside(root, me.relPath) : null;
    let st = null;
    try { st = dest ? fs.statSync(dest) : null; } catch { /* not there */ }
    const state = !st ? 'missing' : sameStat(st, me) ? 'on-disk' : 'different';
    items.push({
      settingsFile: file, model: doc.model, hfRepo: doc.hfRepo || null, backedUpAt: doc.backedUpAt || null,
      bytes: bytesOf(doc), profileCount: doc.profiles.filter((p) => !p.deletedInSindriAt).length,
      state, detail: state === 'different' ? `a different ${path.basename(dest)} is on disk` : null,
    });
    // A model on disk that the index has lost (a fresh DB, a reinstall): its
    // mark comes back.
    if (state === 'on-disk' && !idx.some((e) => lower(e.settingsFile) === lower(file))) {
      idx.push(restoredIndexEntry(doc, file, root));
      refill = true;
    }
  }
  if (refill) bf.setIndex(idx);
  return { ok: true, dir, reachable: true, items, elsewhere };
}

// Where a backed-up file goes back to. An _outside file stays at its original
// place while that still exists; otherwise it goes beside the model.
function destFor(f, root, modelDest) {
  if (isOutsideRel(f.relPath)) {
    if (f.originalPath && exists(f.originalPath)) return { dest: f.originalPath, keep: true, beside: false };
    return { dest: path.join(path.dirname(modelDest), path.basename(f.relPath)), keep: false, beside: true };
  }
  return { dest: bf.resolveInside(root, f.relPath), keep: false, beside: false };
}

// Where every file of a backup lands: relPath -> { dest, keep, sameAs }. A
// file put beside the model goes under its bare name, and two of them can
// share one — two profiles, two folders, a `chat.jinja` in each (3.5.2,
// review B4: both were given the one name, and the restore failed on the
// second after placing the first). When the name is taken by a different
// file, the later one gets the short hash of where it came from in its name,
// as a clashing name gets in the backup itself; when it is taken by the same
// bytes, that one file serves both (`sameAs`) and nothing more is written.
function placesFor(doc, root, modelDest) {
  const places = new Map();
  const taken = new Map(); // lowercased dest -> sha256 of the file that has it
  for (const f of doc.files) {
    const r = destFor(f, root, modelDest);
    places.set(f.relPath, r);
    if (r.dest && !r.beside) taken.set(lower(r.dest), f.sha256);
  }
  for (const f of doc.files) {
    const r = places.get(f.relPath);
    if (!r.beside || !r.dest) continue;
    const holder = taken.get(lower(r.dest));
    if (holder === f.sha256) { r.sameAs = r.dest; continue; }
    if (holder !== undefined) {
      const ext = path.extname(r.dest);
      const h = crypto.createHash('sha1').update(lower(f.originalPath || f.relPath)).digest('hex').slice(0, 8);
      r.dest = `${r.dest.slice(0, r.dest.length - ext.length)}-${h}${ext}`;
    }
    taken.set(lower(r.dest), f.sha256);
  }
  return places;
}

// Every arg value (arrays and objects walked) and bucket token equal to a
// backed-up file's original path becomes its restored path.
function rewritePaths(value, map) {
  if (Array.isArray(value)) return value.map((v) => rewritePaths(v, map));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewritePaths(v, map)]));
  if (typeof value === 'string') {
    const hit = map.get(value.trim().toLowerCase());
    return hit || value;
  }
  return value;
}

function sameSettings(existing, entry) {
  const a = JSON.stringify(existing.args || {}).toLowerCase();
  const b = JSON.stringify(entry.args || {}).toLowerCase();
  return a === b;
}

// What restoring this backup would do. Nothing is written to the model
// folder; in the backup folder, what a cut-off backup left behind is tidied
// first, when no job is running (recoverSwaps). A file of the same
// name already on disk is "already there" when it is the backed-up one (size
// and modified time, or its hash when the time moved — the restore re-checks
// every one by hash), and "refused" otherwise: Sindri never overwrites.
async function restorePlan(settingsFile) {
  await settle();
  const d = backupDirOrRefusal();
  if (!d.ok) return d;
  if (!settingsFile || !bf.isInside(settingsFile, d.dir)) return { ok: false, reason: 'not-in-backup', detail: 'that settings file is not in the backup folder' };
  if (!bj.busy()) await recoverSwaps(d.dir, readAll(d.dir));
  const r = bf.readSettings(settingsFile);
  if (!r.ok) return r;
  const doc = r.doc;
  if (!bf.settingsInPlace(d.dir, settingsFile, doc)) {
    return { ok: false, reason: 'not-in-place', detail: `${path.basename(settingsFile)} lies in ${path.dirname(settingsFile)}, not beside its model's copy, where a backup writes it: it is a copy in a folder of deleted files, or was moved by hand. Sindri does not restore from it.` };
  }
  const root = downloadDirOrNull();
  if (!root) return { ok: false, reason: 'no-model-folder', detail: 'add a model folder on the Models page first — a restore goes into it' };
  const me = modelEntryOf(doc);
  const modelDest = bf.resolveInside(root, me.relPath);
  if (!modelDest) return { ok: false, reason: 'unsafe-path', detail: `${me.relPath} cannot be restored safely` };

  const files = [];
  const blockedBy = [];
  const byRel = new Map();
  const places = placesFor(doc, root, modelDest);
  for (const f of doc.files) {
    const src = bf.resolveInside(d.dir, f.relPath);
    const { dest, keep, sameAs } = places.get(f.relPath);
    const pf = { relPath: f.relPath, role: f.role, src, dest, sha256: f.sha256, bytes: f.size, linkOf: f.linkOf || null, originalPath: f.originalPath || null, action: null, why: null };
    if (!dest) { pf.action = 'refused'; pf.why = 'it cannot be restored safely'; }
    else if (sameAs) { pf.action = 'duplicate'; pf.why = `the same file as ${path.basename(sameAs)}, which is placed once`; }
    else if (keep) { pf.action = 'keep-original'; pf.why = 'still at its original place'; }
    else if (exists(dest)) {
      const st = fs.statSync(dest);
      let same = sameStat(st, f);
      if (!same && st.size === f.size) same = (await disk.sha256Of(dest)) === f.sha256;
      if (same) pf.action = 'already-there';
      else { pf.action = 'refused'; pf.why = `${path.basename(dest)} is already on disk and is a different file — move or delete it first`; }
    } else if (!src || !exists(src)) {
      pf.action = 'refused'; pf.why = `${f.relPath} is missing from the backup folder`;
    }
    files.push(pf);
    byRel.set(f.relPath.toLowerCase(), pf);
  }
  // Identical bytes are stored once on a drive (G6): a name whose bytes are
  // already in the model folder — on disk now, or copied earlier in this same
  // restore — is linked to them instead of copied again. (Only names under the
  // model folder: a kept original may be on another drive, and a link cannot
  // cross drives.)
  for (const pf of files) {
    if (pf.action) continue;
    const twin = files.find((o) => o !== pf && o.dest && o.sha256 === pf.sha256 && (o.action === 'already-there' || o.action === 'copy'));
    if (twin) {
      pf.action = 'link';
      pf.linkTo = twin.dest;
      continue;
    }
    if (pf.linkOf && !byRel.has(pf.linkOf.toLowerCase())) {
      // linked to a file of another model's backup: link to it when it is on
      // disk with the recorded bytes, else copy
      const other = bf.resolveInside(root, pf.linkOf);
      let st = null;
      try { st = other ? fs.statSync(other) : null; } catch { /* not there */ }
      if (st && st.size === pf.bytes && (await disk.sha256Of(other)) === pf.sha256) {
        pf.action = 'link';
        pf.linkTo = other;
        continue;
      }
    }
    pf.action = 'copy';
  }
  for (const pf of files) {
    if (pf.action === 'refused') blockedBy.push(pf.why);
  }
  const bytesToWrite = files.filter((f) => f.action === 'copy').reduce((n, f) => n + f.bytes, 0);
  let freeBytes = null;
  if (bytesToWrite > 0) {
    const sp = bj.spaceFor(root, bytesToWrite);
    if (!sp.ok) blockedBy.push(sp.detail);
    else freeBytes = sp.free;
  }

  const pathMap = new Map();
  for (const pf of files) if (pf.originalPath && pf.dest) pathMap.set(pf.originalPath.toLowerCase(), pf.dest);
  let existing = [];
  try { existing = require('./profiles').listProfiles(); } catch (e) { console.error('[backup] reading profiles for a restore plan failed:', e.message); }
  const byName = new Map(existing.map((p) => [p.name, p]));
  const profiles = doc.profiles.map((p) => {
    const rewritten = { ...p, args: rewritePaths(p.args || {}, pathMap) };
    const taken = byName.get(p.name);
    return {
      name: p.name, action: taken ? 'skip' : 'add', differs: taken ? !sameSettings(taken, rewritten) : false,
      deletedInSindriAt: p.deletedInSindriAt || null, ticked: !taken && !p.deletedInSindriAt,
    };
  });

  return { ok: true, settingsFile, model: doc.model, files, profiles, bytesToWrite, freeBytes, blockedBy, doc, pathMap, root, modelDest };
}

// The index entry of a restored model: the files where they are now, with
// their own stats (so the mark compares against what is on disk).
function restoredIndexEntry(doc, settingsFile, root, plan = null) {
  const me = modelEntryOf(doc);
  const modelDest = plan ? plan.modelDest : bf.resolveInside(root, me.relPath);
  const files = [];
  const places = plan ? null : placesFor(doc, root, modelDest);
  for (const f of doc.files) {
    const dest = plan ? (plan.files.find((x) => x.relPath === f.relPath) || {}).dest : places.get(f.relPath).dest;
    let st = null;
    try { st = dest ? fs.statSync(dest) : null; } catch { /* gone */ }
    if (st) files.push({ sourcePath: dest, size: st.size, mtimeMs: st.mtimeMs });
  }
  return {
    modelPath: modelDest, settingsFile, backedUpAt: doc.backedUpAt, bytes: bytesOf(doc),
    profileIds: [], files,
  };
}

// The folders a `mkdir -p` of `dir` would make, deepest first.
function missingDirs(dir, root) {
  const out = [];
  for (let d = dir; bf.isInside(d, root) && !exists(d); d = path.dirname(d)) out.push(d);
  return out;
}

// Whole or not at all (3.5.2, review B4). Every file to copy is first staged
// — copied to its .part and proven against the recorded hash — and only when
// all of them are does any take its name; the links follow. A failure or a
// cancel at any point removes what this restore staged, placed, linked and
// the folders it made: until 3.5.2 each file took its name as soon as it was
// copied, so a restore that failed on its second file left the first as a
// model with a part missing — under a message that said nothing was placed.
// (A kill between two of the renames can still leave some placed; the next
// restore finds those already there, by hash, and copies the rest.)
async function runRestore(ctx, settingsFile, names) {
  await settle(); // the folder may have stopped answering while this job waited
  const d = backupDirOrRefusal();
  if (d.ok) await recoverSwaps(d.dir, readAll(d.dir)); // this job is the only one running
  const plan = await restorePlan(settingsFile);
  if (!plan.ok) throw new Error(plan.detail || plan.reason);
  if (plan.blockedBy.length) throw new Error(plan.blockedBy.join('; '));
  const result = { placed: [], linked: [], alreadyThere: [], profilesAdded: [], profilesSkipped: [] };
  let done = 0;
  const onBytes = (n) => { done += n; ctx.progress({ bytesDone: done }); };

  // Everything "already there" is checked by hash before anything is placed.
  for (const f of plan.files.filter((x) => x.action === 'already-there')) {
    done = 0;
    ctx.progress({ file: path.basename(f.dest), phase: 'checking', bytesDone: 0, bytesTotal: f.bytes });
    const sha = await disk.sha256Of(f.dest, ctx.signal, onBytes);
    if (sha !== f.sha256) throw new Error(`${path.basename(f.dest)} is already on disk and is a different file — move or delete it, then restore again. Nothing was placed.`);
    result.alreadyThere.push(f.relPath);
  }
  const staged = []; // { part, dest, src, relPath }: copied and proven, not yet named
  const put = []; // names this restore gave: files placed and links made
  const madeDirs = new Set();
  const willMake = (dest) => { for (const x of missingDirs(path.dirname(dest), plan.root)) madeDirs.add(x); };
  try {
    for (const f of plan.files.filter((x) => x.action === 'copy')) {
      done = 0;
      ctx.progress({ file: path.basename(f.dest), phase: 'copying', bytesDone: 0, bytesTotal: f.bytes });
      willMake(f.dest);
      const s = await bj.stageVerified(f.src, f.dest, {
        expectedSha: f.sha256, signal: ctx.signal, onBytes,
        onPhase: (p) => { done = 0; ctx.progress({ phase: p, bytesDone: 0 }); },
      });
      staged.push({ part: s.part, dest: f.dest, src: f.src, relPath: f.relPath });
    }
    for (const s of staged) {
      bj.placeStaged(s.part, s.dest, s.src);
      put.push(s.dest);
      result.placed.push(s.relPath);
    }
    for (const f of plan.files.filter((x) => x.action === 'link')) {
      if (exists(f.dest)) throw new Error(`${path.basename(f.dest)} appeared during the restore — Sindri never overwrites a file`);
      willMake(f.dest);
      fs.mkdirSync(path.dirname(f.dest), { recursive: true });
      fs.linkSync(f.linkTo, f.dest);
      put.push(f.dest);
      result.linked.push(f.relPath);
    }
  } catch (e) {
    for (const p of put) removeQuiet(p);
    for (const s of staged) removeQuiet(s.part);
    for (const dirMade of [...madeDirs].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(dirMade); } catch { /* something else is in it now: it stays */ }
    }
    if ((ctx.signal && ctx.signal.aborted) || (e && e.aborted)) throw e;
    const said = String(e && e.message ? e.message : e);
    if (/nothing was placed/i.test(said)) throw e;
    const whole = new Error(`${said.replace(/[.\s]+$/, '')}. Nothing was placed: what this restore had copied so far was removed.`);
    whole.cause = e;
    throw whole;
  }

  const profilesMod = require('./profiles');
  const allBuilds = (() => { try { return require('./builds').listBuilds(); } catch { return []; } })();
  for (const p of plan.doc.profiles.filter((x) => names.includes(x.name))) {
    const build = p.buildVersionAuthored ? allBuilds.find((b) => b.version === p.buildVersionAuthored) : null;
    const saved = await profilesMod.saveProfile({
      name: p.name,
      args: rewritePaths(p.args || {}, plan.pathMap),
      order: p.order || null, boolAliases: p.boolAliases || {},
      unrecognized: rewritePaths(p.unrecognized || [], plan.pathMap),
      restartOnCrash: !!p.restartOnCrash, proxyEnabled: !!p.proxyEnabled, proxyRoute: p.proxyRoute || null,
      proxyPinned: !!p.proxyPinned, companion: !!p.companion,
      buildId: build ? build.id : null,
      buildVersionAuthored: build ? null : p.buildVersionAuthored || null,
    });
    if (saved.ok) result.profilesAdded.push({ name: p.name, id: saved.id });
    else result.profilesSkipped.push({ name: p.name, why: saved.message || saved.reason });
  }

  try { require('./models').scanModels(); } catch (e) { console.error('[backup] rescan after a restore failed:', e.message); }
  gguf.clearCache();
  const entry = restoredIndexEntry(plan.doc, settingsFile, plan.root, plan);
  entry.profileIds = plan.doc.profiles.map((p) => p.sindriProfileId).filter((x) => x != null);
  upsertIndex(entry);
  return result;
}

// Queue a restore. `profiles` names the profiles to re-create (the plan's
// ticked ones by default in the UI). Refused when the plan is blocked.
async function restoreApply({ settingsFile, profiles: names = [] } = {}) {
  const plan = await restorePlan(settingsFile);
  if (!plan.ok) return plan;
  if (plan.blockedBy.length) return { ok: false, reason: 'blocked', detail: plan.blockedBy.join('; ') };
  const jobId = bj.enqueue({ kind: 'restore', model: plan.model, run: (ctx) => runRestore(ctx, settingsFile, Array.isArray(names) ? names : []) });
  return { ok: true, jobId };
}

// The plan as the renderer sees it: no internals.
function shapePlan(plan) {
  if (!plan || !plan.ok) return plan;
  const { doc, pathMap, root, modelDest, ...rest } = plan;
  void doc; void pathMap; void root; void modelDest;
  return { ...rest, files: rest.files.map(({ src, sha256, originalPath, linkTo, ...f }) => { void src; void sha256; void originalPath; void linkTo; return f; }) };
}

// --- IPC ----------------------------------------------------------------------------

function dirInfo() {
  const dir = bf.getBackupDir();
  const reachable = !!dir && !away(dir) && exists(dir);
  let freeBytes = null;
  let floorBytes = null;
  if (reachable) {
    try { freeBytes = disk.freeBytes(dir); floorBytes = disk.minFreeBytes(dir); } catch (e) { console.error('[backup] reading free space failed:', e.message); }
  }
  return { dir, reachable, freeBytes, floorBytes };
}

// The doors: what the page reaches, one per handler below. Each asks first
// whether the backup's places answer, so that nothing after it can stand
// still on a host that is switched off, and then does what the function of
// that name does. A new handler that looks at the backup folder goes through
// one of these, or through `settle` itself; the gate calls the doors, not the
// functions behind them. (Cancelling a job and listing the jobs touch no
// disk, and must never wait.)
const door = {
  async dir() { await settle(); return dirInfo(); },
  // The folder being picked is not the one that is set: it is asked by name,
  // before setBackupDir looks at it. (The folder that was set is not looked
  // at here: what comes back describes the new one.)
  async setDir(dir) {
    const picked = String(dir || '');
    await reach.ask([picked]);
    if (picked && away(picked)) {
      return { ok: false, reason: 'backup-dir-unreachable', detail: `${picked} did not answer — is its drive or network share connected?` };
    }
    const r = bf.setBackupDir(dir);
    return r.ok ? { ...r, ...dirInfo() } : r;
  },
  async states() { await settle(); return backupStates(); },
  async start(modelPath) { await settle(); return startBackup(modelPath); },
  async restoreList() { await settle(); return restoreList(); },
  async restorePlan(settingsFile) { return shapePlan(await restorePlan(settingsFile)); },
  async restoreApply(spec) { return restoreApply(spec || {}); },
};

function registerModelBackup(getWindow) {
  const { handle } = require('./ipc-handle');
  handle('model-backup:dir:get', () => door.dir());
  handle('model-backup:dir:set', (e, dir) => door.setDir(dir));
  handle('model-backup:dir:choose', async () => {
    const { dialog } = require('electron');
    const res = await dialog.showOpenDialog(getWindow(), {
      title: 'Pick the backup folder — on another drive than your models',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, reason: 'canceled', ...(await door.dir()) };
    return door.setDir(res.filePaths[0]);
  });
  handle('model-backup:state:list', () => door.states());
  handle('model-backup:job:start', (e, modelPath) => door.start(modelPath));
  handle('model-backup:job:cancel', (e, id) => bj.cancel(id));
  handle('model-backup:job:list', () => bj.list());
  handle('model-backup:restore:list', () => door.restoreList());
  handle('model-backup:restore:plan', (e, settingsFile) => door.restorePlan(settingsFile));
  handle('model-backup:restore:apply', (e, spec) => door.restoreApply(spec));
}

module.exports = {
  registerModelBackup, dirInfo, door, settle, askForProfile, profileChangedAsked,
  startBackup, backupStates, shaIndex, profileChanged,
  restoreList, restorePlan, restoreApply, shapePlan,
  // shared with the restore half and the profile hooks
  readAll, mergeProfiles, existingProfileIds, upsertIndex, indexEntryFor, backupDirOrRefusal, placeLink, swapIn,
};
