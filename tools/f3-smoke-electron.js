'use strict';
// F3 gate — the KV-quant dimension, estimator-pruned and labelled (FD-5):
//   - kvDecision: q8_0 runs ONLY where f16 does not fit or q8 unlocks deeper
//     offload; unchanged feasibility or already-quantized profiles are pruned
//   - queue level: where the estimator says q8 changes feasibility, a kv job is
//     appended and measured, and its frontier row carries the quality label;
//     where it does not, the extra combo is provably NOT run and the pruning
//     reason is recorded (never silent)
// Stub deps — fixture predict curves, real runs rows.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps } = require('./_queue-smoke-helpers');

const dir = setupSmokeEnv('F3');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const queue = require('../src/main/queue');
    const { getModelMeta } = require('../src/main/gguf-meta');

    // MoE fixture: 48 layers, 64 experts. --n-cpu-moe domain [0,48], moreVramDir -1.
    const moePath = makeTestGguf(path.join(dir, 'models', 'f3-moe-30b-a3b-Q4_K_M.gguf'),
      { arch: 'qwen3moe', layers: 48, expertCount: 64, expertUsedCount: 8, ctx: 32768 });
    const meta = getModelMeta(moePath);
    assert(meta && meta.isMoE, 'fixture must read as MoE');

    const isQ8 = (args) => args['--cache-type-k'] === 'q8_0';

    // --- kvDecision pure cases --------------------------------------------------
    const base = { wallMb: 15360, baselineMb: 600, meta };
    // A: f16 fits nowhere, q8 fits from k>=40 -> run (f16-wont-fit)
    const dA = queue.kvDecision({ ...base, args: {}, predict: ({ args }) => ({ ok: true, totalMb: isQ8(args) ? (Number(args['--n-cpu-moe']) >= 40 ? 12000 : 99999) : 99999 }) });
    assert(dA.run === true && dA.reason === 'f16-wont-fit', `case A: ${JSON.stringify(dA)}`);
    // B: f16 boundary k=10, q8 boundary k=6 (deeper = smaller k for MoE) -> run
    const dB = queue.kvDecision({ ...base, args: {}, predict: ({ args }) => {
      const k = Number(args['--n-cpu-moe']);
      return { ok: true, totalMb: (isQ8(args) ? k >= 6 : k >= 10) ? 10000 : 99999 };
    } });
    assert(dB.run === true && dB.reason === 'deeper-offload' && dB.f16Boundary === 10 && dB.q8Boundary === 6,
      `case B: ${JSON.stringify(dB)}`);
    // C: identical boundaries -> pruned
    const dC = queue.kvDecision({ ...base, args: {}, predict: ({ args }) => {
      const k = Number(args['--n-cpu-moe']);
      return { ok: true, totalMb: k >= 10 ? 10000 : 99999 };
    } });
    assert(dC.run === false && dC.reason === 'no-feasibility-change', `case C: ${JSON.stringify(dC)}`);
    // C again, as the real estimate answers since 3.5.5: the total shown counts
    // the whole compute buffer, and the queue plans with planMb, as it did before.
    const dP = queue.kvDecision({ ...base, args: {}, predict: ({ args }) => ({ ok: true, totalMb: 99999, planMb: Number(args['--n-cpu-moe']) >= 10 ? 10000 : 99999 }) });
    assert(dP.run === false && dP.reason === 'no-feasibility-change', `the queue must plan with planMb: ${JSON.stringify(dP)}`);
    // D: profile already quantized -> pruned without estimating
    const dD = queue.kvDecision({ ...base, args: { '--cache-type-k': 'q8_0' }, predict: () => { throw new Error('must not estimate'); } });
    assert(dD.run === false && dD.reason === 'already-quantized', `case D: ${JSON.stringify(dD)}`);
    ok('kvDecision: f16-wont-fit / deeper-offload run; no-change / already-quantized pruned');

    // --- queue level: one profile earns a kv job, one is pruned ----------------
    const profRun = await profiles.saveProfile({
      name: 'f3-kv-earns', buildId: null,
      args: { '--model': moePath, '--ctx-size': '8192' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    const profPrune = await profiles.saveProfile({
      name: 'f3-kv-pruned', buildId: null,
      args: { '--model': moePath, '--ctx-size': '8192' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    // Fixture: for the EARNS profile, q8 KV reaches k-2 deeper than f16; for the
    // PRUNE profile both reach the same boundary. tok/s rewards deeper offload
    // (smaller k) so the kv variant, when measured, wins.
    const mkDeps = (profileKind) => makeStubDeps(getDb, {
      trueVram: (k, args) => {
        const kvSave = isQ8(args || {}) && profileKind === 'earns' ? 900 : 0;
        return 16000 - 260 * k - kvSave; // deeper offload (higher k) = less VRAM
      },
      tok: (k) => 80 - k, // deeper offload costs speed — winner hugs the boundary
    });

    // Run both profiles in ONE queue so the report carries both outcomes.
    // (Per-profile deps differ, so run two queues instead — same report shape.)
    const { deps: depsEarn } = mkDeps('earns');
    const resEarn = await queue.startQueue({
      items: [{ profileId: profRun.id, tiers: [8192] }],
      budgetMin: 60, polish: false, minTier: 8192, // fixture ctx; product floor is 32k
    }, depsEarn);
    assert(resEarn.ok, `earns queue refused: ${JSON.stringify(resEarn)}`);
    await queue.waitForQueueEnd();

    const qEarn = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(resEarn.queueId);
    const repEarn = JSON.parse(qEarn.report_json);
    const rowEarn = repEarn.models[0].rows[0];
    const kvSweeps = getDb().prepare("SELECT * FROM sweeps WHERE queue_id = ? ORDER BY id").all(resEarn.queueId);
    assert(kvSweeps.length === 2, `earns: expected base + kv sweeps, got ${kvSweeps.length}`);
    assert(rowEarn.kv && rowEarn.kv.status === 'done' && rowEarn.kv.winner,
      `earns: kv variant not measured: ${JSON.stringify(rowEarn.kv)}`);
    assert(rowEarn.kv.quality && rowEarn.kv.quality.includes('quality'),
      'kv row must carry the quality-cost label (FD-5: never silent)');
    // The kv candidates actually launched with quantized cache types.
    const kvRuns = getDb().prepare('SELECT args_json FROM runs WHERE sweep_id = ?').all(kvSweeps[1].id);
    assert(kvRuns.length > 0 && kvRuns.every((r) => JSON.parse(r.args_json)['--cache-type-k'] === 'q8_0'),
      'kv candidates did not carry --cache-type-k q8_0');
    // Deeper boundary + tok curve -> the q8 variant is the row's best.
    assert(rowEarn.bestVariant === 'kv-q8', `earns: bestVariant ${rowEarn.bestVariant}`);
    ok('kv job appended, measured with q8_0 args, quality-labelled, wins the row');

    const { deps: depsPrune } = mkDeps('prune');
    const resPrune = await queue.startQueue({
      items: [{ profileId: profPrune.id, tiers: [8192] }],
      budgetMin: 60, polish: false, minTier: 8192, // fixture ctx; product floor is 32k
    }, depsPrune);
    assert(resPrune.ok, `prune queue refused: ${JSON.stringify(resPrune)}`);
    await queue.waitForQueueEnd();

    const qPrune = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(resPrune.queueId);
    const rowPrune = JSON.parse(qPrune.report_json).models[0].rows[0];
    const pruneSweeps = getDb().prepare('SELECT id FROM sweeps WHERE queue_id = ?').all(resPrune.queueId);
    assert(pruneSweeps.length === 1, `prune: extra combo RAN (${pruneSweeps.length} sweeps) — pruning failed`);
    assert(rowPrune.kv && rowPrune.kv.status === 'pruned' && rowPrune.kv.note === 'no-feasibility-change',
      `prune: reason not recorded: ${JSON.stringify(rowPrune.kv)}`);
    ok('unchanged feasibility: kv combo provably not run, pruning reason recorded');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
