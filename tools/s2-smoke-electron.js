'use strict';
// S2 gate — the algorithmic risk: guided 1-D search with the sub-wall hard
// constraint and non-monotonic-safe sampling. NO processes: the deps seam
// injects a fixture curve of the measured shape (24 tok/s just under the wall,
// collapsing to 1.2 past it — the measured 20x spillover cliff), and the gate
// asserts the search finds the known optimum, never crowns an over-wall or
// collapsed candidate, prunes past the cliff, and actually samples the range.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, skip, findLlamaBuilds } = require('./_smoke-helpers');
const { makeStubDeps, BASELINE, WALL } = require('./_queue-smoke-helpers');

setupSmokeEnv('S2');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const sweep = require('../src/main/sweep');

    const tmp = path.join(app.getPath('userData'), 'gguf');

    // --- knob detection (unit) ---
    const moeGguf = makeTestGguf(path.join(tmp, 'moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2 });
    const denseGguf = makeTestGguf(path.join(tmp, 'dense.gguf'), { layers: 40 });
    const { getModelMeta } = require('../src/main/gguf-meta');
    const moeKnob = sweep.knobForProfile(getModelMeta(moeGguf));
    assert(moeKnob.flag === '--n-cpu-moe' && moeKnob.domain[0] === 0 && moeKnob.domain[1] === 48 && moeKnob.moreVramDir === -1,
      `MoE knob wrong: ${JSON.stringify(moeKnob)}`);
    const denseKnob = sweep.knobForProfile(getModelMeta(denseGguf));
    assert(denseKnob.flag === '--n-gpu-layers' && denseKnob.domain[1] === 41 && denseKnob.moreVramDir === +1,
      `dense knob wrong: ${JSON.stringify(denseKnob)}`);
    ok('knobForProfile: expert_count 8 -> --n-cpu-moe [0..48]; dense -> --n-gpu-layers [0..41]');

    // Fixture harness: a synthetic 16GB card. wall = 16384-1024 = 15360,
    // baseline 600. trueVram(k) is the llama-server process footprint; the
    // device reading while a candidate runs is baseline + trueVram (device-capped,
    // like real spillover: nvidia-smi reads near-total while shared RAM soaks the rest).
    // The shared stub (tools/_queue-smoke-helpers.js) with s2's shape: fixtures
    // take k alone and the start log is a list of ks. `drift` is memory the
    // DEVICE reading sees but that is not attributable to the candidate — a
    // foreign consumer, or (the real case) our own buffers that the accounting
    // used to miss. It never reaches vram_actual_mb, exactly like the field
    // failure.
    function makeDeps({ trueVram, tok, predictMb, drift }) {
      return makeStubDeps(getDb, { trueVram, tok, predictMb, drift, logEntry: (k) => k });
    }

    async function runFixture(name, modelPath, { trueVram, tok, predictMb, drift, expectKnob, bestK, bestTok, cliffK, budget = 10, maxStarts = null }) {
      const prof = await profiles.saveProfile({
        name, buildId: null,
        args: { '--model': modelPath, '--ctx-size': '4096' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const { deps, startLog } = makeDeps({ trueVram, tok, predictMb, drift });
      const res = await sweep.startSweep(prof.id, {}, deps);
      assert(res.ok, `${name}: startSweep refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();

      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(row.status === 'done', `${name}: status ${row.status} (${row.note})`);
      assert(row.knob_flag === expectKnob, `${name}: knob ${row.knob_flag}`);
      const results = JSON.parse(row.result_json);
      const prog = sweep.progressPayload();
      assert(prog.winner, `${name}: no winner`);

      // Winner within ~5% of the best feasible throughput, never over the wall.
      assert(prog.winner.tokS >= 0.95 * bestTok,
        `${name}: winner ${prog.winner.k}@${prog.winner.tokS} not within 5% of best ${bestK}@${bestTok}`);
      const winnerCand = results.find((c) => c.k === prog.winner.k);
      assert(winnerCand.verdict === 'ok', `${name}: winner verdict ${winnerCand.verdict}`);
      for (const c of results) {
        if (c.verdict === 'over-wall' || c.verdict === 'collapsed') {
          assert(c.k !== prog.winner.k, `${name}: an ineligible candidate won`);
        }
      }
      ok(`${name}: winner ${expectKnob}=${prog.winner.k} at ${prog.winner.tokS} tok/s (best ${bestTok} at ${bestK})`);

      // Pruning: after the cliff candidate measured, nothing deeper toward more
      // VRAM was ever STARTED.
      const safeDir = expectKnob === '--n-cpu-moe' ? +1 : -1;
      const cliffIdx = startLog.indexOf(cliffK);
      assert(cliffIdx !== -1, `${name}: cliff candidate ${cliffK} never measured (probe missing)`);
      const afterCliff = startLog.slice(cliffIdx + 1);
      for (const k of afterCliff) {
        assert((k - cliffK) * safeDir > 0, `${name}: candidate ${k} started PAST the cliff at ${cliffK}`);
      }
      const cliffCand = results.find((c) => c.k === cliffK);
      assert(['over-wall', 'collapsed'].includes(cliffCand.verdict),
        `${name}: cliff candidate verdict ${cliffCand.verdict}`);
      ok(`${name}: cliff at k=${cliffK} detected (${cliffCand.verdict}), nothing deeper attempted`);

      // Budget respected; the full range actually sampled (sample-don't-hillclimb).
      // Confirmation relaunches (2026-09-07) are second readings of finalists,
      // not search candidates: they sit outside the budget and are counted apart.
      const confirms = results.filter((c) => c.kind === 'confirm').length;
      const searched = startLog.length - confirms;
      assert(searched <= budget, `${name}: ${searched} candidates exceeds budget ${budget}`);
      if (maxStarts != null) {
        // The measured-feedback wall jump must actually save candidates — a
        // single-step walk across the same gap would blow well past this.
        assert(searched <= maxStarts,
          `${name}: ${searched} candidates — the wall jump did not engage (expected <= ${maxStarts})`);
      }
      const span = Math.abs((expectKnob === '--n-cpu-moe' ? 48 : 0) - bestK);
      const far = startLog.some((k) => Math.abs(k - bestK) >= span * 0.5);
      assert(far, `${name}: no candidate measured at >=50% of the safe span — hill-climbing, not sampling`);
      ok(`${name}: ${searched} candidates within budget${confirms ? ` + ${confirms} confirmation relaunch(es)` : ''}, range sampled (${startLog.join(', ')})`);
      return { results, startLog, prog };
    }

    // --- MoE fixture: optimum at the boundary, cliff one step past it ---
    // trueVram(k) = 22000 - 280k: k=26 first fit (14720 <= 14760 budget); k=25 = 15000 -> 15600 on device > wall.
    // tok: 24.0 at k=26 tapering to ~16.7 at k=48; 1.2 past the wall (the 20x collapse).
    await runFixture('s2-moe', moeGguf, {
      trueVram: (k) => 22000 - 280 * k,
      tok: (k) => (BASELINE + (22000 - 280 * k) > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
      expectKnob: '--n-cpu-moe', bestK: 26, bestTok: 24.0, cliffK: 25,
    });

    // --- dense fixture: direction flipped ---
    // trueVram(k) = 500 + 350k: k=40 last fit (14500); k=41 = 14850 -> 15450 on device > wall.
    await runFixture('s2-dense', denseGguf, {
      trueVram: (k) => 500 + 350 * k,
      tok: (k) => (BASELINE + (500 + 350 * k) > WALL ? 1.2 : 5.0 + k * 0.475),
      expectKnob: '--n-gpu-layers', bestK: 40, bestTok: 24.0, cliffK: 41,
    });

    // --- saturating device reading: the sweep-269 failure (2026-08-21) ---
    // The field bug this fixture locks shut. The device reading carries memory
    // the candidate is not accountable for and that GROWS with the knob, so the
    // whole-card peak crosses the wall long before the real footprint does.
    // Gating on the peak made a mid-range candidate read over-wall, which set
    // badBound and pruned the entire band above it — the band holding a 4x
    // throughput win, because on a hybrid-SSM model the payoff concentrates at
    // the top of the offload range.
    //
    // Real numbers: profile 128 shipped k=52 at 13.7 tok/s while k=65 measured
    // 59.6 tok/s and was discarded. Under the OLD peak-gated logic this fixture
    // crowns k=49 at ~14.9 tok/s and fails the 5%-of-best assertion below.
    const dense64 = makeTestGguf(path.join(tmp, 'dense64.gguf'), { layers: 64 });
    await runFixture('s2-dense-saturating-peak', dense64, {
      trueVram: (k) => 5200 + 155 * k,           // k=61 last fit (14655 + 600 = 15255)
      drift: (k) => 1200 + 15 * k,               // unattributable, and knob-correlated
      tok: (k) => (BASELINE + (5200 + 155 * k) > WALL ? 1.2
        : (k >= 55 ? 55 + 0.1 * k : 10 + 0.1 * k)), // the all-on-GPU cliff
      // Walking the top of the range costs candidates; 16 is the shipped default
      // for sweep_budget. The winner lands a step or two short of 61 because
      // the 2%-tie rule prefers the safer side for the ANSWER, which is the
      // intended behaviour — what matters is that it is the FAST band at all.
      // (Before the refine pivot broke ties toward the wall, 2026-09-02, the
      // walk spent 13 candidates drifting to k=55; it now stops at 7.)
      expectKnob: '--n-gpu-layers', bestK: 61, bestTok: 61.1, cliffK: 62, budget: 16,
    });

    // --- Test button: a one-candidate sweep at the profile's own setting ---
    // Unit first: the knob value a profile is ALREADY set to, resolved the way
    // llama-server resolves it. Getting this wrong would measure a config the
    // user did not ask about, which is worse than not testing at all.
    {
      const denseKnobInfo = sweep.knobForProfile(getModelMeta(denseGguf));   // [0..41]
      const moeKnobInfo = sweep.knobForProfile(getModelMeta(moeGguf));       // [0..48]
      const dm = getModelMeta(denseGguf), mm = getModelMeta(moeGguf);
      const cases = [
        [{}, denseKnobInfo, dm, 41, 'unset -ngl means ALL layers'],
        [{ '--n-gpu-layers': '99' }, denseKnobInfo, dm, 41, '-ngl 99 clamps to the real unit count'],
        [{ '--n-gpu-layers': '20' }, denseKnobInfo, dm, 20, 'explicit -ngl is used verbatim'],
        [{ '--n-gpu-layers': 'auto' }, denseKnobInfo, dm, 41, '-ngl auto means ALL'],
        [{}, moeKnobInfo, mm, 0, 'unset --n-cpu-moe means none on CPU'],
        [{ '--n-cpu-moe': '24' }, moeKnobInfo, mm, 24, 'explicit --n-cpu-moe verbatim'],
        [{ '--cpu-moe': true }, moeKnobInfo, mm, 48, '--cpu-moe is the boolean ALL'],
      ];
      for (const [args, ki, meta_, want, why] of cases) {
        const got = sweep.currentKnobValue(args, ki, meta_);
        assert(got === want, `currentKnobValue: ${why} — expected ${want}, got ${got}`);
      }
      ok(`currentKnobValue: ${cases.length} resolutions match llama-server's own semantics`);
    }

    // End-to-end through the same deps seam: one candidate, at the profile's
    // configured k, marked mode='test'.
    {
      const prof = await profiles.saveProfile({
        name: 's2-test-button', buildId: null,
        // Deliberately OVER the wall (trueVram(30) = 11000 + 600 > ... see below):
        // a test must report the verdict, not report a failed search.
        args: { '--model': denseGguf, '--ctx-size': '4096', '--n-gpu-layers': '30' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const { deps, startLog } = makeDeps({
        trueVram: (k) => 500 + 350 * k,   // k=30 -> 11000, +600 = 11600, under WALL
        tok: () => 21.5,
      });
      const res = await sweep.testProfile(prof.id, deps);
      assert(res.ok, `test: refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();

      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(row.mode === 'test', `test: sweeps.mode is ${row.mode}, not 'test'`);
      assert(row.status === 'done', `test: status ${row.status} (${row.note})`);
      assert(startLog.length === 1, `test: started ${startLog.length} candidates (${startLog.join(', ')}), expected exactly 1`);
      assert(startLog[0] === 30, `test: measured k=${startLog[0]}, not the profile's configured 30`);
      const cands = JSON.parse(row.result_json);
      assert(cands.length === 1 && cands[0].tokS != null,
        `test: expected one measured candidate, got ${JSON.stringify(cands.map((c) => [c.k, c.tokS]))}`);
      ok(`test: one candidate at the profile's own k=30, ${cands[0].tokS.toFixed(1)} tok/s, mode='test'`);

      // A test that lands over the wall reports the verdict. 'no-feasible-candidate'
      // is a statement about a SEARCH coming up empty and must not appear.
      const prof2 = await profiles.saveProfile({
        name: 's2-test-button-overwall', buildId: null,
        args: { '--model': denseGguf, '--ctx-size': '4096', '--n-gpu-layers': '41' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const d2 = makeDeps({ trueVram: (k) => 500 + 350 * k, tok: () => 1.2 });
      const res2 = await sweep.testProfile(prof2.id, d2.deps);
      assert(res2.ok, `test-overwall: refused: ${JSON.stringify(res2)}`);
      await sweep.waitForSweepEnd();
      const row2 = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res2.sweepId);
      const cands2 = JSON.parse(row2.result_json);
      assert(cands2.length === 1 && cands2[0].verdict === 'over-wall',
        `test-overwall: verdict ${cands2[0] && cands2[0].verdict}, expected over-wall`);
      assert(!(row2.note || '').includes('no-feasible-candidate'),
        `test-overwall: note claims a failed search: "${row2.note}"`);
      ok('test: an over-wall config reports its verdict, not a failed search');
    }

    // --- near-miss labelling: rejected by a hair, and SAID SO ---
    // The wall stays hard — this asserts only that a candidate rejected by less
    // than the noise in the baseline it is compared against is recorded as such.
    // Field case (sweep 270, 2026-08-21): 68.1 tok/s discarded for 41 MB, 0.27%
    // of the headroom, with nothing in the UI saying so.
    {
      const prof = await profiles.saveProfile({
        name: 's2-near-miss', buildId: null,
        args: { '--model': denseGguf, '--ctx-size': '4096' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      // k=40 -> 14600 + 600 = 15200, under WALL 15360.
      // k=41 -> 14800 + 600 = 15400, over by exactly 40 (band = 5% of 1024 = 51).
      const { deps, startLog } = makeDeps({
        trueVram: (k) => 6600 + 200 * k,
        // Rising 5% per step below the wall so k=40 is the unambiguous best
        // legal config under the 4% noise band (2026-09-07; 0.45 per step was
        // 2.3% and unambiguous only under the old flat 2%) — a flat curve ties
        // every candidate and chooseWinner then correctly prefers the safest,
        // which is not what this case is testing.
        tok: (k) => (k >= 41 ? 30.0 : 20 * Math.pow(1.05, k - 40)),
      });
      const res = await sweep.startSweep(prof.id, {}, deps);
      assert(res.ok, `near-miss: startSweep refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();
      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      const results = JSON.parse(row.result_json);
      const probe = results.find((c) => c.k === 41);
      assert(probe, `near-miss: k=41 never measured (${startLog.join(', ')})`);
      assert(probe.verdict === 'over-wall', `near-miss: k=41 verdict ${probe.verdict}`);
      assert(probe.overByMb === 40, `near-miss: overByMb ${probe.overByMb}, expected 40`);
      assert(probe.marginal === true, 'near-miss: k=41 not flagged marginal');

      // The wall did NOT soften: the faster candidate still loses.
      const prog = sweep.progressPayload();
      assert(prog.winner && prog.winner.k === 40,
        `near-miss: winner is k=${prog.winner && prog.winner.k}, expected 40 — the wall must stay hard`);
      assert(prog.marginalBandMb === 51, `near-miss: band ${prog.marginalBandMb}, expected 51 (5% of 1024)`);

      // A candidate that misses by a MILE records the distance but is not marginal.
      const far = results.find((c) => c.verdict === 'over-wall' && c.k !== 41);
      if (far) assert(far.marginal === false, `near-miss: k=${far.k} over by ${far.overByMb} wrongly marked marginal`);
      ok(`near-miss: k=41 over-wall by ${probe.overByMb} MB flagged marginal, winner still k=40 (wall unchanged)`);
      // A clear leader is not relaunched (2026-09-07): no confirmation round,
      // no k started twice.
      assert(prog.confirm && prog.confirm.ran === false && prog.confirm.reason === 'clear-leader',
        `near-miss: expected no confirmation round behind a clear leader: ${JSON.stringify(prog.confirm)}`);
      assert(!startLog.some((k, i) => startLog.indexOf(k) !== i), `near-miss: a candidate was started twice: ${startLog.join(', ')}`);
      ok('near-miss: a clear leader (5% per step) is not relaunched');

      // "Use this anyway" — applying the REJECTED candidate deliberately.
      const before = JSON.parse(getDb().prepare('SELECT args_json FROM profiles WHERE id = ?').get(prof.id).args_json);
      const ap = await sweep.applySweep(res.sweepId, probe.runId);
      assert(ap.ok, `apply-over-wall: refused: ${JSON.stringify(ap)}`);
      assert(String(ap.value) === '41', `apply-over-wall: wrote ${ap.value}, expected 41`);
      // The renderer detects version skew by comparing the run id it asked for
      // against the one that came back — a main process older than the window
      // silently drops the second argument and applies the winner instead
      // (observed live 2026-08-21). That check only works if this is returned.
      assert(ap.runId === probe.runId,
        `apply-over-wall: response runId ${ap.runId}, expected ${probe.runId} — the renderer's skew check depends on this`);
      const after = JSON.parse(getDb().prepare('SELECT args_json FROM profiles WHERE id = ?').get(prof.id).args_json);
      assert(String(after['--n-gpu-layers']) === '41',
        `apply-over-wall: profile holds ${after['--n-gpu-layers']}, expected 41`);
      const stamped = getDb().prepare('SELECT applied_run_id, winner_run_id FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(stamped.applied_run_id === probe.runId,
        `apply-over-wall: applied_run_id ${stamped.applied_run_id}, expected ${probe.runId}`);
      assert(stamped.applied_run_id !== stamped.winner_run_id,
        'apply-over-wall: applied_run_id must be distinguishable from the winner');

      // The profile CARD must report the applied candidate's speed, not the
      // winner's. Reported live 2026-08-21: k=65 applied, card still showed
      // k=64's tok/s, because the query joined on winner_run_id.
      const winnerCand = results.find((c) => c.runId === stamped.winner_run_id);
      const card = profiles.listProfiles().find((x) => x.id === prof.id);
      assert(card && card.lastTokS != null, 'apply-over-wall: profile card has no tok/s');
      assert(Math.abs(card.lastTokS - probe.tokS) < 0.01,
        `apply-over-wall: card shows ${card.lastTokS} tok/s, expected the APPLIED k=41's ${probe.tokS}`
        + (winnerCand ? ` (the winner k=${winnerCand.k} measured ${winnerCand.tokS})` : ''));
      assert(!winnerCand || Math.abs(card.lastTokS - winnerCand.tokS) > 0.01,
        'apply-over-wall: card is showing the winner speed — the join is back on winner_run_id');
      ok(`apply-over-wall: profile card reports the applied candidate's ${card.lastTokS.toFixed(1)} tok/s, not the winner's ${winnerCand ? winnerCand.tokS.toFixed(1) : '?'}`);

      // Undo is the same round-trip the winner path uses.
      const rv = await sweep.revertSweep(res.sweepId);
      assert(rv.ok, `apply-over-wall: revert refused: ${JSON.stringify(rv)}`);
      const reverted = JSON.parse(getDb().prepare('SELECT args_json FROM profiles WHERE id = ?').get(prof.id).args_json);
      assert(String(reverted['--n-gpu-layers'] ?? '') === String(before['--n-gpu-layers'] ?? ''),
        `apply-over-wall: undo left ${reverted['--n-gpu-layers']}, expected ${before['--n-gpu-layers']}`);
      const cleared = getDb().prepare('SELECT applied_at, applied_run_id FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(cleared.applied_at == null && cleared.applied_run_id == null,
        'apply-over-wall: undo left the sweep stamped as applied');

      // A run id that is not a candidate of THIS sweep must be refused — without
      // the check, any run in the history could be written into a profile.
      // Genuinely foreign: a run that is not in THIS sweep's candidate set.
      // (An earlier version of this check picked k=38 — which the refine phase
      // had measured, so it was a candidate and was rightly accepted.)
      const candRunIds = new Set(results.map((c) => c.runId).filter((x) => x != null));
      const foreign = getDb().prepare('SELECT id FROM runs ORDER BY id ASC').all()
        .find((r2) => !candRunIds.has(r2.id));
      if (foreign) {
        const bad = await sweep.applySweep(res.sweepId, foreign.id);
        assert(!bad.ok && bad.reason === 'not-a-candidate',
          `apply-over-wall: a foreign run id was accepted: ${JSON.stringify(bad)}`);
      }
      ok('apply-over-wall: rejected candidate applies, stamps its own run id, undoes cleanly, foreign run id refused');
    }

    // --- over-predicting estimator: the live 2026-07-23 full-fat finding ---
    // predict() runs 4GB hot, parking the boundary at k=41 while the true
    // optimum sits at k=26. The walking refine must escape the conservative
    // boundary and still find the wall by MEASUREMENT (probe at 25 over-wall).
    const { setSetting } = require('../src/main/db');
    setSetting('sweep_budget', '24'); // walking this far costs candidates — the honest lever
    await runFixture('s2-moe-overpredict', moeGguf, {
      trueVram: (k) => 22000 - 280 * k,
      predictMb: (k) => (22000 - 280 * k) + 4000,
      tok: (k) => (BASELINE + (22000 - 280 * k) > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
      expectKnob: '--n-cpu-moe', bestK: 26, bestTok: 24.0, cliffK: 25, budget: 24, maxStarts: 14,
    });

    // --- plateau + over-prediction: the sweep-6 stall (2026-07-23) ---
    // The curve is FLAT (within noise) from the parked boundary for ten steps,
    // then rises near the wall. Neighbourhood-of-best alone stalls on the
    // plateau; the frontier walk must push through it and only stop when the
    // wall answers at the probe below the true optimum.
    await runFixture('s2-moe-plateau', moeGguf, {
      trueVram: (k) => 22000 - 280 * k,
      predictMb: (k) => (22000 - 280 * k) + 4000,
      tok: (k) => {
        if (BASELINE + (22000 - 280 * k) > WALL) return 1.2;   // past the wall
        if (k >= 30 && k <= 40) return 20.0;                    // the plateau
        if (k > 40) return 20.0 - (k - 40) * 0.5;               // taper on the safe end
        return 20.0 + (30 - k) * 0.5;                           // rises toward the wall
      },
      expectKnob: '--n-cpu-moe', bestK: 26, bestTok: 22.0, cliffK: 25, budget: 24, maxStarts: 14,
    });

    // --- under-prediction + a noise tie: the unmeasured band (sweeps 406/409, 2026-09-02) ---
    // The field shape, scaled onto the 48-layer fixture. The estimator runs
    // 5 steps UNDER (a drafter priced at 0.4 GB that costs 1.6 GB), so the
    // whole boundary cluster lands over the wall and the deepest OK coarse
    // point sits 6 steps short of it. The 25% and 50% spread points tie
    // within the 2% band (24.0 / 23.6), and the safe side has a noise bump
    // (k=34 at 24.6). The true optimum is in the band between the deepest OK
    // (28) and the over-wall probe (22): k=26 at 30.0.
    //
    // The old refine picked the SAFER of the tie as its pivot (35), walked
    // 34-38 chasing the bump, and its plateau guard anchored on the deepest
    // DONE candidate — the over-wall probe — so its next step was pruned and
    // the walk ended. Live: k=20 at 66.4 tok/s shipped while k=12 ran 71.2 and
    // k=13 with the draft ladder ran 86.0. Here: winner 36 at 24.3 against a
    // best legal 30.0 — fails the 5% assertion. The fix brackets the wall on
    // measured MB (28 ok / 22 over → 280 MB per step → k=26 in one candidate),
    // confirms the edge at 25, and refines 27 — seven candidates, not sixteen.
    setSetting('sweep_budget', '16'); // the shipped default — this must work under it
    {
      const band = { 26: 30.0, 27: 28.5, 28: 24.0, 29: 23.5, 30: 23.2, 31: 23.0, 32: 23.4, 33: 24.0, 34: 24.6, 35: 23.6, 36: 24.3, 37: 23.0 };
      const { startLog } = await runFixture('s2-moe-underpredict-band', moeGguf, {
        trueVram: (k) => 22000 - 280 * k,
        predictMb: (k) => (22000 - 280 * k) - 1400,
        // Over the wall it still RUNS (the field probes turned 46-75 tok/s with
        // no collapse — the wall verdict is what rejects them, not a cliff).
        tok: (k) => (BASELINE + (22000 - 280 * k) > WALL ? 20.0 : (band[k] != null ? band[k] : 23.0 - (k - 37) * 0.7)),
        expectKnob: '--n-cpu-moe', bestK: 26, bestTok: 30.0, cliffK: 25, budget: 16, maxStarts: 9,
      });
      assert(startLog.includes(26) && startLog.includes(25),
        `underpredict-band: the band between the deepest ok and the wall was not measured to its edge (${startLog.join(', ')})`);
      ok(`underpredict-band: bracketed the wall on measured MB and landed in the band (${startLog.join(', ')})`);
    }

    // --- config error: stop at the first candidate, name the cause (2026-08-22) ---
    // Sweep 318: the drafter was an imatrix calibration file, every candidate
    // failed identically at load, the sweep walked all six k values into it and
    // reported `no-feasible-candidate`. A failure mode that is a property of the
    // CONFIG aborts the sweep after ONE candidate with the crash card's title;
    // cuda-oom (the wall — a function of k) keeps walking exactly as before.
    {
      const { getSetting: gs, setSetting: ss } = require('../src/main/db');
      const savedBudget = gs('sweep_budget', null);
      ss('sweep_budget', '10');
      const failingDeps = (failureMode, title, message) => {
        const { deps } = makeDeps({ trueVram: (k) => 22000 - 280 * k, tok: () => 20 });
        let starts = 0;
        deps.startCandidate = async (profileId, args) => {
          starts++;
          const info = getDb().prepare(`
            INSERT INTO runs (profile_id, started_at, ended_at, status, failure_mode, args_json)
            VALUES (?, ?, ?, 'failed', ?, ?)
          `).run(profileId, new Date().toISOString(), new Date().toISOString(), failureMode, JSON.stringify(args));
          return {
            ok: false, runId: info.lastInsertRowid, reason: `candidate failed: ${title}`, failureMode,
            card: { mode: failureMode, title, message },
          };
        };
        return { deps, count: () => starts };
      };
      const cfgProf = await profiles.saveProfile({
        name: 's2-config-error', buildId: null,
        args: { '--model': moeGguf, '--ctx-size': '4096' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });

      const bad = failingDeps('draft-load-error', 'Draft model is not a model file',
        '`finetune.imatrix.gguf` is the quantizer\'s importance-matrix calibration data.');
      let r = await sweep.startSweep(cfgProf.id, {}, bad.deps);
      assert(r.ok, `config-error sweep refused: ${JSON.stringify(r)}`);
      await sweep.waitForSweepEnd();
      let row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(r.sweepId);
      assert(row.status === 'failed', `config error: status ${row.status}, expected failed (note: ${row.note})`);
      assert(/^config-error: Draft model is not a model file/.test(row.note || ''),
        `config error: note does not name the cause: ${row.note}`);
      assert(!/no-feasible-candidate/.test(row.note || ''), `config error misreported as an empty search: ${row.note}`);
      assert(bad.count() === 1, `config error: ${bad.count()} candidates started — must stop after the first`);
      let prog = sweep.progressPayload();
      assert(prog.state === 'failed' && /Draft model is not a model file/.test(prog.error || '') && /configuration error/.test(prog.error || ''),
        `config error: live payload does not explain itself: ${JSON.stringify({ state: prog.state, error: prog.error })}`);
      // The planned walk stays on the row as `pending` — an honest "never
      // attempted" — and exactly ONE candidate carries the failure.
      const cands = JSON.parse(row.result_json);
      const attempted = cands.filter((c) => c.runId != null || c.state !== 'pending');
      assert(attempted.length === 1 && attempted[0].verdict === 'failed' && /Draft model is not a model file/.test(attempted[0].note),
        `config error: attempted candidates wrong: ${JSON.stringify(attempted)}`);
      assert(cands.filter((c) => c.state === 'pending').every((c) => c.runId == null && c.verdict == null),
        'config error: a pending candidate carries a run or a verdict');
      ok('config error (draft-load-error): stopped after ONE candidate, status failed, note names the cause');

      // The same on a Test: the one-candidate path must say config error, never
      // verdict-failed-with-no-explanation.
      const badTest = failingDeps('unknown-flag', 'Unknown flag', 'llama-server does not recognize --nope.');
      r = await sweep.testProfile(cfgProf.id, badTest.deps);
      assert(r.ok, `config-error test refused: ${JSON.stringify(r)}`);
      await sweep.waitForSweepEnd();
      row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(r.sweepId);
      assert(row.status === 'failed' && /^config-error: Unknown flag/.test(row.note || '') && row.mode === 'test',
        `config error on a test: ${JSON.stringify({ status: row.status, note: row.note, mode: row.mode })}`);
      ok('config error on a Test: status failed, note names the cause');

      // Control: cuda-oom at start is the WALL, not a config error — the walk
      // continues (over-wall verdicts, pruning, eventually no feasible candidate).
      const oom = failingDeps('cuda-oom', 'CUDA out of memory', 'The GPU ran out of memory while loading.');
      r = await sweep.startSweep(cfgProf.id, {}, oom.deps);
      assert(r.ok, `oom sweep refused: ${JSON.stringify(r)}`);
      await sweep.waitForSweepEnd();
      row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(r.sweepId);
      assert(row.status === 'done', `oom control: status ${row.status} (${row.note}) — cuda-oom must not abort the sweep`);
      assert(/no-feasible-candidate/.test(row.note || ''), `oom control: expected an empty search, got note ${row.note}`);
      assert(!/config-error/.test(row.note || ''), `oom control: reported as a config error: ${row.note}`);
      // An OOM at load is the wall (2026-08-26): it prunes everything deeper
      // exactly like a measured over-wall does, instead of the walk spending its
      // budget stepping deeper into the same exit. The safest coarse k OOMed, so
      // ONE candidate was started and every deeper one was skipped as pruned.
      const oomCands = JSON.parse(row.result_json);
      const oomAttempted = oomCands.filter((c) => c.runId != null);
      assert(oom.count() === 1 && oomAttempted.length === 1 && oomAttempted[0].verdict === 'over-wall',
        `oom control: ${oom.count()} started, attempted ${JSON.stringify(oomAttempted.map((c) => [c.k, c.verdict]))} — an OOM at load must prune, not walk`);
      assert(oomCands.filter((c) => c.state === 'skipped').length === oomCands.length - 1,
        `oom control: deeper candidates not pruned: ${JSON.stringify(oomCands.map((c) => [c.k, c.state]))}`);
      ok('cuda-oom control: over-wall at the first (safest) candidate, everything deeper pruned, done with no feasible candidate');

      // System memory refused (3.5.5, review B18) is not the card's wall, and
      // points the other way: the safest candidate keeps the most in RAM, so
      // a deeper one needs less of it. Nothing is pruned and nothing stops.
      const ram = failingDeps('host-oom', 'Out of system memory (RAM)', 'Windows refused it.');
      r = await sweep.startSweep(cfgProf.id, {}, ram.deps);
      assert(r.ok, `host-oom sweep refused: ${JSON.stringify(r)}`);
      await sweep.waitForSweepEnd();
      row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(r.sweepId);
      const ramCands = JSON.parse(row.result_json).filter((c) => c.runId != null);
      assert(ram.count() > 1 && ramCands.every((c) => c.verdict === 'failed') && !/config-error/.test(row.note || ''),
        `host-oom: ${ram.count()} started, ${JSON.stringify(ramCands.map((c) => [c.k, c.verdict]))}, note ${row.note} — a RAM failure at the safest candidate must not prune the ones that need less RAM, nor stop the sweep`);
      ok(`host-oom: ${ram.count()} candidates tried, each failed on its own, none pruned as past the card's wall`);

      // --- capacity failure AFTER a survivor (sweeps 362/363, 2026-08-26) ---
      // The profile's assistant drafter loaded at k=30/18/12 and died at k=7
      // (`invalid vector subscript` in the drafter's load_tensors) once the
      // target filled the card. A failure the sweep has watched this config
      // survive is a function of k, not of the config: it reads as the wall —
      // verdict over-wall, note citing the k it loaded at, deeper ks pruned —
      // and the walk keeps its winner. The imatrix case above (first candidate
      // fails) still stops as a config error: nothing survived there.
      {
        const { deps } = makeDeps({ trueVram: (k) => 22000 - 280 * k, tok: (k) => 20 + (30 - k) * 0.5 });
        const okStart = deps.startCandidate;
        const tried = [];
        deps.startCandidate = async (profileId, args) => {
          const k = Number(args['--n-cpu-moe']);
          tried.push(k);
          if (k >= 26) return okStart(profileId, args);
          const info = getDb().prepare(`
            INSERT INTO runs (profile_id, started_at, ended_at, status, failure_mode, args_json)
            VALUES (?, ?, ?, 'failed', 'draft-load-error', ?)
          `).run(profileId, new Date().toISOString(), new Date().toISOString(), JSON.stringify(args));
          return {
            ok: false, runId: info.lastInsertRowid, reason: 'candidate failed: Draft model failed to load',
            failureMode: 'draft-load-error',
            card: { mode: 'draft-load-error', title: 'Draft model failed to load', message: 'invalid vector subscript' },
          };
        };
        const capProf = await profiles.saveProfile({
          name: 's2-capacity-after-survivor', buildId: null,
          args: { '--model': moeGguf, '--ctx-size': '4096' },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const rc = await sweep.startSweep(capProf.id, {}, deps);
        assert(rc.ok, `capacity sweep refused: ${JSON.stringify(rc)}`);
        await sweep.waitForSweepEnd();
        const crow = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(rc.sweepId);
        assert(crow.status === 'done', `capacity: status ${crow.status} (${crow.note}) — a k-dependent failure must not abort the sweep`);
        assert(!/config-error/.test(crow.note || ''), `capacity: reported as a config error: ${crow.note}`);
        const ccands = JSON.parse(crow.result_json);
        const died = ccands.filter((c) => c.k < 26 && c.runId != null);
        assert(died.length >= 1, `capacity: no deep candidate was ever attempted: ${JSON.stringify(tried)}`);
        assert(died.every((c) => c.verdict === 'over-wall' && /loaded at k=(2[6-9]|[3-4]\d)/.test(c.note || '')),
          `capacity: the failure is not read as the wall with the surviving k cited: ${JSON.stringify(died.map((c) => [c.k, c.verdict, c.note]))}`);
        const shallowestDeath = Math.max(...died.map((c) => c.k));
        assert(!tried.some((k) => k < shallowestDeath),
          `capacity: walked deeper past the wall it had just found: ${JSON.stringify(tried)}`);
        const cprog = sweep.progressPayload();
        assert(cprog.winner && cprog.winner.k >= 26, `capacity: winner missing or over the wall: ${JSON.stringify(cprog.winner)}`);
        assert(ccands.find((c) => c.k === cprog.winner.k).verdict === 'ok', 'capacity: winner is not an ok candidate');
        ok(`capacity failure after a survivor: over-wall at k=${shallowestDeath} (loaded shallower), pruned deeper, winner k=${cprog.winner.k}`);
      }
      ss('sweep_budget', savedBudget == null ? '16' : savedBudget);
    }

    // --- pre-flight: a validator BLOCK refuses the sweep up front (2026-08-22) ---
    // Needs a registered build (the validator needs a registry); the smoke's
    // userData is fresh, so register the machine's build here, at the END, where
    // it cannot change what the fixtures above validated against.
    {
      const { current } = findLlamaBuilds();
      if (!current) {
        skip('a profile that validation blocks is not swept', 'needs a llama-server.exe; SINDRI_SMOKE_LLAMA names one');
      } else {
        const build = (await require('../src/main/builds').registerBuild(current)).build;
        const reg = require('../src/main/flag-registry');
        await reg.ensureRegistry(build.id);
        // The draft-model flag's canonical name is build-dependent (lesson #15):
        // discover it from the registry the way validation does.
        const draftDef = reg.loadRegistry(build.id).find((f) => (f.aliases || []).includes('--model-draft'));
        assert(draftDef, 'this build has no --model-draft flag — pre-flight fixture cannot run');
        const imatrixPath = makeTestGguf(path.join(tmp, 'finetune.imatrix.gguf'), { arch: null, generalType: 'imatrix' });
        const blockedProf = await profiles.saveProfile({
          name: 's2-validation-blocked', buildId: build.id,
          args: { '--model': moeGguf, '--ctx-size': '4096', [draftDef.name]: imatrixPath },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const { deps } = makeDeps({ trueVram: (k) => 22000 - 280 * k, tok: () => 20 });
        const before = getDb().prepare('SELECT COUNT(*) c FROM sweeps').get().c;
        const r1 = await sweep.startSweep(blockedProf.id, {}, deps);
        assert(!r1.ok && r1.reason === 'validation-blocked' && /imatrix/.test(r1.message || '') && /assistant/.test(r1.message || ''),
          `pre-flight did not refuse on the block: ${JSON.stringify(r1)}`);
        const r2 = await sweep.testProfile(blockedProf.id, deps);
        assert(!r2.ok && r2.reason === 'validation-blocked', `test pre-flight did not refuse: ${JSON.stringify(r2)}`);
        // Sweep 924 (2026-12-17): a context typed as 316,416 was swept at 512 tokens.
        const commaProf = await profiles.saveProfile({
          name: 's2-context-with-a-comma', buildId: build.id, args: { '--model': moeGguf, '--ctx-size': '316,416' },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const r4 = await sweep.startSweep(commaProf.id, {}, deps);
        assert(!r4.ok && r4.reason === 'validation-blocked' && /Write 316416\./.test(r4.message || ''), `a context with a comma must not be swept: ${JSON.stringify(r4)}`);
        const after = getDb().prepare('SELECT COUNT(*) c FROM sweeps').get().c;
        assert(after === before, 'a refused sweep must not leave a sweeps row behind');
        // And a clean profile against the same registry still starts.
        const cleanProf = await profiles.saveProfile({
          name: 's2-validation-clean', buildId: build.id,
          args: { '--model': moeGguf, '--ctx-size': '4096' },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const r3 = await sweep.startSweep(cleanProf.id, {}, deps);
        assert(r3.ok, `clean profile refused by pre-flight: ${JSON.stringify(r3)}`);
        await sweep.cancelSweep();
        await sweep.waitForSweepEnd();
        ok('pre-flight: validator block (imatrix drafter) refuses sweep AND test with the reason; a clean profile still starts');
      }
    }

    // --- the noise floor (2026-09-07) ----------------------------------------
    // Sweep 512: k=10 and k=13 "tied" at 121.7 / 120.8 under a flat 2% band,
    // and k=10 relaunched at 129.3 two minutes later. The band is the corpus's
    // now (4% without a drafter, 7% with one, 1/√n once confirmed), the
    // finalists inside it get a second launch, and the tie is reported.
    // Dense fixture: 6600 + 200k on the device, k=40 fits (15,200 under the
    // 15,360 wall), k=41 is over; headroom = fewer GPU layers.
    {
      const dupes = (log) => log.filter((k, i) => log.indexOf(k) !== i);
      async function noiseFixture(name, { tok, extraArgs }) {
        const prof = await profiles.saveProfile({
          name, buildId: null,
          args: { '--model': denseGguf, '--ctx-size': '4096', ...(extraArgs || {}) },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const { deps, startLog, genLog } = makeDeps({ trueVram: (k) => 6600 + 200 * k, tok });
        const res = await sweep.startSweep(prof.id, {}, deps);
        assert(res.ok, `${name}: refused ${JSON.stringify(res)}`);
        await sweep.waitForSweepEnd();
        const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
        assert(row.status === 'done', `${name}: ${row.status} (${row.note})`);
        return { prog: sweep.progressPayload(), results: JSON.parse(row.result_json), startLog, genLog, sweepId: res.sweepId, profileId: prof.id };
      }
      const base = (c) => c.kind !== 'confirm';

      // N1 — a 2.5% neighbour ties (inside 4%, outside the old 2%). Both
      // finalists are relaunched; the stub answers the same; the tie stands
      // and headroom wins, with the tie reported live and on the stored row.
      {
        const { prog, results, startLog, sweepId, profileId } = await noiseFixture('s2-noise-tie', {
          tok: (k) => (k >= 41 ? 30.0 : k === 40 ? 20.0 : k === 39 ? 19.5 : 2 + k * 0.3),
        });
        assert(prog.confirm && prog.confirm.ran === true,
          `noise-tie: no confirmation round: ${JSON.stringify(prog.confirm)} (starts ${startLog.join(', ')})`);
        assert(JSON.stringify(dupes(startLog).sort((a, b) => a - b)) === '[39,40]',
          `noise-tie: expected k=39 and k=40 relaunched once each, got relaunches ${JSON.stringify(dupes(startLog))} in (${startLog.join(', ')})`);
        const c40 = results.find((c) => c.k === 40 && base(c));
        const c39 = results.find((c) => c.k === 39 && base(c));
        assert(c40 && Array.isArray(c40.readings) && c40.readings.length === 2 && c40.tokS === 20.0 && c40.confirmRunId != null,
          `noise-tie: k=40 must carry two readings and their mean: ${JSON.stringify(c40)}`);
        assert(c39 && Array.isArray(c39.readings) && c39.readings.length === 2 && c39.tokS === 19.5,
          `noise-tie: k=39 must carry two readings and their mean: ${JSON.stringify(c39)}`);
        const confirmRows = results.filter((c) => c.kind === 'confirm');
        assert(confirmRows.length === 2 && confirmRows.every((c) => c.variant === 'confirmation' && c.verdict === 'ok' && c.runId != null),
          `noise-tie: confirm rows ${JSON.stringify(confirmRows.map((c) => [c.k, c.variant, c.verdict, c.runId]))}`);
        assert(prog.winner && prog.winner.k === 39,
          `noise-tie: winner k=${prog.winner && prog.winner.k}, expected 39 — a tie goes to headroom`);
        assert(prog.tie && prog.tie.chosenK === 39 && prog.tie.contenders.map((c) => c.k).join(',') === '40,39' && prog.tie.bandPct === 2.8,
          `noise-tie: tie report ${JSON.stringify(prog.tie)}`);
        const stored = sweep.listSweeps(profileId).find((s) => s.id === sweepId);
        assert(stored && stored.tie && stored.tie.chosenK === 39 && stored.tie.contenders.length === 2 && stored.tie.bandPct === 2.8,
          `noise-tie: the stored row must report the same tie: ${JSON.stringify(stored && stored.tie)}`);
        ok('noise-tie: 40 and 39 (2.5% apart) both relaunched, still a tie at 2.8%, headroom chose 39; tie reported live and stored');
      }

      // N2 — the field shape. k=39 leads on the first launch (20.0 vs 19.6),
      // which a one-launch rule hands to 39 by headroom. The relaunches read
      // 18.6 and 20.4: means 19.3 vs 20.0, outside the confirmed 2.8% band —
      // k=40 wins outright and no tie is reported.
      {
        const { prog, results } = await noiseFixture('s2-noise-flip', {
          tok: (k, args, nth) => (k >= 41 ? 30.0
            : k === 40 ? (nth === 1 ? 19.6 : 20.4)
            : k === 39 ? (nth === 1 ? 20.0 : 18.6)
            : 2 + k * 0.3),
        });
        const c40 = results.find((c) => c.k === 40 && base(c));
        const c39 = results.find((c) => c.k === 39 && base(c));
        assert(c40 && JSON.stringify(c40.readings) === '[19.6,20.4]' && c40.tokS === 20.0,
          `noise-flip: k=40 readings ${JSON.stringify(c40 && c40.readings)} -> ${c40 && c40.tokS}`);
        assert(c39 && JSON.stringify(c39.readings) === '[20,18.6]' && c39.tokS === 19.3,
          `noise-flip: k=39 readings ${JSON.stringify(c39 && c39.readings)} -> ${c39 && c39.tokS}`);
        assert(prog.winner && prog.winner.k === 40 && prog.winner.tokS === 20.0,
          `noise-flip: winner ${JSON.stringify(prog.winner)}, expected k=40 at 20.0 on the means`);
        assert(prog.tie === null, `noise-flip: no tie expected once the means split them, got ${JSON.stringify(prog.tie)}`);
        ok('noise-flip: the second launches reversed a one-launch tie — the means decided, no tie reported');
      }

      // N3 — the band follows the config. A 4.5% neighbour is a clear leader
      // without a drafter (4%) and a tie with one (7%); the pure functions
      // say the same without a sweep.
      {
        assert(sweep.TIE_BAND_PLAIN === 0.04 && sweep.TIE_BAND_DRAFTING === 0.07 && sweep.CONFIRM_MAX === 3, 'noise bands: constants drifted from the corpus figures');
        assert(sweep.noiseBandOf({ drafting: false }) === 0.04 && sweep.noiseBandOf({ drafting: true }) === 0.07
          && Math.abs(sweep.noiseBandOf({ drafting: true, readings: [1, 2] }) - 0.07 / Math.sqrt(2)) < 1e-9
          && sweep.noiseBandOf({ kind: 'draft-mtp-self' }) === 0.07 && sweep.noiseBandOf({}) === 0.04,
          'noiseBandOf: drafting 7%, plain 4%, 1/√n once confirmed, pre-stamp rows by kind');
        const curve = (k) => (k >= 41 ? 30.0 : k === 40 ? 20.0 : k === 39 ? 19.1 : 2 + k * 0.3);
        const plain = await noiseFixture('s2-noise-plain', { tok: curve });
        assert(plain.prog.winner && plain.prog.winner.k === 40 && plain.prog.tie === null
          && plain.prog.confirm && plain.prog.confirm.ran === false && dupes(plain.startLog).length === 0,
          `noise-plain: 4.5% apart must be a clear leader without a drafter: ${JSON.stringify({ winner: plain.prog.winner, tie: plain.prog.tie, confirm: plain.prog.confirm, starts: plain.startLog })}`);
        // Drafting by naming a draft model (llama.cpp infers the mode; a
        // spec-type alone would be refused by validation on a dense model
        // with no MTP head).
        const draft = await noiseFixture('s2-noise-drafting', { tok: curve, extraArgs: { '--model-draft': denseGguf } });
        assert(draft.results.every((c) => c.drafting === true), `noise-drafting: candidates not stamped drafting: ${JSON.stringify(draft.results.map((c) => [c.k, c.drafting]))}`);
        assert(draft.prog.confirm && draft.prog.confirm.ran === true && JSON.stringify(dupes(draft.startLog).sort((a, b) => a - b)) === '[39,40]',
          `noise-drafting: expected both finalists relaunched: ${JSON.stringify({ confirm: draft.prog.confirm, starts: draft.startLog })}`);
        assert(draft.prog.winner && draft.prog.winner.k === 39 && draft.prog.tie && draft.prog.tie.bandPct === 4.9 && draft.prog.tie.chosenK === 39,
          `noise-drafting: 4.5% apart must tie with a drafter and go to headroom: ${JSON.stringify({ winner: draft.prog.winner, tie: draft.prog.tie })}`);
        ok('noise band: 4.5% apart is a clear leader without a drafter and a tie with one (4% / 7%, 1/√2 once confirmed)');

        // The generation length (2026-10-07): 128 tokens for a sweep that never
        // drafts, 256 for one that does — every generation asked of the server,
        // every candidate stamped (confirmation rows included), and the stored
        // sweep says which.
        const lengths = (r) => [...new Set(r.genLog)].join(',');
        assert(lengths(plain) === '128' && plain.results.every((c) => c.genTokens === 128) && plain.prog.genTokens === 128,
          `gen length: a plain sweep must run 128-token generations: asked ${lengths(plain)}, stamped ${JSON.stringify(plain.results.map((c) => c.genTokens))}`);
        assert(lengths(draft) === '256' && draft.results.every((c) => c.genTokens === 256) && draft.prog.genTokens === 256,
          `gen length: a drafting sweep must run 256-token generations: asked ${lengths(draft)}, stamped ${JSON.stringify(draft.results.map((c) => c.genTokens))}`);
        assert(sweep.listSweeps(draft.profileId).find((s) => s.id === draft.sweepId).genTokens === 256
          && sweep.listSweeps(plain.profileId).find((s) => s.id === plain.sweepId).genTokens === 128,
          'gen length: the stored sweep must report its length');
        ok('generation length: 128 tokens without a drafter, 256 with one — asked, stamped on every candidate, stored');
      }

      // N4 — sweep 512 replayed on its stored numbers (lesson #36). Before
      // confirmation k=13 wins and 10 and 11 sit inside 7% of it; with the
      // readings the field produced (k=10 relaunched at 129.28 — run 3984;
      // the others repeating) the band is 4.9% and 125.5 × 0.951 = 119.3 <
      // 120.82: still a tie, still 13 by headroom, and the report names 10.
      {
        const s512 = [
          { k: 40, tokS: 62.75, verdict: 'ok', drafting: true, runId: 3973 },
          { k: 26, tokS: 85.5, verdict: 'ok', drafting: true, runId: 3974 },
          { k: 19, tokS: 107.67, verdict: 'ok', drafting: true, runId: 3975 },
          { k: 13, tokS: 120.82, verdict: 'ok', drafting: true, runId: 3976 },
          { k: 12, tokS: 108.69, verdict: 'ok', drafting: true, runId: 3977 },
          { k: 11, tokS: 114.09, verdict: 'ok', drafting: true, runId: 3978 },
          { k: 10, tokS: 121.73, verdict: 'ok', drafting: true, runId: 3979 },
          { k: 9, tokS: 114.71, verdict: 'over-wall', drafting: true, runId: 3980 },
        ];
        const moe = { moreVramDir: -1 };
        const w1 = sweep.chooseWinner(s512, moe);
        const t1 = sweep.tieOf(s512, moe);
        assert(w1 && w1.k === 13 && t1 && t1.chosenK === 13 && t1.contenders.map((c) => c.k).join(',') === '10,13,11' && t1.bandPct === 7,
          `replay 512 before confirmation: ${JSON.stringify({ winner: w1 && w1.k, tie: t1 })}`);
        const confirmed = s512.map((c) => (c.k === 10 ? { ...c, readings: [121.73, 129.28], tokS: 125.51 }
          : c.k === 13 ? { ...c, readings: [120.82, 120.82] }
          : c.k === 11 ? { ...c, readings: [114.09, 114.09] } : c));
        const w2 = sweep.chooseWinner(confirmed, moe);
        const t2 = sweep.tieOf(confirmed, moe);
        assert(w2 && w2.k === 13 && t2 && t2.chosenK === 13 && t2.contenders.map((c) => c.k).join(',') === '10,13' && t2.bandPct === 4.9,
          `replay 512 after confirmation: ${JSON.stringify({ winner: w2 && w2.k, tie: t2 })}`);
        ok('replay of sweep 512: 13 with 10 and 11 inside the band before confirmation; 10 at 125.5 (121.7 / 129.3) still ties 13 after — headroom keeps 13, the report names 10');
      }
    }

    // --- a sweep asks for a context (3.5.5, B24) -------------------------------
    // With none set llama-server lowers it at every step until the card fits, so
    // each candidate would run at another context and a tiny one wins (sweeps
    // 232, 522 and 663 won at 4,096).
    {
      const mk = async (name, args) => (await profiles.saveProfile({
        name, buildId: null, args: { '--model': denseGguf, ...args }, order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      })).id;
      const argsOf = (id) => profiles.getProfile(id).args;
      const sweepsOf = (id) => getDb().prepare('SELECT COUNT(*) n FROM sweeps WHERE profile_id = ?').get(id).n;
      const stub = () => makeDeps({ trueVram: (k) => 6000 + 200 * k, tok: (k) => 10 + k });

      const bare = await mk('s2-no-ctx', {});
      for (const [opts, what] of [[{}, 'none handed in'], ...['', 'abc', 0, -8192, 4096.5, 255, null, 1e12].map((v) => [{ ctx: v }, `${JSON.stringify(v)} handed in`])]) {
        const { deps, startLog } = stub();
        const r = await sweep.startSweep(bare, opts, deps);
        assert(r.ok === false && r.reason === 'no-context' && /another (one|context)/.test(r.message) && /Sweep page/.test(r.message), `${what}: refused, with the way out: ${JSON.stringify(r)}`);
        assert(startLog.length === 0 && sweepsOf(bare) === 0 && !('--ctx-size' in argsOf(bare)), `${what}: nothing started, nothing written: ${JSON.stringify(argsOf(bare))}`);
      }
      ok('a profile with no context: the sweep is refused with the reason, before a row or a launch');

      // Refused for something else: the profile is as it was.
      {
        const { deps } = stub();
        const busy = { ...deps, vramUsed: async () => 9000 };
        const r = await sweep.startSweep(bare, { ctx: 8192 }, busy);
        assert(r.ok === false && r.reason === 'foreign-vram' && !('--ctx-size' in argsOf(bare)), `refused for the card: the context is not written: ${JSON.stringify([r.reason, argsOf(bare)])}`);
      }
      // Handed in: written to the profile, and every candidate runs at it.
      {
        const { deps } = stub();
        const r = await sweep.startSweep(bare, { ctx: 8192, draftDim: false }, deps);
        assert(r.ok, `with one handed in it starts: ${JSON.stringify(r)}`);
        assert(argsOf(bare)['--ctx-size'] === '8192' && profiles.getProfile(bare).ctx === 8192, `and the profile has it from the start: ${JSON.stringify(argsOf(bare))}`);
        await sweep.waitForSweepEnd();
        const ran = getDb().prepare('SELECT args_json FROM runs WHERE id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(sweep.progressPayload().candidates.map((c) => c.runId).filter(Boolean))).map((x) => JSON.parse(x.args_json)['--ctx-size']);
        assert(ran.length > 3 && ran.every((c) => c === '8192'), `every candidate at that context: ${JSON.stringify(ran)}`);
      }
      // One that is set is the profile's own: what is handed in does not touch it.
      {
        const set = await mk('s2-own-ctx', { '--ctx-size': '4096' });
        const r = await sweep.startSweep(set, { ctx: 8192, draftDim: false }, stub().deps);
        assert(r.ok && argsOf(set)['--ctx-size'] === '4096', `a context that is set stays: ${JSON.stringify([r, argsOf(set)])}`);
        await sweep.waitForSweepEnd();
      }
      ok('a context handed in is written to the profile once nothing else refuses the sweep, and held for every candidate');

      // Not asked of: a context held some other way, a queue's tier, a Test.
      for (const [name, args, opts] of [
        ['-c 0 holds the full one', { '--ctx-size': '0' }, {}],
        ['--fit off lowers nothing', { '--fit': 'off' }, {}],
        ['a tier of the queue is one', {}, { argsPatch: { '--ctx-size': '16384' } }],
      ]) {
        const id = await mk(`s2-held ${name}`, args);
        const r = await sweep.startSweep(id, { draftDim: false, ...opts }, stub().deps);
        assert(r.ok, `${name}: ${JSON.stringify(r)}`);
        await sweep.waitForSweepEnd();
        assert(JSON.stringify(argsOf(id)) === JSON.stringify({ '--model': denseGguf, ...args }), `${name}: the profile is not touched: ${JSON.stringify(argsOf(id))}`);
      }
      const tested = await mk('s2-test-no-ctx', { '--n-gpu-layers': '30' });
      const t = await sweep.testProfile(tested, stub().deps);
      assert(t.ok, `a Test is one launch and measures what the user gets: ${JSON.stringify(t)}`);
      await sweep.waitForSweepEnd();
      assert(!('--ctx-size' in argsOf(tested)), 'and writes nothing');
      ok('-c 0, --fit off, a queue\'s tier and a Test are not asked');

      // The plan: what the page offers, and what its numbers are worked out at.
      const asked = [];
      const planDeps = { ...stub().deps, predict: ({ args }) => { asked.push(args['--ctx-size']); return { ok: true, totalMb: 1000, ctx: args['--ctx-size'] == null ? 48128 : Number(args['--ctx-size']) }; } };
      const planned = await mk('s2-plan-no-ctx', { '--n-gpu-layers': '30' });
      let plan = await sweep.planSweep(planned, planDeps);
      assert(plan.ok && plan.asksContext === true && plan.ctx === 48128 && plan.trainedCtx === 8192, `the estimate's context is offered: ${JSON.stringify([plan.asksContext, plan.ctx, plan.trainedCtx])}`);
      assert(asked.length === 43 && asked[0] === undefined && asked.slice(1).every((c) => c === '48128'), `asked once with none, then each of the 42 steps (0 to 41 layers) at the one offered: ${JSON.stringify(asked.slice(0, 4))} of ${asked.length}`);
      plan = await sweep.planSweep(planned, planDeps, { ctx: 10240 });
      assert(plan.asksContext === true && plan.ctx === 10240 && asked.slice(-42).every((c) => c === '10240'), `one typed on the page is planned at: ${JSON.stringify([plan.ctx, asked.slice(-2)])}`);
      plan = await sweep.planSweep(planned, planDeps, { ctx: 'abc' });
      assert(plan.ctx === 48128, `nonsense is not: ${plan.ctx}`);
      plan = await sweep.planSweep(await mk('s2-plan-ctx', { '--ctx-size': '4096' }), planDeps, { ctx: 10240 });
      assert(plan.asksContext === false && plan.ctx === 4096, `a profile with one is not asked, and planned at its own: ${JSON.stringify([plan.asksContext, plan.ctx])}`);
      assert(!('--ctx-size' in argsOf(planned)), 'a plan writes nothing');
      ok('the plan offers the context the estimate arrives at, and works its numbers out at it');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
