'use strict';
// Profiles (M10, PRD §4.12). Keyed (model × quant × ctx × hardware), stored as
// columns (AD-5). Duplicate-and-tweak is the primary
// workflow. Each profile records the build it was authored against and warns on
// load if the current build differs. Run history rows are the sweep's input
// (AD-6; sweep.js — in-app since 2026-07-22).

const path = require('node:path');
const fs = require('node:fs');
const { getDb, getSetting, setSetting, safeJsonParse } = require('./db');
const { getModelMeta } = require('./gguf-meta');
const { getHardwareFingerprint } = require('./hardware');
const { getBuild } = require('./builds');
const { routeSlug } = require('./shared/slug.js');
const { ESTIMATE_DRIFT_WARN_FRACTION } = require('./vram-estimator');
const { DRAFT_MODEL_FLAGS } = require('./shared/draft-flag.js');
const { nowIso } = require('./util');

// --- new-profile loadout -------------------------------------------------------
// Without it (until 2026-07-27) every new model meant re-setting the same
// handful of flags by hand. This is the starting point a new profile opens with — not a
// policy, just a saved starting point the user can overwrite from any profile.
// The seed is what suits any model. A quantized KV cache is not in it since
// 3.5.5 (review C5): it costs quality, and every new profile had q4_0 without a
// word. Anyone who wants it saves a loadout that has it.
const SEED_LOADOUT = {
  '--n-gpu-layers': '99',
  '--flash-attn': 'on',
  '--reasoning': 'auto',
};

// Never carried into a loadout: model identity, per-instance networking, and
// anything path-shaped (mmproj, chat templates) — those belong to one model, and
// a stale path in every new profile is worse than no default at all.
const NEVER_DEFAULT = new Set(['--model', '--alias', '--port', '--host']);

function loadoutFromSettings() {
  const raw = getSetting('profile_defaults_json', null);
  if (raw == null) return { args: { ...SEED_LOADOUT }, isSeed: true };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed, isSeed: false };
  } catch { /* corrupt setting falls back to the seed rather than breaking new-profile */ }
  return { args: { ...SEED_LOADOUT }, isSeed: true };
}

// Resolve the loadout against a build: drop flags this build doesn't have, and
// drop retired stubs (AD-1 — the loadout must not outlive the flags it names).
// Returns { args, dropped: [{name, reason}] } so the UI can say what it skipped
// instead of silently thinning the loadout.
function getProfileDefaults(registryFlags = null) {
  const { args, isSeed } = loadoutFromSettings();
  if (!registryFlags) return { args, dropped: [], isSeed };
  const byAlias = new Map();
  for (const f of registryFlags) for (const a of f.aliases || []) byAlias.set(a, f);
  const out = {};
  const dropped = [];
  for (const [name, value] of Object.entries(args)) {
    const def = byAlias.get(name);
    if (!def) { dropped.push({ name, reason: 'not in this build' }); continue; }
    if (def.removed) { dropped.push({ name, reason: 'removed from this build' }); continue; }
    out[def.name] = value; // canonical name for THIS build
  }
  return { args: out, dropped, isSeed };
}

function setProfileDefaults(args, registryFlags = null) {
  const src = args && typeof args === 'object' ? args : {};
  const byName = registryFlags ? new Map(registryFlags.map((f) => [f.name, f])) : null;
  const out = {};
  const skipped = [];
  for (const [name, value] of Object.entries(src)) {
    const def = byName ? byName.get(name) : null;
    if (NEVER_DEFAULT.has(name) || (def && def.valueType === 'path')) { skipped.push(name); continue; }
    if (def && def.removed) { skipped.push(name); continue; }
    out[name] = value;
  }
  setSetting('profile_defaults_json', JSON.stringify(out));
  return { ok: true, args: out, skipped };
}

function resetProfileDefaults() {
  setSetting('profile_defaults_json', JSON.stringify(SEED_LOADOUT));
  return { ok: true, args: { ...SEED_LOADOUT } };
}

