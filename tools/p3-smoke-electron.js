'use strict';
// P3 gate: policies + observability. Idle unload fires and frees the backend
// (proxy-started, unpinned only); pinning keeps it warm; killing the backend
// mid-request gives the client a clean error, not a dead socket.
const { app } = require('electron');
const { execSync } = require('node:child_process');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, requireBuild, requireModel } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('P3');

app.whenReady().then(async () => {
  try {
    const { getDb, setSetting } = require('../src/main/db');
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

    const prof = await profiles.saveProfile({
      name: 'p3-backend', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: 'p3',
    });

    // Fast sweep + aggressive idle for the smoke: unload after ~1.5s idle.
    setSetting('proxy_sweep_ms', 400);
    setSetting('proxy_idle_unload_min', String(1.5 / 60));
    const port = await freePort(4685);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    const chat = (extra = {}) => ({
      model: 'p3', temperature: 0, max_tokens: 12,
      messages: [{ role: 'user', content: 'Say hi.' }], ...extra,
    });
    const residentRunning = () => supervisor.listActive().filter((r) => r.state === 'running');

    // --- idle unload fires on a proxy-started, unpinned backend ---
    const r1 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat() });
    assert(r1.status === 200, `warmup request failed: ${r1.text.slice(0, 300)}`);
    assert(residentRunning().length === 1, 'backend not resident after request');
    await waitFor(() => residentRunning().length === 0, { timeoutMs: 20_000, what: 'idle unload' });
    const idleRun = getDb().prepare("SELECT * FROM runs WHERE stop_reason = 'proxy-idle' ORDER BY id DESC LIMIT 1").get();
    assert(idleRun, 'no run stopped with proxy-idle');
    ok('idle unload freed the backend (stop_reason proxy-idle)');

    // --- pinned profile stays warm ---
    await profiles.saveProfile({
      id: prof.id, name: 'p3-backend', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: 'p3', proxyPinned: true,
    });
    const r2 = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chat() });
    assert(r2.status === 200, `pinned warmup failed: ${r2.text.slice(0, 300)}`);
    await sleep(4000);
    assert(residentRunning().length === 1, 'pinned backend was idle-unloaded');
    ok('pinned profile survives idle sweeps');

    // --- backend murdered mid-request -> clean client error, not a dead socket ---
    const rt = residentRunning()[0];
    let firstData = null;
    const streamP = httpStream(port, '/v1/chat/completions',
      chat({ max_tokens: 200, stream: true, messages: [{ role: 'user', content: 'Count from one to eighty in words.' }] }),
      { onChunk: (c) => { if (!firstData && c.text.includes('data:')) firstData = c.t; } });
    await waitFor(() => firstData, { timeoutMs: 60_000, what: 'first stream chunk' });
    execSync(`taskkill /PID ${rt.pid} /F`);
    const dead = await streamP;
    assert(/sindri_proxy_error|crashed/.test(dead.text),
      `client got no readable error after backend murder: ...${dead.text.slice(-300)}`);
    assert(/data: \[DONE\]/.test(dead.text), 'error stream not [DONE]-terminated');
    await waitFor(() => {
      const row = getDb().prepare('SELECT status FROM runs WHERE id = ?').get(rt.runId);
      return row && ['crashed', 'failed', 'stopped'].includes(row.status);
    }, { timeoutMs: 10_000, what: 'run marked crashed' });
    ok('backend crash mid-stream -> readable SSE error + [DONE], run marked crashed');

    // --- rollup rows ---
    const rows = getDb().prepare('SELECT * FROM proxy_requests').all();
    assert(rows.length >= 3 && rows.every((r) => r.route === 'p3' && r.duration_ms != null),
      `proxy_requests rollup wrong: ${rows.length} rows`);
    ok(`proxy_requests rollup (${rows.length} rows, durations recorded)`);

    await supervisor.stopAll('smoke-done');
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
