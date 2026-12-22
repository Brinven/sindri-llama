'use strict';
// M10 gate: profiles save/load/duplicate/rename/delete; run history rows written;
// build-mismatch warning on load; profile survives a DB reopen ("restart").
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, findLlamaBuilds, skip, requireBuild } = require('./_smoke-helpers');

setupSmokeEnv('M10');

app.whenReady().then(async () => {
  try {
    const dbMod = require('../src/main/db');
    dbMod.getDb();
    const builds = require('../src/main/builds');
    const profiles = require('../src/main/profiles');

    const { current, old } = requireBuild();
    const b = (await builds.registerBuild(current)).build;

    // save
    const saved = await profiles.saveProfile({
      name: 'smoke profile', buildId: b.id,
      args: { '--model': 'C:\\models\\test.gguf', '--ctx-size': '32768', '--n-gpu-layers': '99' },
      order: [{ kind: 'flag', name: '--model' }, { kind: 'flag', name: '--ctx-size' }],
      boolAliases: {},
      unrecognized: [{ tokens: ['--fake', 'x'], reason: 'smoke' }],
      restartOnCrash: true,
    });
    assert(saved.ok && saved.id, 'save failed');
    ok('save');

    // get: cache-key columns derived (model_key/ctx/hardware_key)
    let p = profiles.getProfile(saved.id, b.id);
    assert(p.name === 'smoke profile', 'name wrong');
    assert(p.modelKey === 'test.gguf', `model_key wrong: ${p.modelKey}`);
    assert(p.ctx === 32768, `ctx wrong: ${p.ctx}`);
    assert(p.hardwareKey && p.hardwareKey.includes('_'), `hardware_key wrong: ${p.hardwareKey}`);
    assert(p.unrecognized.length === 1, 'unrecognized not persisted');
    assert(p.restartOnCrash === true, 'restart toggle lost');
    assert(p.buildMismatch === null, 'unexpected build mismatch against own build');
    ok('load + cache-key columns');

    // build-mismatch warning when loaded against a different build
    if (old) {
      const b2 = (await builds.registerBuild(old)).build;
      p = profiles.getProfile(saved.id, b2.id);
      assert(p.buildMismatch && p.buildMismatch.authored && p.buildMismatch.current,
        `no mismatch warning across builds: ${JSON.stringify(p.buildMismatch)}`);
      ok('build-mismatch warning on load');
    } else {
      skip('a profile opened on another build than it was made on warns', 'needs a second llama.cpp build; SINDRI_SMOKE_LLAMA_OLD names one');
    }

    // duplicate (one click, PRD: the primary workflow)
    const dup = profiles.duplicateProfile(saved.id);
    assert(dup.ok && dup.name === 'smoke profile copy', `duplicate: ${JSON.stringify(dup)}`);
    const pd = profiles.getProfile(dup.id, null);
    assert(pd.args['--ctx-size'] === '32768', 'duplicate lost args');
    ok('duplicate');

    // The companion flag (schema v13) rides every save path: the editor's
    // payload, the shape round-trip the sweep's apply uses, and a duplicate.
    {
      const c = await profiles.saveProfile({
        name: 'm10-companion', buildId: b.id, args: { '--model': 'C:\\models\\embed.gguf', '--embedding': true },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false, companion: true,
      });
      assert(c.ok && profiles.getProfile(c.id).companion === true, 'companion flag not saved');
      assert(profiles.getProfile(saved.id).companion === false, 'companion must default to off');
      const again = await profiles.saveProfileFrom(profiles.getProfile(c.id), { name: 'm10-companion renamed' });
      assert(again.ok && profiles.getProfile(c.id).companion === true, 'a shape round-trip (the apply path) dropped the companion flag');
      const cdup = profiles.duplicateProfile(c.id);
      assert(profiles.getProfile(cdup.id).companion === true, 'duplicate dropped the companion flag');
      profiles.deleteProfile(c.id);
      profiles.deleteProfile(cdup.id);
      ok('companion flag: saved, default off, survives the shape round-trip and a duplicate');
    }

    // rename + collision
    assert(profiles.renameProfile(dup.id, 'renamed profile').ok, 'rename failed');
    const clash = profiles.renameProfile(dup.id, 'smoke profile');
    assert(!clash.ok && clash.reason === 'name-taken', `rename collision not caught: ${JSON.stringify(clash)}`);
    ok('rename + collision guard');

    // run history rows
    const db = dbMod.getDb();
    db.prepare(`
      INSERT INTO runs (profile_id, started_at, ended_at, exit_code, port, status,
                        load_time_ms, vram_estimate_mb, vram_actual_mb, tok_s, actual_json)
      VALUES (?, ?, ?, 0, 50000, 'stopped', 4200, 12000, 11800, 23.9, '{"gpu_offload":{"actual":"41/41 layers"}}')
    `).run(saved.id, new Date(Date.now() - 60000).toISOString(), new Date().toISOString());
    const hist = profiles.runHistory(saved.id);
    assert(hist.length === 1, `history rows: ${hist.length}`);
    assert(hist[0].loadTimeMs === 4200 && hist[0].tokS === 23.9, 'history fields wrong');
    assert(hist[0].actuals.gpu_offload.actual === '41/41 layers', 'history actuals not parsed');
    assert(hist[0].vramEstimateMb === 12000 && hist[0].vramActualMb === 11800,
      'estimate-vs-actual delta not in history');
    // The drift flag is judged in main against the estimator's own tolerance
    // (2026-09-05): 12000 vs 11800 is 1.7%, well inside it.
    assert(hist[0].vramDriftWarn === false, `vramDriftWarn should be false for a 1.7% miss: ${hist[0].vramDriftWarn}`);
    ok('run history (estimate-vs-actual persisted)');

    // sidebar sort/filter data (2026-07-21): size + MoE ride the list via the
    // models-table join. A never-scanned model must read as UNKNOWN (null),
    // never as 0 bytes / non-MoE.
    let listed = profiles.listProfiles().find((x) => x.id === saved.id);
    assert(listed.sizeBytes === null, `unscanned model sizeBytes should be null: ${listed.sizeBytes}`);
    assert(listed.isMoE === null, `unscanned model isMoE should be null: ${listed.isMoE}`);
    db.prepare('INSERT INTO models (path, metadata_json, last_scanned) VALUES (?, ?, ?)')
      .run('C:\\models\\test.gguf', JSON.stringify({ sizeBytes: 17179869184, isMoE: true }), new Date().toISOString());
    ok('unscanned model reads unknown, not zero');

    // survives restart: close + reopen the DB (fresh connection, same file)
    dbMod.close();
    dbMod.getDb();
    const again = profiles.listProfiles();
    assert(again.some((x) => x.name === 'smoke profile'), 'profile did not survive DB reopen');
    ok('profile survives restart');

    // profile card surfacing (2026-07-21): last observed tok/s rides the list;
    // a profile with no measured runs shows null, not 0.
    const withSpeed = again.find((x) => x.name === 'smoke profile');
    assert(withSpeed.lastTokS === 23.9, `lastTokS wrong: ${withSpeed.lastTokS}`);
    const noRuns = again.find((x) => x.id === dup.id);
    assert(noRuns.lastTokS === null, `no-runs profile lastTokS should be null: ${noRuns.lastTokS}`);
    ok('last tok/s on profile list');

    // applied-sweep winner surfacing (2026-07-23): sweep candidate runs stay
    // excluded from the card number — until their sweep is APPLIED, at which
    // point the winner's measured tok/s is what the profile now launches with.
    // Undo (applied_at cleared) must revert the card to the pre-sweep number.
    const db2 = dbMod.getDb();
    const sweepRow = db2.prepare(`
      INSERT INTO sweeps (profile_id, knob_flag, status, started_at, ended_at)
      VALUES (?, '--n-cpu-moe', 'done', ?, ?)
    `).run(saved.id, new Date(Date.now() - 30000).toISOString(), new Date().toISOString());
    const winnerRun = db2.prepare(`
      INSERT INTO runs (profile_id, sweep_id, started_at, ended_at, exit_code, port, status, tok_s)
      VALUES (?, ?, ?, ?, 0, 50001, 'stopped', 99.1)
    `).run(saved.id, sweepRow.lastInsertRowid,
           new Date(Date.now() - 20000).toISOString(), new Date().toISOString());
    db2.prepare('UPDATE sweeps SET winner_run_id = ? WHERE id = ?')
      .run(winnerRun.lastInsertRowid, sweepRow.lastInsertRowid);

    let card = profiles.listProfiles().find((x) => x.id === saved.id);
    assert(card.lastTokS === 23.9, `unapplied sweep winner must not surface: ${card.lastTokS}`);
    db2.prepare('UPDATE sweeps SET applied_at = ? WHERE id = ?')
      .run(new Date().toISOString(), sweepRow.lastInsertRowid);
    card = profiles.listProfiles().find((x) => x.id === saved.id);
    assert(card.lastTokS === 99.1, `applied sweep winner should surface: ${card.lastTokS}`);
    db2.prepare('UPDATE sweeps SET applied_at = NULL WHERE id = ?').run(sweepRow.lastInsertRowid);
    card = profiles.listProfiles().find((x) => x.id === saved.id);
    assert(card.lastTokS === 23.9, `undo should revert the card number: ${card.lastTokS}`);
    ok('applied sweep winner tok/s surfaces; undo reverts');

    // after the model IS scanned, size + MoE surface on the list
    assert(withSpeed.sizeBytes === 17179869184, `sizeBytes from models join wrong: ${withSpeed.sizeBytes}`);
    assert(withSpeed.isMoE === true, `isMoE from models join wrong: ${withSpeed.isMoE}`);
    ok('size + MoE on profile list (models join)');

    // missing files (2026-08-26): models are deleted in LM Studio, the profile
    // stays behind, and the first sign used to be a launch failure. The list
    // checks the model / drafter / mmproj paths against the disk. A never-
    // scanned but PRESENT file is not missing; a present model with a vanished
    // drafter flags the drafter; the flags name the role, the paths the file.
    {
      const fsm = require('node:fs');
      const gone = profiles.listProfiles().find((x) => x.id === saved.id);
      assert(Array.isArray(gone.missingFiles) && gone.missingFiles.length === 1
        && gone.missingFiles[0].flag === '--model' && gone.missingFiles[0].path === 'C:\\models\\test.gguf',
        `vanished model not flagged: ${JSON.stringify(gone.missingFiles)}`);
      const realModel = path.join(app.getPath('userData'), 'm10-present.gguf');
      fsm.writeFileSync(realModel, 'not a real gguf, only its existence matters here');
      const present = await profiles.saveProfile({
        name: 'm10 present', buildId: b.id,
        args: { '--model': realModel, '--ctx-size': '4096' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      assert(present.ok, `present save failed: ${JSON.stringify(present)}`);
      const listedPresent = profiles.listProfiles().find((x) => x.id === present.id);
      assert(listedPresent.missingFiles.length === 0, `present model flagged missing: ${JSON.stringify(listedPresent.missingFiles)}`);
      const halfGone = await profiles.saveProfile({
        name: 'm10 drafter gone', buildId: b.id,
        args: { '--model': realModel, '--model-draft': 'C:\\models\\gone-assistant.gguf', '--mmproj': 'C:\\models\\gone-mmproj.gguf', '--ctx-size': '4096' },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      assert(halfGone.ok, `half-gone save failed: ${JSON.stringify(halfGone)}`);
      const listedHalf = profiles.listProfiles().find((x) => x.id === halfGone.id);
      const flags = listedHalf.missingFiles.map((m) => m.flag).sort();
      assert(flags.join(',') === '--mmproj,--model-draft', `drafter/mmproj gone: flagged ${JSON.stringify(listedHalf.missingFiles)}`);
      assert(profiles.getProfile(halfGone.id, null).missingFiles.length === 2, 'getProfile does not carry missingFiles');
      ok('missing files: vanished model / drafter / mmproj flagged by role, present files not');
    }

    // --- new-profile loadout (2026-07-27) -------------------------------------
    // Seeded until the user saves their own, resolved against the ACTIVE build so
    // a loadout can never inject a flag this llama.cpp lacks into every profile.
    const seeded = profiles.getProfileDefaults();
    assert(seeded.isSeed === true, 'a fresh install should report the loadout as the seed');
    assert(seeded.args['--n-gpu-layers'] === '99' && seeded.args['--flash-attn'] === 'on',
      `seed loadout wrong: ${JSON.stringify(seeded.args)}`);
    // A 4-bit KV cache costs quality, and nobody on a fresh install asked for
    // it (3.5.5, review C5). Not "only these flags": a loadout a
    // user saved keeps whatever they put in it, below.
    assert(!Object.keys(seeded.args).some((k) => /cache-type/.test(k)), `a fresh install's first profile quantizes the KV cache: ${JSON.stringify(seeded.args)}`);

    // Against a registry: unknown and retired flags drop, and say why.
    const fakeRegistry = [
      { name: '--n-gpu-layers', aliases: ['-ngl', '--n-gpu-layers'], valueType: 'int' },
      { name: '--flash-attn', aliases: ['-fa', '--flash-attn'], valueType: 'enum' },
      { name: '--cache-type-k', aliases: ['-ctk', '--cache-type-k'], valueType: 'enum' },
      { name: '--cache-type-v', aliases: ['-ctv', '--cache-type-v'], valueType: 'enum' },
      // present but retired, and --reasoning absent entirely (older builds)
      { name: '--draft-max', aliases: ['--draft-max'], valueType: 'int', removed: true },
    ];
    const resolved = profiles.getProfileDefaults(fakeRegistry);
    assert(resolved.args['--reasoning'] === undefined, 'a flag missing from the build leaked into the loadout');
    assert(resolved.dropped.some((d) => d.name === '--reasoning' && /not in this build/.test(d.reason)),
      `drop not reported: ${JSON.stringify(resolved.dropped)}`);
    assert(resolved.args['--n-gpu-layers'] === '99', 'available flags must survive the filter');
    ok('loadout resolves against the build, reporting what it dropped');

    // Capture path: model identity, ports and PATH-typed flags never persist.
    const captured = profiles.setProfileDefaults({
      '--model': 'M:/models/whatever.gguf',
      '--mmproj': 'M:/models/mmproj.gguf',
      '--port': '8080',
      '--n-gpu-layers': '99',
      '--ctx-size': '32768',
      '--cache-type-k': 'q4_0',
      '--draft-max': '4',
    }, [...fakeRegistry, { name: '--mmproj', aliases: ['--mmproj'], valueType: 'path' },
        { name: '--ctx-size', aliases: ['-c', '--ctx-size'], valueType: 'int' }]);
    assert(captured.ok, 'capture failed');
    assert(captured.args['--model'] === undefined && captured.args['--mmproj'] === undefined,
      `model/path flags leaked into the loadout: ${JSON.stringify(captured.args)}`);
    assert(captured.args['--port'] === undefined, 'port leaked into the loadout');
    assert(captured.args['--draft-max'] === undefined, 'a retired flag was captured into the loadout');
    assert(captured.args['--ctx-size'] === '32768' && captured.args['--n-gpu-layers'] === '99',
      `real settings dropped: ${JSON.stringify(captured.args)}`);
    assert(profiles.getProfileDefaults().isSeed === false, 'saved loadout still reports as the seed');
    assert(profiles.getProfileDefaults().args['--cache-type-k'] === 'q4_0', 'a saved loadout lost its cache type');
    profiles.resetProfileDefaults();
    assert(profiles.getProfileDefaults().args['--flash-attn'] === 'on', 'reset did not restore the seed');
    ok('loadout capture strips model/paths/ports/retired; reset restores');

    // --- auto-name collisions (2026-07-27) ------------------------------------
    // Naming from the model filename makes duplicate names ordinary, so the
    // UNIQUE constraint must be handled, not thrown across IPC (lessons #14).
    const takenName = profiles.getProfile(saved.id).name;
    const nextName = profiles.uniqueProfileName(takenName);
    assert(nextName === `${takenName} 2`, `uniqueProfileName wrong: ${nextName}`);
    assert(profiles.uniqueProfileName(takenName, { excludeId: saved.id }) === takenName,
      'renaming a profile to its own name should not be treated as taken');
    const dupNameSave = await profiles.saveProfile({ name: takenName, buildId: b.id, args: {} });
    assert(dupNameSave.ok === false && dupNameSave.reason === 'name-taken',
      `duplicate name should return a reason, not throw: ${JSON.stringify(dupNameSave)}`);
    assert(/already exists/i.test(dupNameSave.message || ''), 'name-taken carries no readable message');
    ok('duplicate profile name returns name-taken (never an unhandled throw)');

    // delete cascades nothing weird
    profiles.deleteProfile(dup.id);
    assert(!profiles.listProfiles().some((x) => x.id === dup.id), 'delete failed');
    ok('delete');

    // --- the --load-mode convert (2026-09-06) --------------------------------
    // The eight shapes found in real profiles that day,
    // seeded on a build that HAS --load-mode: planned, applied, backed up,
    // read back. Then a profile authored on the gates' default build, which
    // predates the flag, is left alone with a reason. Both branches run here
    // (lesson #46: a leg on the default build alone proves only the skip).
    {
      const loadMode = require('../src/main/load-mode');
      const reg = require('../src/main/flag-registry');
      const fsb = require('node:fs');
      const { newest } = findLlamaBuilds();
      const bNew = newest ? (await builds.registerBuild(newest)).build : null;
      const lm = bNew ? (await reg.ensureRegistry(bNew.id)).flags.find((f) => f.aliases.includes('--load-mode')) : null;
      const MODEL = 'C:\\models\\test.gguf';
      const seed = async (name, buildId, flags) => {
        const args = { '--model': MODEL, '--ctx-size': '4096', ...flags };
        const order = Object.keys(args).map((n) => ({ kind: 'flag', name: n }));
        const boolAliases = flags['--mmap'] === false ? { '--mmap': '--no-mmap' } : {};
        const r = await profiles.saveProfile({ name, buildId, args, order, boolAliases, unrecognized: [], restartOnCrash: false });
        assert(r.ok, `seed ${name}: ${JSON.stringify(r)}`);
        return r.id;
      };
      // A profile on a build that predates the flag is skipped with a reason.
      // The default build is the newest installed one and has the flag, so the
      // leg seeds on the old build (b5857, SINDRI_SMOKE_LLAMA_OLD) when there is
      // one; without it the profile is converted like the rest.
      const bPre = old ? (await builds.registerBuild(old)).build : b;
      const defaultHasLm = (await reg.ensureRegistry(bPre.id)).flags.some((f) => f.aliases.includes('--load-mode'));
      const idOld = await seed('lm predates', bPre.id, { '--mmap': true, '--mlock': true });
      let plan = await loadMode.planConvert();
      const rowOld = plan.rows.find((r) => r.id === idOld);
      assert(rowOld, 'the predates profile is missing from the plan');
      if (!defaultHasLm) {
        assert(rowOld.action === 'skip' && /predates --load-mode/.test(rowOld.reason) && rowOld.reason.includes(bPre.version),
          `predates branch: ${JSON.stringify(rowOld)}`);
        assert(rowOld.from.join(' ') === '--mmap --mlock', `from spelling: ${JSON.stringify(rowOld.from)}`);
        ok(`convert leaves a profile on ${bPre.version} alone, and says the build predates --load-mode`);
      } else {
        skip('the --load-mode convert leaves a profile alone whose build predates the flag', 'needs a build older than b10107; SINDRI_SMOKE_LLAMA_OLD names one');
      }

      if (lm && Array.isArray(lm.enumValues) && lm.enumValues.includes('mmap+mlock')) {
        // [tag, stored flags, expected action, expected value, index of --load-mode in the order]
        const SHAPES = [
          ['pair', { '--mmap': true, '--mlock': true }, 'set', 'mmap+mlock'],
          ['nommap-mlock', { '--mmap': false, '--mlock': true }, 'set', 'mlock'],
          ['mlock', { '--mlock': true }, 'set', 'mlock'],
          ['mmap', { '--mmap': true }, 'set', 'mmap'],
          ['nommap', { '--mmap': false, '--mlock': false }, 'set', 'none'],
          ['mmap-nomlock', { '--mmap': true, '--mlock': false }, 'set', 'mmap'],
          ['stale-false', { '--mlock': false }, 'clear', null],
          ['already', { '--load-mode': 'none', '--mmap': true }, 'keep', 'none'],
        ];
        const ids = {};
        for (const [tag, flags] of SHAPES) ids[tag] = await seed(`lm ${tag}`, bNew.id, flags);
        const clean = await seed('lm clean', bNew.id, { '--load-mode': 'auto' });
        // The plan must read the build's help, not the raw cache: a stale cache
        // (parser bump, never re-ensured) has --load-mode with no value list.
        dbMod.getDb().prepare('UPDATE flag_registry SET enum_values_json = NULL, value_type = ? WHERE build_id = ? AND name = ?')
          .run('string', bNew.id, '--load-mode');
        dbMod.getDb().prepare('DELETE FROM settings WHERE key = ?').run(`registry_parser_version:${bNew.id}`);
        plan = await loadMode.planConvert();
        assert(!plan.rows.some((r) => r.id === clean), 'a profile with only --load-mode must not be in the plan');
        for (const [tag, , action, to] of SHAPES) {
          const row = plan.rows.find((r) => r.id === ids[tag]);
          assert(row && row.action === action && row.to === to && row.buildId === bNew.id,
            `plan ${tag}: ${JSON.stringify(row)}`);
        }
        assert(plan.actionable === 8 + (defaultHasLm ? 1 : 0), `actionable: ${plan.actionable}`);
        const fromNm = plan.rows.find((r) => r.id === ids['nommap-mlock']).from.join(' ');
        assert(fromNm === '--no-mmap --mlock', `from must spell the negative alias, in argv order: ${fromNm}`);
        // Which path spelled it: the registry's negative alias while the build
        // still lists --mmap, the pasted alias once it does not (b10893+).
        const newHasOld = (await reg.ensureRegistry(bNew.id)).flags.some((f) => f.name === '--mmap');
        ok(`plan: eight corpus shapes mapped on ${bNew.version} (${lm.enumValues.join('/')}); old flags ${newHasOld ? 'still listed — spelled from the registry' : 'gone from --help — spelled from the pasted alias'}`);

        const applied = await loadMode.applyConvert();
        assert(applied.ok && applied.failed === 0 && applied.changed === plan.actionable,
          `apply: ${JSON.stringify({ ok: applied.ok, changed: applied.changed, failed: applied.failed })}`);
        assert(applied.backupPath && fsb.existsSync(applied.backupPath), `no backup at ${applied.backupPath}`);
        const backup = JSON.parse(fsb.readFileSync(applied.backupPath, 'utf8'));
        assert(backup.profiles.length === plan.actionable, `backup holds ${backup.profiles.length} profiles`);
        const bp = backup.profiles.find((x) => x.id === ids.pair);
        assert(bp && bp.args['--mmap'] === true && bp.args['--mlock'] === true && bp.args['--load-mode'] === undefined,
          `backup holds the OLD shape: ${JSON.stringify(bp)}`);
        assert(path.dirname(applied.backupPath) === path.join(app.getPath('userData'), 'backups'), `backup dir: ${applied.backupPath}`);

        const pair = profiles.getProfile(ids.pair);
        assert(pair.args['--load-mode'] === 'mmap+mlock' && pair.args['--mmap'] === undefined && pair.args['--mlock'] === undefined,
          `pair after: ${JSON.stringify(pair.args)}`);
        // --load-mode takes --mmap's place in the pasted order; --mlock's entry goes.
        assert(pair.order.map((e) => e.name).join(' ') === '--model --ctx-size --load-mode',
          `pair order after: ${JSON.stringify(pair.order)}`);
        const nm = profiles.getProfile(ids['nommap-mlock']);
        assert(nm.args['--load-mode'] === 'mlock' && nm.boolAliases['--mmap'] === undefined,
          `no-mmap alias must go with the flag: ${JSON.stringify(nm.boolAliases)}`);
        const stale = profiles.getProfile(ids['stale-false']);
        assert(stale.args['--mlock'] === undefined && stale.args['--load-mode'] === undefined,
          `stale-false after: ${JSON.stringify(stale.args)}`);
        const already = profiles.getProfile(ids.already);
        assert(already.args['--load-mode'] === 'none' && already.args['--mmap'] === undefined,
          `already after: ${JSON.stringify(already.args)}`);
        assert(profiles.getProfile(ids.pair).args['--ctx-size'] === '4096', 'the other args must survive');
        if (!defaultHasLm) {
          const untouched = profiles.getProfile(idOld);
          assert(untouched.args['--mmap'] === true && untouched.args['--mlock'] === true, 'the predates profile must not change');
        }
        const replan = await loadMode.planConvert();
        assert(replan.actionable === 0, `second plan still actionable: ${JSON.stringify(replan.rows.filter((r) => r.action !== 'skip'))}`);
        assert(defaultHasLm || replan.rows.some((r) => r.id === idOld && r.action === 'skip'), 'the skip must still be listed');
        ok('apply: backup written first, eight profiles rewritten and read back, second plan empty');
      } else {
        skip('the --load-mode convert rewrites eight shapes of old flags', 'needs a build that has mmap+mlock, b10152 or later');
      }
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
