'use strict';
// llama.cpp binary registry (M1). Multiple registered builds; version probed via
// `llama-server --version` on register and on every app start. A version change
// invalidates the cached flag registry for that build (handled in flag-registry.js
// by keying the cache on build_number).

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { getDb } = require('./db');

const VERSION_TIMEOUT_MS = 15_000;

// llama-server prints its version to stderr, after backend-load noise. The line's
// shape changed upstream between b10353 and b10405 (2026-08): older builds print
// "version: 8508 (9f102a140)", newer ones "version: 0.1.0-dev (build 10423, commit
// a94d563ed)". Accept both; the build number remains the registry key either way,
// and the stored version string stays in the uniform "NNNN (commit)" shape.
function parseVersionOutput(text) {
  const modern = text.match(/version:\s*\S+\s*\(build\s+(\d+),\s*commit\s+([0-9a-f]+)\)/i);
  const m = modern || text.match(/version:\s*(\d+)\s*\(([0-9a-f]+)\)/i);
  if (!m) return null;
  return { buildNumber: Number(m[1]), commit: m[2], version: `${m[1]} (${m[2]})` };
}

function probeVersion(exePath) {
  return new Promise((resolve) => {
    execFile(exePath, ['--version'], { timeout: VERSION_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        // --version exits 0 on modern builds; parse both streams regardless.
        const raw = `${stderr}\n${stdout}`;
        const parsed = parseVersionOutput(raw);
        if (parsed) return resolve({ ok: true, ...parsed });
        // Quote what the exe actually printed: the version-line format has drifted
        // upstream before (b10405), and the bare message made that undiagnosable.
        resolve({
          ok: false,
          error: err ? `exit ${err.code ?? 'error'}: ${String(err.message).slice(0, 200)}`
                     : `no version line in output: "${raw.trim().slice(0, 160)}"`,
        });
      });
  });
}

