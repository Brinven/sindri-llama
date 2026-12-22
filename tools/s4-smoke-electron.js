'use strict';
// S4 gate — the foreign-VRAM-consumer gate + cancel hygiene. A fixture
// nvidia-smi reading simulating a resident diffusion model must make
// the sweep refuse BEFORE touching anything; with the card "free", a real
// mini-sweep cancelled mid-flight must leave no orphan and restore state.
// (The renderer surface is gate-exempt like P3's panel — main-process behavior
// is the gate.)
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, requireBuild, requireModel } = require('./_smoke-helpers');
const { waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('S4');

app.whenReady().then(async () => {
  try {
    const { getDb, getSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const sweep = require('../src/main/sweep');

    const model = requireModel(); // a real server: a stand-in proves nothing here
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const userProf = await profiles.saveProfile({
      name: 's4-user-model', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    const target = await profiles.saveProfile({
      name: 's4-target', buildId: build.id,
      args: { '--model': model, '--ctx-size': '640', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    const live = () => supervisor.listActive().filter((r) => ['spawning', 'loading', 'running'].includes(r.state));

    const started = await supervisor.startProfile(userProf.id, {});
    assert(started.ok, `user model failed to start: ${JSON.stringify(started)}`);
    await waitFor(() => live().some((r) => r.runId === started.runId && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model running' });

    // --- foreign consumer resident: refuse BEFORE touching anything ---
    // 9 GB in use with a CPU-only resident accounting for ~none of it = a big
    // foreign consumer (threshold default 2048).
    const busyDeps = { ...sweep.defaultDeps, vramUsed: async () => 9000, vramTotal: async () => 16384 };
    const refused = await sweep.startSweep(target.id, { candidates: [0, 1] }, busyDeps);
    assert(!refused.ok && refused.reason === 'foreign-vram', `expected foreign-vram refusal: ${JSON.stringify(refused)}`);
    assert(typeof refused.foreignMb === 'number' && refused.thresholdMb === 2048,
      `refusal payload missing MB figures: ${JSON.stringify(refused)}`);
    assert(/\d+ MB/.test(refused.message), `refusal message lacks MB figures: ${refused.message}`);
    // Untouched: the resident kept running, its run row still open, no sweeps row.
    const userRun = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(started.runId);
    assert(userRun.ended_at == null && userRun.status === 'running',
      `refusal touched the resident: ${userRun.status} / ${userRun.ended_at}`);
    assert(live().some((r) => r.runId === started.runId), 'resident gone after refusal');
    assert(getDb().prepare('SELECT COUNT(*) AS n FROM sweeps').get().n === 0, 'a sweeps row was created despite refusal');
    ok(`foreign-vram refusal with figures (~${refused.foreignMb} MB > ${refused.thresholdMb} MB), nothing touched`);

    // --- override (2026-08-28): the same tenant, allowed — warn, don't refuse ---
    // A voice program is the case: the sweep must run BESIDE a resident
    // tenant. No new wall math — the post-teardown baseline is already inside
    // every candidate's attributable figure, so the wall SEES the tenant.
    const allowed = await sweep.startSweep(target.id, { candidates: [0], allowForeign: true }, busyDeps);
    assert(allowed.ok, `allowForeign refused: ${JSON.stringify(allowed)}`);
    assert(allowed.allowedForeign === true && typeof allowed.foreignMb === 'number' && allowed.foreignMb > 2048,
      `ok reply must say what it is running beside: ${JSON.stringify(allowed)}`);
    await sweep.waitForSweepEnd();
    const besideRow = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(allowed.sweepId);
    assert(besideRow.status === 'done', `beside-foreign sweep ended ${besideRow.status}: ${besideRow.note}`);
    assert(Math.abs(besideRow.baseline_mb - 9000) <= 200, `baseline should be the tenant's floor (~9000), got ${besideRow.baseline_mb}`);
    assert(/beside-foreign ~\d+ MB/.test(besideRow.note || ''), `note must record the tenant: ${besideRow.note}`);
    const besideCands = JSON.parse(besideRow.result_json);
    assert(besideCands.length === 1 && besideCands[0].verdict === 'ok',
      `candidate under a 9000 MB tenant should be ok (wall 15360): ${JSON.stringify(besideCands[0])}`);
    const gate9k = besideCands[0].attributableMb != null ? besideCands[0].attributableMb : besideCands[0].vramPeakMb;
    assert(gate9k >= 9000, `the gate figure must include the tenant: ${gate9k}`);
    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored after the beside-foreign sweep' });
    ok(`allowForeign: ran beside ~${allowed.foreignMb} MB, baseline ${besideRow.baseline_mb}, note "${besideRow.note}", user model restored`);

    // The wall sees the tenant: the same single candidate, the tenant grown
    // past the wall (16384 - 1024 = 15360) -> over-wall. Only the tenant differs.
    const hugeDeps = { ...sweep.defaultDeps, vramUsed: async () => 15500, vramTotal: async () => 16384 };
    const over = await sweep.startSweep(target.id, { candidates: [0], allowForeign: true }, hugeDeps);
    assert(over.ok, `allowForeign refused at 15500: ${JSON.stringify(over)}`);
    await sweep.waitForSweepEnd();
    const overRow = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(over.sweepId);
    assert(overRow.status === 'done', `over-wall sweep ended ${overRow.status}: ${overRow.note}`);
    const overCands = JSON.parse(overRow.result_json);
    assert(overCands.length === 1 && overCands[0].verdict === 'over-wall',
      `a 15500 MB tenant must push the same candidate over the wall: ${JSON.stringify(overCands[0])}`);
    const gate15k = overCands[0].attributableMb != null ? overCands[0].attributableMb : overCands[0].vramPeakMb;
    assert(gate15k >= 15500, `gate figure must carry the tenant: ${gate15k}`);
    assert(overRow.winner_run_id == null && /no-feasible-candidate/.test(overRow.note || '') && /beside-foreign/.test(overRow.note || ''),
      `no winner + both notes expected: ${overRow.winner_run_id} / ${overRow.note}`);
    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored after the over-wall sweep' });
    ok(`the wall sees the tenant: 9000 MB -> ok, 15500 MB -> over-wall (${overCands[0].overByMb} MB over) on the same candidate`);

    // Test goes through the same door (PRD §4.15).
    const tested = await sweep.testProfile(target.id, busyDeps, { allowForeign: true });
    assert(tested.ok && tested.allowedForeign === true, `testProfile allowForeign: ${JSON.stringify(tested)}`);
    await sweep.waitForSweepEnd();
    const testRow = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(tested.sweepId);
    assert(testRow.mode === 'test' && testRow.status === 'done' && /beside-foreign/.test(testRow.note || ''),
      `test row: mode=${testRow.mode} status=${testRow.status} note=${testRow.note}`);
    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored after the test' });
    // Without the flag the door stays shut — the refusal, re-asserted after the runs.
    const shut = await sweep.startSweep(target.id, { candidates: [0] }, busyDeps);
    assert(!shut.ok && shut.reason === 'foreign-vram', `gate must still refuse without allowForeign: ${JSON.stringify(shut)}`);
    const shutTest = await sweep.testProfile(target.id, busyDeps);
    assert(!shutTest.ok && shutTest.reason === 'foreign-vram', `test must still refuse without allowForeign: ${JSON.stringify(shutTest)}`);
    ok('Test takes the same override; sweep AND test still refuse without it');

    // --- card free: real mini-sweep, cancel mid-flight, no orphan, restored ---
    const freeDeps = { ...sweep.defaultDeps, vramUsed: async () => 1000, vramTotal: async () => 16384 };
    const pids = new Map();
    const pidTimer = setInterval(() => {
      for (const rt of supervisor.listActive()) {
        if (rt.pid && ['spawning', 'loading', 'running'].includes(rt.state)) pids.set(rt.runId, rt.pid);
      }
    }, 250);

    const res = await sweep.startSweep(target.id, { candidates: [0, 1] }, freeDeps);
    assert(res.ok, `startSweep refused with a free card: ${JSON.stringify(res)}`);
    await waitFor(() => {
      const p = sweep.progressPayload();
      return p.candidates && p.candidates.some((c) => ['loading', 'warmup', 'measuring'].includes(c.state));
    }, { timeoutMs: 120_000, what: 'a candidate mid-flight' });
    assert(sweep.cancelSweep().ok, 'cancel refused');
    await sweep.waitForSweepEnd();
    clearInterval(pidTimer);

    const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
    assert(row.status === 'cancelled', `sweep status ${row.status}, expected cancelled`);
    // Candidate PIDs dead — the no-orphan half of the gate.
    const candRuns = getDb().prepare('SELECT * FROM runs WHERE sweep_id = ?').all(res.sweepId);
    for (const r of candRuns) {
      const pid = pids.get(r.id);
      if (pid) {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        assert(!alive, `candidate PID ${pid} survived the cancel — ORPHAN`);
      }
    }
    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored after cancel' });
    assert(live().every((r) => r.profileId === userProf.id), 'a candidate is still resident after cancel');
    assert(getSetting('proxy_enabled', '0') === '0', 'proxy setting changed by a sweep that never enabled it');
    assert(sweep.cancelSweep().ok === false, 'cancel on a terminal sweep should refuse');
    assert(sweep.progressPayload().state === 'cancelled', `status after cancel: ${sweep.progressPayload().state}`);
    ok('cancel mid-flight: no orphan, user model restored, terminal state reported');

    await supervisor.stopAll('smoke-done');
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
