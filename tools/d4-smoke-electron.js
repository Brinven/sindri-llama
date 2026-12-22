'use strict';
// D4 gate (v3.1.1, PRD §9.5 SD-6) — the draft depth ladder.
//   - pure: enumerateDepthVariants builds the ladder minus the depth already
//     measured (explicit in args, else the REGISTRY default — never assumed);
//     a build without --spec-draft-n-max skips with reason; removed stub = absent
//   - the ladder runs on the winning draft config; a faster depth WINS and its
//     patch carries the depth flag, so applySweep replays it with no new code
//   - an already-drafting profile gets the ladder on its own config
//   - no evidence-backed drafting base -> provably not run, reason on the row
//   - SD-3 evidence guard applies to depth candidates like any draft-on run
// Flag names are DISCOVERED from the fixture registry via aliases (lesson #15).
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');
const { makeStubDeps, BASELINE, WALL } = require('./_queue-smoke-helpers');

setupSmokeEnv('D4');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const profiles = require('../src/main/profiles');
    const sweep = require('../src/main/sweep');
    const { enumerateDepthVariants, draftFlagNames, DEPTH_LADDER } = require('../src/main/draft-dim');

    // Registry fixture shaped like loadRegistry() output. The depth flag
    // carries the b10502 reality: default '3', canonical name = itself.
    const REG = [
      { name: '--spec-type', aliases: ['--spec-type'], removed: false,
        enumValues: ['none', 'draft-simple', 'draft-eagle3', 'draft-mtp'] },
      { name: '--model-draft', aliases: ['--spec-draft-model', '-md', '--model-draft'], removed: false, enumValues: null },
      { name: '--spec-draft-n-max', aliases: ['--spec-draft-n-max'], removed: false, enumValues: null, defaultValue: '3' },
    ];
    const SPEC = '--spec-type';
    const NMAX = '--spec-draft-n-max';

    // --- pure: enumeration ----------------------------------------------------
    {
      const names = draftFlagNames(REG);
      assert(names.nMax === NMAX && names.nMaxDefault === '3',
        `depth flag/default not resolved via aliases: ${JSON.stringify(names)}`);

      // Current depth from the REGISTRY default when args are silent.
      let r = enumerateDepthVariants({ baseLabel: 'draft-mtp (in-model head)', basePatch: { [SPEC]: 'draft-mtp' }, baseDrop: [], args: {}, registryFlags: REG });
      assert(r.skipReason === null, `default-depth case skipped: ${JSON.stringify(r)}`);
      assert(r.variants.length === DEPTH_LADDER.length - 1 && r.variants.every((v) => v.patch[NMAX] !== '3'),
        `ladder must exclude the registry-default depth: ${JSON.stringify(r.variants)}`);
      assert(r.variants.every((v) => v.patch[SPEC] === 'draft-mtp'),
        `depth patch must carry the WHOLE base delta so apply can replay it: ${JSON.stringify(r.variants)}`);
      assert(r.variants.every((v) => v.kind === 'draft-depth' && /depth \d/.test(v.label)),
        `depth variant kind/label wrong: ${JSON.stringify(r.variants)}`);

      // Current depth EXPLICIT in args outranks the default.
      r = enumerateDepthVariants({ baseLabel: 'x', basePatch: {}, baseDrop: [], args: { [NMAX]: '2' }, registryFlags: REG });
      assert(r.variants.length === 2 && r.variants.every((v) => v.patch[NMAX] !== '2'),
        `explicit depth not excluded: ${JSON.stringify(r.variants)}`);

      // Build without the flag -> skip with reason. Removed stub = absent.
      r = enumerateDepthVariants({ baseLabel: 'x', basePatch: {}, baseDrop: [], args: {}, registryFlags: REG.slice(0, 2) });
      assert(r.skipReason === 'build-lacks-draft-depth', `absent flag: ${JSON.stringify(r)}`);
      r = enumerateDepthVariants({ baseLabel: 'x', basePatch: {}, baseDrop: [], args: {}, registryFlags: [...REG.slice(0, 2), { ...REG[2], removed: true }] });
      assert(r.skipReason === 'build-lacks-draft-depth', `removed stub treated as live: ${JSON.stringify(r)}`);
      ok('pure: ladder minus measured depth; base delta carried; absent/removed flag skips with reason');
    }

    // --- sweep fixtures (d2's harness shape) ----------------------------------
    const tmp = path.join(app.getPath('userData'), 'gguf');
    const mtpMoe = makeTestGguf(path.join(tmp, 'mtp-moe.gguf'), { layers: 48, expertCount: 8, expertUsedCount: 2, nextnPredictLayers: 1 });

    const GOOD_ACTUALS = {
      spec_mode: { key: SPEC, actual: 'MTP head (in-model, no draft model)', specMode: 'draft-mtp' },
      spec_accept: { key: null, actual: '57% accepted', acceptRate: 0.57, accepted: 114, drafted: 200, meanLen: 2.71 },
    };

    // tokFor(k, drafting, depth) differentiates depths; depth reads '3' when
    // the args are silent (the build default the fixture registry declares).
    function makeDeps({ tokFor, actualsFor, registryFlags = REG }) {
      // What the start log records per start, and what runActuals receives.
      const entry = (k, args) => ({
        k,
        drafting: args[SPEC] !== undefined || args['--model-draft'] !== undefined,
        depth: args[NMAX] != null ? String(args[NMAX]) : '3',
      });
      const { deps, startLog } = makeStubDeps(getDb, {
        trueVram: (k) => 22000 - 280 * k,
        tok: (k, args) => { const e = entry(k, args); return tokFor(e.k, e.drafting, e.depth); },
        logEntry: entry,
        runActuals: (e) => actualsFor(e),
        draftSiblings: async () => [],
        registryFlags: async () => registryFlags,
      });
      return { log: startLog, deps };
    }

    const baseTok = (k) => (BASELINE + 22000 - 280 * k > WALL ? 1.2 : 24.0 - (k - 26) * 0.33);

    async function runSweep(name, deps, opts = {}) {
      const prof = await profiles.saveProfile({
        name, buildId: null,
        args: { '--model': mtpMoe, '--ctx-size': '4096', ...(opts.extraArgs || {}) },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const res = await sweep.startSweep(prof.id, {}, deps);
      assert(res.ok, `${name}: refused: ${JSON.stringify(res)}`);
      await sweep.waitForSweepEnd();
      const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
      assert(row.status === 'done', `${name}: status ${row.status} (${row.note})`);
      return { row, prog: sweep.progressPayload(), profId: prof.id };
    }

    // --- A: depth 2 beats the default depth and WINS; apply replays it --------
    // Depth 2 has to beat the drafting base by MORE than the 7% drafting noise
    // band to win (2026-09-07): 31.0 over 28.3 is 9.5%. The 6% it used to
    // carry — and sweep 511's 3% depth "gain" in the field — is a tie now,
    // resolved toward headroom, and the base config stands.
    {
      const { deps, log } = makeDeps({
        tokFor: (k, drafting, depth) => {
          if (!drafting) return baseTok(k);
          return ({ 2: 31.0, 3: 28.3, 4: 27.0 }[depth] || 20) - (k - 26) * 0.33;
        },
        actualsFor: () => GOOD_ACTUALS,
      });
      const { row, prog, profId } = await runSweep('d4-a', deps);
      assert(prog.draft && prog.draft.depth && prog.draft.depth.ran === true && prog.draft.depth.count === 2,
        `A: depth ladder did not run [2,4]: ${JSON.stringify(prog.draft)}`);
      const depthCands = prog.candidates.filter((c) => c.kind === 'draft-depth');
      assert(depthCands.length === 2, `A: expected 2 depth candidates: ${JSON.stringify(depthCands.map((c) => c.variant))}`);
      const baseDraft = prog.candidates.find((c) => c.kind === 'draft-mtp-self');
      assert(depthCands.every((c) => c.k === baseDraft.k),
        `A: depth candidates must start at the drafting base's k: ${JSON.stringify(depthCands.map((c) => c.k))}`);
      assert(prog.winner && /depth 2/.test(prog.winner.variant || ''),
        `A: depth 2 must win: ${JSON.stringify(prog.winner)}`);
      assert(prog.winner.draftAccept && prog.winner.draftAccept.rate === 0.57,
        `A: depth winner keeps acceptance: ${JSON.stringify(prog.winner)}`);
      assert(prog.draft.confirm && prog.draft.confirm.ran === false
        && !prog.candidates.some((c) => c.kind === 'confirm' && c.order > baseDraft.order),
        `A: a clear depth leader must not be relaunched: ${JSON.stringify(prog.draft.confirm)}`);
      const results = JSON.parse(row.result_json);
      const wc = results.find((c) => c.runId === row.winner_run_id);
      assert(wc && wc.patch && wc.patch[SPEC] === 'draft-mtp' && wc.patch[NMAX] === '2',
        `A: winner patch must carry spec-type AND depth: ${JSON.stringify(wc && wc.patch)}`);
      const wrun = getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(row.winner_run_id);
      assert(JSON.parse(wrun.args_json)[NMAX] === '2', 'A: frozen args must carry the depth flag');
      // Depth candidates only ran at ladder values, never re-measuring the base depth.
      const depthStarts = log.filter((s) => s.drafting && s.depth !== '3');
      assert(depthStarts.length === 2 && new Set(depthStarts.map((s) => s.depth)).size === 2,
        `A: expected exactly one run each at depths 2 and 4: ${JSON.stringify(depthStarts)}`);

      // Apply replays the whole delta through the EXISTING machinery (SD-5).
      const applied = await sweep.applySweep(row.id);
      assert(applied.ok, `A: apply failed: ${JSON.stringify(applied)}`);
      const shape = profiles.getProfile(profId);
      assert(shape.args[SPEC] === 'draft-mtp' && shape.args[NMAX] === '2',
        `A: applied profile must carry both draft flags: ${JSON.stringify(shape.args)}`);
      const reverted = await sweep.revertSweep(row.id);
      assert(reverted.ok, 'A: revert failed');
      const shape2 = profiles.getProfile(profId);
      assert(shape2.args[SPEC] === undefined && shape2.args[NMAX] === undefined,
        `A: revert must remove the draft flags: ${JSON.stringify(shape2.args)}`);
      ok('A: depth 2 wins with acceptance; patch carries spec+depth; apply/undo round-trips');
    }

    // --- B: no evidence-backed drafting base -> ladder provably not run -------
    {
      const { deps } = makeDeps({
        tokFor: (k) => baseTok(k), // drafting no faster — and no acceptance evidence either
        actualsFor: () => ({ spec_mode: { key: SPEC, actual: 'SPECULATION OFF — init failed', specMode: 'failed', warn: true } }),
      });
      const { row, prog } = await runSweep('d4-b', deps);
      assert(prog.draft && prog.draft.ran === true, `B: draft phase should have run: ${JSON.stringify(prog.draft)}`);
      assert(prog.draft.depth && prog.draft.depth.ran === false && prog.draft.depth.skipReason === 'no-draft-base',
        `B: depth skip reason wrong: ${JSON.stringify(prog.draft.depth)}`);
      assert(prog.candidates.every((c) => c.kind !== 'draft-depth'), 'B: no depth candidate may run without a base');
      assert(row.note && row.note.includes('draft-depth-skipped: no-draft-base'),
        `B: reason must persist on the sweeps row: ${row.note}`);
      ok('B: no drafting base -> depth ladder provably not run, reason on the row');
    }

    // --- C: already-drafting profile -> ladder on its own config --------------
    {
      const { deps } = makeDeps({
        tokFor: (k, drafting, depth) => {
          if (!drafting) return 20.0; // draft-off comparison loses
          return ({ 2: 26.0, 3: 27.0, 4: 29.0 }[depth] || 20) - (k - 26) * 0.33;
        },
        actualsFor: (r) => (r.drafting ? GOOD_ACTUALS : {}),
      });
      const { prog } = await runSweep('d4-c', deps, { extraArgs: { [SPEC]: 'draft-mtp', [NMAX]: '2' } });
      assert(prog.draft.depth && prog.draft.depth.ran === true && prog.draft.depth.count === 2,
        `C: ladder [3,4] expected on the profile's own config: ${JSON.stringify(prog.draft.depth)}`);
      const depthCands = prog.candidates.filter((c) => c.kind === 'draft-depth');
      assert(depthCands.every((c) => c.patch[SPEC] === undefined && c.patch[NMAX] !== '2'),
        `C: profile-base depth patch must be depth-only (base patch is {}): ${JSON.stringify(depthCands.map((c) => c.patch))}`);
      assert(depthCands.every((c) => c.draftAccept && c.draftAccept.rate === 0.57),
        `C: SD-3 evidence guard must apply to depth candidates: ${JSON.stringify(depthCands.map((c) => c.verdict))}`);
      assert(prog.winner && /depth 4/.test(prog.winner.variant || ''),
        `C: depth 4 must win: ${JSON.stringify(prog.winner)}`);
      ok('C: already-drafting profile gets the ladder on its own config; depth 4 wins with evidence');
    }

    // --- F: a depth gain inside one launch's noise gets its own confirmation ---
    // Depth 2 at 30.0 over the base's 28.3 is 6% — a tie under the 7% drafting
    // band, and until 2026-10-07 the base stood on it (sweep 715 in the field:
    // depth 4 at 247.8 against 235.9). Both are relaunched once; two readings
    // each narrow the band to 7%/√2, and the 6% is a win.
    {
      const { deps, log } = makeDeps({
        tokFor: (k, drafting, depth) => {
          if (!drafting) return baseTok(k);
          return ({ 2: 30.0, 3: 28.3, 4: 26.0 }[depth] || 20) - (k - 26) * 0.33;
        },
        actualsFor: () => GOOD_ACTUALS,
      });
      const { row, prog } = await runSweep('d4-f', deps);
      const dc = prog.draft && prog.draft.confirm;
      assert(dc && dc.ran === true && dc.relaunched === 2,
        `F: the draft dimension's tie must relaunch both contenders: ${JSON.stringify(dc)}`);
      const depth2 = prog.candidates.find((c) => c.kind === 'draft-depth' && /depth 2/.test(c.variant || ''));
      const baseDraft = prog.candidates.find((c) => c.kind === 'draft-mtp-self');
      const confirms = prog.candidates.filter((c) => c.kind === 'confirm' && c.order > depth2.order);
      assert(confirms.length === 2 && confirms.some((c) => c.confirms === depth2.order && c.patch && c.patch[NMAX] === '2')
        && confirms.some((c) => c.confirms === baseDraft.order && c.patch && c.patch[SPEC] === 'draft-mtp' && c.patch[NMAX] === undefined),
        `F: confirm rows must replay each contender's own delta: ${JSON.stringify(confirms.map((c) => ({ confirms: c.confirms, patch: c.patch })))}`);
      assert(Array.isArray(depth2.readings) && depth2.readings.length === 2 && Array.isArray(baseDraft.readings) && baseDraft.readings.length === 2,
        `F: both contenders must carry two readings: ${JSON.stringify([depth2.readings, baseDraft.readings])}`);
      assert(prog.winner && /depth 2/.test(prog.winner.variant || '') && row.winner_run_id === depth2.runId,
        `F: the confirmed 6% depth gain must win: ${JSON.stringify(prog.winner)}`);
      const relaunches = log.filter((s) => s.drafting && s.depth === '2');
      assert(relaunches.length === 2, `F: depth 2 must have launched exactly twice: ${JSON.stringify(relaunches)}`);
      ok('F: a 6% depth gain is relaunched with its base and wins on two readings each');
    }

    // --- E: build lacks the depth flag -> drafting still runs, ladder skips ---
    {
      const { deps } = makeDeps({
        tokFor: (k, drafting) => (drafting ? 28.3 - (k - 26) * 0.33 : baseTok(k)),
        actualsFor: () => GOOD_ACTUALS,
        registryFlags: REG.slice(0, 2),
      });
      const { row, prog } = await runSweep('d4-e', deps);
      assert(prog.winner && /draft-mtp/.test(prog.winner.variant || ''), `E: drafting must still win: ${JSON.stringify(prog.winner)}`);
      assert(prog.draft.depth && prog.draft.depth.ran === false && prog.draft.depth.skipReason === 'build-lacks-draft-depth',
        `E: ${JSON.stringify(prog.draft.depth)}`);
      assert(row.note && row.note.includes('draft-depth-skipped: build-lacks-draft-depth'),
        `E: reason must persist: ${row.note}`);
      ok('E: build without --spec-draft-n-max — drafting unaffected, ladder skipped with reason');
    }

    // No orphaned "running" runs rows after all of it.
    const dangling = getDb().prepare("SELECT COUNT(*) n FROM runs WHERE status = 'running'").get();
    assert(dangling.n === 0, `${dangling.n} runs rows left 'running'`);
    ok('zero dangling candidate runs');

    pass('D4');
  } catch (e) {
    fail(e && e.stack || e);
  }
});