// Route name a proxy client uses in the `model` field (PD-3). Explicit
// proxy_route wins; otherwise the slugged profile name — routeSlug lives in
// shared/slug.js so the editor's placeholder shows exactly what is stored.

// payload: { id?, name, buildId, args, order, boolAliases, unrecognized, restartOnCrash,
//            proxyEnabled?, proxyRoute?, proxyPinned? }
async function saveProfile(payload) {
  const db = getDb();
  const args = payload.args || {};
  const modelPath = args['--model'] ? String(args['--model']) : null;
  const meta = modelPath ? getModelMeta(modelPath) : null;
  const hw = await getHardwareFingerprint();
  const ctxRaw = args['--ctx-size'];
  const ctx = ctxRaw != null && /^\d+$/.test(String(ctxRaw)) ? Number(ctxRaw) : null;
  const now = nowIso();

  const fields = {
    name: payload.name,
    model_path: modelPath,
    model_key: modelPath ? path.basename(modelPath) : null,
    quant: meta ? meta.quantName : null,
    ctx,
    hardware_key: hw,
    build_id_authored: payload.buildId || null,
    // Denormalized on purpose: the build row can be removed later (schema v6
    // nulls the id), and "which llama.cpp was this tuned on" is the whole point
    // of the stamp. The string outlives the row.
    // A restored profile (3.4.0) whose build is not installed keeps the
    // backup's stamp through `buildVersionAuthored`; with a build id, the row wins.
    build_version_authored: payload.buildId
      ? (getBuild(payload.buildId) || {}).version || null
      : (payload.buildVersionAuthored ? String(payload.buildVersionAuthored) : null),
    args_json: JSON.stringify(args),
    order_json: JSON.stringify({ order: payload.order || null, boolAliases: payload.boolAliases || {} }),
    unrecognized_json: JSON.stringify(payload.unrecognized || []),
    restart_on_crash: payload.restartOnCrash ? 1 : 0,
    proxy_enabled: payload.proxyEnabled ? 1 : 0,
    proxy_route: payload.proxyRoute ? routeSlug(payload.proxyRoute) : null,
    proxy_pinned: payload.proxyPinned ? 1 : 0,
    companion: payload.companion ? 1 : 0,
    updated_at: now,
  };

  // profiles.name is UNIQUE, so a collision throws SqliteError. Left unhandled it
  // crossed IPC as a rejected promise and the Save button just died — the exact
  // shape of the builds:remove bug (lessons.md #14). Auto-naming from the model
  // filename makes collisions ordinary, so this returns a reason instead.
  try {
    if (payload.id) {
      const sets = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE profiles SET ${sets} WHERE id = ?`).run(...Object.values(fields), payload.id);
      await backupHookAsked(payload.id);
      return { ok: true, id: payload.id };
    }
    const info = db.prepare(`
      INSERT INTO profiles (name, model_path, model_key, quant, ctx, hardware_key,
                            build_id_authored, build_version_authored, args_json,
                            order_json, unrecognized_json,
                            restart_on_crash, proxy_enabled, proxy_route, proxy_pinned,
                            companion, updated_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(...Object.values(fields), now);
    await backupHookAsked(info.lastInsertRowid);
    return { ok: true, id: info.lastInsertRowid };
  } catch (e) {
    const unique = /UNIQUE/i.test(e.message);
    return {
      ok: false,
      reason: unique ? 'name-taken' : e.message,
      message: unique ? `A profile named "${payload.name}" already exists — pick another name.` : e.message,
    };
  }
}

// Every write to a profile row tells the model backup (3.4.0), so a backed-up
// model's settings file follows its profiles with no click. Lazy, and it never
// throws: a backup that cannot be updated must not fail a save.
function backupHook(id, opts) {
  try { require('./model-backup').profileChanged(Number(id), opts); } catch (e) { console.error('[profiles] backup hook failed:', e.message); }
}

// The settings file may be on a drive or share that has stopped answering,
// and looking at one of those holds the main thread for 21 s
// (backup-reach.js). So the hook is asked for before it runs: a save waits
// for the answer here (2.5 s at most, and only when the profile's model has a
// backup), and the three writes that cannot wait have a door each, below,
// that asks and then writes. Neither ever fails a write.
async function backupHookAsked(id, opts) {
  try { await require('./model-backup').profileChangedAsked(Number(id), opts); } catch (e) { console.error('[profiles] backup hook failed:', e.message); }
}
async function askBackupFor(id) {
  try { await require('./model-backup').askForProfile(Number(id)); } catch (e) { console.error('[profiles] asking after the backup failed:', e.message); }
}

// Save a profile from its IPC shape (getProfile / listProfiles) with a few
// fields overridden. The sweep's apply/revert and the frontier apply round-
// trip the whole shape so quant/ctx/hardware stay coherent, and each used to
// spell the eleven fields out by hand (2026-09-05).
function saveProfileFrom(shape, overrides = {}) {
  return saveProfile({
    id: shape.id, name: shape.name, buildId: shape.buildId, args: shape.args,
    order: shape.order, boolAliases: shape.boolAliases, unrecognized: shape.unrecognized,
    restartOnCrash: shape.restartOnCrash,
    proxyEnabled: shape.proxyEnabled, proxyRoute: shape.proxyRoute, proxyPinned: shape.proxyPinned,
    companion: shape.companion,
    // A profile whose build was removed has no build id; without this its
    // "tuned on" stamp was wiped by every rewrite (a sweep's apply or undo,
    // the load-mode convert).
    buildVersionAuthored: shape.buildVersion,
    ...overrides,
  });
}

// First free name in the "<base>", "<base> 2", "<base> 3" series. Used by the
// auto-name-from-model path so the common case never hits the UNIQUE error.
function uniqueProfileName(base, { excludeId = null } = {}) {
  const db = getDb();
  const taken = (n) => !!db.prepare(
    'SELECT 1 FROM profiles WHERE name = ?' + (excludeId ? ' AND id <> ?' : '')
  ).get(...(excludeId ? [n, excludeId] : [n]));
  const clean = String(base || '').trim() || 'profile';
  if (!taken(clean)) return clean;
  for (let i = 2; i < 500; i++) if (!taken(`${clean} ${i}`)) return `${clean} ${i}`;
  return `${clean} ${Date.now()}`;
}

// Files the profile points at that are no longer on disk. Models are downloaded
// AND deleted in LM Studio, which leaves the Sindri profile behind — the first
// sign used to be a launch failure (field report 2026-08-26). Checked against
// the filesystem at list time, not the models table: a profile may point
// outside every scanned folder, and the scan is only as fresh as its last run.
// A sharded model stores its first shard, which is the file llama-server opens.
// A profile with NO model path is "no model", not "missing".
const FILE_FLAGS = [...DRAFT_MODEL_FLAGS, '--mmproj'];
function missingFilesOf(row) {
  const args = safeJsonParse(row.args_json, {}, `profile ${row.id} args_json`);
  const out = [];
  const seen = new Set();
  const check = (flag, p) => {
    if (typeof p !== 'string' || !p.trim() || seen.has(p)) return;
    seen.add(p);
    if (!fs.existsSync(p)) out.push({ flag, path: p });
  };
  check('--model', row.model_path || args['--model']);
  for (const flag of FILE_FLAGS) check(flag, args[flag]);
  return out;
}

function shapeProfile(row, currentBuildId) {
  if (!row) return null;
  const seq = safeJsonParse(row.order_json, null, `profile ${row.id} order_json`);
  const authored = row.build_id_authored ? getBuild(row.build_id_authored) : null;
  const current = currentBuildId ? getBuild(currentBuildId) : null;
  // The authored build row can be gone — removing a build in Setup nulls the id
  // (schema v6). The stamped version string outlives it, so both the provenance
  // and the mismatch warning survive the cleanup instead of silently blanking.
  const authoredVersion = authored ? authored.version : (row.build_version_authored || null);
  let buildMismatch = null;
  if (current && authoredVersion) {
    const differs = authored
      ? (authored.id !== current.id || authored.version !== current.version)
      : authoredVersion !== current.version;
    if (differs) {
      buildMismatch = { authored: authoredVersion, current: current.version, buildRemoved: !authored };
    }
  }
  return {
    id: row.id,
    name: row.name,
    modelPath: row.model_path,
    modelKey: row.model_key,
    quant: row.quant,
    ctx: row.ctx,
    hardwareKey: row.hardware_key,
    buildId: row.build_id_authored,
    buildVersion: authoredVersion,
    buildRemoved: !authored && !!authoredVersion,
    buildMismatch,
    args: safeJsonParse(row.args_json, {}, `profile ${row.id} args_json`),
    order: (seq && seq.order) || null,
    boolAliases: (seq && seq.boolAliases) || {},
    unrecognized: safeJsonParse(row.unrecognized_json, [], `profile ${row.id} unrecognized_json`),
    restartOnCrash: !!row.restart_on_crash,
    proxyEnabled: !!row.proxy_enabled,
    proxyRoute: row.proxy_route || null,
    proxyPinned: !!row.proxy_pinned,
    companion: !!row.companion,
    route: row.proxy_route || routeSlug(row.name),
    lastTokS: row.last_tok_s !== undefined ? row.last_tok_s : null,
    sizeBytes: row.model_size_bytes !== undefined ? row.model_size_bytes : null,
    isMoE: row.model_is_moe != null ? !!row.model_is_moe : null,
    missingFiles: missingFilesOf(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function listProfiles() {
  // last_tok_s: most recent observed generation speed from run history — the
  // log already measures it (runs.tok_s); surface it on the profile card.
  // Sweep candidates excluded: a collapsed candidate's 1.2 t/s must never
  // become the card's headline number. Exception: an APPLIED sweep's run counts
  // as an observation at the moment it was applied — the profile now launches
  // with exactly those args, so its measured speed is the best current number.
  // Undo clears applied_at and the card reverts with it.
  //
  // The applied run is NOT always the winner: a near-miss candidate can be
  // applied deliberately (schema v10). Joining on winner_run_id then puts the
  // winner's speed on a card whose profile holds a different config — reported
  // 2026-08-21, k=65 applied and the card still showed k=64's tok/s.
  // model_size_bytes / model_is_moe ride along from the model scan (join on
  // path) for the sidebar's sort-by-size and MoE filter. NULL when the model
  // was never scanned — the UI treats unknown as unknown, not as 0/false.
  return getDb().prepare(`
    SELECT profiles.*, (SELECT tok_s FROM (
                 SELECT r.tok_s AS tok_s, r.started_at AS observed_at, r.id AS ord
                   FROM runs r
                  WHERE r.profile_id = profiles.id AND r.tok_s IS NOT NULL
                    AND r.sweep_id IS NULL
                  UNION ALL
                 SELECT wr.tok_s, s.applied_at, wr.id
                   FROM sweeps s JOIN runs wr ON wr.id = COALESCE(s.applied_run_id, s.winner_run_id)
                  WHERE s.profile_id = profiles.id AND s.applied_at IS NOT NULL
                    AND wr.tok_s IS NOT NULL
               ) ORDER BY observed_at DESC, ord DESC LIMIT 1) AS last_tok_s,
           json_extract(m.metadata_json, '$.sizeBytes') AS model_size_bytes,
           json_extract(m.metadata_json, '$.isMoE') AS model_is_moe
    FROM profiles
    LEFT JOIN models m ON m.path = profiles.model_path
    ORDER BY profiles.updated_at DESC
  `).all().map((r) => shapeProfile(r, null));
}

function getProfile(id, currentBuildId = null) {
  const row = getDb().prepare('SELECT * FROM profiles WHERE id = ?').get(id);
  return shapeProfile(row, currentBuildId);
}

function duplicateProfile(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'no-such-profile' };
  let name = row.name + ' copy';
  let i = 2;
  while (db.prepare('SELECT 1 FROM profiles WHERE name = ?').get(name)) name = `${row.name} copy ${i++}`;
  const now = nowIso();
  // proxy_route deliberately NOT copied: routes must stay unique, and the copy
  // gets its own slug from its new name. proxy_enabled/pinned do carry over.
  const info = db.prepare(`
    INSERT INTO profiles (name, model_path, model_key, quant, ctx, hardware_key,
                          build_id_authored, build_version_authored, args_json,
                          order_json, unrecognized_json,
                          restart_on_crash, proxy_enabled, proxy_pinned, companion, created_at, updated_at)
    SELECT ?, model_path, model_key, quant, ctx, hardware_key,
           build_id_authored, build_version_authored, args_json,
           order_json, unrecognized_json,
           restart_on_crash, proxy_enabled, proxy_pinned, companion, ?, ?
    FROM profiles WHERE id = ?
  `).run(name, now, now, id);
  backupHook(info.lastInsertRowid);
  return { ok: true, id: info.lastInsertRowid, name };
}

function renameProfile(id, name) {
  try {
    getDb().prepare('UPDATE profiles SET name = ?, updated_at = ? WHERE id = ?').run(name, nowIso(), id);
  } catch (e) {
    return { ok: false, reason: e.message.includes('UNIQUE') ? 'name-taken' : e.message };
  }
  backupHook(id);
  return { ok: true };
}

function deleteProfile(id) {
  getDb().prepare('DELETE FROM profiles WHERE id = ?').run(id);
  backupHook(id, { deleted: true });
  return { ok: true };
}

// The doors of the three writes above, for a caller that can wait (ipc.js):
// ask whether the backup of this profile's model answers, then write.
async function duplicateProfileAsked(id) { await askBackupFor(id); return duplicateProfile(id); }
async function renameProfileAsked(id, name) { await askBackupFor(id); return renameProfile(id, name); }
async function deleteProfileAsked(id) { await askBackupFor(id); return deleteProfile(id); }

// Run history per profile: timestamp, load time, exit code, requested-vs-actual,
// estimate-vs-actual VRAM, tok/s (PRD §4.12). This table is the future sweep's input.
// The IPC shape of a run-history row (camelCase, JSON columns parsed).
// vramDriftWarn: the estimate missed the actual by more than the estimator's
// own tolerance — the History page used to hard-code its own 25%.
function shapeRun(r) {
  const est = r.vram_estimate_mb;
  const act = r.vram_actual_mb;
  return {
    id: r.id, startedAt: r.started_at, endedAt: r.ended_at, exitCode: r.exit_code,
    status: r.status, stopReason: r.stop_reason, failureMode: r.failure_mode,
    port: r.port, loadTimeMs: r.load_time_ms,
    vramEstimateMb: est, vramActualMb: act,
    vramDriftWarn: est != null && act != null && act > 0 && Math.abs(est - act) / act > ESTIMATE_DRIFT_WARN_FRACTION,
    tokS: r.tok_s, restartOf: r.restart_of,
    actuals: safeJsonParse(r.actual_json, {}, `run ${r.id} actual_json`),
    args: safeJsonParse(r.args_json, null, `run ${r.id} args_json`), // null = pre-v3 run
  };
}

function runHistory(profileId, limit = 50) {
  return getDb().prepare(`
    SELECT id, started_at, ended_at, exit_code, status, stop_reason, failure_mode,
           port, load_time_ms, vram_estimate_mb, vram_actual_mb, tok_s, actual_json,
           args_json, restart_of
    FROM runs WHERE profile_id = ? ORDER BY id DESC LIMIT ?
  `).all(profileId, limit).map(shapeRun);
}

module.exports = {
  saveProfile, saveProfileFrom, listProfiles, getProfile, duplicateProfile,
  renameProfile, deleteProfile, runHistory, routeSlug, uniqueProfileName,
  duplicateProfileAsked, renameProfileAsked, deleteProfileAsked,
  getProfileDefaults, setProfileDefaults, resetProfileDefaults,
};
