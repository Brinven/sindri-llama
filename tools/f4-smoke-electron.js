'use strict';
// F4 gate — threads polish + morning report (PRD §9.4 FD-6):
//   - a CPU-offloaded winner is re-measured at the physical-core thread ladder
//     (1 candidate per value), and a >2% gain lands as the row's threadsRec
//   - a full-GPU winner provably SKIPS the polish
//   - the report carries the outcome data the page renders (winner rows,
//     polishChecked, threadsRec; wont-fit is gated in f2, budget-exhausted and
//     interrupted in f1 — every class is asserted somewhere in the f-series)
// Stub deps — fixture curves, real runs rows.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps } = require('./_queue-smoke-helpers');

const dir = setupSmokeEnv('F4');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const queue = require('../src/main/queue');
    const hardware = require('../src/main/hardware');
    const { getModelMeta } = require('../src/main/gguf-meta');

    const moePath = makeTestGguf(path.join(dir, 'models', 'f4-moe-30b-a3b-Q4_K_M.gguf'),
      { arch: 'qwen3moe', layers: 48, expertCount: 64, expertUsedCount: 8, ctx: 32768 });
    const densePath = makeTestGguf(path.join(dir, 'models', 'f4-dense-7b-Q4_K_M.gguf'), { layers: 32, ctx: 32768 });
    const moeMeta = getModelMeta(moePath);
    const denseMeta = getModelMeta(densePath);

    // --- needsThreadsPolish pure cases (FD-6) ----------------------------------
    assert(queue.needsThreadsPolish(moeMeta, { '--n-cpu-moe': '3' }) === true, 'MoE k=3 must polish');
    assert(queue.needsThreadsPolish(moeMeta, { '--n-cpu-moe': '0' }) === false, 'MoE k=0 is full-GPU');
    assert(queue.needsThreadsPolish(denseMeta, { '--n-gpu-layers': '20' }) === true, 'dense 20/33 must polish');
    assert(queue.needsThreadsPolish(denseMeta, { '--n-gpu-layers': '33' }) === false, 'dense 33/33 is full-GPU');
    ok('needsThreadsPolish: CPU-offloaded yes, full-GPU no');

    const cores = await hardware.physicalCoreCount();
    assert(Number.isFinite(cores) && cores >= 1, `physicalCoreCount: ${cores}`);
    ok(`physical cores probed: ${cores}`);

    // --- CPU-offloaded winner earns the ladder ---------------------------------
    const profMoe = await profiles.saveProfile({
      name: 'f4-moe', buildId: null,
      args: { '--model': moePath, '--ctx-size': '8192' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    // Winner parks at k=5 (boundary); a --threads value buys +6 tok/s (>2%).
    // Slope 3/step keeps k=6 outside the 2%-tie band, so the winner is
    // unambiguous (the safer-side tie rule is s2's business, not f4's).
    const { deps } = makeStubDeps(getDb, {
      trueVram: (k) => 16000 - 260 * k,
      tok: (k, args) => 80 - 3 * k + (args && args['--threads'] != null ? 6 : 0),
    });
    const res = await queue.startQueue({
      items: [{ profileId: profMoe.id, tiers: [8192] }],
      budgetMin: 60, kv: false, minTier: 8192, // fixture ctx; product floor is 32k
    }, deps);
    assert(res.ok, `queue refused: ${JSON.stringify(res)}`);
    await queue.waitForQueueEnd();

    const qrow = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(res.queueId);
    assert(qrow.status === 'done', `queue status ${qrow.status}`);
    const sweeps = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ? ORDER BY id').all(res.queueId);
    const polishSweeps = sweeps.slice(1);
    assert(polishSweeps.length >= 1 && polishSweeps.length <= 2,
      `expected 1-2 polish sweeps after the base, got ${sweeps.length - 1}`);
    for (const ps of polishSweeps) {
      const runs = getDb().prepare('SELECT args_json FROM runs WHERE sweep_id = ?').all(ps.id);
      assert(runs.length === 1, `polish sweep ${ps.id} ran ${runs.length} candidates — winner-only means ONE`);
      const a = JSON.parse(runs[0].args_json);
      assert(a['--threads'] != null && Number(a['--n-cpu-moe']) === 5,
        `polish args wrong: threads=${a['--threads']} k=${a['--n-cpu-moe']}`);
      assert([cores, Math.max(1, cores - 1)].includes(Number(a['--threads'])),
        `polish thread value ${a['--threads']} not in the physical-core ladder`);
    }
    ok(`polish: ${polishSweeps.length} thread value(s), one candidate each, at the winner's k`);

    const row = JSON.parse(qrow.report_json).models[0].rows[0];
    assert(row.status === 'done' && row.winner && row.polishChecked, `report row: ${JSON.stringify(row).slice(0, 200)}`);
    assert(row.threadsRec && row.threadsRec.tokS > row.bestTokS * 1.02,
      `threadsRec missing or under the 2% floor: ${JSON.stringify(row.threadsRec)} vs base ${row.bestTokS}`);
    assert([cores, Math.max(1, cores - 1)].includes(Number(row.threadsRec.threads)),
      `threadsRec.threads ${row.threadsRec.threads} not from the ladder`);
    ok(`threadsRec recorded: → ${row.threadsRec.threads} threads (${row.threadsRec.tokS} tok/s)`);

    // --- full-GPU winner provably skips ----------------------------------------
    const profDense = await profiles.saveProfile({
      name: 'f4-dense', buildId: null,
      args: { '--model': densePath, '--ctx-size': '8192' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    const { deps: deps2 } = makeStubDeps(getDb, {
      trueVram: (k) => 2000 + 50 * k, // everything fits — winner is all 33 layers on GPU
      // 6% per layer: full offload is a clear leader under the 4% noise band
      // (2026-09-07; `10 + k` put k=32 inside it and headroom chose 32).
      tok: (k, args) => 20 * Math.pow(1.06, k - 33) + (args && args['--threads'] != null ? 50 : 0), // a huge fake gain that must never be measured
    });
    const res2 = await queue.startQueue({
      items: [{ profileId: profDense.id, tiers: [8192] }],
      budgetMin: 60, kv: false, minTier: 8192, // fixture ctx; product floor is 32k
    }, deps2);
    assert(res2.ok, `dense queue refused: ${JSON.stringify(res2)}`);
    await queue.waitForQueueEnd();

    const sweeps2 = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ?').all(res2.queueId);
    assert(sweeps2.length === 1, `full-GPU winner must skip polish — ${sweeps2.length} sweeps ran`);
    const row2 = JSON.parse(getDb().prepare('SELECT report_json FROM sweep_queues WHERE id = ?').get(res2.queueId).report_json).models[0].rows[0];
    assert(row2.winner && row2.winner.k === 33, `dense winner should be 33, got ${row2.winner && row2.winner.k}`);
    assert(!row2.polishChecked && !row2.threadsRec, 'full-GPU row must carry no polish artifacts');
    ok('full-GPU winner skipped the thread ladder — proof of skip');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
