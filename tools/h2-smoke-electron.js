'use strict';
// H2 gate — POST /api/v0/unload.
//
// Asserts on OBSERVED state, not return values (the p2 meta-lesson): the child
// process is gone from the OS, /api/v0/models flips to not-loaded, and a
// following chat request JIT-reloads and answers. An unload endpoint that
// reports success while the VRAM is still held is the only failure mode that
// matters here, so "the process is gone" is checked against the process table.

const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, requireBuild, requireModel } = require('./_smoke-helpers');
const { freePort, httpJson, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('H2');

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

app.whenReady().then(async () => {
  const model = requireModel();
  const { current: exePath } = requireBuild();

  const db = require('../src/main/db');
  const builds = require('../src/main/builds');
  const flagRegistry = require('../src/main/flag-registry');
  const profiles = require('../src/main/profiles');
  const supervisor = require('../src/main/supervisor');
  const proxy = require('../src/main/proxy');

  db.getDb();
  const reg = await builds.registerBuild(exePath);
  assert(reg.ok, 'could not register the llama.cpp build');
  await flagRegistry.ensureRegistry(reg.id, {});

  // CPU-only and tiny: this gate is about lifecycle, never about VRAM.
  const saved = await profiles.saveProfile({
    name: 'h2-unload', buildId: reg.id,
    args: { '--model': model, '--n-gpu-layers': '0', '--ctx-size': '512' },
    order: null, boolAliases: {}, unrecognized: [],
    restartOnCrash: false, proxyEnabled: true, proxyRoute: 'h2route',
  });
  assert(saved.ok, `saveProfile failed: ${saved.reason}`);
  const profileId = saved.id;

  const port = await freePort(4712);
  db.setSetting('proxy_port', port);
  db.setSetting('proxy_enabled', '1');
  proxy.startServer();
  await waitFor(async () => (await httpJson(port, '/health')).status === 200, { what: 'proxy /health' });

  // --- 1. idempotent with nothing resident ------------------------------------
  let r = await httpJson(port, '/api/v0/unload', { method: 'POST' });
  assert(r.status === 200 && r.json.ok === true, `unload with nothing resident should be ok:true, got ${r.status}`);
  assert(Array.isArray(r.json.unloaded) && r.json.unloaded.length === 0, 'unloaded should be an empty array when nothing is resident');
  ok('1. idempotent when nothing is loaded');

  // --- 2. unknown route is a clean 404, not a silent no-op --------------------
  r = await httpJson(port, '/api/v0/unload', { method: 'POST', body: { model: 'no-such-route' } });
  assert(r.status === 404 && r.json.ok === false, `unknown route should 404, got ${r.status}`);
  assert(String(r.json.error.message).includes('h2route'), 'the 404 should name the routes that DO exist');
  ok('2. unknown route 404s and lists what exists');

  // --- 3. load, then unload: the process is really gone ------------------------
  const started = await supervisor.startProfile(profileId, { stopActive: true });
  assert(started.ok, `startProfile failed: ${started.reason}`);
  const rt = await waitFor(
    () => supervisor.listActive().find((x) => x.runId === started.runId && x.state === 'running'),
    { timeoutMs: 180_000, what: 'backend running' });
  const pid = rt.pid;
  assert(pid && pidAlive(pid), 'no live pid for the running backend');

  let models = await httpJson(port, '/api/v0/models');
  let row = models.json.data.find((m) => m.id === 'h2route');
  assert(row && row.state === 'loaded', `/api/v0/models should read loaded, got ${row && row.state}`);

  r = await httpJson(port, '/api/v0/unload', { method: 'POST' });
  assert(r.status === 200 && r.json.ok === true, `unload failed: ${r.status} ${JSON.stringify(r.json)}`);
  assert(r.json.unloaded.length === 1, `expected 1 unloaded, got ${JSON.stringify(r.json.unloaded)}`);
  assert(r.json.unloaded[0].route === 'h2route', 'the unloaded row should name the route');
  // The claim under test: by the time the caller reads this reply, the VRAM is
  // back — which means the OS no longer has the process.
  assert(!pidAlive(pid), 'unload returned ok while the llama-server process was STILL ALIVE');
  assert(!supervisor.listActive().some((x) => x.runId === started.runId && ['running', 'loading', 'spawning'].includes(x.state)),
    'the run is still listed as resident after unload');

  models = await httpJson(port, '/api/v0/models');
  row = models.json.data.find((m) => m.id === 'h2route');
  assert(row && row.state === 'not-loaded', `/api/v0/models should read not-loaded, got ${row && row.state}`);
  ok('3. unload kills the process and the model list reflects it');

  // --- 4. second unload is a no-op, not an error ------------------------------
  r = await httpJson(port, '/api/v0/unload', { method: 'POST' });
  assert(r.status === 200 && r.json.ok === true && r.json.unloaded.length === 0,
    'a second unload should be a clean no-op');
  ok('4. second unload is idempotent');

  // --- 5. JIT reload still works after an unload ------------------------------
  const chat = await httpJson(port, '/v1/chat/completions', {
    method: 'POST',
    body: { model: 'h2route', messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_tokens: 16, stream: false },
    timeoutMs: 300_000,
  });
  assert(chat.status === 200, `JIT reload after unload failed: ${chat.status} ${chat.text.slice(0, 200)}`);
  assert(chat.json && chat.json.choices && chat.json.choices.length, 'JIT-reloaded backend returned no choices');
  ok('5. a chat request JIT-reloads cleanly after an unload');

  // --- 6. targeted unload by route --------------------------------------------
  r = await httpJson(port, '/api/v0/unload', { method: 'POST', body: { model: 'h2route' } });
  assert(r.status === 200 && r.json.unloaded.length === 1, 'targeted unload by route name failed');
  const after = supervisor.listActive().filter((x) => ['running', 'loading', 'spawning'].includes(x.state));
  assert(after.length === 0, `targeted unload left ${after.length} backend(s) resident`);
  ok('6. targeted unload by route');

  // --- 7. the busy guard --------------------------------------------------------
  // An unload mid-sweep silently corrupts a measurement, so the refusal matters
  // as much as the unload. Injected status rather than a real 40-minute sweep.
  assert(proxy.busyReason({ sweepStatus: () => ({ state: 'idle' }), queueStatus: () => ({ state: 'idle' }) }) === null,
    'busyReason refused while everything was idle');
  // A FINISHED sweep must not block forever — sweep keeps the last context
  // around, so a naive `state !== idle` test would wedge unloads permanently.
  for (const done of ['done', 'cancelled', 'failed']) {
    assert(proxy.busyReason({ sweepStatus: () => ({ state: done }), queueStatus: () => ({ state: 'idle' }) }) === null,
      `busyReason treated a ${done} sweep as still running`);
  }
  for (const live of ['measuring', 'gating', 'planning', 'selecting', 'snapshotting', 'restoring']) {
    const why = proxy.busyReason({ sweepStatus: () => ({ state: live }), queueStatus: () => ({ state: 'idle' }) });
    assert(typeof why === 'string' && why.includes(live), `busyReason missed a sweep in state ${live}`);
  }
  for (const live of ['snapshotting', 'running', 'restoring']) {
    const why = proxy.busyReason({ sweepStatus: () => ({ state: 'idle' }), queueStatus: () => ({ state: live }) });
    assert(typeof why === 'string' && why.includes('queue'), `busyReason missed a queue in state ${live}`);
  }
  ok('7. busy guard refuses during a live sweep/queue, never after a finished one');

  // --- 8–14. hold / release (2026-10-18) --------------------------------------
  // A second, CPU-only route beside the first: `--device none` keeps it off
  // the card, so a hold must leave it running and answering. Companion, so
  // exclusive residency lets the two be resident together.
  const savedCpu = await profiles.saveProfile({
    name: 'h2-cpu', buildId: reg.id,
    args: { '--model': model, '--device': 'none', '--n-gpu-layers': '0', '--ctx-size': '512' },
    order: null, boolAliases: {}, unrecognized: [],
    restartOnCrash: false, proxyEnabled: true, proxyRoute: 'h2cpu', companion: true,
  });
  assert(savedCpu.ok, `saveProfile (cpu) failed: ${savedCpu.reason}`);
  const sweepMod = require('../src/main/sweep');
  const queueMod = require('../src/main/queue');
  const badge = require('../src/main/taskbar-badge');
  const chatTo = (route) => httpJson(port, '/v1/chat/completions', {
    method: 'POST', timeoutMs: 300_000,
    body: { model: route, messages: [{ role: 'user', content: 'Reply with exactly: OK' }], max_tokens: 8, stream: false },
  });

  const s1 = await supervisor.startProfile(profileId, { stopActive: true });
  const s2 = await supervisor.startProfile(savedCpu.id, {});
  assert(s1.ok && s2.ok, `could not start both: ${JSON.stringify([s1, s2])}`);
  const gpuRt = await waitFor(() => supervisor.listActive().find((x) => x.runId === s1.runId && x.state === 'running'), { timeoutMs: 180_000, what: 'h2route running' });
  const cpuRt = await waitFor(() => supervisor.listActive().find((x) => x.runId === s2.runId && x.state === 'running'), { timeoutMs: 180_000, what: 'h2cpu running' });
  assert(cpuRt.cpuOnly === true && gpuRt.cpuOnly === false, `cpuOnly on the status payload: cpu=${cpuRt.cpuOnly} gpu=${gpuRt.cpuOnly}`);

  // The taskbar dot reads the same flag: a CPU-only run alone lights nothing.
  assert(badge.badgeFor([{ state: 'running', cpuOnly: true }]) === null, 'a CPU-only run lit the taskbar dot');
  assert(badge.badgeFor([{ state: 'running', cpuOnly: true }, { state: 'loading', cpuOnly: false }]) === 'loading', 'a loading GPU run beside a CPU one should read loading');
  assert(badge.badgeFor(supervisor.listActive()) === 'running', 'the live runs (one on the card) should read running');
  assert(badge.badgeFor(supervisor.listActive().filter((x) => x.cpuOnly)) === null, 'the live CPU-only run alone should light nothing');
  ok('8. cpuOnly reaches the status payload; the taskbar dot ignores CPU-only runs');

  // A hold mid-sweep is refused like an unload (the module's own busy test).
  const realBusy = proxy.busyReason;
  proxy.busyReason = () => 'a sweep is measuring — unloading now would corrupt its measurements';
  r = await httpJson(port, '/api/v0/hold', { method: 'POST' });
  proxy.busyReason = realBusy;
  assert(r.status === 409 && r.json.ok === false && r.json.error.type === 'sindri_busy', `hold mid-sweep should 409, got ${r.status} ${r.text}`);
  assert(pidAlive(gpuRt.pid), 'a refused hold stopped the GPU server anyway');

  r = await httpJson(port, '/api/v0/hold', { method: 'POST', body: { reason: 'h2-hold' } });
  assert(r.status === 200 && r.json.ok && r.json.held, `hold failed: ${r.status} ${r.text}`);
  assert(r.json.unloaded.length === 1 && r.json.unloaded[0].profileId === profileId, `hold should stop exactly h2route: ${JSON.stringify(r.json.unloaded)}`);
  assert(r.json.kept.length === 1 && r.json.kept[0].profileId === savedCpu.id, `hold should keep h2cpu: ${JSON.stringify(r.json.kept)}`);
  assert(!pidAlive(gpuRt.pid), 'hold returned while the GPU llama-server was STILL ALIVE');
  assert(pidAlive(cpuRt.pid), 'hold killed the CPU-only server');
  assert(r.json.state.reason === 'h2-hold' && r.json.state.by, `hold state should carry reason and caller: ${JSON.stringify(r.json.state)}`);
  assert(db.getSetting('proxy_hold', '') !== '', 'the hold is not in settings — it would not survive a restart');
  ok(`9. 409 mid-sweep; hold stops the GPU server (process gone), keeps the CPU one, records by=${r.json.state.by}`);

  // While held: every way to the card is refused, the CPU route still serves.
  let c = await chatTo('h2route');
  assert(c.status === 503 && c.json.error.type === 'sindri_held' && c.json.error.message.includes('h2-hold'), `GPU route while held should 503 sindri_held: ${c.status} ${c.text.slice(0, 300)}`);
  c = await chatTo('h2cpu');
  assert(c.status === 200 && c.json.choices, `CPU route while held should answer: ${c.status} ${c.text.slice(0, 200)}`);
  const refused = await supervisor.startProfile(profileId, { stopActive: true });
  assert(!refused.ok && refused.reason === 'held' && /h2-hold/.test(refused.detail), `startProfile while held: ${JSON.stringify(refused)}`);
  const sw = await sweepMod.startSweep(profileId, {});
  assert(!sw.ok && sw.reason === 'held', `startSweep while held: ${JSON.stringify(sw)}`);
  const qu = await queueMod.startQueue({});
  assert(!qu.ok && qu.reason === 'held', `startQueue while held: ${JSON.stringify(qu)}`);
  const hs = await httpJson(port, '/api/v0/hold');
  assert(hs.status === 200 && hs.json.held === true, `GET /api/v0/hold: ${hs.text}`);
  const hh = await httpJson(port, '/health');
  assert(hh.json.held && hh.json.held.reason === 'h2-hold', '/health should name the hold');
  assert(proxy.statusPayload().hold && proxy.statusPayload().hold.reason === 'h2-hold', 'proxy status should carry the hold for the Servers page');
  ok('10. while held: GPU route 503, CPU route 200, startProfile / sweep / queue refused, /health + GET hold + panel say so');

  r = await httpJson(port, '/api/v0/hold', { method: 'POST', body: { reason: 'someone-else' } });
  assert(r.status === 200 && r.json.alreadyHeld === true && r.json.state.reason === 'h2-hold', 'a second hold should be a no-op that keeps the first holder');
  ok('11. second hold is idempotent and keeps the first holder');

  r = await httpJson(port, '/api/v0/release', { method: 'POST' });
  assert(r.status === 200 && r.json.released === true, `release failed: ${r.text}`);
  assert(r.json.restored.some((x) => x.profileId === profileId), `release should restore h2route: ${JSON.stringify(r.json.restored)}`);
  assert(db.getSetting('proxy_hold', '') === '', 'release left the hold in settings');
  c = await chatTo('h2route');
  assert(c.status === 200 && c.json.choices, `GPU route after release: ${c.status} ${c.text.slice(0, 200)}`);
  assert(supervisor.listResident().some((x) => x.profileId === savedCpu.id && x.runId === s2.runId), 'the CPU server should have run straight through the hold');
  ok('12. release restores the stopped server and the route answers; the CPU server ran throughout');

  r = await httpJson(port, '/api/v0/release', { method: 'POST' });
  assert(r.status === 200 && r.json.ok && r.json.released === false, 'a second release should be a clean no-op');
  ok('13. second release is idempotent');

  // --- 14. auto-release when the holder is gone (2026-10-18) -------------------
  // A holder that crashes never calls release, and nobody may be at the PC.
  // The card going idle is the signal; the readings are injected, the hold and
  // the release are the real ones.
  const holdMod = require('../src/main/hold');
  const dI = (o) => holdMod.decideIdle({ belowMb: 2048, afterMin: 10, ...o });
  assert(dI({ usedMb: 12000, now: 0, idleSince: null }).idleSince === null, 'a busy card started the idle clock');
  assert(dI({ usedMb: null, now: 0, idleSince: 5 }).idleSince === null, 'an unknown reading counted as idle');
  assert(dI({ usedMb: 600, now: 0, idleSince: null, afterMin: 0 }).release === false, 'afterMin 0 should turn auto-release off');
  assert(dI({ usedMb: 600, now: 9 * 60_000, idleSince: 0 }).release === false, 'released before the grace period ran out');
  assert(dI({ usedMb: 600, now: 10 * 60_000, idleSince: 0 }).release === true, 'did not release after 10 idle minutes');

  r = await httpJson(port, '/api/v0/hold', { method: 'POST', body: { reason: 'h2-crashy' } });
  assert(r.status === 200 && r.json.held, 'hold for the auto-release leg failed');
  const T = Date.now();
  let auto = await holdMod.watchTick({ readUsed: async () => 13500, now: T });
  assert(auto === null && holdMod.idleInfo().idleSince === null, 'a busy card (the holder working) must not start the clock');
  auto = await holdMod.watchTick({ readUsed: async () => 600, now: T + 60_000 });
  assert(auto === null && holdMod.idleInfo().releaseAt === T + 60_000 + 10 * 60_000, `idle clock not started right: ${JSON.stringify(holdMod.idleInfo())}`);
  assert(proxy.statusPayload().holdIdle.releaseAt, 'the panel should see the pending auto-release');
  auto = await holdMod.watchTick({ readUsed: async () => 9000, now: T + 5 * 60_000 });
  assert(auto === null && holdMod.idleInfo().idleSince === null, 'the holder using the card again must reset the clock');
  await holdMod.watchTick({ readUsed: async () => 600, now: T + 6 * 60_000 });
  auto = await holdMod.watchTick({ readUsed: async () => 600, now: T + 15 * 60_000 });
  assert(auto === null && db.getSetting('proxy_hold', '') !== '', 'released before 10 CONTINUOUS idle minutes');
  auto = await holdMod.watchTick({ readUsed: async () => 600, now: T + 16 * 60_000 });
  assert(auto && auto.released === true, `no auto-release after 10 idle minutes: ${JSON.stringify(auto)}`);
  assert(db.getSetting('proxy_hold', '') === '', 'auto-release left the hold in settings');
  c = await chatTo('h2route');
  assert(c.status === 200, `GPU route after auto-release: ${c.status} ${c.text.slice(0, 200)}`);
  ok('14. auto-release: a working holder keeps the hold, 10 idle minutes in a row release it, routes answer again');

  // --- 15. a hold that arrives while a launch is under way (3.5.4, review B13) ---
  // A launch reads the hold at its start and spawns several awaits later (stop
  // the others, read the card's memory, take a port). A hold taken in between
  // lists what is running and writes its state: the launch was in neither — not
  // refused by the hold, not among the servers it stopped — and loaded a model
  // onto a card that had just been promised to another program. The launch
  // now looks again at the last moment before it spawns.
  const before15 = supervisor.listResident().find((x) => x.profileId === profileId);
  if (before15) await supervisor.stopRun(before15.runId, 'smoke-b13');
  await waitFor(() => !supervisor.listResident().some((x) => x.profileId === profileId), { what: 'h2route stopped before the mid-launch hold' });
  const launching = supervisor.startProfile(profileId, {});
  // Microtasks only: the launch runs past its own look at the hold and stops
  // at the first thing that needs the event loop (the card's memory, or a
  // port). The hold below is written before that can come back.
  for (let i = 0; i < 8; i++) await null;
  const midHold = await holdMod.hold({ reason: 'h2-mid-launch', by: 'h2 gate' });
  const launched = await launching;
  assert(midHold.ok && midHold.held && !midHold.alreadyHeld, `the mid-launch hold: ${JSON.stringify(midHold)}`);
  assert(!launched.ok && launched.reason === 'held' && /h2-mid-launch/.test(launched.detail || ''),
    `a launch under way when the hold was taken must be refused as held, not started: ${JSON.stringify(launched)}`);
  assert(!supervisor.listActive().some((x) => x.profileId === profileId && !supervisor.TERMINAL_STATES.includes(x.state)),
    `…and nothing of it is running: ${JSON.stringify(supervisor.listActive().map((x) => [x.profileName, x.state]))}`);
  assert(supervisor.listResident().some((x) => x.profileId === savedCpu.id), 'the CPU server is untouched by it');
  // A CPU-only launch is none of the hold's business, at either look: it
  // holds nothing on the card. Stopped and started again while held.
  await supervisor.stopRun(supervisor.listResident().find((x) => x.profileId === savedCpu.id).runId, 'smoke-b13-cpu');
  await waitFor(() => !supervisor.listResident().some((x) => x.profileId === savedCpu.id), { what: 'h2cpu stopped under the hold' });
  const cpuAgain = await supervisor.startProfile(savedCpu.id, {});
  assert(cpuAgain.ok, `a CPU-only profile starts while the card is held: ${JSON.stringify(cpuAgain)}`);
  await waitFor(() => supervisor.listActive().find((x) => x.runId === cpuAgain.runId && x.state === 'running'), { timeoutMs: 180_000, what: 'h2cpu running again under the hold' });
  r = await httpJson(port, '/api/v0/release', { method: 'POST' });
  assert(r.status === 200 && r.json.released === true, `release after the mid-launch hold: ${r.text}`);
  c = await chatTo('h2route');
  assert(c.status === 200 && c.json.choices, `the route loads on demand once the hold is released: ${c.status} ${c.text.slice(0, 200)}`);
  ok('15. a hold taken while a launch is under way: the launch is refused as held and nothing is loaded; a CPU-only profile still starts under the hold; after release the route answers');

  proxy.stopServer();
  await supervisor.stopAll('smoke-end');
  pass();
}).catch((e) => fail((e && e.stack) || String(e)));
