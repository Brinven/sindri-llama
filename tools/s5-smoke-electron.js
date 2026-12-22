'use strict';
// S5 gate — a sweep when something goes wrong (3.5.4, review B14): an error in
// the middle of a candidate, a cancel during a load, two starts at once, a
// generation that never answers, a snapshot that fails half-way. What must hold
// in every one of them: no candidate outlives its turn, the user's own model
// and the proxy come back, and the row says what happened.
//
// Candidates are launched by the real supervisor, but what it launches is a
// stand-in (tools/_standin-server.js): no model is loaded. The measurements are
// made up. Legs 4 and 5 need no process at all (tools/_queue-smoke-helpers.js).
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, makeTestGguf, requireBuild } = require('./_smoke-helpers');
const { waitFor, freePort } = require('./_proxy-smoke-helpers');
const { makeStubDeps, WALL, BASELINE } = require('./_queue-smoke-helpers');

setupSmokeEnv('S5');

const STANDIN = path.join(__dirname, '_standin-server.js');

app.whenReady().then(async () => {
  try {
    const { getDb, getSetting } = require('../src/main/db');
    const db = getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');
    const sweep = require('../src/main/sweep');
    const queue = require('../src/main/queue');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);
    // Every launch from here is a stand-in, as in p5.
    db.prepare('UPDATE builds SET path = ? WHERE id = ?').run(process.execPath, build.id);
    process.env.ELECTRON_RUN_AS_NODE = '1';

    const gguf = makeTestGguf(path.join(app.getPath('userData'), 'gguf', 'dense.gguf'), { layers: 40 });
    const mk = (name, args = {}) => profiles.saveProfile({
      name, buildId: build.id, args, order: null, boolAliases: {},
      unrecognized: [{ tokens: [STANDIN], reason: 'smoke' }], restartOnCrash: false,
    });
    const userProf = await mk('s5-user');
    const swept = await mk('s5-swept', { '--model': gguf, '--ctx-size': '4096' });

    // How the next candidate's stand-in loads. The supervisor reads the profile
    // at each launch, so this can change from one candidate to the next.
    const standinLoads = (how) => db.prepare('UPDATE profiles SET unrecognized_json = ? WHERE id = ?')
      .run(JSON.stringify([{ tokens: [STANDIN, ...how], reason: 'smoke' }]), swept.id);

    // The real launch and stop; a quiet 16 GB card; 10 tok/s per unit of k.
    // `loads` maps k to its stand-in's command line. The candidate's own flags
    // stay off that line: they would come before the script, and Node exits on
    // a flag it does not know — a candidate that died by itself, which is how
    // 1a and 1b first passed on the code they were written against.
    const kOf = (args) => Number(args['--n-gpu-layers']);
    const realDeps = ({ loads = {}, ...over } = {}) => {
      let k = null;
      return {
        ...sweep.defaultDeps,
        vramTotal: async () => 16384,
        vramUsed: async () => 600,
        predict: () => ({ ok: true, totalMb: 1000 }),
        startCandidate: (id, args, ...rest) => {
          k = kOf(args);
          standinLoads(loads[k] || []);
          return sweep.defaultDeps.startCandidate(id, {}, ...rest);
        },
        measureGen: async () => ({ tokS: 10 * k, source: 'standin' }),
        ...over,
      };
    };

    const live = () => supervisor.listResident();
    const candidatesLive = () => live().filter((r) => r.profileId === swept.id);
    const userBack = () => live().some((r) => r.profileId === userProf.id && r.state === 'running');
    const sweepRow = (id) => db.prepare('SELECT * FROM sweeps WHERE id = ?').get(id);
    const ended = (ms, what) => Promise.race([
      sweep.waitForSweepEnd().then(() => true),
      sleep(ms).then(() => { throw new Error(`${what}: the sweep had not ended after ${ms} ms (it is "${sweep.progressPayload().state}")`); }),
    ]);
    const userRunning = async () => {
      if (userBack()) return;
      await supervisor.stopAll('s5-next');
      const r = await supervisor.startProfile(userProf.id, {});
      assert(r.ok, `the user's model did not start: ${JSON.stringify(r)}`);
      await waitFor(userBack, { timeoutMs: 8000, everyMs: 50, what: "the user's model to run" });
    };
    // What every leg with a real launch ends with. First that there was
    // something to leave behind: the candidate ran until it was stopped.
    const cardIsTheUsers = async (leg) => {
      const last = db.prepare('SELECT * FROM runs WHERE profile_id = ? ORDER BY id DESC LIMIT 1').get(swept.id);
      assert(last && last.failure_mode == null && last.pid, `${leg}: the candidate ended by itself (${last && last.status}, ${last && last.failure_mode}) — this leg proved nothing`);
      const left = candidatesLive();
      assert(!left.length, `${leg}: the candidate is still loaded after the sweep ended (run ${left.map((r) => `${r.runId}, ${r.state}`).join('; ')})`);
      await waitFor(userBack, { timeoutMs: 8000, everyMs: 50, what: `${leg}: the user's own model to come back` });
    };

    // --- 1. an error between a candidate's launch and its stop -------------------
    // It left the candidate loaded, and the restore took it for a server the
    // user had started meanwhile: their own model did not come back.
    await userRunning();
    {
      db.exec("CREATE TRIGGER s5_no_tag BEFORE UPDATE OF sweep_id ON runs BEGIN SELECT RAISE(ABORT, 's5: the disk is full'); END");
      const s = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps());
      assert(s.ok, `1a: ${JSON.stringify(s)}`);
      await ended(15_000, '1a');
      db.exec('DROP TRIGGER s5_no_tag');
      await cardIsTheUsers('1a');
      const row = sweepRow(s.sweepId);
      assert(row.status === 'failed', `1a: the sweep reads "${row.status}", expected failed`);
      ok("1a. a database error after a candidate's launch: the candidate is stopped, the user's model is back, the sweep reads failed");

      // The stop itself failing is the other way to leave one behind.
      await userRunning();
      const s2 = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps({
        stopCandidate: async () => { throw new Error('s5: the stop did not go through'); },
      }));
      assert(s2.ok, `1b: ${JSON.stringify(s2)}`);
      await ended(15_000, '1b');
      await cardIsTheUsers('1b');
      ok('1b. a candidate whose stop failed is stopped before the restore');

      // A candidate that was given up on while it still loaded. (Since B15 the
      // sweep waits for as long as the supervisor does, so this is a stub's
      // answer: "timed out", with the run still there.)
      await userRunning();
      const s3 = await sweep.startSweep(swept.id, { candidates: [1, 2] }, realDeps({
        startCandidate: async (id, args) => {
          standinLoads(kOf(args) === 1 ? ['--ready-after', 'never'] : []);
          const r = await supervisor.startProfile(id, { argsOverride: {} });
          if (!r.ok) return r;
          if (kOf(args) === 1) return { ok: false, runId: r.runId, reason: 'timed out waiting for the candidate to load', failureMode: null };
          const rt = await supervisor.waitForRun(r.runId, { timeoutMs: 8000 });
          return { ok: true, runId: r.runId, port: rt.port };
        },
        measureGen: async () => ({ tokS: 20, source: 'standin' }),
      }));
      assert(s3.ok, `1c: ${JSON.stringify(s3)}`);
      await ended(20_000, '1c');
      await cardIsTheUsers('1c');
      const r3 = sweepRow(s3.sweepId);
      const c3 = JSON.parse(r3.result_json);
      assert(r3.status === 'done' && c3[1] && c3[1].verdict === 'ok',
        `1c: the next candidate could not run beside the one given up on: sweep ${r3.status} (${r3.note}), candidates ${JSON.stringify(c3.map((c) => [c.k, c.verdict, c.note]))}`);
      ok('1c. a candidate given up on while it loads is stopped, and the next one runs');

      // What the sweep may not stop: a server the user starts during it, even of
      // the profile being swept. Only a run the sweep launched is the sweep's.
      await userRunning();
      let mine = null;
      const s4 = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps({
        measureGen: async () => {
          if (!mine) { standinLoads([]); mine = await supervisor.startProfile(swept.id, { stopActive: true, argsOverride: {} }); }
          throw new Error('s5: the candidate is gone');
        },
      }));
      assert(s4.ok, `1d: ${JSON.stringify(s4)}`);
      await ended(15_000, '1d');
      const r4 = sweepRow(s4.sweepId);
      const now = live().map((r) => r.runId);
      assert(mine && mine.ok && now.length === 1 && now[0] === mine.runId,
        `1d: the user's launch during the sweep (${JSON.stringify(mine)}) did not stand: resident now ${JSON.stringify(now)}`);
      assert(r4.status === 'cancelled' && r4.note === 'preempted-by-user', `1d: the sweep reads "${r4.status}" (${r4.note})`);
      ok('1d. a server the user starts during a sweep stays, even one of the swept profile');
    }

    // --- 1e. a long load is the supervisor's to end (3.5.4, B15) -------------------
    // The sweep had a clock of its own, 320 s, "just past" the supervisor's 300.
    // The supervisor now gives a 40 GB model 27 minutes, and that clock would
    // have given every such candidate up. It is run 100 times fast here: any
    // timer of five minutes or more goes off after a hundredth of its time, so
    // 320 s are 3.2 and a load of 5 s is far beyond them.
    await userRunning();
    {
      const realSetTimeout = global.setTimeout;
      global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 300_000 ? ms / 100 : ms, ...rest);
      try {
        const s = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps({ loads: { 1: ['--ready-after', '5000'] } }));
        assert(s.ok, `1e: ${JSON.stringify(s)}`);
        await ended(20_000, '1e');
        const row = sweepRow(s.sweepId);
        const c = JSON.parse(row.result_json)[0];
        assert(row.status === 'done' && c.verdict === 'ok', `1e: a candidate that takes long to load was given up on: sweep ${row.status}, candidate "${c.verdict}" — ${c.note}`);
        await cardIsTheUsers('1e');
        ok('1e. a candidate that takes long to load is waited for as long as the supervisor allows it');
      } finally { global.setTimeout = realSetTimeout; }
    }

    // --- 2. a cancel during a load -------------------------------------------------
    await userRunning();
    {
      const s = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps({ loads: { 1: ['--ready-after', 'never'] } }));
      assert(s.ok, `2a: ${JSON.stringify(s)}`);
      await waitFor(() => candidatesLive().some((r) => r.state === 'loading'), { timeoutMs: 8000, everyMs: 25, what: '2a: the candidate to be loading' });
      await sleep(300);
      const t = Date.now();
      assert(sweep.cancelSweep().ok, '2a: the cancel was refused');
      await ended(8000, '2a: cancelled while its candidate loads');
      const ms = Date.now() - t;
      await cardIsTheUsers('2a');
      const r1 = sweepRow(s.sweepId);
      assert(r1.status === 'cancelled', `2a: the sweep reads "${r1.status}"`);
      const c1 = JSON.parse(r1.result_json)[0];
      assert(c1.verdict == null, `2a: the candidate the cancel stopped reads "${c1.verdict}" (${c1.note})`);
      ok(`2a. a cancel stops a candidate that is still loading (${ms} ms)`);

      // The last candidate, with a winner already measured: the load ended in
      // a failure, no candidate was left to notice the cancel, and the sweep
      // reported "done" with a winner.
      await userRunning();
      const s2 = await sweep.startSweep(swept.id, { candidates: [1, 2] }, realDeps({
        loads: { 2: ['--ready-after', 'never', '--die-after', '1500'] },
      }));
      assert(s2.ok, `2b: ${JSON.stringify(s2)}`);
      await waitFor(() => {
        const p = sweep.progressPayload();
        return p.currentK === 2 && candidatesLive().some((r) => r.state === 'loading');
      }, { timeoutMs: 10_000, everyMs: 25, what: '2b: the last candidate to be loading' });
      assert(sweep.cancelSweep().ok, '2b: the cancel was refused');
      await ended(10_000, '2b');
      await cardIsTheUsers('2b');
      const r2 = sweepRow(s2.sweepId);
      assert(r2.status === 'cancelled' && r2.winner_run_id == null,
        `2b: cancelled during its last candidate's load, the sweep reads "${r2.status}" with winner run ${r2.winner_run_id}`);
      ok("2b. a cancel during the last candidate's load ends the sweep cancelled, with no winner");

      // The cancel before there is a process to stop: the launch is under way
      // (the card's memory and a port are read first) and has no run yet.
      await userRunning();
      let atCancel = null;
      const d = realDeps({ loads: { 1: ['--ready-after', 'never'] } });
      const start = d.startCandidate;
      d.startCandidate = (...a) => {
        const launch = start(...a);
        atCancel = { processes: candidatesLive().length, ok: sweep.cancelSweep().ok };
        return launch;
      };
      const s3 = await sweep.startSweep(swept.id, { candidates: [1] }, d);
      assert(s3.ok, `2c: ${JSON.stringify(s3)}`);
      await ended(8000, '2c: cancelled while its candidate was being launched');
      assert(atCancel && atCancel.ok && atCancel.processes === 0, `2c: the leg asks about a cancel before there is a process: ${JSON.stringify(atCancel)}`);
      await cardIsTheUsers('2c');
      assert(sweepRow(s3.sweepId).status === 'cancelled', `2c: the sweep reads "${sweepRow(s3.sweepId).status}"`);
      ok('2c. a cancel that lands while a candidate is being launched stops it as soon as it exists');

      // A cancel that comes after the last measurement, while the card settles:
      // it still reads full, and the wait for that is for the next candidate.
      await userRunning();
      let measured = 0;
      let afterLast = false;
      const s4 = await sweep.startSweep(swept.id, { candidates: [1] }, realDeps({
        vramUsed: async () => (afterLast ? 9000 : 600),
        measureGen: async () => { measured++; return { tokS: 10, source: 'standin' }; },
        stopCandidate: async (runId) => {
          const r = await sweep.defaultDeps.stopCandidate(runId);
          if (measured && !afterLast) { afterLast = true; sweep.cancelSweep(); }
          return r;
        },
      }));
      assert(s4.ok, `2d: ${JSON.stringify(s4)}`);
      await ended(8000, '2d: cancelled after its last measurement');
      await cardIsTheUsers('2d');
      const r4 = sweepRow(s4.sweepId);
      assert(afterLast && r4.status === 'cancelled' && r4.winner_run_id == null,
        `2d: cancelled as its last candidate was stopped, the sweep reads "${r4.status}" with winner run ${r4.winner_run_id}`);
      ok('2d. a cancel after the last measurement still ends the sweep cancelled');
    }

    // --- 3. two starts at once -------------------------------------------------------
    // The check for a running sweep and the sweep's own state are several awaits
    // apart (the card's memory, validation): a second start inside them ran too.
    await supervisor.stopAll('s5-next');
    await waitFor(() => !live().length, { timeoutMs: 8000, everyMs: 50, what: 'the card to be empty' });
    {
      const stub = () => makeStubDeps(getDb, { trueVram: (k) => 100 * k, tok: (k) => 10 * k }).deps;
      const count = () => db.prepare('SELECT COUNT(*) n FROM sweeps').get().n;
      const before = count();
      const first = sweep.startSweep(swept.id, { candidates: [1] }, stub());
      const busy = proxy.busyReason();
      const [a, b] = await Promise.all([first, sweep.startSweep(swept.id, { candidates: [2] }, stub())]);
      await ended(10_000, '3a');
      assert(a.ok && !b.ok && b.reason === 'sweep-active', `3a: two starts at once answered ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
      assert(count() === before + 1, `3a: ${count() - before} sweeps were recorded for one`);
      assert(busy, '3a: while a sweep is starting the proxy says nothing is measuring — an unload or a hold would go ahead');
      ok('3a. two sweep starts at once: one runs, one is refused, and the card reads busy from the first moment');

      // A start that is refused leaves the door open for the next.
      const noProbe = { ...stub(), vramTotal: async () => null };
      const refused = await sweep.startSweep(swept.id, { candidates: [1] }, noProbe);
      assert(!refused.ok && refused.reason === 'no-vram-probe', `3b: ${JSON.stringify(refused)}`);
      const thrown = await sweep.startSweep(swept.id, { candidates: [1] }, { ...stub(), vramTotal: async () => { throw new Error('s5: nvidia-smi broke'); } })
        .then(() => null, (e) => e);
      assert(thrown, '3b: the start that threw did not');
      const next = await sweep.startSweep(swept.id, { candidates: [1] }, stub());
      assert(next.ok, `3b: after a refusal and an error the next start was refused: ${JSON.stringify(next)}`);
      await ended(10_000, '3b');
      ok('3b. a start that was refused, or threw, does not block the next one');

      // The overnight queue and a sweep: neither starts over the other.
      const starting = sweep.startSweep(swept.id, { candidates: [1] }, stub());
      const q1 = await queue.startQueue({ items: [{ profileId: swept.id, tiers: null }] }, stub());
      const s1 = await starting;
      await ended(10_000, '3c');
      assert(s1.ok && !q1.ok && q1.reason === 'sweep-active', `3c: a queue started while a sweep was starting: ${JSON.stringify(q1)} beside ${JSON.stringify(s1)}`);

      // Between two of the queue's jobs no sweep is running; the card is the queue's.
      const q2 = await queue.startQueue({ items: [{ profileId: swept.id, tiers: null, candidates: [1] }], kv: false, polish: false }, stub());
      assert(q2.ok, `3c: ${JSON.stringify(q2)}`);
      const s2 = await sweep.startSweep(swept.id, { candidates: [1] }, stub());
      await queue.waitForQueueEnd();
      assert(!s2.ok && s2.reason === 'queue-active', `3c: a sweep started over a running queue: ${JSON.stringify(s2)}`);
      const job = queue.statusPayload().jobs[0];
      assert(job.status === 'done', `3c: the queue's own job reads "${job.status}" (${job.note})`);
      ok('3c. a queue does not start over a sweep that is starting, nor a sweep over a queue between its jobs');

      // The queue is cancelled while its job's sweep is being started: there is
      // no sweep to cancel yet, and the whole of it used to run.
      const { deps, startLog } = makeStubDeps(getDb, { trueVram: (k) => 100 * k, tok: (k) => 10 * k });
      let cancel = null;
      const q3 = await queue.startQueue({ items: [{ profileId: swept.id, tiers: null, candidates: [1, 2] }], kv: false, polish: false },
        { ...deps, vramTotal: async () => { if (!cancel) cancel = queue.cancelQueue(); return 16384; } });
      assert(q3.ok, `3d: ${JSON.stringify(q3)}`);
      await queue.waitForQueueEnd();
      assert(cancel && cancel.ok, `3d: the cancel: ${JSON.stringify(cancel)}`);
      assert(!startLog.length && queue.statusPayload().state === 'cancelled',
        `3d: the queue was cancelled while its job was starting, and ${startLog.length} candidate(s) were launched after it (the queue reads "${queue.statusPayload().state}")`);
      ok('3d. a queue cancelled while its next sweep is starting launches nothing more');
    }

    // --- 4. a generation that never answers ---------------------------------------
    // 180 s without an answer was read as the cliff. On a slow PC the first
    // candidate is the safest and so the slowest: it was called a collapse and
    // everything faster than it was pruned.
    {
      const timeout = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; return e; };
      const run = async (leg, opts, fixture) => {
        const { deps, startLog } = makeStubDeps(getDb, { logEntry: (k) => k, ...fixture });
        const s = await sweep.startSweep(swept.id, { draftDim: false, ...opts }, deps);
        assert(s.ok, `${leg}: ${JSON.stringify(s)}`);
        await ended(60_000, leg);
        const row = sweepRow(s.sweepId);
        const cands = JSON.parse(row.result_json);
        const winner = row.winner_run_id == null ? null : cands.find((c) => c.runId === row.winner_run_id);
        return { row, cands, winner, startLog, at: (k) => cands.find((c) => c.k === k), said: JSON.stringify(cands.map((c) => [c.k, c.state, c.verdict, c.tokS])) };
      };

      const a = await run('4a', { candidates: [1, 2, 3] }, {
        trueVram: (k) => 100 * k, tok: (k) => { if (k === 1) throw timeout(); return 10 * k; },
      });
      assert(a.row.status === 'done' && a.winner && a.winner.k === 3, `4a: the first candidate timed out and the search stopped there: ${a.said}, winner ${a.winner && a.winner.k}`);
      assert(a.at(1).verdict === 'failed' && /180 s/.test(a.at(1).note || ''), `4a: the one that timed out reads "${a.at(1).verdict}" — "${a.at(1).note}"`);
      ok('4a. a timeout before anything has measured is not a collapse: the search goes on and finds its winner');

      const b = await run('4b', { candidates: [1, 2, 3] }, {
        trueVram: (k) => 100 * k, tok: (k) => { if (k >= 2) throw timeout(); return 10; },
      });
      assert(b.at(2).verdict === 'collapsed' && b.at(3).state === 'skipped' && b.winner && b.winner.k === 1,
        `4b: a timeout after a good measurement must still be the cliff: ${b.said}`);
      ok('4b. a timeout after a good measurement is still the cliff, and prunes');

      // Measured over the wall is the wall, whatever the clock said.
      const c = await run('4c', { candidates: [1, 2] }, {
        trueVram: (k) => (k === 1 ? WALL - BASELINE + 2000 : WALL), tok: () => { throw timeout(); },
      });
      assert(c.at(1).verdict === 'over-wall' && c.at(2).state === 'skipped', `4c: a first candidate that timed out over the wall: ${c.said}`);
      ok('4c. a first candidate that times out over the wall is over the wall, and prunes');

      // Two generations measured, the third (a contender's) too slow: two are a reading.
      // (Warmup and two measured, then nothing: on the first candidate, and on one
      // that comes after a good measurement.)
      for (const slow of [1, 2]) {
        let n = 0;
        const d = await run(`4d, k=${slow}`, { candidates: [1, 2] }, {
          trueVram: () => 100, tok: (k) => { if (k === slow && ++n > 3) throw timeout(); return k === 1 ? 0.8 : 0.9; },
        });
        assert(d.at(slow).verdict === 'ok' && d.at(slow).tokS === (slow === 1 ? 0.8 : 0.9), `4d, k=${slow}: ${d.said}`);
      }
      ok('4d. a third generation that times out leaves the two that measured');
    }

    // --- 5. a snapshot that fails half-way -------------------------------------------
    // The prior state reached the row before the teardown and the sweep's own
    // memory after it, so an error in between — or a quit — restored nothing:
    // the proxy stayed off.
    {
      const port = await freePort(4688);
      proxy.setConfig({ enabled: true, port });
      await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'the proxy to listen' });
      const stub = () => makeStubDeps(getDb, { trueVram: (k) => 100 * k, tok: (k) => 10 * k }).deps;
      const realStop = supervisor.stopRun;
      const breakStop = () => { supervisor.stopRun = async () => { supervisor.stopRun = realStop; throw new Error('s5: the stop threw'); }; };
      const proxyBack = async (leg) => {
        assert(getSetting('proxy_enabled') === '1', `${leg}: the proxy was left switched off`);
        await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: `${leg}: the proxy to listen again` });
      };

      await userRunning();
      breakStop();
      const s = await sweep.startSweep(swept.id, { candidates: [1] }, stub());
      assert(s.ok, `5a: ${JSON.stringify(s)}`);
      await ended(10_000, '5a');
      supervisor.stopRun = realStop;
      assert(sweepRow(s.sweepId).status === 'failed', `5a: the sweep reads "${sweepRow(s.sweepId).status}"`);
      await proxyBack('5a');
      ok('5a. a sweep whose snapshot fails half-way puts the proxy back');

      await userRunning();
      breakStop();
      const q = await queue.startQueue({ items: [{ profileId: swept.id, tiers: null, candidates: [1] }], kv: false, polish: false }, stub());
      assert(q.ok, `5b: ${JSON.stringify(q)}`);
      await queue.waitForQueueEnd();
      supervisor.stopRun = realStop;
      await proxyBack('5b');
      ok('5b. and so does the overnight queue');
    }

    proxy.setConfig({ enabled: false });
    await supervisor.stopAll('s5-done');
    pass();
  } catch (e) {
    fail(e && e.stack ? e.stack : String(e));
  }
});
