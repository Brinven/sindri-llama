'use strict';
// The gate of the tools that run the gates (B20 to B22, 2026-12-17): run-smokes.js,
// mutate.js, the two "this PC cannot" helpers, and kv-validate's --backfill.
// Until then a hung gate hung `npm test` and kept a mutation in the source
// file, and a PC without the files they expected saw bare PASSes and a red m4.
//
// Every gate in here is a stand-in: a few lines of plain node, run by the real
// runner through its --gates option. Nothing loads a model, and the database
// the runner asks about a running sweep is a copy of this gate's own, reached
// through APPDATA. What is expected is written down by hand, from the runner's
// header, before it is run.
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { setupSmokeEnv, fail, pass, ok, assert, sleep } = require('./_smoke-helpers');

const dir = setupSmokeEnv('RUNNER');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

app.whenReady().then(async () => {
  const pidFile = path.join(dir, 'pids.txt');
  const pids = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').split(/\s+/).filter(Boolean).map(Number) : []);
  try {
    // ---- the stand-in gates -------------------------------------------------
    const HELPERS = JSON.stringify(path.join(__dirname, '_smoke-helpers.js'));
    const note = `require('node:fs').appendFileSync(${JSON.stringify(pidFile)}, `;
    const idle = "setInterval(() => {}, 1000);";
    // Detached: Node ends a plain child with its parent, so only one like this
    // shows that the runner ended it.
    const child = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit', detached: true, windowsHide: true }); ${note}c.pid + ' ');`;
    const target = path.join(dir, 'target.txt');
    const roaming = path.join(dir, 'roaming');
    const liveDb = path.join(roaming, 'Sindri', 'sindri.db');
    const scripts = { // run in this order, whatever order --only names them in
      bad: "h.fail('it is broken');",
      silent: 'process.exit(0);',
      // The word alone is not a leg left out: these are what real gates say
      // about the app (d4, f4, models) and how a leg used to say it.
      legs: "h.ok('the ladder is skipped, with its reason'); h.skip('a real dense model', 'set SINDRI_A to one'); console.log('  (live legs skipped — set SINDRI_B)'); h.skip('a live download', 'set SINDRI_C=1'); h.pass();",
      whole: "h.skipGate('a live server', 'set SINDRI_D=1');",
      build: 'try { h.requireBuild(); h.pass(); } catch (e) { h.fail(e.message); }',
      build2: 'try { h.requireBuild(); h.pass(); } catch (e) { h.fail(e.message); }',
      model: 'try { h.requireModel(); h.pass(); } catch (e) { h.fail(e.message); }',
      hang: `${note}process.pid + ' '); ${child} console.log('  step one OK'); ${idle}`,
      leaves: `${child} c.unref(); h.pass();`,
      sweeps: `const d = new (require(${JSON.stringify(require.resolve('better-sqlite3'))}))(${JSON.stringify(liveDb)}); d.prepare("UPDATE sweeps SET status = 'running'").run(); d.close(); h.pass();`,
      reads: `const t = require('node:fs').readFileSync(${JSON.stringify(target)}, 'utf8').trim(); if (t === 'hang') ${idle} else if (t === 'blocked') { try { h.requireBuild(); } catch (e) { h.fail(e.message); } } else if (t === 'good') h.pass(); else h.fail('it says ' + t);`,
      good: 'h.pass();',
    };
    const list = {};
    for (const [id, body] of Object.entries(scripts)) {
      list[id] = path.join(dir, 'gates', `${id}.js`);
      fs.mkdirSync(path.dirname(list[id]), { recursive: true });
      fs.writeFileSync(list[id], `const h = require(${HELPERS}); ${body}\n`);
    }
    const gatesFile = path.join(dir, 'gates.json');
    fs.writeFileSync(gatesFile, JSON.stringify(list));
    const empty = path.join(dir, 'no-builds-here');
    fs.mkdirSync(empty);

    // A stranger's PC: no database, no build, no model, whatever this one has.
    // Set and empty, so smoke.local.env cannot put them back.
    const STRANGER = {
      APPDATA: roaming, ELECTRON_RUN_AS_NODE: '1', SINDRI_DB: '', SINDRI_SMOKE_LLAMA_ROOTS: empty,
      SINDRI_SMOKE_LLAMA: '', SINDRI_SMOKE_LLAMA_OLD: '', SINDRI_SMOKE_LLAMA_NEW: '', SINDRI_SMOKE_MODEL: '',
    };
    const node = (args, env = {}) => {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, ...STRANGER, ...env } });
      return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), ms: Date.now() - t0 };
    };
    const RUNNER = path.join(__dirname, 'run-smokes.js');
    const run = (ids, more = [], env = {}) => node([RUNNER, `--gates=${gatesFile}`, `--only=${ids}`, '--timeout=20', ...more], env);
    const is = (r, code, ...wants) => {
      assert(r.code === code, `exit ${r.code}, not ${code}:\n${r.out}`);
      for (const w of wants) assert(w.test(r.out), `nothing says ${w}:\n${r.out}`);
    };

    // ---- 1. the plain endings ------------------------------------------------
    is(run('good'), 0, /^ {2}good +PASS {2}/m, /^1\/1 passed in \d+s$/m);
    is(run('bad,good'), 1, /^ {2}bad +FAIL .*\(exit 1\)$/m, /SMOKE_FAIL: it is broken/, /^0\/2 passed in \d+s, FAILED: bad, 1 not run$/m);
    is(run('bad,good', ['--continue']), 1, /^1\/2 passed in \d+s, FAILED: bad$/m);
    is(run('silent'), 1, /^ {2}silent +FAIL .*\(exit 0\)$/m);
    for (const wrong of [['--timeout=soon'], ['--timeout=0'], ['--fast'], ['--only=']]) is(node([RUNNER, `--gates=${gatesFile}`, '--only=good', ...wrong]), 2);
    is(node([RUNNER, `--gates=${gatesFile}`, '--only=nosuch']), 2, /unknown gate\(s\): nosuch/);
    ok('1. passed, failed, stopped at the first failure or not, no sentinel is a failure, a wrong option runs nothing');

    // ---- 2. a gate that never ends ---------------------------------------------
    // It holds a child that holds the gate's output, as a stand-in server does.
    const hung = run('hang,good', ['--timeout=3', '--continue']);
    is(hung, 1, /^ {2}hang +TIMED OUT {2}\d/m, /--timeout=<seconds>/, /step one OK/, /^ {2}good +PASS/m, /FAILED: hang$/m);
    assert(hung.ms < 20_000, `a gate with a limit of 3 s held the runner for ${hung.ms} ms`);
    await sleep(500);
    assert(pids().length === 2, `the gate and its child wrote their ids: ${pids()}`);
    assert(pids().every((p) => !alive(p)), `still running after the gate was ended: ${pids().filter(alive)} of ${pids()}`);
    fs.rmSync(pidFile);
    ok('2. a gate past its limit is ended with everything it started, says what it had done, and the next gate runs');

    // ---- 3. a gate that ends and leaves a process -------------------------------
    const left = run('leaves,good', ['--continue']);
    is(left, 1, /^ {2}leaves +FAIL .*exit 0, but a process it started is still running\)$/m, /^ {2}good +PASS/m);
    for (const p of pids()) process.kill(p);
    fs.rmSync(pidFile);
    ok('3. a gate that leaves a process holding its output is a failure, and does not hang the run');

    // ---- 4. what is left out is counted and named ----------------------------------
    is(run('legs,whole,good'), 0, /^2\/3 passed in \d+s, 1 skipped$/m, /^ {2}whole +SKIPPED/m, /^left out, 3:$/m,
      /^ {2}legs +a real dense model — set SINDRI_A to one$/m, /^ {2}legs +a live download — set SINDRI_C=1$/m, /^ {2}whole +a live server — set SINDRI_D=1$/m);
    ok('4. every leg left out is counted and says what to set; the word "skipped" in any other line is not one');

    // ---- 5. a PC without a llama-server or a model ----------------------------------
    const bare = run('build,build2,model,good');
    is(bare, 4, /^ {2}build +COULD NOT RUN/m, /^ {2}good +PASS/m, /^1\/4 passed in \d+s, 3 could not run$/m,
      /^could not run \(build build2\):\n {2}no llama-server\.exe found.*SINDRI_SMOKE_LLAMA/m, /^could not run \(model\):\n {2}no small model.*SINDRI_SMOKE_MODEL/m);
    assert(!/FAILED|_FAIL/.test(bare.out), `a gate that cannot run here is not a failure:\n${bare.out}`);
    is(run('build,silent,build2,good', ['--continue']), 1, /^1\/4 passed in \d+s, FAILED: silent, 2 could not run$/m);
    const nowhere = path.join(dir, 'nowhere', 'llama-server.exe');
    for (const [id, name] of [['build', 'SINDRI_SMOKE_LLAMA'], ['build', 'SINDRI_SMOKE_LLAMA_OLD'], ['model', 'SINDRI_SMOKE_MODEL']]) {
      const typo = run(id, [], { [name]: nowhere });
      is(typo, 1, /SMOKE_FAIL/);
      assert(typo.out.includes(`${name} is set to ${nowhere}, and there is no such file`), `a wrong path is named:\n${typo.out}`);
    }
    // Found by folder: the newest, and a bare `llama` folder only when there is
    // no numbered one.
    const roots = path.join(dir, 'builds');
    const make = (...names) => names.map((n) => { const exe = path.join(roots, n, 'llama-server.exe'); fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, ''); return exe; });
    const finds = () => JSON.parse(node(['-e', `console.log(JSON.stringify(require(${JSON.stringify(path.join(__dirname, '_smoke-env.js'))}).findLlamaBuilds()))`], { SINDRI_SMOKE_LLAMA_ROOTS: `${empty};${roots}` }).out);
    const [plain] = make('llama');
    assert(finds().current === plain && finds().old === null, `one build, no second: ${JSON.stringify(finds())}`);
    const [b9, b10] = make('llama-b9999', 'llama-b10100', 'llama-notes');
    assert(finds().current === b10 && finds().newest === b10 && finds().old === plain, `by number, not by name: ${JSON.stringify(finds())}`);
    fs.rmSync(path.dirname(plain), { recursive: true });
    assert(finds().old === b9, `the oldest other one: ${JSON.stringify(finds())}`);
    ok('5. without a build or a model the other gates run, and the summary says once per reason what to set; a path that leads nowhere is a failure, by name');

    // ---- 6. Sindri is measuring -------------------------------------------------------
    is(run('good'), 0); // no database yet: nothing is being measured
    fs.mkdirSync(path.dirname(liveDb), { recursive: true });
    fs.writeFileSync(liveDb, 'this is not a database');
    is(run('good'), 0, /^1\/1 passed/m);
    fs.rmSync(liveDb);
    require('../src/main/db').getDb().prepare('VACUUM INTO ?').run(liveDb); // the app's own tables
    const db = new Database(liveDb);
    db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    db.prepare("INSERT INTO sweeps (profile_id, knob_flag, status, started_at) VALUES (1, '--n-cpu-moe', 'done', ?)").run(now);
    db.prepare("INSERT INTO sweep_queues (created_at, status) VALUES (?, 'done')").run(now);
    const say = (table, status) => db.prepare(`UPDATE ${table} SET status = ?`).run(status);
    is(run('good'), 0, /^1\/1 passed/m);
    say('sweeps', 'running');
    is(run('bad,good'), 3, /^0\/2 passed in 0s, 2 not run$/m, /stopped: Sindri is running a sweep, /, /--anyway/);
    is(run('good', ['--anyway']), 0, /^1\/1 passed/m);
    say('sweeps', 'done'); say('sweep_queues', 'running');
    is(run('good'), 3, /stopped: Sindri is running a sweep queue, /);
    say('sweep_queues', 'done');
    is(run('sweeps,good'), 3, /^ {2}sweeps +PASS/m, /^1\/2 passed in \d+s, 1 not run$/m, /stopped: Sindri is running a sweep, /);
    ok('6. a sweep or a queue running in the real database stops the run, also one that starts between two gates; no database, or one that cannot be read, does not');

    // ---- 7. the mutation tool ------------------------------------------------------------
    // The sweep that leg 6 left running, then none.
    const specFile = path.join(dir, 'spec.js');
    const mutate = (...mutations) => {
      fs.writeFileSync(target, 'good\n');
      fs.writeFileSync(specFile, `module.exports = ${JSON.stringify({ file: target, gate: 'reads', mutations: mutations.map(([name, to]) => ({ name, old: 'good', new: to })) })};`);
      const r = node([path.join(__dirname, 'mutate.js'), specFile, `--gates=${gatesFile}`, '--timeout=3']);
      assert(fs.readFileSync(target, 'utf8') === 'good\n', `the file was not put back: ${fs.readFileSync(target, 'utf8')}`);
      return r;
    };
    const refused = mutate(['breaks it', 'broken']);
    is(refused, 1, /the gate did not run, so "breaks it" is not answered/, /stopped: Sindri is running a sweep/);
    assert(!/caught/.test(refused.out), `a gate that was not run caught nothing:\n${refused.out}`);
    say('sweeps', 'done');
    db.close();
    is(mutate(['breaks it', 'broken'], ['hangs it', 'hang']), 0, /^breaks it: caught — .*it says broken/m, /^hangs it: caught — .*TIMED OUT/m, /^all 2 mutations caught$/m);
    is(mutate(['changes nothing', 'good ']), 1, /^changes nothing: SURVIVED/m);
    const cannot = mutate(['needs a build', 'blocked']);
    is(cannot, 1, /the gate did not run, so "needs a build" is not answered/);
    assert(!/caught/.test(cannot.out), `nor did one that cannot run here:\n${cannot.out}`);
    ok('7. a mutation that hangs its gate is caught and the file put back; a gate that was not run answers nothing, and the tool stops');

    // ---- 8. the harness that writes -----------------------------------------------------
    const KV = path.join(__dirname, 'kv-validate.js');
    const before = fs.readFileSync(liveDb);
    is(node([KV, '--backfill']), 2, /Set SINDRI_DB/);
    assert(before.equals(fs.readFileSync(liveDb)) && !fs.existsSync(liveDb + '-wal'), 'the real database was opened for writing');
    is(node([KV, '--backfill'], { SINDRI_DB: liveDb }), 0);
    ok('8. kv-validate --backfill writes only the database SINDRI_DB names');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  } finally {
    for (const p of pids()) if (alive(p)) process.kill(p);
  }
});
