'use strict';
// S1 gate — the sweep harness: kill-respawn loop over a candidate list,
// warmup-discard, second-generation-onward measurement. Runs N candidates for
// one model, produces a clean tok/s + VRAM table, no orphaned processes between
// candidates. Real llama-server + the tiny CPU model (P-series precedent).
//
// Caveat, accepted: candidates sweep --n-gpu-layers 0/1/2 on the CUDA build, so
// k=1,2 touch a few hundred MB of VRAM transiently — that's exactly what makes
// the frozen args distinct, and llama.cpp runs CPU-only when CUDA is absent.
// VRAM probes are FIXTURES here (harness behavior is the gate, not the wall):
// ambient GPU state must not flake this gate.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, assertNoOrphans, requireBuild, requireModel } = require('./_smoke-helpers');
const { waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('S1');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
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

    // No context in the profile: the sweep is handed one (3.5.5, B24), and the
    // real servers say below which one they ran at.
    const prof = await profiles.saveProfile({
      name: 's1-target', buildId: build.id,
      args: { '--model': model, '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    // Track every candidate PID the supervisor reports, for the orphan assert.
    const pids = new Map(); // runId -> pid
    const pidTimer = setInterval(() => {
      for (const rt of supervisor.listActive()) {
        if (rt.pid && ['spawning', 'loading', 'running'].includes(rt.state)) pids.set(rt.runId, rt.pid);
      }
    }, 250);

    const deps = {
      ...sweep.defaultDeps,
      vramUsed: async () => 1000,
      vramTotal: async () => 16384,
    };
    const res = await sweep.startSweep(prof.id, { candidates: [0, 1, 2], ctx: 768 }, deps);
    assert(res.ok, `startSweep refused: ${JSON.stringify(res)}`);
    await sweep.waitForSweepEnd();
    clearInterval(pidTimer);

    const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
    assert(row && row.status === 'done', `sweep not done: ${row && row.status} (${row && row.note})`);
    assert(row.winner_run_id != null, 'no winner recorded');
    ok('sweep completed with a winner');

    // Every candidate is a runs row with its own frozen args — kill-respawn proof.
    const runs = getDb().prepare('SELECT * FROM runs WHERE sweep_id = ? ORDER BY id').all(res.sweepId);
    assert(runs.length === 3, `expected 3 candidate runs, got ${runs.length}`);
    const ks = runs.map((r) => JSON.parse(r.args_json)['--n-gpu-layers']);
    assert(JSON.stringify([...ks].sort()) === JSON.stringify(['0', '1', '2']),
      `frozen args not distinct per candidate: ${JSON.stringify(ks)}`);
    for (const r of runs) {
      assert(r.status === 'stopped', `candidate run ${r.id} status ${r.status}, expected stopped`);
      assert(r.stop_reason === 'sweep-candidate', `candidate run ${r.id} stop_reason ${r.stop_reason}`);
      assert(r.tok_s != null && r.tok_s > 0, `candidate run ${r.id} has no tok_s`);
    }
    ok(`3 candidate runs frozen with distinct args (${ks.join(', ')}), all stopped cleanly, tok/s recorded`);

    // The context handed in is the one llama-server reports, at every candidate.
    const ctxs = runs.map((r) => ((JSON.parse(r.actual_json || '{}').n_ctx || {}).actual || 'none reported'));
    assert(ctxs.every((c) => c === 'context 768'), `each real server at the context handed in: ${JSON.stringify(ctxs)}`);
    assert(profiles.getProfile(prof.id).args['--ctx-size'] === '768', 'and the profile has it');
    ok(`a context handed to a profile that had none: all three servers report it (${ctxs[0]})`);

    // Warmup-discard: gens[0] is measured but EXCLUDED from the aggregate.
    const results = JSON.parse(row.result_json);
    assert(results.length === 3, `result_json has ${results.length} candidates`);
    for (const c of results) {
      assert(Array.isArray(c.gens) && c.gens.length >= 2, `candidate ${c.k}: gens ${JSON.stringify(c.gens)}`);
      const measured = c.gens.slice(1);
      const meanRounded = Math.round((measured.reduce((a, b) => a + b, 0) / measured.length) * 100) / 100;
      assert(Math.abs(c.tokS - meanRounded) < 0.01,
        `candidate ${c.k}: tokS ${c.tokS} != mean of measured gens ${meanRounded} (warmup not discarded?)`);
      assert(c.verdict === 'ok', `candidate ${c.k} verdict ${c.verdict}`);
    }
    console.log(`  measurement source: ${results.map((c) => c.source).join(', ')}`);
    ok('warmup generation discarded from every candidate aggregate');

    // Fresh spawn per candidate: three distinct runIds AND three distinct PIDs.
    const candPids = runs.map((r) => pids.get(r.id)).filter(Boolean);
    assert(candPids.length === 3, `captured ${candPids.length}/3 candidate PIDs`);
    assert(new Set(candPids).size === 3, `PIDs not distinct: ${candPids.join(', ')} (process reuse?)`);
    ok(`3 distinct PIDs (${candPids.join(', ')}) — full kill + fresh spawn per candidate`);

    // No orphans: nothing active, every candidate PID dead.
    await waitFor(() => supervisor.listActive().every((r) => !['spawning', 'loading', 'running', 'stopping'].includes(r.state)),
      { timeoutMs: 10_000, what: 'all runs terminal' });
    await assertNoOrphans(candPids, 'sweep');

    await supervisor.stopAll('smoke-done');
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
