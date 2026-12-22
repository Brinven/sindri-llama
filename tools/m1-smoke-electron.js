'use strict';
// M1 gate: register two real llama.cpp builds, both versions read correctly.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, skip, requireBuild } = require('./_smoke-helpers');

setupSmokeEnv('M1');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');

    const { current, old } = requireBuild();

    const r1 = await builds.registerBuild(current);
    assert(r1.ok, `register current failed: ${r1.error}`);
    assert(Number.isInteger(r1.build.build_number) && r1.build.build_number > 0, `bad build_number: ${r1.build.build_number}`);
    assert(/^\d+ \([0-9a-f]+\)$/.test(r1.build.version), `bad version string: ${r1.build.version}`);
    ok(`current build b${r1.build.build_number}`);

    if (old) {
      const r2 = await builds.registerBuild(old);
      assert(r2.ok, `register old failed: ${r2.error}`);
      assert(r2.build.build_number !== r1.build.build_number, 'both builds report the same number?');
      ok(`old build b${r2.build.build_number}`);
      assert(builds.listBuilds().length === 2, 'expected 2 registered builds');
    } else {
      skip('two builds registered, their order, and which one a launch falls back to', 'needs a second llama.cpp build; SINDRI_SMOKE_LLAMA_OLD names one');
    }

    // Re-probe path (app-start behavior)
    const { changed, missing } = await builds.refreshAll();
    assert(missing.length === 0, `refreshAll reports missing builds: ${JSON.stringify(missing)}`);
    assert(changed.length === 0, 'refreshAll reports version changes on immediate re-probe');
    ok('refreshAll stable');

    // Regression (2026-07-19): list order must be deterministic (newest build
    // first), NOT last_seen — per-startup re-stamps made the renderer's default
    // active build rotate across restarts.
    if (old) {
      const order = builds.listBuilds().map((b) => b.buildNumber);
      const sorted = [...order].sort((a, b) => b - a);
      assert(JSON.stringify(order) === JSON.stringify(sorted), `build order not by build_number desc: ${order}`);
      await builds.refreshAll();
      assert(JSON.stringify(builds.listBuilds().map((b) => b.buildNumber)) === JSON.stringify(sorted),
        'build order changed after a second refresh');
      ok('deterministic build ordering across refreshes');

      // The launch's fallback (2026-09-06): a profile whose authored build is
      // gone spawns on the build most recently seen — and refreshAll has just
      // stamped every build with ONE last_seen, so the tie must break on the
      // build number, not the rowid (which is the oldest registration).
      const stamps = builds.listBuilds().map((b) => builds.getBuild(b.id).last_seen);
      assert(new Set(stamps).size === 1, `refreshAll should stamp every build alike: ${stamps.join(' ')}`);
      const fallback = builds.resolveForProfile({ build_id_authored: null });
      const gone = builds.resolveForProfile({ build_id_authored: 999999 });
      assert(fallback && fallback.build_number === sorted[0] && gone && gone.build_number === sorted[0],
        `fallback build should be the newest (b${sorted[0]}): got b${fallback && fallback.build_number} / b${gone && gone.build_number}`);
      ok(`launch fallback resolves to the newest build on a last_seen tie (b${sorted[0]})`);
    }

    // Bad path is rejected, not crashed on
    const bad = await builds.registerBuild('C:\\definitely\\not\\here\\llama-server.exe');
    assert(!bad.ok, 'registering a nonexistent exe should fail');
    ok('bad path rejected');

    // Regression (field report 2026-07-27): removing a build that any profile
    // was authored against threw SQLITE_CONSTRAINT_FOREIGNKEY. Builds with zero
    // profiles deleted fine, which is why it read as random. Schema v6 makes the
    // FK ON DELETE SET NULL and keeps the version string on the profile, so the
    // removal succeeds without destroying provenance. Runs last: it deletes.
    const profiles = require('../src/main/profiles');
    const victim = (await builds.registerBuild(old || current)).build;
    const saved = await profiles.saveProfile({
      name: 'fk-regression', buildId: victim.id,
      args: { '--model': 'C:\\models\\fk.gguf' },
      order: [], boolAliases: {}, unrecognized: [],
    });
    assert(saved.ok, 'profile save failed');
    assert(profiles.getProfile(saved.id).buildVersion === victim.version,
      'authored version string not stamped on save');

    const usage = builds.buildUsage(victim.id);
    assert(usage.ok && usage.profiles.some((p) => p.name === 'fk-regression'),
      'buildUsage did not report the dependent profile');
    ok('buildUsage reports dependent profiles');

    // The parser-version stamp is a settings row the FK cascade cannot reach;
    // it must go with the build, and a live build's stamp must stay.
    const dbMod = require('../src/main/db');
    const stampKey = (id) => `registry_parser_version:${id}`;
    const keeper = builds.listBuilds().find((b) => b.id !== victim.id);
    dbMod.setSetting(stampKey(victim.id), 3);
    dbMod.setSetting(stampKey(999999), 3); // a stamp orphaned by an earlier removal
    if (keeper) dbMod.setSetting(stampKey(keeper.id), 3);

    const rm = builds.removeBuild(victim.id); // <- this is what used to throw
    assert(rm.ok, `removeBuild failed: ${rm.reason}`);
    const stamps = dbMod.getDb().prepare("SELECT key FROM settings WHERE key LIKE 'registry_parser_version:%'").all().map((r) => r.key);
    assert(!stamps.includes(stampKey(victim.id)), 'the removed build left its parser stamp behind');
    assert(!stamps.includes(stampKey(999999)), 'an already-orphaned parser stamp was not pruned');
    assert(!keeper || stamps.includes(stampKey(keeper.id)), 'a registered build lost its parser stamp');
    ok('removing a build removes its parser stamp and any orphaned ones; live stamps stay');
    assert(rm.clearedProfiles.includes('fk-regression'),
      `removeBuild did not report the cleared profile: ${JSON.stringify(rm.clearedProfiles)}`);
    assert(!builds.getBuild(victim.id), 'build row survived removal');

    const after = profiles.getProfile(saved.id);
    assert(after, 'profile was deleted along with the build');
    assert(after.buildId === null, `authored build id not nulled: ${after.buildId}`);
    assert(after.buildVersion === victim.version, `provenance lost: ${after.buildVersion}`);
    assert(after.buildRemoved === true, 'buildRemoved flag not set on the shaped profile');
    assert(after.args['--model'] === 'C:\\models\\fk.gguf', 'profile args damaged by the removal');
    ok('build with dependent profiles removes cleanly, provenance kept');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
