'use strict';
// D3 gate (v3.1, PRD §9.5 SD-5) — surfacing + apply. The winner's exact flag
// delta replays through apply (add for draft-on, REMOVE for draft-off), undo
// restores, the queue's frontier apply carries the same delta (both the
// in-place and duplicate paths), and the plan preview enumerates variants /
// states the not-run reason.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps } = require('./_queue-smoke-helpers');

setupSmokeEnv('D3');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const sweep = require('../src/main/sweep');
    const queue = require('../src/main/queue');

    const tmp = path.join(app.getPath('userData'), 'gguf');
    const mtpMoe = makeTestGguf(path.join(tmp, 'mtp-moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2, nextnPredictLayers: 1 });
    const plainMoe = makeTestGguf(path.join(tmp, 'plain-moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2 });

    const REG = [
      { name: '--spec-type', aliases: ['--spec-type'], removed: false,
        enumValues: ['none', 'draft-simple', 'draft-mtp'] },
      { name: '--model-draft', aliases: ['--spec-draft-model', '-md', '--model-draft'], removed: false, enumValues: null },
    ];
    const SPEC = '--spec-type';

    // Flat, boring stub — D3 is about persistence, not the search.
    function makeDeps({ draftFaster }) {
      return makeStubDeps(getDb, {
        trueVram: () => 10000,
        tok: (k, args) => (args[SPEC] !== undefined ? (draftFaster ? 28 : 20) : 24),
        runActuals: () => ({
          spec_mode: { key: SPEC, actual: 'MTP head', specMode: 'draft-mtp' },
          spec_accept: { key: null, actual: '57% accepted', acceptRate: 0.57, accepted: 114, drafted: 200, meanLen: 2.71 },
        }),
        draftSiblings: async () => [],
        registryFlags: async () => REG,
      }).deps;
    }

    async function runSweep(name, modelPath, deps, extraArgs = {}) {
      const prof = await profiles.saveProfile({
        name, buildId: null,
        args: { '--model': modelPath, '--ctx-size': '4096', ...extraArgs },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const res = await sweep.startSweep(prof.id, {}, deps);
      assert(res.ok, `${name}: refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();
      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(row.status === 'done', `${name}: ${row.status} (${row.note})`);
      return { row, prog: sweep.progressPayload(), profId: prof.id };
    }
    const profArgs = (id) => profiles.getProfile(id).args;

    // --- apply adds the draft flags, undo removes them -----------------------
    const a = await runSweep('d3-a', mtpMoe, makeDeps({ draftFaster: true }));
    assert(a.prog.winner && a.prog.winner.variant, `a: draft should win: ${JSON.stringify(a.prog.winner)}`);
    let r = await sweep.applySweep(a.row.id);
    assert(r.ok, `a: apply failed: ${JSON.stringify(r)}`);
    assert(profArgs(a.profId)[SPEC] === 'draft-mtp',
      `a: apply must write the draft flag: ${JSON.stringify(profArgs(a.profId))}`);
    r = await sweep.revertSweep(a.row.id);
    assert(r.ok && profArgs(a.profId)[SPEC] === undefined,
      `a: undo must remove it again: ${JSON.stringify(profArgs(a.profId))}`);
    ok('apply writes the winner\'s draft flags; undo removes them');

    // --- draft-off winner on a drafting profile -> apply REMOVES -------------
    const b = await runSweep('d3-b', mtpMoe, makeDeps({ draftFaster: false }), { [SPEC]: 'draft-mtp' });
    assert(b.prog.winner && b.prog.winner.variant === 'draft off',
      `b: draft-off should win on a drafting profile when drafting is slower: ${JSON.stringify(b.prog.winner)}`);
    assert(profArgs(b.profId)[SPEC] === 'draft-mtp', 'b: precondition — profile drafts');
    r = await sweep.applySweep(b.row.id);
    assert(r.ok, `b: apply failed: ${JSON.stringify(r)}`);
    assert(profArgs(b.profId)[SPEC] === undefined,
      `b: applying the draft-off winner must REMOVE the flag: ${JSON.stringify(profArgs(b.profId))}`);
    r = await sweep.revertSweep(b.row.id);
    assert(r.ok && profArgs(b.profId)[SPEC] === 'draft-mtp',
      `b: undo must restore the drafting profile: ${JSON.stringify(profArgs(b.profId))}`);
    ok('draft-off winner: apply removes the flags, undo restores them');

    // --- queue frontier apply carries the same delta -------------------------
    // Same-ctx path (row a again, un-applied after the revert above).
    r = await queue.applyFrontierRow(a.row.id);
    assert(r.ok && r.mode === 'applied', `q: ${JSON.stringify(r)}`);
    assert(profArgs(a.profId)[SPEC] === 'draft-mtp',
      `q: frontier apply must carry the draft flag: ${JSON.stringify(profArgs(a.profId))}`);
    await sweep.revertSweep(a.row.id);
    // Other-tier path -> named duplicate, draft flags included. A real tier job
    // freezes the tier ctx into the candidate args (argsPatch) — mirror that in
    // the fixture, not just the ctx_tier stamp.
    getDb().prepare('UPDATE sweeps SET ctx_tier = 8192 WHERE id = ?').run(a.row.id);
    const wr = getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(a.row.winner_run_id);
    getDb().prepare('UPDATE runs SET args_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...JSON.parse(wr.args_json), '--ctx-size': '8192' }), a.row.winner_run_id);
    r = await queue.applyFrontierRow(a.row.id);
    assert(r.ok && r.mode === 'duplicated', `q-dup: ${JSON.stringify(r)}`);
    const dupArgs = profArgs(r.profileId);
    assert(dupArgs[SPEC] === 'draft-mtp' && dupArgs['--ctx-size'] === '8192',
      `q-dup: duplicate must carry draft flags AND the tier ctx: ${JSON.stringify(dupArgs)}`);
    ok('queue frontier apply replays the delta (in-place and duplicate paths)');

    // --- frontier Drafting derivation reads the new winners ------------------
    const winRun = getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(a.row.winner_run_id);
    const specState = queue.speculationOf(JSON.parse(winRun.args_json));
    assert(specState.drafting === true && /draft-mtp/.test(specState.mode),
      `frontier derivation: ${JSON.stringify(specState)}`);
    ok('speculationOf reads the draft winner\'s frozen args as drafting');

    // --- plan preview --------------------------------------------------------
    const planProf = await profiles.saveProfile({
      name: 'd3-plan', buildId: null,
      args: { '--model': mtpMoe, '--ctx-size': '4096' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    let plan = await sweep.planSweep(planProf.id, makeDeps({ draftFaster: true }));
    assert(plan.ok && plan.draft && plan.draft.variants.length === 1 && /draft-mtp/.test(plan.draft.variants[0].label),
      `plan: ${JSON.stringify(plan.draft)}`);
    const planProf2 = await profiles.saveProfile({
      name: 'd3-plan2', buildId: null,
      args: { '--model': plainMoe, '--ctx-size': '4096' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    plan = await sweep.planSweep(planProf2.id, makeDeps({ draftFaster: true }));
    assert(plan.ok && plan.draft && plan.draft.skipReason === 'no-prerequisites' && plan.draft.skipText,
      `plan2: ${JSON.stringify(plan.draft)}`);
    ok('plan preview: variants enumerated; not-applicable states its reason');

    pass();
  } catch (e) {
    fail(e && e.stack || e);
  }
});
