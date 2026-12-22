'use strict';
// S3 gate — winner-to-profile + snapshot/restore, on completion AND on abort.
// Real CPU model: a resident "user model" (proxy enabled) must be preempted for
// the sweep and be back — with the proxy — when it finishes; cancel mid-sweep
// restores the same way. Apply writes the winner into the profile with an undo.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, requireBuild, requireModel } = require('./_smoke-helpers');
const { freePort, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('S3');

app.whenReady().then(async () => {
  try {
    const { getDb, getSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');
    const sweep = require('../src/main/sweep');

    const model = requireModel(); // a real server: a stand-in proves nothing here
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const userProf = await profiles.saveProfile({
      name: 's3-user-model', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      proxyEnabled: true, proxyRoute: 's3-user',
    });
    const target = await profiles.saveProfile({
      name: 's3-sweep-target', buildId: build.id,
      args: { '--model': model, '--ctx-size': '640', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
    });

    const live = () => supervisor.listActive().filter((r) => ['spawning', 'loading', 'running'].includes(r.state));

    // The user's working state: model resident, proxy on.
    const started = await supervisor.startProfile(userProf.id, {});
    assert(started.ok, `user model failed to start: ${JSON.stringify(started)}`);
    await waitFor(() => live().some((r) => r.runId === started.runId && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model running' });
    const port = await freePort(4692);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });
    ok('user state up: model resident, proxy listening');

    const deps = { ...sweep.defaultDeps, vramUsed: async () => 1000, vramTotal: async () => 16384 };

    // --- full sweep: snapshot, run, restore ---
    const res = await sweep.startSweep(target.id, { candidates: [0, 1] }, deps);
    assert(res.ok, `startSweep refused: ${JSON.stringify(res)}`);
    await sweep.waitForSweepEnd();

    const row = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
    assert(row.status === 'done' && row.winner_run_id != null, `sweep not done-with-winner: ${row.status} (${row.note})`);
    const prior = JSON.parse(row.prior_state_json);
    assert(prior.proxyEnabled === '1' && prior.residentProfileIds.includes(userProf.id),
      `snapshot wrong: ${row.prior_state_json}`);
    const userRun = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(started.runId);
    assert(userRun.stop_reason === 'sweep-snapshot', `user model stop_reason ${userRun.stop_reason}`);
    ok('snapshot recorded; user model preempted with stop_reason=sweep-snapshot');

    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored' });
    assert(getSetting('proxy_enabled', '0') === '1', 'proxy_enabled setting not restored');
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening again' });
    ok('restore: user model resident again, proxy setting + listener back');

    // --- apply + undo ---
    const before = profiles.getProfile(target.id);
    const applied = await sweep.applySweep(res.sweepId);
    assert(applied.ok, `apply failed: ${JSON.stringify(applied)}`);
    const after = profiles.getProfile(target.id);
    const winnerArgs = JSON.parse(getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(row.winner_run_id).args_json);
    assert(after.args['--n-gpu-layers'] === winnerArgs['--n-gpu-layers'],
      `profile knob ${after.args['--n-gpu-layers']} != winner ${winnerArgs['--n-gpu-layers']}`);
    const rowApplied = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId);
    assert(rowApplied.applied_at != null, 'applied_at not set');
    assert(JSON.parse(rowApplied.prior_args_json)['--n-gpu-layers'] === before.args['--n-gpu-layers'],
      'prior_args_json does not hold the pre-apply args');
    const reverted = await sweep.revertSweep(res.sweepId);
    assert(reverted.ok, `revert failed: ${JSON.stringify(reverted)}`);
    const back = profiles.getProfile(target.id);
    assert(back.args['--n-gpu-layers'] === before.args['--n-gpu-layers'], 'revert did not restore args');
    assert(getDb().prepare('SELECT applied_at FROM sweeps WHERE id = ?').get(res.sweepId).applied_at == null,
      'applied_at not cleared on revert');
    ok('apply wrote the winner into the profile; undo restored it');

    // --- abort path: cancel mid-candidate, state restored again ---
    const res2 = await sweep.startSweep(target.id, { candidates: [0, 1] }, deps);
    assert(res2.ok, `second startSweep refused: ${JSON.stringify(res2)}`);
    await waitFor(() => {
      const p = sweep.progressPayload();
      return p.candidates && p.candidates.some((c) => ['loading', 'warmup', 'measuring'].includes(c.state));
    }, { timeoutMs: 120_000, what: 'a candidate mid-flight' });
    const cancelRes = sweep.cancelSweep();
    assert(cancelRes.ok, `cancel refused: ${JSON.stringify(cancelRes)}`);
    await sweep.waitForSweepEnd();

    const row2 = getDb().prepare('SELECT * FROM sweeps WHERE id = ?').get(res2.sweepId);
    assert(row2.status === 'cancelled', `aborted sweep status ${row2.status}`);
    const candRuns = getDb().prepare('SELECT * FROM runs WHERE sweep_id = ?').all(res2.sweepId);
    for (const r of candRuns) {
      assert(r.ended_at != null, `candidate run ${r.id} not terminal after cancel`);
    }
    await waitFor(() => live().some((r) => r.profileId === userProf.id && r.state === 'running'),
      { timeoutMs: 120_000, what: 'user model restored after abort' });
    assert(live().every((r) => r.profileId === userProf.id), 'a candidate is still resident after cancel');
    assert(getSetting('proxy_enabled', '0') === '1', 'proxy setting not restored after abort');
    ok('cancel mid-candidate: sweep cancelled, no candidate resident, user state restored');

    await supervisor.stopAll('smoke-done');
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    try { require('../src/main/proxy').setConfig({ enabled: false }); } catch { }
    fail(e.stack || String(e));
  }
});