async function registerBuild(exePath) {
  if (!fs.existsSync(exePath)) return { ok: false, error: 'file not found: ' + exePath };
  const probe = await probeVersion(exePath);
  if (!probe.ok) return { ok: false, error: 'could not read version: ' + probe.error };

  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO builds (path, version, build_number, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      version = excluded.version,
      build_number = excluded.build_number,
      last_seen = excluded.last_seen
  `).run(exePath, probe.version, probe.buildNumber, now, now);

  const row = db.prepare('SELECT * FROM builds WHERE path = ?').get(exePath);
  return { ok: true, build: row };
}

// The IPC shape of a build row — camelCase like every other list the renderer
// gets (2026-09-05; it used to be the raw SELECT *). `fileName` saves the
// renderer a path split. Main-internal callers (getBuild, the updater) keep
// the raw row.
function shapeBuild(row) {
  if (!row) return null;
  return {
    id: row.id, path: row.path, fileName: path.basename(row.path),
    version: row.version, buildNumber: row.build_number,
    firstSeen: row.first_seen, lastSeen: row.last_seen,
  };
}

function listBuilds() {
  // Stable, meaningful order: newest llama.cpp build first. NEVER last_seen —
  // refreshAll re-stamps every build each startup, which made the order (and the
  // renderer's default active build) rotate across restarts.
  return getDb().prepare('SELECT * FROM builds ORDER BY build_number DESC, id').all().map(shapeBuild);
}

function getBuild(id) {
  return getDb().prepare('SELECT * FROM builds WHERE id = ?').get(id);
}

// The build a profile spawns on: the one it was authored against, else the
// most recently seen. Owned once (2026-09-05) — the supervisor, the sweep's
// pre-flight validation and its draft-dimension registry each resolved this
// by hand, with comments promising they matched. last_seen first: "newest"
// here means the build most recently confirmed present on disk. But refreshAll
// stamps EVERY build with one last_seen at each start, so after any boot the
// order is a tie and SQLite broke it by rowid — the OLDEST registered build
// (found 2026-09-06: 30 profiles whose authored build was removed launched on
// b10642 with b10816 installed; the renderer's list had the same scar fixed on
// 2026-07-19). The tie breaks on build_number, then id.
function resolveForProfile(profileRow) {
  const authored = profileRow && profileRow.build_id_authored != null ? getBuild(profileRow.build_id_authored) : null;
  return authored
    || getDb().prepare('SELECT * FROM builds ORDER BY last_seen DESC, build_number DESC, id DESC LIMIT 1').get()
    || null;
}

// What removing this build would touch. Remove is destructive and irreversible
// (the cached --help parse goes with it), so the UI asks first, with these
// numbers in hand rather than a generic "are you sure".
function buildUsage(id) {
  const db = getDb();
  const build = db.prepare('SELECT * FROM builds WHERE id = ?').get(id);
  if (!build) return { ok: false, reason: 'no-such-build' };
  return {
    ok: true,
    build,
    profiles: db.prepare(
      'SELECT id, name FROM profiles WHERE build_id_authored = ? ORDER BY name'
    ).all(id),
    flagCount: db.prepare('SELECT count(*) c FROM flag_registry WHERE build_id = ?').get(id).c,
  };
}

// Schema v6 made this work at all: profiles.build_id_authored was declared with
// no ON DELETE action, so removing a build that any profile was authored against
// failed with SQLITE_CONSTRAINT_FOREIGNKEY (field report 2026-07-27). It is now
// ON DELETE SET NULL, and profiles.build_version_authored keeps the provenance
// string after the build row is gone. flag_registry cascades, as it always did.
function removeBuild(id) {
  const usage = buildUsage(id);
  if (!usage.ok) return usage;
  getDb().prepare('DELETE FROM builds WHERE id = ?').run(id);
  pruneParserStamps();
  return {
    ok: true,
    removed: { id, version: usage.build.version, path: usage.build.path },
    clearedProfiles: usage.profiles.map((p) => p.name),
    flagsDropped: usage.flagCount,
  };
}

// flag-registry.js stamps each build's cached registry with the parser version
// that wrote it, as a settings row (`registry_parser_version:<build id>`). The
// cascade that drops a removed build's flag_registry rows cannot reach a
// settings row, so every removal left one behind (52 of 54 were dead on
// 2026-10-07). Runs with each removal, and once at startup for the backlog.
function pruneParserStamps() {
  return getDb().prepare(
    "DELETE FROM settings WHERE substr(key, 1, 24) = 'registry_parser_version:' " +
    'AND CAST(substr(key, 25) AS INTEGER) NOT IN (SELECT id FROM builds)'
  ).run().changes;
}

// On app start: re-probe every registered build. Returns builds whose version
// changed (callers surface these; flag-registry re-parses lazily) and builds
// whose exe has gone missing.
async function refreshAll() {
  const db = getDb();
  pruneParserStamps();
  const changed = [];
  const missing = [];
  const now = new Date().toISOString(); // one stamp for the whole sweep
  // Shaped rows on purpose: `changed` / `missing` go to the renderer as the
  // builds:changed push. (Caught by m1 on 2026-09-05 when listBuilds went
  // camelCase and this compared against the old column name.)
  for (const b of listBuilds()) {
    if (!fs.existsSync(b.path)) { missing.push(b); continue; }
    const probe = await probeVersion(b.path);
    if (!probe.ok) { missing.push({ ...b, probeError: probe.error }); continue; }
    if (probe.buildNumber !== b.buildNumber) {
      changed.push({ ...b, previousVersion: b.version, version: probe.version, buildNumber: probe.buildNumber });
    }
    db.prepare('UPDATE builds SET version = ?, build_number = ?, last_seen = ? WHERE id = ?')
      .run(probe.version, probe.buildNumber, now, b.id);
  }
  return { changed, missing };
}

module.exports = { registerBuild, listBuilds, shapeBuild, getBuild, resolveForProfile, buildUsage, removeBuild, pruneParserStamps, refreshAll };
