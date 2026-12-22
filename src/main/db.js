'use strict';
// better-sqlite3 init + schema: userData location, WAL, foreign keys, PRAGMA
// user_version migrations.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const paths = require('./paths');

// The newest schema this version reads and writes: the number of the last
// step in migrate(). A database above it was written by a newer Sindri and is
// refused; migrate() itself throws if the two ever disagree.
const LATEST = 15;
// How many pre-upgrade copies of the database stay beside it.
const KEEP_COPIES = 2;

let db = null;

// Opens the database, upgrading it first when it is older. When it cannot, it
// throws and hands out nothing — on that call or the next: `db` is set only
// once the upgrade is whole. The caller that matters is the start-up
// (index.js), which shows the message and exits.
function getDb() {
  if (db) return db;
  const file = paths.dbPath();
  const d = new Database(file);
  try {
    const from = d.pragma('user_version', { simple: true });
    if (from > LATEST) throw newerDatabase(file, from); // before anything is written to it
    d.pragma('journal_mode = WAL');
    d.pragma('foreign_keys = ON');
    const upgrading = from > 0 && from < LATEST; // a new database has nothing to keep
    if (upgrading) keepCopy(d, file, from);
    migrate(d, file);
    if (upgrading) pruneCopies(file);
  } catch (e) {
    try { d.close(); } catch { /* the first error is the one to report */ }
    throw e;
  }
  db = d;
  return db;
}

