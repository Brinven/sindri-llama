'use strict';
// MIGRATE gate (3.5.2, review B3): what a schema upgrade does to a database
// that already holds someone's profiles. Every leg puts a database file where
// the app keeps it — the smoke userData's sindri.db — and opens it the way the
// app does, through db.getDb(). No llama-server, no network.
//
// The old database is schema v1 as Sindri 1.0 wrote it, with rows in it:
// tools/fixtures/sindri-v1.sql. Those CREATE statements are history and must
// never follow db.js, or the gate would upgrade a database nobody has.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const Database = require('better-sqlite3');
const { setupSmokeEnv, fail, pass, ok, assert } = require('./_smoke-helpers');

const dir = setupSmokeEnv('MIGRATE');
const FILE = path.join(dir, 'sindri.db');
const LATEST = 15; // a literal on purpose: the gate does not ask db.js what "latest" is

const V1 = fs.readFileSync(path.join(__dirname, 'fixtures', 'sindri-v1.sql'), 'utf8');

app.whenReady().then(() => {
  try {
    const dbm = require('../src/main/db');

    // Read or change a database file behind the app's back, on a handle of our own.
    const raw = (fn, file = FILE) => { const d = new Database(file); try { return fn(d); } finally { d.close(); } };
    const version = (d) => d.pragma('user_version', { simple: true });
    const columns = (d, table) => d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    const baks = () => fs.readdirSync(dir).filter((f) => f.startsWith('sindri.db.bak')).sort();
    const bak = (v) => path.join(dir, `sindri.db.bak-v${v}`);
    const thrown = (fn) => { try { fn(); return null; } catch (e) { return e; } };

    function wipe() {
      dbm.close();
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith('sindri.db')) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
      }
    }
    function makeV1(extra) {
      wipe();
      raw((d) => {
        d.exec(V1);
        d.pragma('user_version = 1');
        if (extra) extra(d);
      });
    }
    // Schema v13: v14 only added three columns to proxy_requests.
    function makeV13(extra) {
      wipe();
      dbm.getDb();
      dbm.close();
      raw((d) => {
        for (const c of ['caller', 'caller_pid', 'caller_detail']) d.exec(`ALTER TABLE proxy_requests DROP COLUMN ${c}`);
        d.prepare("INSERT INTO settings (key, value) VALUES ('kept', 'yes')").run();
        d.pragma('user_version = 13');
        if (extra) extra(d);
      });
    }

    // --- an old database, upgraded all the way ---
    makeV1();
    {
      const d = dbm.getDb();
      assert(version(d) === LATEST, `a v1 database ended at v${version(d)}, expected v${LATEST}`);
      const p = d.prepare('SELECT * FROM profiles WHERE id = 1').get();
      assert(p && p.name === 'old profile' && p.args_json === '{"--ctx-size":"8192"}' && p.quant === 'Q4_K_M',
        `the profile did not come through: ${JSON.stringify(p)}`);
      assert(p.build_version_authored === 'b5857', `"tuned on" was not carried onto the profile: ${p.build_version_authored}`);
      assert(p.proxy_enabled === 0 && p.proxy_pinned === 0 && p.companion === 0, `new columns lack their defaults: ${JSON.stringify(p)}`);
      const r = d.prepare('SELECT * FROM runs WHERE id = 1').get();
      assert(r && r.profile_id === 1 && r.status === 'exited' && r.sweep_id === null && r.args_json === null,
        `the run did not come through: ${JSON.stringify(r)}`);
      assert(d.prepare('SELECT hidden FROM models WHERE id = 1').get().hidden === 0, 'models.hidden lacks its default');
      assert(d.prepare("SELECT value FROM settings WHERE key = 'kept'").get().value === 'yes', 'a setting was lost');
      assert(d.pragma('foreign_key_check').length === 0, `foreign keys broken: ${JSON.stringify(d.pragma('foreign_key_check'))}`);
      assert(d.pragma('integrity_check', { simple: true }) === 'ok', 'integrity_check is not ok');
    }
    ok(`a v1 database with a profile, a run and a setting upgrades to v${LATEST} and keeps them`);

    // --- and the database as it was is kept beside it ---
    assert(JSON.stringify(baks()) === '["sindri.db.bak-v1"]', `expected one copy named for the version it holds, found ${JSON.stringify(baks())}`);
    {
      const copy = raw((b) => ({ v: version(b), name: b.prepare('SELECT name FROM profiles WHERE id = 1').get().name, cols: columns(b, 'profiles') }), bak(1));
      assert(copy.v === 1 && copy.name === 'old profile' && !copy.cols.includes('proxy_enabled'),
        `sindri.db.bak-v1 is not the database as it was: ${JSON.stringify(copy)}`);
    }
    ok('the database as it was is beside it: sindri.db.bak-v1, schema v1, the profile in it');

    // --- a new database has nothing to keep ---
    wipe();
    assert(version(dbm.getDb()) === LATEST, 'a new database is not at the latest schema');
    assert(baks().length === 0, `a new database was copied: ${baks().join(', ')}`);
    ok('a new database gets no copy');

    // --- a step that cannot finish leaves nothing of itself behind ---
    // v2 adds three columns to profiles and then indexes proxy_requests(profile_id).
    // A proxy_requests without that column stops it at the index, after the
    // columns went in.
    makeV1((d) => d.exec('CREATE TABLE proxy_requests (x INTEGER)'));
    {
      const first = thrown(() => dbm.getDb());
      assert(first, 'a v2 step that cannot finish did not stop the start');
      assert(/\bv2\b/.test(first.message), `the error does not name the step: ${first.message}`);
      assert(!first.dataChanged, 'the error says the database changed, and nothing landed');
      const second = thrown(() => dbm.getDb());
      assert(second, 'after a failed upgrade, the next getDb() handed out the half-upgraded database');
      const after = raw((d) => ({ v: version(d), cols: columns(d, 'profiles'), name: d.prepare('SELECT name FROM profiles WHERE id = 1').get().name }));
      assert(after.v === 1, `the failed step moved the version to v${after.v}`);
      const stayed = ['proxy_enabled', 'proxy_route', 'proxy_pinned'].filter((c) => after.cols.includes(c));
      assert(stayed.length === 0, `half of the failed step stayed: ${stayed.join(', ')}`);
      assert(after.name === 'old profile', 'the profile is gone');
    }
    ok('a step that fails is undone whole: same schema version, none of its columns, and no database handed out');

    // --- when earlier steps landed before the one that failed, the error says so ---
    // v4 indexes sweeps(profile_id); a sweeps table without it stops v4 after
    // v2 and v3 went in. Each of those is whole, so the database is a good v3.
    makeV1((d) => d.exec('CREATE TABLE sweeps (x INTEGER)'));
    {
      const e = thrown(() => dbm.getDb());
      assert(e && /\bv4\b/.test(e.message) && /\bv3\b/.test(e.message), `the error does not say it stopped at v4 with the database at v3: ${e && e.message}`);
      assert(e.dataChanged === true, 'two steps landed and the error does not say the database changed');
      assert(e.message.includes(bak(1)), `the error does not name the copy made before the upgrade: ${e.message}`);
      const after = raw((d) => ({ v: version(d), runs: columns(d, 'runs'), profiles: columns(d, 'profiles') }));
      assert(after.v === 3 && after.profiles.includes('proxy_pinned') && after.runs.includes('args_json') && !after.runs.includes('sweep_id'),
        `expected a whole v3 (v2 and v3 in, nothing of v4): ${JSON.stringify(after)}`);
      assert(raw((b) => version(b), bak(1)) === 1, 'the copy made before the upgrade is not the v1 database');
    }
    ok('a failure at v4 leaves a whole v3, says the database changed, and names the v1 copy');

    // --- a database the old code left between an ALTER and its version stamp ---
    makeV1((d) => d.exec('ALTER TABLE profiles ADD COLUMN proxy_enabled INTEGER NOT NULL DEFAULT 0'));
    {
      const e = thrown(() => dbm.getDb());
      assert(!e, `a v1 database that already has v2's first column cannot start: ${e && e.message}`);
      const d = dbm.getDb();
      assert(version(d) === LATEST, `ended at v${version(d)}`);
      assert(d.prepare('SELECT name, proxy_enabled FROM profiles WHERE id = 1').get().name === 'old profile', 'the profile is gone');
    }
    makeV13((d) => d.exec('ALTER TABLE proxy_requests ADD COLUMN caller TEXT'));
    {
      const e = thrown(() => dbm.getDb());
      assert(!e, `a v13 database that already has v14's first column cannot start: ${e && e.message}`);
      const d = dbm.getDb();
      const cols = columns(d, 'proxy_requests');
      for (const c of ['caller', 'caller_pid', 'caller_detail']) {
        assert(cols.filter((x) => x === c).length === 1, `proxy_requests.${c} appears ${cols.filter((x) => x === c).length} times`);
      }
      assert(version(d) === LATEST, `ended at v${version(d)}`);
    }
    ok('a database stopped between a column and its version stamp (v2, v14) finishes the upgrade');

    // --- v14 to v15: the request log gets its index, and loses nothing ---
    // The log keeps 90 days from 3.5.4 on, but not by this step: an upgrade
    // deletes nothing, and the copy beside it holds the whole log.
    wipe();
    dbm.getDb();
    dbm.close();
    raw((d) => {
      for (const i of d.prepare("SELECT name FROM pragma_index_list('proxy_requests')").all()) if (/_ts$/.test(i.name)) d.exec(`DROP INDEX ${i.name}`);
      const add = d.prepare("INSERT INTO proxy_requests (route, ts, method, path) VALUES (?, ?, 'POST', '/v1/x')");
      add.run('old', '2026-01-01T00:00:00.000Z');
      add.run('new', new Date().toISOString());
      d.pragma('user_version = 14');
    });
    {
      const d = dbm.getDb();
      const routes = (h) => h.prepare('SELECT route FROM proxy_requests ORDER BY id').all().map((r) => r.route).join();
      assert(version(d) === LATEST, `a v14 database ended at v${version(d)}`);
      const plan = d.prepare('EXPLAIN QUERY PLAN SELECT * FROM proxy_requests WHERE ts >= ?').all('x').map((r) => r.detail).join();
      assert(/USING INDEX/.test(plan), `a look-up by time still reads the whole log: ${plan}`);
      assert(routes(d) === 'old,new', `the upgrade changed the log: ${routes(d)}`);
      assert(raw((b) => version(b) === 14 && routes(b) === 'old,new', bak(14)), 'the copy is not the v14 database');
    }
    ok('a v14 database gets the request log\'s index by time; every row is still there, and in the copy');

    // --- a database from a newer Sindri is refused, in words, and left alone ---
    wipe();
    dbm.getDb();
    dbm.close();
    raw((d) => {
      d.prepare("INSERT INTO settings (key, value) VALUES ('from', 'a newer Sindri')").run();
      d.pragma('user_version = 16');
    });
    {
      const first = thrown(() => dbm.getDb());
      assert(first, 'a schema v16 database was opened by a version that knows v15');
      assert(/newer/i.test(first.message) && first.message.includes('v16') && first.message.includes('v15'),
        `the refusal does not say newer, v16 and v15: ${first.message}`);
      assert(!first.message.includes('bak-v'), `the refusal points at a copy that is not there: ${first.message}`);
      assert(thrown(() => dbm.getDb()), 'the second getDb() opened the newer database');
      // Left alone, and not held open: Windows refuses to rename a file SQLite has open.
      fs.renameSync(FILE, FILE + '.moved');
      fs.renameSync(FILE + '.moved', FILE);
      const after = raw((d) => ({ v: version(d), row: d.prepare("SELECT value FROM settings WHERE key = 'from'").get() }));
      assert(after.v === 16 && after.row && after.row.value === 'a newer Sindri', `the refused database changed: ${JSON.stringify(after)}`);
      assert(baks().length === 0, `a refused database was copied: ${baks().join(', ')}`);
      // The way back is the newest copy this version can read — v13 here, never v17.
      fs.writeFileSync(bak(13), 'x');
      fs.writeFileSync(bak(17), 'x');
      const withCopies = thrown(() => dbm.getDb());
      assert(withCopies && withCopies.message.includes(bak(13)) && !withCopies.message.includes('bak-v17'),
        `the refusal does not name the copy to go back to: ${withCopies && withCopies.message}`);
    }
    ok('a database from a newer Sindri is refused by name (v16 against v15), untouched, not held open, with the way back');

    // --- a copy cut short by an earlier start does not stop this one ---
    makeV1();
    fs.writeFileSync(bak(1), 'left by a start that was cut short');
    fs.writeFileSync(bak(1) + '.tmp', 'half a copy');
    {
      const e = thrown(() => dbm.getDb());
      assert(!e, `an earlier copy of the same version stopped the start: ${e && e.message}`);
      assert(version(dbm.getDb()) === LATEST, 'the upgrade did not finish');
      assert(raw((b) => version(b), bak(1)) === 1, 'sindri.db.bak-v1 is still the leftover, not a copy of the database');
      assert(!fs.existsSync(bak(1) + '.tmp'), 'the half copy is still there');
    }
    ok('an earlier copy of the same version is replaced by a whole one; no .tmp is left');

    // --- no copy, no upgrade ---
    makeV1();
    fs.mkdirSync(bak(1)); // a folder squatting on the copy's name: the copy cannot be put there
    {
      const e = thrown(() => dbm.getDb());
      assert(e, 'the upgrade ran although the copy could not be made');
      const after = raw((d) => ({ v: version(d), cols: columns(d, 'profiles') }));
      assert(after.v === 1 && !after.cols.includes('proxy_enabled'), `the database was upgraded without a copy: ${JSON.stringify(after)}`);
      assert(!fs.existsSync(bak(1) + '.tmp'), 'the copy that could not be placed was left as a .tmp');
    }
    ok('when the copy cannot be made the upgrade does not start');

    // --- copies do not pile up: the two newest stay, and only Sindri's own names are touched ---
    makeV13();
    for (const name of ['sindri.db.bak-v9', 'sindri.db.bak-v11', 'sindri.db.bak-v12', 'sindri.db.bak-20260820-110430', 'sindri.db.bak-v12-mine']) {
      fs.writeFileSync(path.join(dir, name), 'x');
    }
    dbm.getDb();
    assert(JSON.stringify(baks()) === JSON.stringify(['sindri.db.bak-20260820-110430', 'sindri.db.bak-v12', 'sindri.db.bak-v12-mine', 'sindri.db.bak-v13']),
      `after an upgrade from v13 the copies are ${JSON.stringify(baks())}`);
    assert(dbm.getDb().prepare("SELECT value FROM settings WHERE key = 'kept'").get().value === 'yes', 'a setting was lost');
    ok('after an upgrade the two newest copies stay (v13, v12); v9 and v11 go; hand-named copies are not touched');

    dbm.close();
    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
