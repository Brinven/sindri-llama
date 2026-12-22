'use strict';
// F1 gate — the sweep queue (PRD §9.4): ordered jobs over the EXISTING 1-D
// sweep, wall-clock budget, queue-level snapshot/restore, boot reconcile.
//   1. A queue of 3 tier sweeps runs unattended to completion; every sweep row
//      is stamped queue_id + ctx_tier; the tier patch shows up in the frozen
//      per-candidate args; proxy setting round-trips; zero orphans.
//   2. Budget exhaustion stops BETWEEN candidates: the in-flight sweep keeps
//      its measured partials, the remaining job is marked budget-exhausted.
//   3. Reconcile: a stale 'running' queue row is closed as 'interrupted'.
// Real llama-server + the tiny CPU model (s1 precedent). VRAM probes are
// fixtures — harness behavior is the gate, not the wall.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, assertNoOrphans, requireBuild, requireModel } = require('./_smoke-helpers');
const { waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('F1');

app.whenReady().then(async () => {
  try {
    const { getDb, setSetting, getSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const sweep = require('../src/main/sweep');
    const queue = require('../src/main/queue');

    const model = requireModel(); // a real server: a stand-in proves nothing here
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const prof = await profiles.saveProfile({
      name: 'f1-target', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    // Fixture VRAM (like s1); real process lifecycle underneath.
    const deps = { ...sweep.defaultDeps, vramUsed: async () => 1000, vramTotal: async () => 16384 };

    // Snapshot/restore proof: proxy marked enabled, on a port that cannot
    // collide with a live Sindri (the queue must flip it off, then back on).
    setSetting('proxy_port', '4693');
    setSetting('proxy_enabled', '1');

    // --- 1. queue of 3 tier sweeps to completion --------------------------------
    const pids = new Map();
    const pidTimer = setInterval(() => {
      for (const rt of supervisor.listActive()) {
        if (rt.pid && ['spawning', 'loading', 'running'].includes(rt.state)) pids.set(rt.runId, rt.pid);
      }
    }, 250);

    const res = await queue.startQueue({
      items: [
        { profileId: prof.id, tiers: null, candidates: [0, 1] },        // the profile's own ctx
        { profileId: prof.id, tiers: [512, 1024], candidates: [0, 1] }, // two explicit tiers
      ],
      minTier: 512, // fixture contexts; the product floor is 32k (FD-2, 2026-08-26)
      budgetMin: 30, kv: false, polish: false,
    }, deps);
    assert(res.ok, `startQueue refused: ${JSON.stringify(res)}`);
    await queue.waitForQueueEnd();
    clearInterval(pidTimer);

    const qrow = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(res.queueId);
    assert(qrow && qrow.status === 'done', `queue not done: ${qrow && qrow.status}`);
    const sweeps = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ? ORDER BY id').all(res.queueId);
    assert(sweeps.length === 3, `expected 3 sweeps, got ${sweeps.length}`);
    assert(sweeps.every((s) => s.status === 'done' && s.winner_run_id != null),
      `not all sweeps done with winners: ${sweeps.map((s) => `${s.status}/${s.winner_run_id}`).join(', ')}`);
    const tiers = sweeps.map((s) => s.ctx_tier).sort((a, b) => (a || 0) - (b || 0));
    assert(JSON.stringify(tiers) === JSON.stringify([null, 512, 1024]), `ctx_tier stamps wrong: ${JSON.stringify(tiers)}`);
    ok('3 tier sweeps completed under one queue, queue_id + ctx_tier stamped');

    // The tier patch reaches the frozen per-candidate args (AD-4's cousin:
    // what ran is what the row says ran).
    for (const s of sweeps.filter((x) => x.ctx_tier != null)) {
      const runs = getDb().prepare('SELECT args_json FROM runs WHERE sweep_id = ?').all(s.id);
      assert(runs.length > 0, `sweep ${s.id} has no runs`);
      for (const r of runs) {
        const a = JSON.parse(r.args_json);
        assert(a['--ctx-size'] === String(s.ctx_tier), `tier ${s.ctx_tier}: frozen ctx ${a['--ctx-size']}`);
      }
    }
    ok('tier patch present in every candidate\'s frozen args');

    assert(getSetting('proxy_enabled', null) === '1', 'proxy setting not restored after the queue');
    ok('queue-level snapshot/restore round-tripped the proxy setting');

    const report = JSON.parse(qrow.report_json);
    assert(report && report.models.length === 1 && report.models[0].rows.length === 3,
      `report shape wrong: ${qrow.report_json && qrow.report_json.slice(0, 200)}`);
    assert(report.models[0].rows.every((r) => r.status === 'done' && r.winner),
      'report rows missing winners');
    ok('frontier report persisted with a row per tier');

    // Zero orphans.
    await waitFor(() => supervisor.listActive().every((r) => !['spawning', 'loading', 'running', 'stopping'].includes(r.state)),
      { timeoutMs: 10_000, what: 'all runs terminal' });
    await assertNoOrphans([...pids.values()], 'queue');

    // --- 2. budget exhaustion stops between candidates --------------------------
    setSetting('proxy_enabled', '0'); // keep leg 2 independent of the proxy
    const res2 = await queue.startQueue({
      items: [
        { profileId: prof.id, tiers: null, candidates: [0, 1, 2] },
        { profileId: prof.id, tiers: [1024], candidates: [0, 1] },
      ],
      minTier: 0, budgetMin: 0.15, kv: false, polish: false, // ~9s: outlived by candidate 1
    }, deps);
    assert(res2.ok, `budget queue refused: ${JSON.stringify(res2)}`);
    await queue.waitForQueueEnd();

    const q2 = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(res2.queueId);
    assert(q2.status === 'done', `budget queue status ${q2.status}`);
    const s2rows = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ?').all(res2.queueId);
    assert(s2rows.length === 1, `deadline queue should have started exactly 1 sweep, got ${s2rows.length}`);
    const first = s2rows[0];
    assert(first.status === 'done' && String(first.note || '').includes('queue-budget'),
      `first sweep: status ${first.status}, note ${first.note} — expected done + queue-budget`);
    const cands = JSON.parse(first.result_json);
    const done = cands.filter((c) => c.state === 'done');
    const skipped = cands.filter((c) => c.state === 'skipped');
    assert(done.length >= 1 && skipped.length >= 1,
      `expected measured partials AND deadline skips, got done=${done.length} skipped=${skipped.length}`);
    assert(first.winner_run_id != null, 'partial sweep should still pick a winner from what it measured');
    const report2 = JSON.parse(q2.report_json);
    const jobStates = report2.models.flatMap((m) => m.rows.map((r) => r.status));
    assert(jobStates.includes('budget-exhausted'), `no budget-exhausted row in report: ${JSON.stringify(jobStates)}`);
    ok(`budget stop: candidate ${done.length} measured, ${skipped.length} skipped mid-sweep, second job budget-exhausted, partials kept`);

    // --- 3. boot reconcile ------------------------------------------------------
    const stale = getDb().prepare(`
      INSERT INTO sweep_queues (created_at, status, budget_min, prior_state_json)
      VALUES (?, 'running', 480, ?)
    `).run(new Date().toISOString(), JSON.stringify({ residentProfileIds: [], proxyEnabled: '0' }));
    const n = queue.reconcileQueues();
    assert(n === 1, `reconcile closed ${n} rows, expected 1`);
    const closed = getDb().prepare('SELECT status, ended_at FROM sweep_queues WHERE id = ?').get(stale.lastInsertRowid);
    assert(closed.status === 'interrupted' && closed.ended_at, `stale row: ${JSON.stringify(closed)}`);
    ok('stale running queue reconciled to interrupted at boot');

    // --- 4. beside a foreign VRAM tenant (2026-08-28) -----------------------------
    // FD-8's per-job regate still measures; with spec.allowForeign it records
    // instead of refusing, and the report carries the caveat derived from what
    // the sweeps actually wrote (not from the flag).
    const busyDeps = { ...sweep.defaultDeps, vramUsed: async () => 9000, vramTotal: async () => 16384 };
    const res4 = await queue.startQueue({
      items: [{ profileId: prof.id, tiers: null, candidates: [0] }],
      minTier: 0, budgetMin: 30, kv: false, polish: false, allowForeign: true,
    }, busyDeps);
    assert(res4.ok, `beside-foreign queue refused: ${JSON.stringify(res4)}`);
    assert(queue.statusPayload().allowForeign === true, 'queue status must carry allowForeign');
    await queue.waitForQueueEnd();
    const q4 = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(res4.queueId);
    assert(q4.status === 'done', `beside-foreign queue status ${q4.status}`);
    const s4rows = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ?').all(res4.queueId);
    assert(s4rows.length === 1 && s4rows[0].status === 'done' && s4rows[0].winner_run_id != null,
      `expected one done sweep with a winner: ${JSON.stringify(s4rows.map((s) => [s.status, s.winner_run_id, s.note]))}`);
    assert(/beside-foreign ~\d+ MB/.test(s4rows[0].note || ''), `sweep note must record the tenant: ${s4rows[0].note}`);
    assert(Math.abs(s4rows[0].baseline_mb - 9000) <= 200, `baseline should be the tenant's floor: ${s4rows[0].baseline_mb}`);
    const report4 = JSON.parse(q4.report_json);
    assert(typeof report4.foreignCaveat === 'string' && /beside VRAM held outside Sindri/.test(report4.foreignCaveat),
      `report must carry the beside-foreign caveat: ${JSON.stringify(report4.foreignCaveat)}`);
    assert(/beside-foreign/.test(report4.models[0].rows[0].note || ''), `report row note: ${report4.models[0].rows[0].note}`);
    // The first queue (leg 1) ran on a free card: its report must NOT carry it.
    assert(report.foreignCaveat == null, `free-card report must not claim a tenant: ${report.foreignCaveat}`);
    ok(`queue ran beside ~9000 MB with the override: row note "${s4rows[0].note}", report caveat present, free-card report clean`);

    await supervisor.stopAll('smoke-done');
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