// Sindri's own pre-upgrade copies beside the database, newest schema first:
// `sindri.db.bak-v<N>` and nothing else. A copy someone made by hand
// (`sindri.db.bak-20260820-110430`, `sindri.db.bak-v12-mine`) is not on the list.
function ownCopies(file) {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak-v`;
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter((f) => f.startsWith(prefix) && /^\d+$/.test(f.slice(prefix.length)))
    .map((f) => ({ path: path.join(dir, f), version: Number(f.slice(prefix.length)) }))
    .sort((a, b) => b.version - a.version);
}

// The database as it is, copied beside itself before an upgrade touches it,
// named for the schema it holds. VACUUM INTO writes a whole, consistent
// database (what is still in the WAL included) and refuses a name that exists,
// so the copy is written as a .tmp and takes its name only when it is
// complete: a start that was cut short leaves a .tmp this one clears, never
// half a copy under the real name. An earlier copy of the same schema version
// is replaced — it is the same database, earlier. No copy, no upgrade.
function keepCopy(d, file, from) {
  const dest = `${file}.bak-v${from}`;
  const tmp = `${dest}.tmp`;
  try {
    fs.rmSync(tmp, { force: true });
    d.prepare('VACUUM INTO ?').run(tmp);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the error below is the one to report */ }
    const err = new Error(`Sindri did not upgrade its database (schema v${from} to v${LATEST}) `
      + `because it could not first copy it to ${dest}: ${e.message}`);
    err.cause = e;
    throw err;
  }
}

// After an upgrade that worked: the two newest copies stay. A copy that will
// not go is left and said so; it never stops a start.
function pruneCopies(file) {
  for (const old of ownCopies(file).slice(KEEP_COPIES)) {
    try { fs.rmSync(old.path, { force: true }); }
    catch (e) { console.warn(`[db] could not remove the old copy ${old.path}: ${e.message}`); }
  }
}

function newerDatabase(file, found) {
  const base = path.basename(file);
  const these = `${base} (with ${base}-wal and ${base}-shm, if they are there)`;
  const back = ownCopies(file).find((c) => c.version <= LATEST);
  return new Error(
    `This database was written by a newer Sindri: its schema is v${found}, and this version reads up to v${LATEST}.\n\n`
    + 'Install the newer Sindri again to use it.\n\n'
    + (back
      ? `To go back to this version instead: move ${these} out of its folder, then copy ${back.path} there as ${base}. `
        + 'That copy was made just before an upgrade, so anything saved after it is not in it.'
      : `To start empty with this version instead: move ${these} out of its folder.`));
}

// Schema steps, oldest first. The rules for a new one:
//   - `step(N, () => { … })` at the end, and LATEST = N above.
//   - A new column goes in through addColumn, never a bare ALTER.
//   - Everything else it runs must be safe to run on a database that already
//     has it (CREATE … IF NOT EXISTS).
//   - The gates hold the number as a literal (m0, migrate): change it there.
// Each step is one transaction — its DDL and its version stamp land together
// or not at all (SQLite rolls back both). Before 3.5.2 a step was bare ALTERs
// followed by the stamp, so a kill between them left a database the next
// start died on with `duplicate column name`; addColumn is what lets such a
// database finish.
function migrate(d, file) {
  const version = d.pragma('user_version', { simple: true });
  let at = version; // the last step that landed, for the error's account of where things stand

  const stopped = (to, cause) => {
    const copy = version > 0
      ? `\n\nThe copy made before the upgrade is ${file}.bak-v${version}; the Sindri you had before can open it.`
      : '';
    const e = new Error(`Upgrading Sindri's database stopped at schema v${to} (of v${LATEST}): ${cause.message}.\n\n`
      + `That step was undone, so the database is whole, at schema v${at}.${copy}`);
    e.cause = cause;
    e.dataChanged = at > version; // earlier steps landed: "nothing was changed" would be false
    return e;
  };
  const step = (to, run) => {
    if (version >= to) return;
    d.exec('BEGIN');
    try {
      run();
      d.pragma(`user_version = ${to}`);
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* SQLite had already rolled it back */ }
      throw stopped(to, e);
    }
    at = to;
  };
  const addColumn = (table, name, decl) => {
    if (d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name)) return;
    d.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  };

  step(1, () => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS builds (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        path          TEXT NOT NULL UNIQUE,
        version       TEXT,
        build_number  INTEGER,
        first_seen    TEXT NOT NULL,
        last_seen     TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS flag_registry (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        build_id         INTEGER NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        aliases_json     TEXT NOT NULL,
        value_type       TEXT NOT NULL,
        enum_values_json TEXT,
        default_value    TEXT,
        help_text        TEXT,
        env_var          TEXT,
        section          TEXT,
        UNIQUE(build_id, name)
      );

      CREATE TABLE IF NOT EXISTS profiles (
        id                 INTEGER PRIMARY KEY AUTOINCREMENT,
        name               TEXT NOT NULL UNIQUE,
        model_path         TEXT,
        model_key          TEXT,
        quant              TEXT,
        ctx                INTEGER,
        hardware_key       TEXT,
        build_id_authored  INTEGER REFERENCES builds(id),
        args_json          TEXT NOT NULL DEFAULT '{}',
        order_json         TEXT,
        unrecognized_json  TEXT NOT NULL DEFAULT '[]',
        restart_on_crash   INTEGER NOT NULL DEFAULT 0,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id       INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
        started_at       TEXT NOT NULL,
        ended_at         TEXT,
        exit_code        INTEGER,
        port             INTEGER,
        pid              INTEGER,
        pid_ctime        TEXT,
        status           TEXT NOT NULL DEFAULT 'spawning',
        stop_reason      TEXT,
        failure_mode     TEXT,
        restart_of       INTEGER REFERENCES runs(id),
        load_time_ms     INTEGER,
        actual_json      TEXT,
        vram_estimate_mb INTEGER,
        vram_actual_mb   INTEGER,
        tok_s            REAL,
        log_path         TEXT
      );

      CREATE TABLE IF NOT EXISTS models (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        path          TEXT NOT NULL UNIQUE,
        sha_or_mtime  TEXT,
        metadata_json TEXT,
        last_scanned  TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key   TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_runs_profile ON runs(profile_id);
      CREATE INDEX IF NOT EXISTS idx_registry_build ON flag_registry(build_id);
    `);
  });
  step(2, () => {
    // v1.5 swap proxy (PRD §9.1). Additive only — AD-6's promise that the schema
    // grows without breaking anything that exists.
    addColumn('profiles', 'proxy_enabled', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('profiles', 'proxy_route', 'TEXT');
    addColumn('profiles', 'proxy_pinned', 'INTEGER NOT NULL DEFAULT 0');
    d.exec(`
      CREATE TABLE IF NOT EXISTS proxy_requests (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id  INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
        route       TEXT NOT NULL,
        ts          TEXT NOT NULL,
        method      TEXT NOT NULL,
        path        TEXT NOT NULL,
        status      INTEGER,
        duration_ms INTEGER,
        streamed    INTEGER NOT NULL DEFAULT 0,
        swap_ms     INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_proxy_requests_profile ON proxy_requests(profile_id);
    `);
  });
  step(3, () => {
    // Args snapshot per run (2026-07-21). Run history had tok/s and VRAM
    // actuals but not the args the run launched with — "which n-cpu-moe was
    // fastest" needed VRAM-delta archaeology. Canonical profile args, frozen
    // at spawn; the v2 sweep (sweep.js, in-app since 2026-07-22 — AD-6) reads
    // this column.
    addColumn('runs', 'args_json', 'TEXT');
  });
  step(4, () => {
    // v2 integrated tuning sweep (PRD §9.2). Candidate DATA fits the v3 schema
    // unchanged — args_json/tok_s/vram_actual_mb/load_time_ms landed in v1..v3
    // exactly as AD-6 promised, so §9.2's "no migration required" claim holds.
    // This migration adds NEW-FEATURE bookkeeping only: a sweeps table grouping
    // candidates under one operation (winner, restore snapshot, undo), plus a
    // nullable runs.sweep_id back-reference. Not v1 schema drift.
    d.exec(`
      CREATE TABLE IF NOT EXISTS sweeps (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id       INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
        knob_flag        TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'running',
        started_at       TEXT NOT NULL,
        ended_at         TEXT,
        winner_run_id    INTEGER REFERENCES runs(id) ON DELETE SET NULL,
        wall_mb          INTEGER,
        baseline_mb      INTEGER,
        prior_state_json TEXT,
        prior_args_json  TEXT,
        result_json      TEXT,
        applied_at       TEXT,
        note             TEXT
      );
    `);
    addColumn('runs', 'sweep_id', 'INTEGER REFERENCES sweeps(id) ON DELETE SET NULL');
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_sweep ON runs(sweep_id);
      CREATE INDEX IF NOT EXISTS idx_sweeps_profile ON sweeps(profile_id);
    `);
  });
  step(5, () => {
    // v3 overnight frontier sweep (PRD §9.4). Additive: a queue groups sweeps;
    // each queued sweep records which context tier it ran at. prior_state_json
    // mirrors sweeps' own column — FD-8's queue-level restore must survive a
    // crash, so the snapshot lives on the row.
    d.exec(`
      CREATE TABLE IF NOT EXISTS sweep_queues (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at       TEXT NOT NULL,
        ended_at         TEXT,
        status           TEXT NOT NULL,
        budget_min       REAL,
        prior_state_json TEXT,
        report_json      TEXT
      );
    `);
    addColumn('sweeps', 'queue_id', 'INTEGER REFERENCES sweep_queues(id) ON DELETE SET NULL');
    addColumn('sweeps', 'ctx_tier', 'INTEGER');
    d.exec('CREATE INDEX IF NOT EXISTS idx_sweeps_queue ON sweeps(queue_id);');
  });
  if (version < 6) {
    // Not through step(): this one turns foreign keys off, which SQLite
    // ignores inside a transaction, so it opens its own.
    //
    // Field report 2026-07-27: removing a registered build threw
    // SQLITE_CONSTRAINT_FOREIGNKEY for every build that had profiles authored
    // against it. `profiles.build_id_authored` was declared REFERENCES
    // builds(id) with NO delete action, so SQLite's default (NO ACTION) blocked
    // the parent DELETE — builds with zero profiles deleted fine, which is why
    // it read as random. flag_registry.build_id already had ON DELETE CASCADE;
    // this column was simply missed in v1.
    //
    // The stamp is informational (PRD §4.12: "warns on load if the current
    // build differs"), so blocking the delete forever is wrong — pruning stale
    // llama.cpp builds is routine. SET NULL is the right action.
    //
    // But nulling the id alone would silently destroy provenance for 43 tuned
    // profiles ("which build was this tuned on?" is load-bearing in a tuning
    // app). So build_version_authored carries the human-readable version
    // forward and outlives the build row. SQLite cannot alter a column's FK in
    // place — this is the documented 12-step table rebuild.
    const fkWasOn = d.pragma('foreign_keys', { simple: true });
    d.pragma('foreign_keys = OFF'); // must be outside the transaction
    try {
      d.exec('BEGIN');
      d.exec(`
        CREATE TABLE profiles_v6 (
          id                     INTEGER PRIMARY KEY AUTOINCREMENT,
          name                   TEXT NOT NULL UNIQUE,
          model_path             TEXT,
          model_key              TEXT,
          quant                  TEXT,
          ctx                    INTEGER,
          hardware_key           TEXT,
          build_id_authored      INTEGER REFERENCES builds(id) ON DELETE SET NULL,
          build_version_authored TEXT,
          args_json              TEXT NOT NULL DEFAULT '{}',
          order_json             TEXT,
          unrecognized_json      TEXT NOT NULL DEFAULT '[]',
          restart_on_crash       INTEGER NOT NULL DEFAULT 0,
          created_at             TEXT NOT NULL,
          updated_at             TEXT NOT NULL,
          proxy_enabled          INTEGER NOT NULL DEFAULT 0,
          proxy_route            TEXT,
          proxy_pinned           INTEGER NOT NULL DEFAULT 0
        );

        INSERT INTO profiles_v6 (id, name, model_path, model_key, quant, ctx,
                                 hardware_key, build_id_authored, build_version_authored,
                                 args_json, order_json, unrecognized_json,
                                 restart_on_crash, created_at, updated_at,
                                 proxy_enabled, proxy_route, proxy_pinned)
          SELECT p.id, p.name, p.model_path, p.model_key, p.quant, p.ctx,
                 p.hardware_key, p.build_id_authored, b.version,
                 p.args_json, p.order_json, p.unrecognized_json,
                 p.restart_on_crash, p.created_at, p.updated_at,
                 p.proxy_enabled, p.proxy_route, p.proxy_pinned
            FROM profiles p LEFT JOIN builds b ON b.id = p.build_id_authored;

        DROP TABLE profiles;
        ALTER TABLE profiles_v6 RENAME TO profiles;
      `);
      const violations = d.pragma('foreign_key_check');
      if (violations.length) {
        d.exec('ROLLBACK');
        throw new Error('schema v6 rebuild left FK violations: ' + JSON.stringify(violations));
      }
      d.pragma('user_version = 6');
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw stopped(6, e);
    } finally {
      if (fkWasOn) d.pragma('foreign_keys = ON');
    }
    at = 6;
  }
  step(7, () => {
    // v7 (2026-08-20): what llama.cpp actually allocated, per run. Additive,
    // AD-6-clean — no existing column changes meaning and pre-v7 runs read null.
    //
    // The estimator derives KV from GGUF metadata, which needed two hand-kept
    // per-architecture tables and still left two residuals. llama.cpp prints the
    // truth on every launch; this column keeps it so the estimate can correct
    // itself per model instead of the tables growing a row per new architecture.
    // Stores the SHAPE (cells/layers/embdPerLayer per cache group), which is
    // context-independent and therefore re-prices the model at any context.
    addColumn('runs', 'kv_observed_json', 'TEXT');
  });
  step(8, () => {
    // The vision projector's device cost, broken out of vram_actual_mb.
    //
    // It is real, resident VRAM and belongs in the total the user is shown —
    // but it is COLD during text generation, and Windows evicts cold pages
    // first. Measured over the stored corpus (2026-08-21): every run whose
    // declared footprint exceeds the card is a vision model, and every one of
    // them turned 59-65 tok/s with no collapse. Projector-sized over-commit
    // costs nothing, so the sweep's wall gates on the footprint MINUS this,
    // while the reported figure keeps it.
    addColumn('runs', 'vram_projector_mb', 'REAL');
  });
  step(9, () => {
    // A one-candidate "test" run reuses the whole sweep engine (spawn, warmup
    // discard, measured generations, wall verdict, snapshot/restore), so it
    // lands in the sweeps table like anything else. This column is what keeps
    // it honest in the history: a test measured ONE config and searched
    // nothing, and reading it as a sweep would badly overstate what was tried.
    addColumn('sweeps', 'mode', 'TEXT');
  });
  step(10, () => {
    // WHICH candidate was applied. Until now an apply could only ever be the
    // winner, so `applied_at` alone said everything. A near-miss candidate can
    // now be applied deliberately (a config rejected by less than the noise in
    // the baseline it was measured against), and then "applied" without a
    // subject would point at the winner and be wrong.
    addColumn('sweeps', 'applied_run_id', 'INTEGER');
  });
  step(11, () => {
    // Per-model "hide from the picker" (2026-08-22): companion drafters and
    // files the user never wants to profile clutter the new-profile picker.
    // A column, not a settings list: it rides the row, the scan upsert never
    // touches it, and listModels can return it in the same query.
    addColumn('models', 'hidden', 'INTEGER NOT NULL DEFAULT 0');
  });
  step(12, () => {
    // v1.7 external proxy routes (PRD §9.6, 2026-08-24). Routes that front
    // OpenAI-compatible endpoints Sindri does NOT own (XR-1: a name → base-URL
    // mapping, not a profile — no lifecycle here). Additive; no FK into any
    // table the app deletes from, so the m0 category lock is untouched.
    // For a second engine beside llama.cpp, reached through the same address.
    d.exec(`
      CREATE TABLE IF NOT EXISTS external_routes (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        route         TEXT NOT NULL UNIQUE,
        base_url      TEXT NOT NULL,
        health_path   TEXT NOT NULL DEFAULT '/health',
        declared_type TEXT,
        quant         TEXT,
        ctx           INTEGER,
        note          TEXT,
        enabled       INTEGER NOT NULL DEFAULT 1,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
    `);
  });
  step(13, () => {
    // Companion profiles (2026-10-07): a profile that runs BESIDE whatever
    // else is resident — an embedding model that apps call between chat
    // requests. Exclusive residency would otherwise have each embedding
    // request evict the chat model and the next chat request evict the
    // embedder. Additive, default off: nothing changes for existing profiles.
    addColumn('profiles', 'companion', 'INTEGER NOT NULL DEFAULT 0');
  });
  step(14, () => {
    // Who called (2026-10-11). A route was being loaded every ten minutes and
    // the rollup could say which route and never which app. Additive: rows
    // written before v14 read null, which the Servers page shows as "not
    // recorded". caller is the label (a best guess — a PM2 service name, a
    // project folder, an exe name), caller_pid the fact under it, and
    // caller_detail the rest as JSON (exe, command line, user agent, origin,
    // and what the label was derived from).
    addColumn('proxy_requests', 'caller', 'TEXT');
    addColumn('proxy_requests', 'caller_pid', 'INTEGER');
    addColumn('proxy_requests', 'caller_detail', 'TEXT');
  });
  step(15, () => {
    // The request log by time (3.5.4, C11). The Servers page reads the last
    // day of it and the newest loads, and both read the whole log: 98 ms each
    // over 169,560 rows, with the main process standing still; under 1 ms
    // with this. It also finds the rows past 90 days, which proxy.js deletes
    // — not this step: an upgrade deletes nothing.
    d.exec('CREATE INDEX IF NOT EXISTS idx_proxy_requests_ts ON proxy_requests(ts)');
  });
  // step(16, () => { … })  -- the next one goes here, and LATEST follows it

  const ended = d.pragma('user_version', { simple: true });
  if (ended !== LATEST) throw new Error(`db.js: the last schema step is v${ended} and LATEST says v${LATEST}`);
}

// JSON columns are Sindri's own writes, but one corrupt row must not reject a
// whole list IPC (a rejected profiles:list blanked the Profiles page). The
// caller names the fallback; the row and the reason are logged, never hidden.
function safeJsonParse(text, fallback, label = 'json') {
  if (text == null || text === '') return fallback;
  try { return JSON.parse(text); }
  catch (e) {
    console.error(`[db] ${label}: unreadable JSON, using ${JSON.stringify(fallback)} — ${e.message}`);
    return fallback;
  }
}

function getSetting(key, fallback = null) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

// A numeric setting with a fallback. Unset or '' → fallback (Number(null) is
// 0, and a missing setting must never read as zero); NaN or negative →
// fallback. Sweep, queue and proxy each kept a verbatim copy until 2026-09-05.
function getSettingNum(key, fallback) {
  const raw = getSetting(key, null);
  if (raw == null || raw === '') return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function setSetting(key, value) {
  getDb().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function close() {
  if (db) { db.close(); db = null; }
}

module.exports = { getDb, getSetting, getSettingNum, setSetting, safeJsonParse, close };
