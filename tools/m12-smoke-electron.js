'use strict';
// M12 gate: model folder scan; sharded GGUFs group as ONE entry; metadata cached
// with mtime invalidation; mmproj excluded; HF hand-off is search-only (network
// call only when SINDRI_SMOKE_HF=1 — no surprise network in smokes).
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, skip } = require('./_smoke-helpers');

const dir = setupSmokeEnv('M12');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const models = require('../src/main/models');

    const mdir = path.join(dir, 'scan-models');
    makeTestGguf(path.join(mdir, 'dense-7b-Q4_K_M.gguf'), { layers: 32 });
    makeTestGguf(path.join(mdir, 'sub', 'nested-3b-Q8_0.gguf'), { layers: 26, fileType: 7 });
    makeTestGguf(path.join(mdir, 'sharded-70b-00001-of-00003.gguf'), { layers: 80 });
    makeTestGguf(path.join(mdir, 'sharded-70b-00002-of-00003.gguf'), { layers: 80 });
    makeTestGguf(path.join(mdir, 'sharded-70b-00003-of-00003.gguf'), { layers: 80 });
    makeTestGguf(path.join(mdir, 'llava-mmproj-f16.gguf'), { layers: 1 });
    // Not a model (2026-08-22): an imatrix calibration file, excluded by its
    // HEADER — and a real model that merely has "imatrix" in its NAME, which
    // must stay listed (quants are named that way all the time).
    const imatrixPath = makeTestGguf(path.join(mdir, 'finetune.imatrix.gguf'), { arch: null, generalType: 'imatrix' });
    makeTestGguf(path.join(mdir, 'llama-imatrix-Q4_K_M.gguf'), { layers: 30 });

    models.setModelDirs([mdir]);
    const scanned = models.scanModels();

    // 4 entries: dense, nested, sharded-as-one, imatrix-NAMED model. mmproj and
    // the imatrix FILE excluded.
    assert(scanned.length === 4, `expected 4 models, got ${scanned.length}: ${scanned.map((m) => m.name).join(', ')}`);
    assert(!scanned.some((m) => /finetune\.imatrix/.test(m.path)), 'imatrix calibration file listed as a model');
    assert(scanned.some((m) => /llama-imatrix-Q4_K_M/.test(m.path) && m.meta && m.meta.numLayers === 30),
      'a MODEL named *imatrix* was dropped — exclusion must be by header, not name');
    ok('scan finds 4 (nested included; mmproj and the imatrix FILE excluded; imatrix-NAMED model kept)');

    const sharded = scanned.find((m) => /sharded-70b/.test(m.path));
    assert(sharded, 'sharded model missing');
    assert(/00001-of-00003/.test(sharded.path), 'sharded entry not keyed on shard 1');
    assert(sharded.meta && sharded.meta.shardCount === 3, `shardCount: ${sharded.meta && sharded.meta.shardCount}`);
    assert(sharded.name === 'sharded-70b.gguf', `display name not de-sharded: ${sharded.name}`);
    ok('shards group as one entry');

    const dense = scanned.find((m) => /dense-7b/.test(m.path));
    assert(dense.meta && dense.meta.numLayers === 32 && dense.meta.quantName === 'Q4_K_M',
      `dense meta wrong: ${JSON.stringify(dense.meta)}`);
    ok('metadata read during scan');

    // Sibling mmproj suggestion (2026-07-20): excluded from the model list, but
    // offered as a one-click candidate for --mmproj next to its model.
    const sibs = models.findMmprojSiblings(dense.path);
    assert(sibs.length === 1 && /llava-mmproj-f16\.gguf$/i.test(sibs[0].path),
      `sibling mmproj wrong: ${JSON.stringify(sibs)}`);
    assert(sibs[0].sizeBytes > 0, 'sibling mmproj missing size');
    assert(models.findMmprojSiblings(path.join(mdir, 'sub', 'nested-3b-Q8_0.gguf')).length === 0,
      'nested model must not see the parent dir mmproj');
    ok('sibling mmproj suggested for --mmproj');

    // Startup heal (2026-07-20): a row whose metadata failed to parse in an
    // earlier session (simulated by nulling it) recovers without a re-scan.
    const db = require('../src/main/db').getDb();
    db.prepare('UPDATE models SET metadata_json = NULL WHERE path = ?').run(dense.path);
    // ...and a NULL row for a file that is NOT a model (what the scanner used to
    // store for the imatrix file): heal must prune it, not retry it forever.
    db.prepare('INSERT INTO models (path, sha_or_mtime, metadata_json, last_scanned) VALUES (?, NULL, NULL, ?)')
      .run(imatrixPath, new Date().toISOString());
    const heal = models.healNullMetadata();
    assert(heal.checked === 2 && heal.healed === 1 && heal.pruned === 1, `heal counts wrong: ${JSON.stringify(heal)}`);
    const healedRow = models.listModels().find((m) => m.path === dense.path);
    assert(healedRow.meta && healedRow.meta.numLayers === 32, 'healed row missing metadata');
    assert(!models.listModels().some((m) => m.path === imatrixPath), 'heal left the not-a-model row in place');
    assert(models.healNullMetadata().checked === 0, 'second heal should find nothing');
    ok('null-metadata rows heal at startup; a not-a-model row is pruned instead of retried');

    // Cache: second scan with no changes reuses metadata (same mtime).
    const scanned2 = models.scanModels();
    assert(scanned2.length === 4, 'rescan changed count');
    ok('rescan stable (mtime cache)');

    // Removal: delete a file, rescan prunes it.
    fs.rmSync(path.join(mdir, 'sub', 'nested-3b-Q8_0.gguf'));
    const scanned3 = models.scanModels();
    assert(scanned3.length === 3, `prune failed: ${scanned3.length}`);
    ok('vanished files pruned');

    // --- kind + hidden (2026-08-22): the picker hides companion drafters by
    // default and lets the user hide anything; both ride listModels().
    const { classifyModelKind } = models;
    assert(classifyModelKind({ architecture: 'gemma4-assistant', numLayers: 4, hasMtp: true }, 'gemma-4-26B-A4B-it-assistant-Q4_K_M.gguf') === 'drafter', 'gemma4-assistant arch not a drafter');
    assert(classifyModelKind({ architecture: 'dflash', numLayers: 5, hasMtp: false }, 'LFM2.5-2.6B-DSpark-Draft-v1-Q8_0.gguf') === 'drafter', 'dflash arch not a drafter');
    assert(classifyModelKind({ architecture: 'dspark', numLayers: 6, hasMtp: false }, 'Ternary-Bonsai-27B-dspark-Q4_1.gguf') === 'drafter', 'dspark arch not a drafter');
    assert(classifyModelKind({ architecture: 'qwen35', numLayers: 4, hasMtp: true }, 'tiny-head.gguf') === 'drafter', 'small MTP head not a drafter');
    assert(classifyModelKind({ architecture: 'qwen35', numLayers: 64, hasMtp: true }, 'Qwen3.8-27B-MTP-Q3_K_M.gguf') === 'model', 'a big MTP-capable model misread as a drafter');
    assert(classifyModelKind({ architecture: 'llama', numLayers: 80, hasMtp: false }, 'Llama-70B-draft-tuned-Q4_K_M.gguf') === 'model', 'a 70B named *draft* misread as a drafter');
    assert(classifyModelKind({ architecture: 'llama', numLayers: 6, hasMtp: false }, 'tiny-draft-q4.gguf') === 'drafter', 'a small *draft* file should read as a drafter');
    assert(classifyModelKind(null, 'something-assistant.gguf') === 'drafter' && classifyModelKind(null, 'something.gguf') === 'model', 'name-only fallback wrong');
    ok('classifyModelKind: header first (assistant / dflash / dspark / small MTP head), name only for small or unreadable files');

    const asstPath = makeTestGguf(path.join(mdir, 'gemma4-assistant-Q8_0.gguf'), { arch: 'gemma4-assistant', layers: 4, embedding: 1024, nextnPredictLayers: 4 });
    let scanned4 = models.scanModels();
    const asstRow = scanned4.find((m) => m.path === asstPath);
    const denseRow = scanned4.find((m) => m.path === dense.path);
    assert(asstRow && asstRow.kind === 'drafter' && asstRow.hidden === false, `assistant row: ${JSON.stringify(asstRow && { kind: asstRow.kind, hidden: asstRow.hidden })}`);
    assert(denseRow && denseRow.kind === 'model' && denseRow.hidden === false, `dense row: ${JSON.stringify(denseRow && { kind: denseRow.kind, hidden: denseRow.hidden })}`);
    const hid = models.setModelHidden(dense.path, true);
    assert(hid.ok && hid.hidden === true, `setModelHidden: ${JSON.stringify(hid)}`);
    assert(models.listModels().find((m) => m.path === dense.path).hidden === true, 'hidden did not read back');
    // Survives a rescan (the upsert must not touch it) and a heal.
    scanned4 = models.scanModels();
    assert(scanned4.find((m) => m.path === dense.path).hidden === true, 'hidden lost on rescan');
    db.prepare('UPDATE models SET metadata_json = NULL WHERE path = ?').run(dense.path);
    models.healNullMetadata();
    assert(models.listModels().find((m) => m.path === dense.path).hidden === true, 'hidden lost on heal');
    assert(models.setModelHidden(dense.path, false).ok && models.listModels().find((m) => m.path === dense.path).hidden === false, 'unhide failed');
    assert(models.setModelHidden(path.join(mdir, 'nope.gguf'), true).ok === false, 'hiding an unknown path must report ok:false');
    ok('hidden flag: default false, flips, survives rescan + heal, unknown path refused');
    fs.rmSync(asstPath); // keep the counts below as they were
    models.scanModels();

    // Token AND-match semantics (the picker's filter):
    const hay = (m) => `${m.name} ${m.path}`.toLowerCase();
    const q = 'sharded 70b';
    const tokens = q.split(/\s+/);
    const hits = scanned3.filter((m) => tokens.every((t) => hay(m).includes(t)));
    assert(hits.length === 1, 'AND-match filter logic wrong');
    ok('token AND-match filter');

    // Profile-usage count (2026-07-23): the picker badges models that already
    // have a profile, so untouched models are visible at a glance.
    const profiles = require('../src/main/profiles');
    await profiles.saveProfile({
      name: 'm12-count-a', buildId: null, args: { '--model': dense.path },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    await profiles.saveProfile({
      name: 'm12-count-b', buildId: null, args: { '--model': dense.path },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });
    const counted = models.listModels();
    const cDense = counted.find((m) => m.path === dense.path);
    const cSharded = counted.find((m) => /sharded-70b/.test(m.path));
    assert(cDense && cDense.profileCount === 2, `dense profileCount: ${cDense && cDense.profileCount}`);
    assert(cSharded && cSharded.profileCount === 0, `unused profileCount: ${cSharded && cSharded.profileCount}`);
    ok('per-model profile-usage count');

    // HF hand-off: search-only, opt-in network.
    if (process.env.SINDRI_SMOKE_HF === '1') {
      const hf = await models.searchHuggingFace('qwen2.5 gguf');
      assert(hf.ok && hf.results.length > 0, `HF search failed: ${JSON.stringify(hf)}`);
      assert(hf.results[0].downloadCommand.startsWith('hf download '), 'hand-off command wrong');
      assert(!Object.keys(models).includes('downloadModel'), 'Sindri must not implement downloading');
      ok(`HF search hand-off (${hf.results.length} results)`);
    } else {
      skip('one live search on Hugging Face', 'set SINDRI_SMOKE_HF=1');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
