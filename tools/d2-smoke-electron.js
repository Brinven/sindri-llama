'use strict';
// D2 gate (v3.1, PRD §9.5 SD-2/SD-3) — the measurement risk. Stub deps, zero
// real processes (the s2 seam):
//   - draft-on over the wall retreats the knob (bounded) and re-measures
//   - a silently-disabled speculation run is marked no-spec, never compared
//   - winner is the honest best of draft-off vs draft-on, acceptance captured
//   - draftDim:false and no-prerequisite sweeps record their skip reason
// Plus the supervisor actuals pipeline: spec_accept/warn/specMode must SURVIVE
// storage — before 2026-08-16 they were dropped in the supervisor's actuals
// recorder (now recordActual) and the "Draft accepted" panel row could never
// render (lesson #16's blind spot: the m8 gate asserted on parser events, not
// this pipeline).
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps, BASELINE, WALL } = require('./_queue-smoke-helpers');

setupSmokeEnv('D2');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const sweep = require('../src/main/sweep');
    const supervisor = require('../src/main/supervisor');

    // --- supervisor actuals pipeline ----------------------------------------
    {
      const rt = { runId: 999999, actuals: {}, vramActualByDevice: {}, state: 'loading' };
      supervisor.handleLogEvent(rt, {
        id: 'spec_accept', key: null, actual: '57% accepted (114/200), mean 2.71 tokens',
        raw: 'draft acceptance = 0.570 ( 114 accepted / 200 generated), mean len = 2.71',
        acceptRate: 0.57, accepted: 114, drafted: 200, meanLen: 2.71,
      });
      assert(rt.actuals.spec_accept && rt.actuals.spec_accept.acceptRate === 0.57,
        `spec_accept did not survive storage: ${JSON.stringify(rt.actuals)}`);
      // Live readout (2026-08-25): acceptance rides rt.speeds beside the t/s —
      // last request as the rate, session totals as exact raw counts.
      assert(rt.speeds && rt.speeds.acceptRate === 0.57 && rt.speeds.meanLen === 2.71
        && rt.speeds.draftAccepted === 114 && rt.speeds.draftGenerated === 200,
        `spec_accept did not reach the live speeds readout: ${JSON.stringify(rt.speeds)}`);
      supervisor.handleLogEvent(rt, {
        id: 'spec_accept', key: null, actual: '', raw: '',
        acceptRate: 0.5, accepted: 50, drafted: 100, meanLen: 2.0,
      });
      assert(rt.speeds.acceptRate === 0.5 && rt.speeds.draftAccepted === 164 && rt.speeds.draftGenerated === 300,
        `second request must replace the rate and ACCUMULATE the counts: ${JSON.stringify(rt.speeds)}`);
      supervisor.handleLogEvent(rt, {
        id: 'spec_accept', key: null, actual: '', raw: '',
        acceptRate: 0, accepted: 0, drafted: 0, meanLen: 0,
      });
      assert(rt.speeds.acceptRate === 0.5 && rt.speeds.draftGenerated === 300,
        `a zero-drafted line (first-token stop) must not touch the readout: ${JSON.stringify(rt.speeds)}`);
      ok('live speeds readout: acceptance last-request + exact session totals; zero-drafted ignored');
      supervisor.handleLogEvent(rt, {
        id: 'spec_mode', key: '--spec-type', actual: 'SPECULATION OFF — draft model is not eagle3',
        raw: 'x', specMode: 'failed', warn: true,
      });
      assert(rt.actuals.spec_mode.specMode === 'failed' && rt.actuals.spec_mode.warn === true,
        `specMode/warn dropped at storage: ${JSON.stringify(rt.actuals.spec_mode)}`);
      ok('supervisor pipeline: spec_accept + specMode + warn survive into actuals');

      // DRY (2026-09-01): profile asked 0.8, the request ran with 0 -> a client
      // overrode it; say so. Same value -> clean. No ask -> never a warning.
      const dryEv = (mult) => ({ id: 'dry', key: '--dry-multiplier', raw: 'x',
        actual: mult === 0 ? 'off (multiplier 0)' : `×${mult.toFixed(3)} · base 1.750 · allowed 2 · last 64`,
        dryMultiplier: mult, dryBase: 1.75, dryAllowedLength: 2, dryPenaltyLastN: 64 });
      const rtAsk = { runId: 999998, actuals: {}, vramActualByDevice: {}, state: 'loading',
        profile: { id: 1, name: 'ask', args_json: JSON.stringify({ '--dry-multiplier': '0.8' }) } };
      supervisor.handleLogEvent(rtAsk, dryEv(0));
      assert(rtAsk.actuals.dry && rtAsk.actuals.dry.warn === true && /client override \(profile asked 0\.8\)/.test(rtAsk.actuals.dry.actual),
        `DRY override not flagged: ${JSON.stringify(rtAsk.actuals.dry)}`);
      supervisor.handleLogEvent(rtAsk, dryEv(0.8));
      assert(rtAsk.actuals.dry.warn !== true && rtAsk.actuals.dry.actual === '×0.800 · base 1.750 · allowed 2 · last 64',
        `matching DRY must be clean: ${JSON.stringify(rtAsk.actuals.dry)}`);
      const rtNoAsk = { runId: 999997, actuals: {}, vramActualByDevice: {}, state: 'loading',
        profile: { id: 2, name: 'no-ask', args_json: '{}' } };
      supervisor.handleLogEvent(rtNoAsk, dryEv(0.8));
      assert(rtNoAsk.actuals.dry && rtNoAsk.actuals.dry.warn !== true, `client-enabled DRY with no ask must not warn: ${JSON.stringify(rtNoAsk.actuals.dry)}`);
      ok('DRY row: client override flagged only when the profile asked; matching and unasked stay clean');
    }

    // --- sweep fixtures ------------------------------------------------------
    const tmp = path.join(app.getPath('userData'), 'gguf');
    // MoE model WITH an in-model MTP head: knob --n-cpu-moe, safeDir +1.
    const mtpMoe = makeTestGguf(path.join(tmp, 'mtp-moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2, nextnPredictLayers: 1 });
    const plainMoe = makeTestGguf(path.join(tmp, 'plain-moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2 });

    const REG = [
      { name: '--spec-type', aliases: ['--spec-type'], removed: false,
        enumValues: ['none', 'draft-simple', 'draft-eagle3', 'draft-mtp'] },
      { name: '--model-draft', aliases: ['--spec-draft-model', '-md', '--model-draft'], removed: false, enumValues: null },
    ];
    const SPEC = '--spec-type';

    // trueVram(k) = 22000-280k (s2's curve). Draft adds draftExtraMb while a
    // drafting candidate is resident; tok differentiates on drafting. The
    // start log records { k, drafting } per start (the shared stub's logEntry).
    function makeDeps({ draftExtraMb, draftTok, baseTok, actualsFor, startFailure, trueVram, predictMb }) {
      const drafting = (args) => args[SPEC] !== undefined;
      const { deps, startLog, genLog } = makeStubDeps(getDb, {
        trueVram: (k, args) => (trueVram ? trueVram(k) : 22000 - 280 * k) + (drafting(args) ? draftExtraMb : 0),
        predictMb: (k, args) => (predictMb ? predictMb(k, drafting(args)) : 22000 - 280 * k),
        tok: (k, args) => (drafting(args) ? draftTok(k) : baseTok(k)),
        logEntry: (k, args) => ({ k, drafting: drafting(args) }),
        runActuals: (entry) => actualsFor(entry),
        draftSiblings: async () => [],
        registryFlags: async () => REG,
        startFailure,
      });
      return { log: startLog, genLog, deps };
    }

    const GOOD_ACTUALS = {
      spec_mode: { key: SPEC, actual: 'MTP head (in-model, no draft model)', specMode: 'draft-mtp' },
      spec_accept: { key: null, actual: '57% accepted', acceptRate: 0.57, accepted: 114, drafted: 200, meanLen: 2.71 },
    };

    async function runSweep(name, modelPath, deps, opts = {}) {
      const prof = await profiles.saveProfile({
        name, buildId: null,
        args: { '--model': modelPath, '--ctx-size': '4096', ...(opts.extraArgs || {}) },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const res = await sweep.startSweep(prof.id, { draftDim: opts.draftDim }, deps);
      assert(res.ok, `${name}: refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();
      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(row.status === 'done', `${name}: status ${row.status} (${row.note})`);
      return { row, prog: sweep.progressPayload(), profId: prof.id };
    }

    // --- A: drafting fits and wins ------------------------------------------
    // Base winner lands at the boundary k=26 (14720+600 under wall). Draft adds
    // 200MB (still under) and +18% throughput.
    {
      const { deps, genLog } = makeDeps({
        draftExtraMb: 200,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 28.3 - (k - 26) * 0.33,
        actualsFor: () => GOOD_ACTUALS,
      });
      const { row, prog } = await runSweep('d2-a', mtpMoe, deps);
      // One length per sweep (2026-10-07): the profile does not draft, but the
      // draft dimension has a variant to measure, so the WALK ran at 256 too —
      // draft-on is never scored against a draft-off reading of another length.
      assert([...new Set(genLog)].join(',') === '256' && prog.candidates.every((c) => c.genTokens === 256),
        `A: a sweep that will measure drafting must run every generation at 256 tokens: asked ${[...new Set(genLog)].join(',')}, stamped ${JSON.stringify(prog.candidates.map((c) => [c.k, c.kind, c.genTokens]))}`);
      assert(prog.draft && prog.draft.ran === true, `A: draft phase did not run: ${JSON.stringify(prog.draft)}`);
      assert(prog.winner && prog.winner.variant && /draft-mtp/.test(prog.winner.variant),
        `A: drafting should win: ${JSON.stringify(prog.winner)}`);
      assert(prog.winner.draftAccept && prog.winner.draftAccept.rate === 0.57,
        `A: acceptance not captured: ${JSON.stringify(prog.winner)}`);
      const results = JSON.parse(row.result_json);
      const wc = results.find((c) => c.runId === row.winner_run_id);
      assert(wc && wc.patch && wc.patch[SPEC] === 'draft-mtp',
        `A: winner candidate must persist its flag delta: ${JSON.stringify(wc)}`);
      const wrun = getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(row.winner_run_id);
      assert(JSON.parse(wrun.args_json)[SPEC] === 'draft-mtp',
        'A: winner frozen args must carry the draft flag (frontier Drafting column reads this)');
      ok('A: draft-on wins, acceptance captured, flag delta persisted in result_json AND frozen args');
    }

    // --- B: drafter moves the wall -> bounded backoff ------------------------
    // Draft adds 700MB: at the base winner k the device reading crosses the
    // wall; one retreat step (k+1, −280MB) fits. Draft still faster there.
    // (500 until 2026-09-07: the 4% noise band ties 26/27/28 on this curve
    // and headroom hands the base walk to 28, where +500 still fit. The leg
    // is about the retreat, not the figure.)
    {
      const { deps, log } = makeDeps({
        draftExtraMb: 700,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 28.3 - (k - 26) * 0.33,
        actualsFor: () => GOOD_ACTUALS,
      });
      const { prog } = await runSweep('d2-b', mtpMoe, deps);
      // The base winner's k is whatever the 1-D walk chose (the 2%-tie
      // safer-side rule applies) — derive it from the first draft start rather
      // than re-deriving the search's arithmetic here.
      const draftStarts = log.filter((s) => s.drafting).map((s) => s.k);
      assert(draftStarts.length === 2 && draftStarts[1] === draftStarts[0] + 1,
        `B: expected draft at the winner k then ONE retreat step; got ${JSON.stringify(draftStarts)}`);
      const overWall = prog.candidates.find((c) => c.variant && c.kind !== 'confirm' && c.k === draftStarts[0]);
      assert(overWall && overWall.verdict === 'over-wall', `B: draft at winner k must read over-wall: ${JSON.stringify(overWall)}`);
      assert(prog.winner.variant && prog.winner.k === draftStarts[0] + 1,
        `B: winner should be the backed-off draft candidate: ${JSON.stringify(prog.winner)}`);
      ok('B: drafter moved the wall; backoff retreated one step and the draft variant still won');
    }

    // --- F: drafter dies at LOAD at the winner's k -> the same retreat (2026-09-07)
    // The field shape of sweeps 362/363: the drafter's own load_tensors throws
    // `invalid vector subscript` once the target holds the card, with no `out
    // of memory` line anywhere. The base config loaded at this k without it,
    // so the failure is the wall (capacityFailure, variant-aware) and the
    // variant retreats one step — where it loads and still beats the base.
    // Before the fix the variant settled as `failed` after ONE start and the
    // sweep never learned that drafting fits one step back.
    {
      let failedOnce = false;
      const { deps, log } = makeDeps({
        draftExtraMb: 100,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 28.3 - (k - 26) * 0.33,
        actualsFor: () => GOOD_ACTUALS,
        startFailure: (k, args) => {
          if (args[SPEC] === undefined || failedOnce) return null;
          failedOnce = true;
          return { failureMode: 'draft-load-error', reason: 'error loading model: invalid vector subscript',
            card: { title: 'Draft model failed to load' } };
        },
      });
      const { prog } = await runSweep('d2-f', mtpMoe, deps);
      const draftStarts = log.filter((s) => s.drafting).map((s) => s.k);
      assert(draftStarts.length === 2 && draftStarts[1] === draftStarts[0] + 1,
        `F: expected the drafter to die at the winner k and retreat ONE step; got ${JSON.stringify(draftStarts)}`);
      const died = prog.candidates.find((c) => c.variant && c.kind !== 'confirm' && c.k === draftStarts[0]);
      assert(died && died.verdict === 'over-wall',
        `F: a memory-shaped drafter load failure must read over-wall, not failed: ${JSON.stringify(died)}`);
      assert(/loaded at k=\d+/.test(died.note || '') && /not a config error/.test(died.note || ''),
        `F: the note must cite the k the base config loaded at: ${died && died.note}`);
      assert(prog.winner && prog.winner.variant && prog.winner.k === draftStarts[0] + 1,
        `F: the backed-off draft candidate should win: ${JSON.stringify(prog.winner)}`);
      ok('F: drafter died at load; read as the wall, retreated one step, and the draft variant won there');
    }

    // --- G to K: how far the retreat goes (3.5.5, B16c) ------------------------
    // Until then it went one step at a time and gave up after three. Qwen4's head
    // takes 2,160 MB at 432 a step, five steps, so 5 of 10 real sweeps (890, 906,
    // 911, 914, 917) measured it only over the wall, where a reading is the
    // driver's spill and not the drafter. The reading says how far over it was and
    // the sweep's own runs say what a step is worth: go there.
    const baseTok = (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33);
    const startsOf = (log) => log.filter((s) => s.drafting).map((s) => s.k);
    const variantsOf = (prog) => prog.candidates.filter((c) => c.variant && c.kind !== 'confirm' && !/depth/.test(c.variant));
    {
      // 2,160 over a base that fits: 280 a step, so the first k that fits is
      // computed here from the curve, not from the code.
      const { deps, log } = makeDeps({ draftExtraMb: 2160, baseTok, draftTok: (k) => 40 - k * 0.1, actualsFor: () => GOOD_ACTUALS });
      const { prog } = await runSweep('d2-g', mtpMoe, deps);
      const starts = startsOf(log);
      const fits = (k) => BASELINE + 22000 - 280 * k + 2160 <= WALL;
      let first = starts[0]; while (!fits(first)) first++;
      assert(first - starts[0] >= 5, `G: the fixture must need five steps or more: ${starts[0]} -> ${first}`);
      assert(starts[1] === first, `G: one launch over the wall, then the first k that fits (${first}); got ${JSON.stringify(starts)}`);
      const v = variantsOf(prog);
      assert(v.length === 2 && v[0].verdict === 'over-wall' && v[1].verdict === 'ok' && v[1].draftAccept, `G: over, then a real reading: ${JSON.stringify(v.map((c) => [c.k, c.verdict]))}`);
      assert(prog.winner.variant && prog.winner.k === first, `G: and it can win there: ${JSON.stringify(prog.winner)}`);
      ok(`G: a drafter far over the wall is measured where it fits, in two launches (k=${starts[0]} -> ${first})`);
    }
    {
      // The other knob: -ngl, where fewer is safer. 41 units, 350 MB each.
      const dense = makeTestGguf(path.join(tmp, 'mtp-dense.gguf'), { layers: 41, nextnPredictLayers: 1 });
      const curve = (k) => 1000 + 350 * k;
      const { deps, log } = makeDeps({
        draftExtraMb: 2160, trueVram: curve, predictMb: curve,
        baseTok: (k) => (BASELINE + curve(k) > WALL ? 1.2 : 5 + k * 0.3), draftTok: (k) => 20 + k * 0.3, actualsFor: () => GOOD_ACTUALS,
      });
      const { prog } = await runSweep('d2-g-dense', dense, deps);
      const starts = startsOf(log);
      let first = starts[0]; while (BASELINE + curve(first) + 2160 > WALL) first--;
      assert(starts[0] - first >= 5 && starts[1] === first, `G: on -ngl the retreat goes down, to ${first}; got ${JSON.stringify(starts)}`);
      assert(variantsOf(prog).at(-1).verdict === 'ok', 'G: and reads there');
      ok(`G: the same on --n-gpu-layers, downwards (${starts[0]} -> ${first})`);
    }
    {
      // A drafter that dies at load leaves no figure: the steps double.
      const died = { failureMode: 'draft-load-error', reason: 'error loading model: invalid vector subscript', card: { title: 'Draft model failed to load' } };
      let k0 = null;
      const { deps, log } = makeDeps({
        draftExtraMb: 100, baseTok, draftTok: (k) => 40 - k * 0.1, actualsFor: () => GOOD_ACTUALS,
        startFailure: (k, args) => { if (args[SPEC] === undefined) return null; if (k0 == null) k0 = k; return k < k0 + 5 ? died : null; },
      });
      const { prog } = await runSweep('d2-h', mtpMoe, deps);
      const starts = startsOf(log).slice(0, 4).map((k) => k - k0);
      assert(starts.join() === '0,1,3,7', `H: dies at 0, 1 and 3 steps back, loads at 7; got ${starts.join()}`);
      assert(variantsOf(prog).at(-1).verdict === 'ok', `H: ${JSON.stringify(variantsOf(prog).map((c) => [c.k, c.verdict]))}`);
      ok('H: a drafter that dies at load with no figure is retreated 1, 2, 4 steps');
    }
    {
      // The same close to the knob's end: the last setting is tried, not jumped
      // over. A model so large that the base only fits in the last few.
      const curve = (k) => 27400 - 280 * k;
      const died = { failureMode: 'draft-load-error', reason: 'error loading model: invalid vector subscript', card: { title: 'Draft model failed to load' } };
      const { deps, log } = makeDeps({
        draftExtraMb: 100, trueVram: curve, predictMb: curve, actualsFor: () => GOOD_ACTUALS,
        baseTok: (k) => (BASELINE + curve(k) > WALL ? 1.2 : 30 - (k - 46) * 5), draftTok: () => 40, // steep, or the tie rule hands the win to the last setting
        startFailure: (k, args) => (args[SPEC] !== undefined && k < 48 ? died : null),
      });
      const { prog } = await runSweep('d2-h-end', mtpMoe, deps);
      const starts = startsOf(log);
      assert(starts[0] >= 46 && starts[0] < 48 && starts.includes(48) && variantsOf(prog).at(-1).verdict === 'ok', `H: the last setting must be tried: ${JSON.stringify(starts)}`);
      ok(`H: a blind retreat stops at the knob's end and tries it (${starts.slice(0, 3).join(', ')})`);
    }
    {
      // The estimate rules out the first settings without a launch (over the
      // budget by more than 15%). It used to burn one try for each.
      const budget = WALL - BASELINE;
      const { deps, log } = makeDeps({
        draftExtraMb: 100, baseTok, draftTok: (k) => 40 - k * 0.1, actualsFor: () => GOOD_ACTUALS,
        predictMb: (k, drafting) => 22000 - 280 * k + (drafting ? 5000 : 0),
      });
      const { prog } = await runSweep('d2-i', mtpMoe, deps);
      const v = variantsOf(prog);
      let first = v[0].k; while (22000 - 280 * first + 5000 > budget * 1.15) first++;
      assert(first - v[0].k >= 5, `I: the fixture must rule out five or more: ${v[0].k} -> ${first}`);
      assert(v[0].state === 'skipped' && /estimator-pruned/.test(v[0].note) && v[1] && v[1].k === first && v[1].verdict === 'ok' && v.length === 2,
        `I: one skipped row, then a launch at ${first}: ${JSON.stringify(v.map((c) => [c.k, c.state, c.verdict]))}`);
      assert(startsOf(log)[0] === first, 'I: nothing launched before it');
      ok(`I: settings the estimate rules out cost no launch and no try (k=${v[0].k} -> ${first})`);
    }
    {
      // Nothing fits: one launch says so, and the sweep ends with its base winner.
      const { deps, log } = makeDeps({ draftExtraMb: 20000, baseTok, draftTok: () => 1, actualsFor: () => GOOD_ACTUALS });
      const { prog } = await runSweep('d2-j', mtpMoe, deps);
      assert(startsOf(log).length === 1, `J: no setting can hold it, so one launch is enough: ${JSON.stringify(startsOf(log))}`);
      assert(prog.winner && !prog.winner.variant, `J: the base keeps the win: ${JSON.stringify(prog.winner)}`);
      ok('J: a drafter that fits nowhere costs one launch');
    }
    {
      // A step that frees less than the base runs say (100 MB, not 280): the
      // first jump lands short, and the drafter's own two readings set the next.
      const { deps } = makeDeps({ draftExtraMb: 0, baseTok, draftTok: (k) => 40 - k * 0.1, actualsFor: () => GOOD_ACTUALS, trueVram: (k) => 22000 - 280 * k });
      const real = deps.stopCandidate;
      let k0 = null; const tries = [];
      const start = deps.startCandidate;
      let now = null;
      deps.startCandidate = async (id, args, o) => { now = args[SPEC] !== undefined ? Number(args['--n-cpu-moe']) : null; if (now != null && k0 == null) k0 = now; if (now != null) tries.push(now); return start(id, args, o); };
      deps.stopCandidate = async (runId) => { const r = await real(runId); if (now == null) return r; const mb = 22000 - 280 * k0 + 2160 - 100 * (now - k0); getDb().prepare('UPDATE runs SET vram_actual_mb = ? WHERE id = ?').run(mb, runId); return { ...r, vramActualMb: mb }; };
      const { prog } = await runSweep('d2-k', mtpMoe, deps);
      const v = variantsOf(prog);
      const over = (k) => BASELINE + 22000 - 280 * k0 + 2160 - 100 * (k - k0) - WALL;
      let first = k0; while (over(first) > 0) first++;
      assert(v.length === 3 && v[2].k === first && v[2].verdict === 'ok', `K: the third launch is at the first k that fits (${first}): ${JSON.stringify(v.map((c) => [c.k, c.verdict]))}`);
      ok(`K: a step worth less than expected is corrected by the drafter's own readings (${v.map((c) => c.k).join(', ')})`);
    }
    {
      // Readings that never come down: four launches, and the base keeps the win.
      const { deps, log } = makeDeps({ draftExtraMb: 0, baseTok, draftTok: () => 1, actualsFor: () => GOOD_ACTUALS });
      const real = deps.stopCandidate; const start = deps.startCandidate; let drafts = false;
      deps.startCandidate = async (id, args, o) => { drafts = args[SPEC] !== undefined; return start(id, args, o); };
      deps.stopCandidate = async (runId) => { const r = await real(runId); if (!drafts) return r; getDb().prepare('UPDATE runs SET vram_actual_mb = ? WHERE id = ?').run(WALL, runId); return { ...r, vramActualMb: WALL }; };
      const { prog } = await runSweep('d2-l', mtpMoe, deps);
      assert(startsOf(log).length === 4 && !prog.winner.variant, `L: four launches at most: ${JSON.stringify(startsOf(log))}`);
      ok('L: never more than four launches for one drafter');
    }

    // --- C: silent disable -> no-spec, never compared ------------------------
    {
      const { deps } = makeDeps({
        draftExtraMb: 100,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 24.0 - (k - 26) * 0.33, // same speed — "the only symptom is it isn't faster"
        actualsFor: () => ({ spec_mode: { key: SPEC, actual: 'SPECULATION OFF — draft model is not eagle3', specMode: 'failed', warn: true } }),
      });
      const { prog } = await runSweep('d2-c', mtpMoe, deps);
      const draftCand = prog.candidates.find((c) => c.variant && c.kind !== 'confirm');
      assert(draftCand && draftCand.verdict === 'no-spec', `C: silent disable must be no-spec: ${JSON.stringify(draftCand)}`);
      assert(draftCand.note && /disabled|evidence/.test(draftCand.note), `C: no-spec needs a reason: ${JSON.stringify(draftCand)}`);
      assert(prog.winner && !prog.winner.variant, `C: winner must stay baseline: ${JSON.stringify(prog.winner)}`);
      ok('C: silently-disabled speculation marked no-spec with reason; baseline keeps the win');
    }

    // --- C2: acceptance evidence missing entirely -> same guard --------------
    {
      const { deps } = makeDeps({
        draftExtraMb: 100,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 28.3 - (k - 26) * 0.33, // faster — but unproven
        actualsFor: () => ({ spec_mode: { key: SPEC, actual: 'MTP head', specMode: 'draft-mtp' } }), // no spec_accept
      });
      const { prog } = await runSweep('d2-c2', mtpMoe, deps);
      const draftCand = prog.candidates.find((c) => c.variant && c.kind !== 'confirm');
      assert(draftCand && draftCand.verdict === 'no-spec', `C2: no acceptance -> no-spec: ${JSON.stringify(draftCand)}`);
      assert(prog.winner && !prog.winner.variant, `C2: an unproven speedup must not win: ${JSON.stringify(prog.winner)}`);
      ok('C2: a faster reading without acceptance evidence cannot win (SD-3 exactly)');
    }

    // --- D: drafting slower -> baseline wins, measurement kept ---------------
    {
      const { deps } = makeDeps({
        draftExtraMb: 100,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: (k) => 20.0, // drafting costs more than it pays here
        actualsFor: () => GOOD_ACTUALS,
      });
      const { prog } = await runSweep('d2-d', mtpMoe, deps);
      const draftCand = prog.candidates.find((c) => c.variant && c.kind !== 'confirm');
      assert(draftCand && draftCand.verdict === 'ok' && draftCand.draftAccept,
        `D: honest draft-on measurement kept: ${JSON.stringify(draftCand)}`);
      assert(prog.winner && !prog.winner.variant, `D: baseline must win: ${JSON.stringify(prog.winner)}`);
      ok('D: slower drafting measured honestly, baseline wins');
    }

    // --- E: skip reasons recorded -------------------------------------------
    {
      const { deps, genLog } = makeDeps({
        draftExtraMb: 0,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: () => 0, actualsFor: () => ({}),
      });
      const { row, prog } = await runSweep('d2-e-noprereq', plainMoe, deps);
      assert([...new Set(genLog)].join(',') === '128' && prog.candidates.every((c) => c.genTokens === 128),
        `E: nothing to draft with — the sweep stays at 128-token generations: ${[...new Set(genLog)].join(',')}`);
      assert(prog.draft && prog.draft.ran === false && prog.draft.skipReason === 'no-prerequisites',
        `E: ${JSON.stringify(prog.draft)}`);
      assert(row.note && row.note.includes('draft-dim-skipped: no-prerequisites'),
        `E: reason must persist on the sweeps row: ${row.note}`);
      const draftless = prog.candidates.filter((c) => c.variant && c.kind !== 'confirm');
      assert(draftless.length === 0, 'E: no variants may run without prerequisites');

      const { deps: deps2, genLog: genLog2 } = makeDeps({
        draftExtraMb: 0,
        baseTok: (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33),
        draftTok: () => 0, actualsFor: () => ({}),
      });
      const { prog: prog2 } = await runSweep('d2-e-disabled', mtpMoe, deps2, { draftDim: false });
      assert(prog2.draft && prog2.draft.skipReason === 'disabled', `E: disabled: ${JSON.stringify(prog2.draft)}`);
      assert([...new Set(genLog2)].join(',') === '128', `E: the draft dimension switched off — 128-token generations: ${[...new Set(genLog2)].join(',')}`);
      // (confirmation rows carry a variant label too — 2026-09-07 — and are not the draft dimension)
      assert(prog2.candidates.every((c) => !c.variant || c.kind === 'confirm'), 'E: draftDim:false must run zero variants');
      ok('E: not-run reasons recorded (no-prerequisites persists to the row; disabled respected)');
    }

    // No orphaned "running" runs rows after all of it.
    const dangling = getDb().prepare("SELECT COUNT(*) n FROM runs WHERE status = 'running'").get();
    assert(dangling.n === 0, `${dangling.n} runs rows left 'running'`);
    ok('zero dangling candidate runs');

    pass();
  } catch (e) {
    fail(e && e.stack || e);
  }
});
