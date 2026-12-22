'use strict';
// F2 gate — context tiers + the frontier table (PRD §9.4 FD-2, FD-7):
//   - per-tier offload sweeps produce frontier rows matching the per-tier winners
//   - a tier the estimator prices as infeasible shows as wont-fit, never skipped
//   - same-ctx apply is undoable exactly like v2; other-tier apply produces the
//     named duplicate (ctx is part of the profile key)
//   - resolveTiers clamps to trained max and floors at the min tier
// Stub deps (s2 precedent) — fixture curves, real runs rows, no processes.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps } = require('./_queue-smoke-helpers');

const dir = setupSmokeEnv('F2');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const sweep = require('../src/main/sweep');
    const queue = require('../src/main/queue');

    // Dense 32-layer model trained to 32768 ctx.
    const modelPath = makeTestGguf(path.join(dir, 'models', 'f2-dense-7b-Q4_K_M.gguf'), { layers: 32, ctx: 32768 });

    // --- resolveTiers (FD-2) ----------------------------------------------------
    const meta = require('../src/main/gguf-meta').getModelMeta(modelPath);
    assert(meta && meta.trainedCtx === 32768, `fixture trainedCtx: ${meta && meta.trainedCtx}`);
    // Ladder re-cut 2026-08-26: 32k / 64k / 100k / 128k / max, floor 32k.
    const r1 = queue.resolveTiers(meta, null); // default ladder
    assert(JSON.stringify(r1.tiers) === JSON.stringify([32768]),
      `default ladder on a 32k model should clamp every rung to 32k and dedupe: ${JSON.stringify(r1.tiers)}`);
    const r2 = queue.resolveTiers(meta, [2048, 8192, 999999999]);
    assert(JSON.stringify(r2.tiers) === JSON.stringify([32768]) && r2.dropped.includes(2048) && r2.dropped.includes(8192),
      `explicit tiers: clamp + 32k floor + dedupe wrong: ${JSON.stringify(r2)}`);
    const r3 = queue.resolveTiers({ trainedCtx: 262144 }, null);
    assert(JSON.stringify(r3.tiers) === JSON.stringify([32768, 65536, 102400, 131072, 262144]),
      `default ladder on a 256k model: ${JSON.stringify(r3.tiers)}`);
    assert(queue.resolveTiers({ trainedCtx: 131072 }, null).tiers.length === 4, '128k model: max must dedupe against the 128k rung');
    const r16k = queue.resolveTiers({ trainedCtx: 16384 }, null);
    assert(r16k.tiers.length === 0 && r16k.dropped.length === 1 && r16k.dropped[0] === 16384,
      `16k model: nothing reaches the floor and the trained max is what was dropped: ${JSON.stringify(r16k)}`);
    const r4 = queue.resolveTiers(meta, [8192], 8192); // an explicit lower floor is still honoured (fixtures)
    assert(JSON.stringify(r4.tiers) === JSON.stringify([8192]), `explicit floor: ${JSON.stringify(r4)}`);
    // "max" with no trained context (metadata unreadable, 2026-09-05): the
    // sentinel must be dropped and reported, never handed to -c literally.
    const { MAX_TIER } = require('../src/main/shared/tiers.js');
    const rUnk = queue.resolveTiers({ trainedCtx: null }, [32768, MAX_TIER]);
    assert(JSON.stringify(rUnk.tiers) === JSON.stringify([32768]) && rUnk.unresolved.length === 1 && rUnk.unresolved[0] === MAX_TIER,
      `unknown trained ctx: max must be dropped as unresolved, not kept as ${MAX_TIER}: ${JSON.stringify(rUnk)}`);
    ok('resolveTiers: 32k/64k/100k/128k/max ladder, trained-max clamp, 32k floor, dedupe, explicit floor honoured');

    const prof = await profiles.saveProfile({
      name: 'f2-frontier', buildId: null,
      args: { '--model': modelPath, '--ctx-size': '8192', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    // Fixture: VRAM grows with k and with ctx; the 32k tier fits NO k (wont-fit).
    // tok/s grows with k (dense: more GPU layers = faster), so the winner is the
    // deepest feasible k — different tiers share the curve, feasibility differs.
    const ctxOf = (args) => Number(args['--ctx-size'] || 8192);
    const ctxCost = (c) => (c >= 32768 ? 99999 : c >= 16384 ? 4000 : 2000);
    const { deps } = makeStubDeps(getDb, {
      trueVram: (k, args) => 1000 + 300 * k + ctxCost(ctxOf(args || {})),
      tok: (k) => 10 + k,
    });

    // A 16k-trained model in the same queue: with the 32k floor it does
    // not fit (FD-2, 2026-08-26) — one below-floor row, the queue runs on.
    // It used to refuse the whole queue for it.
    const smallPath = makeTestGguf(path.join(dir, 'models', 'f2-small-16k.gguf'), { layers: 32, ctx: 16384 });
    const small = await profiles.saveProfile({
      name: 'f2-below-floor', buildId: null,
      args: { '--model': smallPath, '--ctx-size': '8192', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    const preview = await queue.planQueue({ items: [{ profileId: small.id, tiers: [32768, 999999999] }] });
    assert(preview.items[0].belowFloor === true && preview.items[0].tiers.length === 0 && preview.jobCount === 0,
      `plan preview must mark the small model below-floor: ${JSON.stringify(preview.items[0])}`);

    const res = await queue.startQueue({
      items: [{ profileId: prof.id, tiers: [8192, 16384, 32768] }],
      budgetMin: 60, kv: false, polish: false, minTier: 8192, // fixture contexts; the product floor is 32k
    }, deps);
    assert(res.ok, `startQueue refused: ${JSON.stringify(res)}`);
    await queue.waitForQueueEnd();
    {
      const resB = await queue.startQueue({
        items: [{ profileId: small.id, tiers: [32768, 999999999] }, { profileId: prof.id, tiers: [32768] }],
        budgetMin: 60, kv: false, polish: false, // product default floor: 32k
      }, deps);
      assert(resB.ok, `below-floor queue refused (it must not refuse the whole queue): ${JSON.stringify(resB)}`);
      await queue.waitForQueueEnd();
      const qrowB = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(resB.queueId);
      assert(qrowB.status === 'done', `below-floor queue status ${qrowB.status}`);
      const reportB = JSON.parse(qrowB.report_json);
      const smallModel = reportB.models.find((m) => m.profileId === small.id);
      assert(smallModel && smallModel.rows.length === 1 && smallModel.rows[0].status === 'below-floor'
        && smallModel.rows[0].tier === 16384 && smallModel.rows[0].tierLabel === '16k' && /32k floor/.test(smallModel.rows[0].note || ''),
        `below-floor row wrong: ${JSON.stringify(smallModel)}`);
      assert(!getDb().prepare('SELECT 1 FROM sweeps WHERE queue_id = ? AND profile_id = ?').get(resB.queueId, small.id),
        'a below-floor model must never be swept');
      const bigRow = reportB.models.find((m) => m.profileId === prof.id).rows[0];
      assert(bigRow && bigRow.tier === 32768 && bigRow.status === 'wont-fit', `the other item still ran: ${JSON.stringify(bigRow)}`);
      ok('below the 32k floor: a below-floor row in the report, nothing swept, the rest of the queue runs');
    }

    const qrow = getDb().prepare('SELECT * FROM sweep_queues WHERE id = ?').get(res.queueId);
    assert(qrow.status === 'done', `queue status ${qrow.status}`);
    const report = JSON.parse(qrow.report_json);
    const rows = report.models[0].rows;
    assert(rows.length === 3, `expected 3 frontier rows, got ${rows.length}`);

    // Frontier rows match the per-tier sweep winners.
    for (const tier of [8192, 16384]) {
      const row = rows.find((r) => r.tier === tier);
      const srow = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ? AND ctx_tier = ?').get(res.queueId, tier);
      assert(row && row.status === 'done' && row.winner, `tier ${tier} row not done: ${JSON.stringify(row)}`);
      const results = JSON.parse(srow.result_json);
      const w = results.find((c) => c.runId === srow.winner_run_id);
      assert(row.winner.k === w.k && row.winner.tokS === w.tokS,
        `tier ${tier}: frontier winner ${JSON.stringify(row.winner)} != sweep winner ${JSON.stringify({ k: w.k, tokS: w.tokS })}`);
    }
    // Deeper wall at 16k -> shallower winner than at 8k (feasibility differs per tier).
    const w8 = rows.find((r) => r.tier === 8192).winner.k;
    const w16 = rows.find((r) => r.tier === 16384).winner.k;
    assert(w16 < w8, `16k winner (${w16}) should sit shallower than 8k winner (${w8})`);
    ok(`frontier rows match sweep winners (8k -> k=${w8}, 16k -> k=${w16})`);

    const row32 = rows.find((r) => r.tier === 32768);
    assert(row32 && row32.status === 'wont-fit', `32k tier should be wont-fit, got ${row32 && row32.status}`);
    ok('infeasible tier reported as wont-fit, not silently skipped');

    // --- FD-7: same-ctx apply is in-place + undoable ---------------------------
    const sweep8 = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ? AND ctx_tier = 8192').get(res.queueId);
    const before = profiles.getProfile(prof.id);
    const a1 = await queue.applyFrontierRow(sweep8.id);
    assert(a1.ok && a1.mode === 'applied', `same-ctx apply: ${JSON.stringify(a1)}`);
    let shape = profiles.getProfile(prof.id);
    assert(shape.args['--n-gpu-layers'] === String(w8) || Number(shape.args['--n-gpu-layers']) === w8,
      `knob not applied: ${shape.args['--n-gpu-layers']}`);
    assert(Number(shape.args['--ctx-size']) === 8192, 'same-ctx apply must not change ctx');
    const undo = await sweep.revertSweep(sweep8.id);
    assert(undo.ok, `undo failed: ${JSON.stringify(undo)}`);
    shape = profiles.getProfile(prof.id);
    assert(shape.args['--n-gpu-layers'] === before.args['--n-gpu-layers'], 'undo did not restore the knob');
    ok('same-ctx apply in place, undone via the v2 revert path');

    // --- FD-7: other-tier apply duplicates -------------------------------------
    const sweep16 = getDb().prepare('SELECT * FROM sweeps WHERE queue_id = ? AND ctx_tier = 16384').get(res.queueId);
    const a2 = await queue.applyFrontierRow(sweep16.id);
    assert(a2.ok && a2.mode === 'duplicated', `other-tier apply: ${JSON.stringify(a2)}`);
    assert(a2.name === 'f2-frontier @ 16k', `duplicate name: ${a2.name}`);
    const dup = profiles.getProfile(a2.profileId);
    assert(Number(dup.args['--ctx-size']) === 16384, `duplicate ctx: ${dup.args['--ctx-size']}`);
    assert(Number(dup.args['--n-gpu-layers']) === w16, `duplicate knob: ${dup.args['--n-gpu-layers']}`);
    assert(dup.ctx === 16384, `duplicate ctx column: ${dup.ctx}`);
    assert(!dup.proxyEnabled, 'a duplicate must not inherit a proxy route silently');
    const orig = profiles.getProfile(prof.id);
    assert(orig.args['--n-gpu-layers'] === before.args['--n-gpu-layers'], 'other-tier apply must not touch the source profile');
    ok(`other-tier apply -> named duplicate "${a2.name}" at 16k, source untouched`);

    // --- drafting state on frontier rows (2026-07-28) -------------------------
    // Derived from each winner's frozen args, NOT stored on the report, so
    // reports written before Sindri could drive --spec-type answer too. That
    // retroactive path is the entire point, so it is what gets asserted.
    const specOf = queue.speculationOf;
    assert(specOf(null) === null, 'pre-v3 run (no args) must read as unknown, never as "off"');
    assert(specOf({}).drafting === false, 'no spec flags at all = drafting off');
    assert(specOf({ '--spec-type': 'none' }).drafting === false, 'spec-type none = off');
    assert(specOf({ '--spec-type': 'draft-mtp' }).drafting === true, 'draft-mtp not read as drafting');
    assert(specOf({ '--spec-type': 'draft-mtp' }).mode === 'draft-mtp', 'mode not carried');
    // A draft model with no --spec-type still drafts — llama.cpp infers it
    // (verified b10152). Reading that as "off" would mislabel a real run.
    const inferred = specOf({ '--model-draft': 'M:/x/draft.gguf' });
    assert(inferred.drafting === true && inferred.mode === 'inferred',
      `draft model without --spec-type must read as drafting: ${JSON.stringify(inferred)}`);
    ok('speculation derived from frozen args (off / explicit / inferred / unknown)');

    // Whole-report annotation: a historical report with no speculation field
    // gains one per row plus the honest banner.
    const legacy = {
      models: [{ profileId: 1, name: 'legacy', rows: [{ tier: 8192, bestSweepId: null, sweepId: null }] }],
    };
    const annotated = queue.annotateReport(legacy);
    assert('speculation' in annotated.models[0].rows[0], 'row not annotated');
    assert(annotated.speculationCaveat && /without speculative decoding/i.test(annotated.speculationCaveat),
      `drafting-off report must carry the caveat: ${annotated.speculationCaveat}`);
    // ...and a report whose winner DID draft must resolve through the real
    // sweeps -> runs.args_json chain and drop the caveat. Real rows, because the
    // lookup path is the part that has to work on historical data.
    const dbh = getDb();
    const draftRun = dbh.prepare(
      "INSERT INTO runs (started_at, status, args_json) VALUES (?, 'stopped', ?)"
    ).run(new Date().toISOString(),
      JSON.stringify({ '--spec-type': 'draft-mtp', '--model-draft': 'M:/x/assistant.gguf' }));
    const draftSweep = dbh.prepare(
      "INSERT INTO sweeps (knob_flag, status, started_at, winner_run_id) VALUES ('--n-cpu-moe','done',?,?)"
    ).run(new Date().toISOString(), draftRun.lastInsertRowid);
    const drafted = queue.annotateReport({
      models: [{ profileId: 1, name: 'drafted', rows: [{ tier: 8192, bestSweepId: draftSweep.lastInsertRowid }] }],
    });
    const drow = drafted.models[0].rows[0];
    assert(drow.speculation && drow.speculation.drafting === true,
      `drafting winner not resolved through sweeps->runs: ${JSON.stringify(drow.speculation)}`);
    assert(drow.speculation.mode === 'draft-mtp', `mode wrong: ${drow.speculation.mode}`);
    assert(!drafted.speculationCaveat, 'a report that DID draft must not warn that it did not');
    ok('historical report annotated retroactively; caveat only when drafting was off');

    // A profile with no context set (3.5.5, B24): a tier is one, so its jobs
    // run; a job at the profile's own context has none to hold, and says so in
    // its row while the queue goes on.
    {
      const bare = await profiles.saveProfile({
        name: 'f2-no-ctx', buildId: null, args: { '--model': modelPath, '--n-gpu-layers': '0' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const r = await queue.startQueue({
        items: [{ profileId: bare.id, tiers: null }, { profileId: bare.id, tiers: [8192] }],
        budgetMin: 60, kv: false, polish: false, minTier: 8192,
      }, deps);
      assert(r.ok, `refused: ${JSON.stringify(r)}`);
      await queue.waitForQueueEnd();
      const jobs = queue.statusPayload().jobs;
      assert(jobs.length === 2 && jobs[0].tier === null && jobs[0].status === 'failed' && /no context/i.test(jobs[0].note || ''), `the job with no tier: ${JSON.stringify(jobs[0])}`);
      assert(jobs[1].tier === 8192 && jobs[1].status === 'done' && jobs[1].winner, `the one with a tier: ${JSON.stringify(jobs[1])}`);
      assert(!('--ctx-size' in profiles.getProfile(bare.id).args), 'and the queue writes nothing to the profile');
      ok('a profile with no context: its tiers are swept, a job at its own context says why it is not');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
