-- A Sindri database at schema v1, as 1.0 wrote it (2026-07-18), with what
-- someone had saved in it: a build, a profile tuned on it, one run, a model
-- and a setting. The migrate gate upgrades it.
--
-- The CREATE statements are history. They are copied here once and must never
-- follow src/main/db.js, or the gate would upgrade a database nobody has. The
-- gate stamps `PRAGMA user_version = 1` after running this file.

CREATE TABLE builds (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  path          TEXT NOT NULL UNIQUE,
  version       TEXT,
  build_number  INTEGER,
  first_seen    TEXT NOT NULL,
  last_seen     TEXT NOT NULL
);

CREATE TABLE flag_registry (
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

CREATE TABLE profiles (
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

CREATE TABLE runs (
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

CREATE TABLE models (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  path          TEXT NOT NULL UNIQUE,
  sha_or_mtime  TEXT,
  metadata_json TEXT,
  last_scanned  TEXT
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX idx_runs_profile ON runs(profile_id);
CREATE INDEX idx_registry_build ON flag_registry(build_id);

INSERT INTO builds (id, path, version, build_number, first_seen, last_seen)
  VALUES (1, 'C:/old/llama-server.exe', 'b5857', 5857, '2026-07-18T00:00:00.000Z', '2026-07-18T00:00:00.000Z');
INSERT INTO flag_registry (build_id, name, aliases_json, value_type)
  VALUES (1, '--ctx-size', '["-c","--ctx-size"]', 'int');
INSERT INTO profiles (id, name, model_path, quant, ctx, build_id_authored, args_json, created_at, updated_at)
  VALUES (1, 'old profile', 'C:/models/a.gguf', 'Q4_K_M', 8192, 1, '{"--ctx-size":"8192"}',
          '2026-07-18T00:00:00.000Z', '2026-07-18T00:00:00.000Z');
INSERT INTO runs (id, profile_id, started_at, ended_at, exit_code, status)
  VALUES (1, 1, '2026-07-18T00:01:00.000Z', '2026-07-18T00:02:00.000Z', 0, 'exited');
INSERT INTO models (id, path, metadata_json) VALUES (1, 'C:/models/a.gguf', '{}');
INSERT INTO settings (key, value) VALUES ('kept', 'yes');
