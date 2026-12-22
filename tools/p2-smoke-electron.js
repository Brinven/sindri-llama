'use strict';
// P2 gate — the substance and the pain: on-demand spin-up + exclusive swap.
// Alternate requests between two routes: both answer, only one backend resident
// at a time, and an in-flight stream survives a swap request arriving behind it.
// Streaming clients waiting on a load get ": sindri-loading" heartbeats (PD-6).
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, skip, requireBuild, requireModel, envFile } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('P2');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');

    const model = requireModel(); // a real server: a stand-in proves nothing here
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const mk = (name, route, ctx) => profiles.saveProfile({
      name, buildId: build.id,
      args: { '--model': model, '--ctx-size': ctx, '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: route,
    });
    const pa = await mk('p2-alpha', 'alpha', '512');
    const pb = await mk('p2-beta', 'beta', '768');

    const port = await freePort(4684);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    const resident = () => supervisor.listActive().filter((r) => ['spawning', 'loading', 'running'].includes(r.state));
    const chat = (route, extra = {}) => ({
      model: route, temperature: 0, max_tokens: 12,
      messages: [{ role: 'user', content: 'Say hi.' }], ...extra,
    });

    // --- cold start: nothing resident, request spins alpha up ---
    assert(resident().length === 0, 'backends resident before any request');
    const r1 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('alpha') });
    assert(r1.status === 200 && r1.json.choices, `cold-start request failed: ${r1.text.slice(0, 300)}`);
    let res1 = resident();
    assert(res1.length === 1 && res1[0].profileId === pa.id, `expected only alpha resident: ${JSON.stringify(res1.map(r => r.profileName))}`);
    ok('cold start: request spun the backend up, answered after health gate');

    // --- swap: request for beta stops alpha, starts beta, exactly one resident ---
    const r2 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('beta') });
    assert(r2.status === 200 && r2.json.choices, `swap request failed: ${r2.text.slice(0, 300)}`);
    let res2 = resident();
    assert(res2.length === 1 && res2[0].profileId === pb.id, `expected only beta resident: ${JSON.stringify(res2.map(r => r.profileName))}`);
    const alphaRun = getDb().prepare('SELECT * FROM runs WHERE profile_id = ? ORDER BY id DESC LIMIT 1').get(pa.id);
    assert(alphaRun.stop_reason === 'exclusive-preempt', `alpha not preempted cleanly: ${alphaRun.stop_reason}`);
    ok('exclusive swap: beta resident, alpha preempted, exactly one at a time');

    // --- in-flight survival: a running stream on beta finishes BEFORE the swap
    //     to alpha happens; the queued alpha client gets loading heartbeats ---
    let firstData = null;
    const streamP = httpStream(port, '/v1/chat/completions',
      chat('beta', { max_tokens: 160, stream: true, messages: [{ role: 'user', content: 'Count from one to fifty in words.' }] }),
      { onChunk: (c) => { if (!firstData && c.text.includes('data:')) firstData = c.t; } });

    await waitFor(() => firstData, { timeoutMs: 60_000, what: 'first stream chunk' });
    const queuedP = httpStream(port, '/v1/chat/completions', chat('alpha', { stream: true }));

    const streamRes = await streamP;
    const queuedRes = await queuedP;

    assert(/data: \[DONE\]/.test(streamRes.text) && !/sindri_proxy_error/.test(streamRes.text),
      `in-flight stream did not finish cleanly: ${streamRes.text.slice(-300)}`);
    const queuedFirstData = queuedRes.chunks.find((c) => c.text.includes('data:'));
    assert(queuedFirstData && queuedFirstData.t >= streamRes.endedAt - 250,
      `queued request got data BEFORE the in-flight stream ended (swap killed it?): queued@${queuedFirstData && queuedFirstData.t} vs streamEnd@${streamRes.endedAt}`);
    assert(/: sindri-loading/.test(queuedRes.text), 'queued streaming client got no loading heartbeat');
    assert(/data: \[DONE\]/.test(queuedRes.text) && !/sindri_proxy_error/.test(queuedRes.text),
      `queued request failed after swap: ${queuedRes.text.slice(-300)}`);
    const res3 = resident();
    assert(res3.length === 1 && res3[0].profileId === pa.id, 'alpha not the sole resident after queued swap');
    ok('in-flight stream survived; queued client heartbeated through the load, then answered');

    // --- companion profile (schema v13): runs BESIDE the chat model -----------
    // The case is an embedder that apps call between chat requests: in
    // exclusive mode each embedding request evicted the chat model and the
    // next chat request evicted the embedder.
    {
      const pg = await profiles.saveProfile({
        name: 'p2-gamma', buildId: build.id,
        args: { '--model': model, '--ctx-size': '640', '--n-gpu-layers': '0' },
        order: null, boolAliases: {}, unrecognized: [],
        restartOnCrash: false, proxyEnabled: true, proxyRoute: 'gamma', companion: true,
      });
      const ids = () => resident().map((r) => r.profileId).sort((a, b) => a - b);
      const same = (a, b) => JSON.stringify(a) === JSON.stringify([...b].sort((x, y) => x - y));

      // alpha is resident. A request for the companion starts it beside alpha.
      const g1 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('gamma') });
      assert(g1.status === 200 && g1.json.choices, `companion request failed: ${g1.text.slice(0, 300)}`);
      assert(same(ids(), [pa.id, pg.id]), `companion must load beside alpha, not instead of it: ${JSON.stringify(resident().map((r) => r.profileName))}`);
      const alphaLive = getDb().prepare('SELECT status FROM runs WHERE profile_id = ? ORDER BY id DESC LIMIT 1').get(pa.id);
      assert(alphaLive.status === 'running', `alpha was disturbed by the companion launch: ${alphaLive.status}`);
      ok('companion: its first request loaded it beside the resident model, which kept running');

      // A swap between chat models leaves the companion alone.
      const g2 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('beta') });
      assert(g2.status === 200, `swap beside a companion failed: ${g2.text.slice(0, 300)}`);
      assert(same(ids(), [pb.id, pg.id]), `after alpha -> beta the companion must still be resident: ${JSON.stringify(resident().map((r) => r.profileName))}`);
      const gammaRuns = getDb().prepare('SELECT COUNT(*) n FROM runs WHERE profile_id = ?').get(pg.id).n;
      assert(gammaRuns === 1, `the companion was restarted by a swap (${gammaRuns} runs)`);
      ok('companion: a chat swap preempted alpha and left the companion on its one run');

      // No model field: the fall-through is the one non-companion backend.
      const before = getDb().prepare("SELECT COUNT(*) n FROM proxy_requests WHERE route = '(passthrough)'").get().n;
      const g3 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: { temperature: 0, max_tokens: 8, messages: [{ role: 'user', content: 'Say hi.' }] } });
      assert(g3.status === 200, `a request with no model field must fall through to the chat model, got ${g3.status}: ${g3.text.slice(0, 200)}`);
      const pt = getDb().prepare("SELECT profile_id FROM proxy_requests WHERE route = '(passthrough)' ORDER BY id DESC LIMIT 1").get();
      const after = getDb().prepare("SELECT COUNT(*) n FROM proxy_requests WHERE route = '(passthrough)'").get().n;
      assert(after === before + 1 && pt.profile_id === pb.id, `the fall-through went to profile ${pt && pt.profile_id}, expected beta ${pb.id}`);
      ok('companion: a request with no model field still falls through to the one chat model');

      // It may not run twice, and it is not swept or tested.
      const runIdOf0 = (pid) => (resident().find((r) => r.profileId === pid) || {}).runId;
      const twice = await supervisor.startProfile(pg.id, { stopActive: true });
      assert(!twice.ok && twice.reason === 'already-running', `a second launch of a resident companion must be refused: ${JSON.stringify(twice)}`);
      const sweep = require('../src/main/sweep');
      const sw = await sweep.startSweep(pg.id);
      assert(!sw.ok && sw.reason === 'companion-profile' && sw.message, `a companion profile must not be swept: ${JSON.stringify(sw)}`);
      const pe = await profiles.saveProfile({
        name: 'p2-embed', buildId: build.id, args: { '--model': model, '--embedding': true },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const se = await sweep.testProfile(pe.id);
      assert(!se.ok && se.reason === 'embedding-profile' && se.message, `an embedding profile must not be tested: ${JSON.stringify(se)}`);
      // The field case (sweep 722): an embedding MODEL saved without the flag.
      // Five candidates answered HTTP 500 and the page blamed the wall.
      const embGguf = makeTestGguf(require('node:path').join(app.getPath('userData'), 'gguf', 'p2-embedder.gguf'), { arch: 'gemma-embedding2', layers: 24, poolingType: 1 });
      const pm = await profiles.saveProfile({
        name: 'p2-embed-noflag', buildId: build.id, args: { '--model': embGguf },
        order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
      });
      const sm = await sweep.startSweep(pm.id);
      assert(!sm.ok && sm.reason === 'embedding-profile' && /embedding model/.test(sm.message), `an embedding model without the flag must not be swept: ${JSON.stringify(sm)}`);
      assert(same(ids(), [pb.id, pg.id]), 'a refused launch, sweep or test changed what is resident');
      ok('companion: a second launch, a sweep of it and a test of an embedding profile are refused with a reason');

      // The boot race (2026-10-23, two embeddinggemma-2 runs 244 ms apart):
      // launches that overlap, before either is resident, must still give one
      // run. Two direct launches, then a launch racing a proxy request.
      const gammaLive = () => getDb().prepare("SELECT COUNT(*) n FROM runs WHERE profile_id = ? AND ended_at IS NULL").get(pg.id).n;
      await supervisor.stopRun(runIdOf0(pg.id), 'smoke-race');
      const [ra, rb] = await Promise.all([supervisor.startProfile(pg.id, {}), supervisor.startProfile(pg.id, {})]);
      const won = [ra, rb].filter((r) => r.ok);
      const lost = [ra, rb].filter((r) => !r.ok);
      assert(won.length === 1 && lost.length === 1 && lost[0].reason === 'already-running' && lost[0].runId === won[0].runId,
        `two overlapping launches of a companion must give one run: ${JSON.stringify([ra, rb])}`);
      assert(gammaLive() === 1, `overlapping launches left ${gammaLive()} live companion runs`);
      await waitFor(() => resident().some((r) => r.profileId === pg.id && r.state === 'running'), { timeoutMs: 60_000, what: 'raced companion running' });
      await supervisor.stopRun(runIdOf0(pg.id), 'smoke-race');
      const [rc, gr] = await Promise.all([
        supervisor.startProfile(pg.id, {}),
        httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('gamma') }),
      ]);
      assert(gr.status === 200, `a request racing the companion's launch must be answered, got ${gr.status}: ${gr.text.slice(0, 300)} (launch: ${JSON.stringify(rc)})`);
      assert(gammaLive() === 1, `a launch racing a proxy request left ${gammaLive()} live companion runs`);
      assert(same(ids(), [pb.id, pg.id]), `after the race the companion must be resident once beside beta: ${JSON.stringify(resident().map((r) => r.profileName))}`);
      ok('companion: overlapping launches, and a launch racing a proxy request, give one run');

      // A sweep's snapshot leaves it loaded (its VRAM is part of the baseline),
      // takes the chat model, and puts the chat model back.
      const residency = require('../src/main/residency');
      const prior = await residency.takeSnapshot({ stopReason: 'smoke-snapshot' });
      assert(same(prior.residentProfileIds, [pb.id]), `the snapshot must own the chat model only: ${JSON.stringify(prior)}`);
      assert(!('companionProfileIds' in prior), `a default snapshot row must keep its v2 shape: ${JSON.stringify(prior)}`);
      assert(same(ids(), [pg.id]), `the snapshot must leave the companion resident: ${JSON.stringify(resident().map((r) => r.profileName))}`);
      const note = await residency.restoreSnapshot(prior);
      assert(note === null, `restore failed: ${note}`);
      await waitFor(() => resident().filter((r) => r.state === 'running').length === 2, { timeoutMs: 60_000, what: 'beta restored beside the companion' });
      assert(same(ids(), [pb.id, pg.id]), 'restore did not bring the chat model back beside the companion');
      await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening again after restore' });
      ok('companion: a snapshot leaves it loaded and restores the chat model beside it');

      // "Unload companions too" (2026-10-17): the snapshot owns the companion,
      // the card is cleared of both, and the restore starts the companion
      // FIRST (load order), then the chat model.
      const runIdOf = (pid) => (resident().find((r) => r.profileId === pid) || {}).runId;
      const priorAll = await residency.takeSnapshot({ stopReason: 'smoke-snapshot', includeCompanions: true });
      assert(same(priorAll.residentProfileIds, [pb.id]) && same(priorAll.companionProfileIds, [pg.id]),
        `the opt-in snapshot must own both, companion recorded apart: ${JSON.stringify(priorAll)}`);
      assert(resident().length === 0, `the opt-in snapshot must clear the card: ${JSON.stringify(resident().map((r) => r.profileName))}`);
      const noteAll = await residency.restoreSnapshot(priorAll);
      assert(noteAll === null, `restore with companions failed: ${noteAll}`);
      await waitFor(() => resident().filter((r) => r.state === 'running').length === 2, { timeoutMs: 60_000, what: 'companion and chat model restored' });
      assert(same(ids(), [pb.id, pg.id]), 'restore did not bring back both the companion and the chat model');
      assert(runIdOf(pg.id) < runIdOf(pb.id), `the companion must be restarted before the chat model: companion run ${runIdOf(pg.id)}, chat run ${runIdOf(pb.id)}`);
      ok('companion: unload-companions-too stops it with the chat model and restores it first');

      // Env-gated: a real embedding model as the companion, through the proxy.
      // SINDRI_SMOKE_EMBED_MODEL names the GGUF; the build must know its
      // architecture (embeddinggemma-2 needs b11446 or newer).
      const embedModel = envFile('SINDRI_SMOKE_EMBED_MODEL');
      if (embedModel) {
        const px = await profiles.saveProfile({
          name: 'p2-embedder', buildId: build.id,
          args: { '--model': embedModel, '--embedding': true, '--n-gpu-layers': '99' },
          order: null, boolAliases: {}, unrecognized: [],
          restartOnCrash: false, proxyEnabled: true, proxyRoute: 'embedder', companion: true,
        });
        const e1 = await httpJson(port, '/v1/embeddings', { method: 'POST', body: { model: 'embedder', input: ['How do I reset my router?', 'Steps to restart a home network router', 'A recipe for rye sourdough'] } });
        assert(e1.status === 200 && e1.json && Array.isArray(e1.json.data) && e1.json.data.length === 3,
          `/v1/embeddings through the proxy failed: ${e1.status} ${e1.text.slice(0, 300)}`);
        const v = e1.json.data.map((d) => d.embedding);
        const cos = (a, c) => a.reduce((s, x, i) => s + x * c[i], 0) / Math.sqrt(a.reduce((s, x) => s + x * x, 0) * c.reduce((s, x) => s + x * x, 0));
        assert(v[0].length > 0 && cos(v[0], v[1]) > cos(v[0], v[2]),
          `the embeddings do not rank a paraphrase above an unrelated text: ${cos(v[0], v[1]).toFixed(3)} vs ${cos(v[0], v[2]).toFixed(3)}`);
        assert(same(ids(), [pb.id, pg.id, px.id]), `the embedder must load beside everything resident: ${JSON.stringify(resident().map((r) => r.profileName))}`);
        const c2 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat('beta') });
        assert(c2.status === 200 && c2.json.choices, `chat beside the embedder failed: ${c2.text.slice(0, 200)}`);
        const e2 = await httpJson(port, '/v1/embeddings', { method: 'POST', body: { model: 'embedder', input: 'again' } });
        assert(e2.status === 200, `second embedding request failed: ${e2.status}`);
        const runs = getDb().prepare('SELECT COUNT(*) n FROM runs WHERE profile_id IN (?, ?)').get(pb.id, px.id);
        const embRun = getDb().prepare('SELECT id, vram_actual_mb, load_time_ms FROM runs WHERE profile_id = ? ORDER BY id DESC LIMIT 1').get(px.id);
        assert(getDb().prepare('SELECT COUNT(*) n FROM runs WHERE profile_id = ?').get(px.id).n === 1, 'alternating chat and embedding requests restarted the embedder');
        const row = (await httpJson(port, '/api/v0/models')).json.data.find((m) => m.id === 'embedder');
        assert(row && row.type === 'embeddings' && row.state === 'loaded', `/api/v0/models row for the embedder: ${JSON.stringify(row)}`);
        ok(`live embedder beside the chat model: ${v[0].length}-d vectors, paraphrase ${cos(v[0], v[1]).toFixed(3)} > unrelated ${cos(v[0], v[2]).toFixed(3)}, chat and embeddings alternate with no swap (${runs.n} runs), ${embRun.vram_actual_mb} MiB announced, loaded in ${embRun.load_time_ms} ms`);
      } else {
        skip('a live embedding model beside the chat model', 'set SINDRI_SMOKE_EMBED_MODEL to one');
      }
    }

    // --- proxy_requests carries swap timings ---
    const reqRows = getDb().prepare('SELECT * FROM proxy_requests ORDER BY id').all();
    assert(reqRows.length >= 4, `expected >=4 proxy_requests rows, got ${reqRows.length}`);
    assert(reqRows.some((r) => r.swap_ms != null && r.swap_ms > 0), 'no request recorded a swap_ms');
    ok(`proxy_requests rows written (${reqRows.length}, swap timings included)`);

    // --- who called (2026-10-11): every row names its caller, and each run the
    // proxy loaded remembers who it was loaded for. The gate is the only
    // client, so the answer is its own PID throughout. ---
    const anonymous = reqRows.filter((r) => r.caller_pid !== process.pid);
    assert(anonymous.length === 0, `${anonymous.length} of ${reqRows.length} rows are not attributed to the gate (pid ${process.pid}): ${JSON.stringify(anonymous[0])}`);
    const who = proxy.callersPayload();
    const loaded = Object.entries(who.runs).filter(([, e]) => e.loadedFor);
    assert(loaded.length >= 2, `expected the on-demand loads to be remembered per run, got ${loaded.length}`);
    for (const [runId, e] of loaded) {
      assert(e.loadedFor.pid === process.pid && e.loadedFor.route, `run ${runId} loaded for ${JSON.stringify(e.loadedFor)}`);
    }
    assert(Object.values(who.runs).some((e) => e.served.some((s) => s.pid === process.pid && s.n >= 1)), 'no run counted the requests it served');
    assert(who.recentLoads.length >= 1 && who.recentLoads.every((l) => l.caller === 'Sindri'), `recent loads wrong: ${JSON.stringify(who.recentLoads)}`);
    ok(`callers: ${reqRows.length} rows attributed, ${loaded.length} runs remember who they were loaded for`);

    await supervisor.stopAll('smoke-done');
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
