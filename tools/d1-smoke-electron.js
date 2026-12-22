'use strict';
// D1 gate (v3.1, PRD §9.5 SD-1) — applicability + candidate enumeration.
// Pure fns: all three pairing shapes enumerate their correct candidate;
// no-prerequisite and no-spec-type-in-build cases are provably not run WITH the
// reason; sibling drafter discovery finds the companion shape and never offers
// an mmproj file; the estimator gains the drafter term.
// Flag names are DISCOVERED from the fixture registry via aliases, never
// hardcoded in assertions (lesson #15).
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');

setupSmokeEnv('D1');

app.whenReady().then(async () => {
  try {
    const { enumerateDraftVariants, draftFlagNames, argsDraft, MAX_DRAFT_VARIANTS } = require('../src/main/draft-dim');
    const { getModelMeta } = require('../src/main/gguf-meta');
    const models = require('../src/main/models');
    const { estimate } = require('../src/main/vram-estimator');

    // Registry fixture shaped like loadRegistry() output. The draft-model flag
    // deliberately carries THREE aliases with --model-draft canonical (the
    // b10152 reality) so assertions must resolve, not assume.
    const REG = [
      { name: '--spec-type', aliases: ['--spec-type'], removed: false,
        enumValues: ['none', 'draft-simple', 'draft-eagle3', 'draft-mtp', 'draft-dflash'] },
      { name: '--model-draft', aliases: ['--spec-draft-model', '-md', '--model-draft'], removed: false, enumValues: null },
    ];
    const names = draftFlagNames(REG);
    assert(names.spec === '--spec-type' && names.draft === '--model-draft',
      `canonical names not resolved via aliases: ${JSON.stringify(names)}`);
    ok('draftFlagNames resolves canonical names through the alias sets');

    const tmp = path.join(app.getPath('userData'), 'gguf');
    const mtpModel = makeTestGguf(path.join(tmp, 'mtp-model.gguf'), { layers: 40, nextnPredictLayers: 1 });
    const plainModel = makeTestGguf(path.join(tmp, 'plain-model.gguf'), { layers: 40 });
    const mtpMeta = getModelMeta(mtpModel);
    const plainMeta = getModelMeta(plainModel);
    assert(mtpMeta.hasMtp === true && plainMeta.hasMtp === false, 'fixture hasMtp wrong');

    // --- shape 1: in-model MTP head, no draft model -------------------------
    let r = enumerateDraftVariants({ meta: mtpMeta, args: {}, registryFlags: REG, siblings: [] });
    assert(r.skipReason === null && r.variants.length === 1, `shape 1: ${JSON.stringify(r)}`);
    assert(r.variants[0].patch[names.spec] === 'draft-mtp' && r.variants[0].patch[names.draft] === undefined,
      `shape 1 patch: ${JSON.stringify(r.variants[0])}`);
    ok('shape 1: in-model head -> draft-mtp alone');

    // --- shape 3 (companion head) + shape 2 (plain sibling) -----------------
    const companion = { path: 'M:\\x\\model-assistant.gguf', name: 'model-assistant.gguf', sizeBytes: 3e8, meta: { hasMtp: true, nextnPredictLayers: 4 } };
    const plainSib = { path: 'M:\\x\\tiny-draft.gguf', name: 'tiny-draft.gguf', sizeBytes: 5e8, meta: { hasMtp: false } };
    r = enumerateDraftVariants({ meta: plainMeta, args: {}, registryFlags: REG, siblings: [companion, plainSib] });
    assert(r.variants.length === 2, `siblings: ${JSON.stringify(r.variants)}`);
    assert(r.variants[0].patch[names.spec] === 'draft-mtp' && r.variants[0].patch[names.draft] === companion.path,
      `companion head must be driven as draft-mtp + draft model: ${JSON.stringify(r.variants[0])}`);
    assert(r.variants[1].patch[names.spec] === 'draft-simple' && r.variants[1].patch[names.draft] === plainSib.path,
      `plain sibling must be draft-simple: ${JSON.stringify(r.variants[1])}`);
    ok('shape 3: companion head -> draft-mtp + -md; shape 2: plain sibling -> draft-simple + -md');

    // A sibling with unreadable metadata gets NO variant — a wrong pairing has
    // a failure mode that looks like success (lesson #17).
    r = enumerateDraftVariants({ meta: plainMeta, args: {}, registryFlags: REG, siblings: [{ ...plainSib, meta: null }] });
    assert(r.variants.length === 0 && r.skipReason === 'no-prerequisites',
      `unreadable sibling must not be guessed at: ${JSON.stringify(r)}`);
    ok('unreadable sibling metadata -> no variant, reason recorded');

    // --- not-run reasons ----------------------------------------------------
    r = enumerateDraftVariants({ meta: plainMeta, args: {}, registryFlags: REG, siblings: [] });
    assert(r.variants.length === 0 && r.skipReason === 'no-prerequisites', `no-prereq: ${JSON.stringify(r)}`);
    r = enumerateDraftVariants({ meta: mtpMeta, args: {}, registryFlags: [REG[1]], siblings: [] });
    assert(r.skipReason === 'build-lacks-spec-type', `no spec-type flag: ${JSON.stringify(r)}`);
    const noModes = [{ ...REG[0], enumValues: ['none', 'draft-eagle3'] }, REG[1]];
    r = enumerateDraftVariants({ meta: mtpMeta, args: {}, registryFlags: noModes, siblings: [] });
    assert(r.skipReason === 'no-drivable-spec-mode', `undrivable enum: ${JSON.stringify(r)}`);
    // A removed (retired stub) spec-type must read as absent, not present.
    r = enumerateDraftVariants({ meta: mtpMeta, args: {}, registryFlags: [{ ...REG[0], removed: true }, REG[1]], siblings: [] });
    assert(r.skipReason === 'build-lacks-spec-type', `removed stub treated as live: ${JSON.stringify(r)}`);
    ok('not-run reasons: no-prerequisites / build-lacks-spec-type / no-drivable-spec-mode / removed-stub');

    // --- already-drafting profile -> the draft-off comparison ---------------
    assert(argsDraft({ [names.spec]: 'draft-mtp' }, names) === true, 'argsDraft: spec-type');
    assert(argsDraft({ [names.draft]: 'x.gguf' }, names) === true, 'argsDraft: -md alone still drafts (llama.cpp infers)');
    assert(argsDraft({ [names.spec]: 'none' }, names) === false, 'argsDraft: none');
    r = enumerateDraftVariants({ meta: mtpMeta, args: { [names.spec]: 'draft-mtp', [names.draft]: 'x.gguf' }, registryFlags: REG, siblings: [] });
    assert(r.variants.length === 1 && r.variants[0].kind === 'draft-off', `draft-off variant: ${JSON.stringify(r)}`);
    assert(r.variants[0].drop.includes(names.spec) && r.variants[0].drop.includes(names.draft),
      `draft-off must drop both flags: ${JSON.stringify(r.variants[0])}`);
    // A depth the profile carries is dropped too (it is inert without
    // speculation, and an applied draft-off winner must not leave it behind);
    // a depth it does not carry is not invented into the drop list.
    {
      const REG_DEPTH = [...REG, { name: '--spec-draft-n-max', aliases: ['--spec-draft-n-max'], removed: false, enumValues: null, defaultValue: '3' }];
      const nMax = draftFlagNames(REG_DEPTH).nMax;
      assert(nMax, 'depth flag not resolved from the fixture registry');
      let d = enumerateDraftVariants({ meta: mtpMeta, args: { [names.spec]: 'draft-mtp' }, registryFlags: REG_DEPTH, siblings: [] });
      assert(!d.variants[0].drop.includes(nMax), `draft-off dropped a depth flag the profile never set: ${JSON.stringify(d.variants[0])}`);
      d = enumerateDraftVariants({ meta: mtpMeta, args: { [names.spec]: 'draft-mtp', [nMax]: '2' }, registryFlags: REG_DEPTH, siblings: [] });
      assert(d.variants[0].drop.includes(nMax) && d.variants[0].drop.includes(names.spec) && !d.variants[0].drop.includes(names.draft),
        `draft-off must drop the depth flag with the spec type, and only what is set: ${JSON.stringify(d.variants[0])}`);
    }
    ok('already-drafting profile -> single draft-off variant dropping the draft flags');

    // Cap holds even with a pile of siblings.
    const many = Array.from({ length: 8 }, (_, i) => ({ path: `M:\\x\\d${i}-draft.gguf`, name: `d${i}-draft.gguf`, sizeBytes: 1e8, meta: { hasMtp: false } }));
    r = enumerateDraftVariants({ meta: mtpMeta, args: {}, registryFlags: REG, siblings: many });
    assert(r.variants.length <= MAX_DRAFT_VARIANTS, `variant cap breached: ${r.variants.length}`);
    ok(`variant cap holds at ${MAX_DRAFT_VARIANTS}`);

    // --- sibling drafter discovery (fs) -------------------------------------
    const dir = path.join(tmp, 'sibs');
    const target = makeTestGguf(path.join(dir, 'big-draft-model.gguf'), { layers: 40, padBytes: 300 * 1024 });
    makeTestGguf(path.join(dir, 'model-assistant.gguf'), { layers: 4, nextnPredictLayers: 4, padBytes: 2048 });
    makeTestGguf(path.join(dir, 'tiny-draft-q4.gguf'), { layers: 8, padBytes: 8 * 1024 });
    makeTestGguf(path.join(dir, 'mmproj-model-draft.gguf'), { layers: 2, padBytes: 1024 });      // excluded: mmproj
    makeTestGguf(path.join(dir, 'huge-draft.gguf'), { layers: 40, padBytes: 200 * 1024 });        // excluded: > 30% of target
    makeTestGguf(path.join(dir, 'unrelated.gguf'), { layers: 8, padBytes: 1024 });                // excluded: name
    // Passes the name test AND the size cap, and is still not a model: the
    // quantizer's imatrix calibration file (2026-08-22). Excluded by header.
    makeTestGguf(path.join(dir, 'model-draft.imatrix.gguf'), { arch: null, generalType: 'imatrix', padBytes: 1024 });
    const sibs = models.findDraftSiblings(target);
    const sibNames = sibs.map((s) => s.name);
    assert(sibNames.includes('model-assistant.gguf') && sibNames.includes('tiny-draft-q4.gguf'),
      `siblings missing: ${JSON.stringify(sibNames)}`);
    assert(!sibNames.includes('mmproj-model-draft.gguf'), 'mmproj file offered as a drafter');
    assert(!sibNames.includes('model-draft.imatrix.gguf'), 'an imatrix calibration file offered as a drafter');
    assert(!sibNames.includes('huge-draft.gguf'), 'a file over the size cap offered as a drafter');
    assert(!sibNames.includes('unrelated.gguf'), 'name test failed open');
    assert(!sibNames.includes('big-draft-model.gguf'), 'the target offered as its own drafter');
    assert(sibs[0].sizeBytes <= sibs[sibs.length - 1].sizeBytes, 'siblings not sorted smallest-first');
    ok(`findDraftSiblings: ${sibNames.join(', ')} (mmproj/self/oversize/unrelated excluded)`);

    // --- estimator drafter term ---------------------------------------------
    const meta = getModelMeta(target);
    const base = estimate({ meta, args: {}, vramTotalMb: 16384 });
    const drafterPath = path.join(dir, 'tiny-draft-q4.gguf');
    const withDraft = estimate({ meta, args: { '--model-draft': drafterPath }, vramTotalMb: 16384 });
    const fileMb = fs.statSync(drafterPath).size / (1024 * 1024);
    // CORRECTED 2026-08-20. The drafter is weights PLUS its own KV — but only
    // when it does not share the target's. Run 2077's log settled both halves:
    // a companion MTP head logs "layer 3: sharing with layer 29" and allocates
    // NO cache of its own (the whole drafter came to 295.34 MiB of model
    // buffer), while a standalone draft-simple LM pays for a full cache. And
    // there is no draft context flag on any registered build, so that cache is
    // sized at the main -c.
    assert(withDraft.draftMb > Math.round(fileMb * 1.3),
      `standalone drafter must carry its own KV on top of weights: ${withDraft.draftMb} vs weights ${Math.round(fileMb * 1.3)}`);
    assert(withDraft.totalMb >= base.totalMb, 'drafter term did not increase the total');
    assert(withDraft.notes.some((n) => /its own KV/.test(n)), 'standalone-drafter KV note missing');

    // The drafter's KV rides the MAIN context, so it must grow with -c.
    const dAt8k = estimate({ meta, args: { '--model-draft': drafterPath, '--ctx-size': '8192' }, vramTotalMb: 16384 });
    const dAt64k = estimate({ meta, args: { '--model-draft': drafterPath, '--ctx-size': '65536' }, vramTotalMb: 16384 });
    assert(dAt64k.draftMb > dAt8k.draftMb * 2,
      `drafter KV must scale with the main context: 8k=${dAt8k.draftMb} 64k=${dAt64k.draftMb}`);
    ok('estimator: standalone drafter = weights + its own ctx-scaled KV');

    // A companion MTP head shares the target's buffers — weights only.
    const mtpDrafter = path.join(dir, 'model-assistant.gguf');
    if (fs.existsSync(mtpDrafter) && (getModelMeta(mtpDrafter) || {}).hasMtp) {
      const withMtp = estimate({ meta, args: { '--model-draft': mtpDrafter, '--ctx-size': '65536' }, vramTotalMb: 16384 });
      const mtpFileMb = fs.statSync(mtpDrafter).size / (1024 * 1024);
      assert(withMtp.draftMb === Math.round(mtpFileMb * 1.3),
        `an MTP companion shares the target's KV — weights only: ${withMtp.draftMb} vs ${Math.round(mtpFileMb * 1.3)}`);
      assert(withMtp.notes.some((n) => /shares the target's KV/.test(n)), 'MTP-sharing note missing');
      ok('estimator: MTP companion drafter counts weights only (KV shared)');
    }

    const badPath = estimate({ meta, args: { '--model-draft': path.join(dir, 'nope.gguf') }, vramTotalMb: 16384 });
    assert(badPath.draftMb === 0 && badPath.notes.some((n) => /Draft model file unreadable/.test(n)),
      'unreadable drafter must be noted, not counted');
    ok('estimator: unreadable drafter noted and uncounted');

    // --- one-click drafter suggestions for --model-draft (2026-08-22) ---------
    // A browse dialog picked an imatrix calibration file as a drafter; the app
    // already knew better. Tiers: sibling → used by this model FAMILY (same
    // arch + embedding) → used by this arch → companion heads on disk in the
    // same arch family. Never the target, never a non-model, never mmproj.
    {
      const profiles = require('../src/main/profiles');
      const cdir = path.join(tmp, 'cands');
      const t26 = makeTestGguf(path.join(cdir, 't26', 'target-26b.gguf'), { arch: 'gemma4', embedding: 2816, layers: 30, padBytes: 300 * 1024 });
      makeTestGguf(path.join(cdir, 't26', 'model-draft-sib.gguf'), { arch: 'llama', embedding: 1024, layers: 8, padBytes: 2048 });
      const ima26 = makeTestGguf(path.join(cdir, 't26', 'finetune.imatrix.gguf'), { arch: null, generalType: 'imatrix', padBytes: 1024 });
      const t12 = makeTestGguf(path.join(cdir, 't12', 'target-12b.gguf'), { arch: 'gemma4', embedding: 3840, layers: 48, padBytes: 300 * 1024 });
      const t26new = makeTestGguf(path.join(cdir, 't26new', 'target-26b-finetune.gguf'), { arch: 'gemma4', embedding: 2816, layers: 30, padBytes: 300 * 1024 });
      const a26 = makeTestGguf(path.join(cdir, 'asst', 'assistant-26.gguf'), { arch: 'gemma4-assistant', embedding: 1024, layers: 4, nextnPredictLayers: 4, padBytes: 2048 });
      const a12 = makeTestGguf(path.join(cdir, 'asst', 'assistant-12.gguf'), { arch: 'gemma4-assistant', embedding: 1024, layers: 4, nextnPredictLayers: 4, padBytes: 3072 });
      const lfm = makeTestGguf(path.join(cdir, 'other', 'lfm-target.gguf'), { arch: 'lfm2', embedding: 2048, layers: 16, padBytes: 300 * 1024 });
      const dspark = makeTestGguf(path.join(cdir, 'other', 'lfm-dspark-draft.gguf'), { arch: 'dflash', embedding: 2048, layers: 5, padBytes: 2048 });
      const qwenMtp = makeTestGguf(path.join(cdir, 'mtp', 'qwen-mtp.gguf'), { arch: 'qwen35', embedding: 4096, layers: 40, nextnPredictLayers: 1, padBytes: 300 * 1024 });
      makeTestGguf(path.join(cdir, 'asst', 'mmproj-gemma4.gguf'), { arch: 'clip', layers: 2, padBytes: 1024 });
      models.setModelDirs([cdir]);
      models.scanModels();
      const nameWhy = (list) => list.map((c) => `${c.name}:${c.why}`);

      // No profiles yet: a fresh gemma4 target gets the companion heads the scan
      // knows, smallest first — and nothing else.
      let c = models.findDraftCandidates(t26new);
      assert(c.length === 2 && c[0].why === 'on-disk' && c[0].name === 'assistant-26.gguf' && c[1].name === 'assistant-12.gguf',
        `tier 4 (no profiles): ${JSON.stringify(nameWhy(c))}`);
      assert(c.every((x) => !/mmproj|imatrix|dspark|target/.test(x.name)), `tier 4 offered junk: ${JSON.stringify(nameWhy(c))}`);
      ok('drafter suggestions, no profiles: companion heads on disk in the same arch family, smallest first');

      // Now teach the profiles table what each family runs with — including
      // the mistake itself (a profile whose drafter is the imatrix file).
      const save = (name, model, draft) => profiles.saveProfile({
        name, buildId: null, args: draft ? { '--model': model, '--model-draft': draft } : { '--model': model },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      await save('d1-c-26a', t26, a26);
      await save('d1-c-26b', t26, a26);
      await save('d1-c-12', t12, a12);
      await save('d1-c-bad', t26, ima26);
      await save('d1-c-lfm', lfm, dspark);

      c = models.findDraftCandidates(t26);
      assert(c[0] && c[0].why === 'sibling' && c[0].name === 'model-draft-sib.gguf', `sibling not first: ${JSON.stringify(nameWhy(c))}`);
      assert(c[1] && c[1].why === 'family' && c[1].name === 'assistant-26.gguf' && /2 profiles of this model family/.test(c[1].detail),
        `family tier wrong: ${JSON.stringify(c.map((x) => [x.name, x.why, x.detail]))}`);
      assert(c[2] && c[2].why === 'arch' && c[2].name === 'assistant-12.gguf', `arch tier wrong: ${JSON.stringify(nameWhy(c))}`);
      assert(c.length === 3, `unexpected extras: ${JSON.stringify(nameWhy(c))}`);
      assert(!c.some((x) => /imatrix/.test(x.name)), 'the imatrix file (used by a profile!) was suggested as a drafter');
      assert(!c.some((x) => path.resolve(x.path).toLowerCase() === path.resolve(t26).toLowerCase()), 'the target offered as its own drafter');
      ok(`drafter suggestions (26B): ${nameWhy(c).join(' > ')} — imatrix never offered even though a profile uses it`);

      // A new 26B finetune: no siblings, no profiles of its own — the family
      // tier finds the assistant its siblings-in-family run with. The field case.
      c = models.findDraftCandidates(t26new);
      assert(c[0] && c[0].why === 'family' && c[0].name === 'assistant-26.gguf', `new 26B model: ${JSON.stringify(nameWhy(c))}`);
      assert(c[1] && c[1].why === 'arch' && c[1].name === 'assistant-12.gguf', `new 26B model, arch tier: ${JSON.stringify(nameWhy(c))}`);
      ok('drafter suggestions (new 26B, no profiles of its own): the family assistant first');

      // The 12B sees its own assistant as family, the 26B one as same-arch.
      c = models.findDraftCandidates(t12);
      assert(c[0] && c[0].why === 'family' && c[0].name === 'assistant-12.gguf' && c[1] && c[1].why === 'arch' && c[1].name === 'assistant-26.gguf',
        `12B: ${JSON.stringify(nameWhy(c))}`);
      // A target with its own MTP head needs no drafter: tiers 1-3 only, and
      // nothing uses one here → nothing offered.
      assert(models.findDraftCandidates(qwenMtp).length === 0, `MTP-in-model target offered drafters: ${JSON.stringify(nameWhy(models.findDraftCandidates(qwenMtp)))}`);
      // A different family: its own drafter, once — it sits beside the target
      // (sibling wins) and a profile uses it (family); dedup keeps one row.
      c = models.findDraftCandidates(lfm);
      assert(c.length === 1 && c[0].name === 'lfm-dspark-draft.gguf' && ['sibling', 'family'].includes(c[0].why), `lfm: ${JSON.stringify(nameWhy(c))}`);
      // Unknown target path: empty, never a throw.
      assert(models.findDraftCandidates(path.join(cdir, 'nope.gguf')).length === 0 && models.findDraftCandidates(null).length === 0,
        'unknown target must yield nothing');
      ok('drafter suggestions: 12B ranks its own assistant first; MTP-in-model gets none; other family gets its own; unknown target empty');
    }

    pass('D1');
  } catch (e) {
    fail(e);
  }
});
