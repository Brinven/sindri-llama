'use strict';
const { occurrencesOf } = require('./arg-parser');
const { PANEL_ROW_IDS } = require('./shared/panel-rows.js'); // the one list of requested-vs-actual rows (renderer, storage, m8)
// Process supervision (M7-M9, AD-2). State machine per managed llama-server:
//   spawning -> loading -> running -> stopping -> stopped | crashed | failed
//                                  -> crashed -> waiting-restart -> (a new run)
// A restart that cannot start, or a Stop while one is pending, puts the run
// back at 'crashed' with the reason on its restart info.
// Owns: spawn (no shell), Job Object wrap, ephemeral port injection, health gate,
// log tee + parse, requested-vs-actual, restart policy, residency policy, and all
// `runs` table writes. Registers its own IPC (proc:*).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { handle } = require('./ipc-handle');

const { getDb, getSetting, safeJsonParse } = require('./db');
const { SETTINGS } = require('./shared/settings-keys.js');
const { isEmbeddingArgs, isCpuOnlyArgs } = require('./shared/serving.js');
const { createRunLog, readTail } = require('./run-log');
const paths = require('./paths');
const jobObject = require('./job-object');
const portAlloc = require('./port-alloc');
const health = require('./health');
const { createLogParser, classifyCrash, hexExit, MAX_SANE_TOK_S, DETERMINISTIC_FAILURE_MODES, GPU_DEVICE_RE, RING_SIZE, CARD_LINES } = require('./log-parser');
const { loadRegistry } = require('./flag-registry');
const { resolveForProfile } = require('./builds');
const { send, setWindowGetter } = require('./ipc-send');
const { reportMainError } = require('./main-errors');
const taskbarBadge = require('./taskbar-badge');
const trayIcon = require('./tray');
const { readHold, heldMessage } = require('./hold-state');
const { nowIso, sleep } = require('./util');
const { getModelMeta } = require('./gguf-meta');
const { estimateWithObservations } = require('./kv-observations');
const { vramTotalMB } = require('./hardware');

const active = new Map(); // runId -> runtime
let degradedCleanup = false;

const RESTART_DELAYS_MS = [2000, 4000, 8000, 16000, 32000, 60000];
const MAX_RESTARTS = 3;
const RESTART_RESET_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 5000;
// What every load gets before the size of its files is counted (health.js
// loadLimit). Env override exists for the m9 gate only: the health-timeout
// finish path cannot be proved by waiting five minutes per run.
const HEALTH_BASE_MS = Number(process.env.SINDRI_HEALTH_TIMEOUT_MS) > 0
  ? Number(process.env.SINDRI_HEALTH_TIMEOUT_MS) : 300_000;
const PORT_RETRY_MAX = 3;
// How long a finished run keeps its card in `active` before eviction.
const EVICT_AFTER_MS = 60_000;
// A run in one of these lingers in `active` for 60 s so the UI keeps its card,
// but it is finished: nothing may re-finish it, stop it, or count it resident.
const TERMINAL_STATES = ['stopped', 'crashed', 'failed'];
// A run that holds (or is about to hold) a llama-server process — what
// "resident" means to the residency policy, the proxy, the sweep, the queue.
const LIVE_STATES = ['spawning', 'loading', 'running'];
// The stop reason exclusive residency writes when a launch displaces a
// resident. The sweep reads it back to tell "the user launched something"
// from a candidate failure.
const EXCLUSIVE_PREEMPT = 'exclusive-preempt';

function statusPayload(rt) {
  return {
    runId: rt.runId,
    profileId: rt.profile.id,
    profileName: rt.profile.name,
    companion: !!rt.profile.companion,
    cpuOnly: !!rt.cpuOnly,
    state: rt.state,
    pid: rt.pid || null,
    port: rt.port,
    startedAt: rt.startedAt,
    elapsedMs: Date.now() - rt.startedT0,
    loadTimeMs: rt.loadTimeMs || null,
    // How long this load may take before it is stopped (health.js loadLimit).
    loadLimitMs: rt.loadLimit ? rt.loadLimit.ms : null,
    // When it became ready (epoch ms): where the proxy's idle clock starts
    // for a model that has not served a request yet.
    runningSince: rt.runningSince || null,
    exitCode: rt.exitCode != null ? rt.exitCode : null,
    crashCard: rt.crashCard || null,
    restart: rt.restartInfo || null,
    speeds: rt.speeds || null,
    // The Servers page's memory line (shared/vram-line.js).
    vramEstimateMb: rt.vramEstimateMb ?? null,
    vramActualMb: sumVramActual(rt),
    degradedCleanup,
  };
}

function pushStatus(rt) {
  const status = statusPayload(rt);
  rt.vramSentMb = status.vramActualMb;
  send('proc:server:status', status);
  taskbarBadge.update([...active.values()]);
  // The tray icon carries the same dot, plus the names in its tooltip: with
  // the window hidden to the tray there is no taskbar button to look at.
  trayIcon.update([...active.values()].map(statusPayload));
}

function setState(rt, state, patch = {}) {
  rt.state = state;
  Object.assign(rt, patch);
  pushStatus(rt);
  settleRunWaiters(rt);
}

// --- wait for a run to come up ---------------------------------------------------
// Settled from setState, never polled: the proxy's swap and the sweep's
// candidate load each used to poll listActive() every 250 / 400 ms with their
// own copy of the terminal-state test (2026-09-05). Resolves with the status
// payload once the run is 'running'; rejects when it ends instead — a terminal
// state, or 'waiting-restart' (that runId never runs again) — with the facts
// on the error (state, card, failureMode, stopReason, stoppedFor); err.gone when the run
// is not active at all; err.timedOut after timeoutMs. 'stopping' is waited
// through to its finish, as the pollers did. Callers word their own message.
const runWaiters = new Map(); // runId -> Set<{ resolve, reject, timer }>

function runEnded(state) {
  return TERMINAL_STATES.includes(state) || state === 'waiting-restart';
}

function runEndedError(rt) {
  const card = rt.crashCard || null;
  const err = new Error(`run ${rt.state}${card ? `: ${card.title}` : ''}`);
  err.runId = rt.runId;
  err.state = rt.state;
  err.card = card;
  err.failureMode = (card && card.mode) || (rt.finish && rt.finish.failureMode) || null;
  err.stopReason = (rt.finish && rt.finish.stopReason) || rt.stopReason || null;
  err.stoppedFor = rt.stoppedFor || null;
  return err;
}

function settleRunWaiters(rt) {
  const set = runWaiters.get(rt.runId);
  if (!set) return;
  const running = rt.state === 'running';
  if (!running && !runEnded(rt.state)) return;
  runWaiters.delete(rt.runId);
  for (const w of set) {
    clearTimeout(w.timer);
    if (running) w.resolve(statusPayload(rt));
    else w.reject(runEndedError(rt));
  }
}

// The longest Node's timers hold, 24.8 days: a longer one fires after 1 ms. A
// limit out of the settings is cut to it before it reaches one.
const MAX_TIMER_MS = 2 ** 31 - 1;

function waitForRun(runId, { timeoutMs = 0 } = {}) {
  const rt = active.get(runId);
  if (!rt) {
    const err = new Error(`run ${runId} is not active`);
    err.runId = runId; err.gone = true;
    return Promise.reject(err);
  }
  if (rt.state === 'running') return Promise.resolve(statusPayload(rt));
  if (runEnded(rt.state)) return Promise.reject(runEndedError(rt));
  return new Promise((resolve, reject) => {
    const w = { resolve, reject, timer: null };
    if (timeoutMs > 0) {
      w.timer = setTimeout(() => {
        const set = runWaiters.get(runId);
        if (set) { set.delete(w); if (!set.size) runWaiters.delete(runId); }
        const err = new Error(`run ${runId} not ready after ${Math.round(timeoutMs / 1000)}s`);
        err.runId = runId; err.timedOut = true;
        reject(err);
      }, Math.min(timeoutMs, MAX_TIMER_MS));
    }
    if (!runWaiters.has(runId)) runWaiters.set(runId, new Set());
    runWaiters.get(runId).add(w);
  });
}

function updateRun(runId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  getDb().prepare(sql).run(...keys.map((k) => fields[k]), runId);
}

// --- a run's row is its record, not its state (3.5.4, review B11) --------------
// Every change of state wrote the row first and changed `rt.state` after. A
// write that threw — a full disk, the database held by another program — left
// the state as it was: a dead server stayed resident (the proxy routed to its
// port and every launch was refused until Sindri restarted), a healthy one
// never became 'running', and Stop did not stop. What is in memory is what the
// residency check, the proxy and Stop read, so a change of state goes through
// recordRun and happens whatever the write does.
//
// The failure is not swallowed: it is reported (the main-errors log and a
// toast) and the fields are kept on the runtime, to be written once more after
// REWRITE_AFTER_MS. If that fails too, the row stays open until the next
// start, whose reconciliation closes it (orphans.reconcileRunsTable). They are
// kept field by field: a later write that succeeds takes its own fields out of
// what is pending, so a stale 'stopping' can never land on top of a newer
// 'stopped'. `fieldsOf` is called here, inside the guard — a row that cannot
// even be worked out (a parser fact in a shape nobody expected) must not stop
// the change either; `core` is what is kept for the second try then.
const REWRITE_AFTER_MS = 2000;

function recordRun(rt, what, fieldsOf, core = null) {
  let fields = core;
  try {
    fields = fieldsOf();
    updateRun(rt.runId, fields);
    if (rt.unwritten) {
      for (const k of Object.keys(fields)) delete rt.unwritten[k];
      if (!Object.keys(rt.unwritten).length) rt.unwritten = null;
    }
    return true;
  } catch (e) {
    reportMainError('run history', new Error(`run ${rt.runId}: ${what} was not written to the database (${e.message}). The server itself was handled as usual; the row is tried again.`));
    if (fields) rt.unwritten = { ...(rt.unwritten || {}), ...fields };
    if (rt.unwritten && !rt.rewriteTimer) {
      rt.rewriteTimer = setTimeout(() => { rt.rewriteTimer = null; rewriteRun(rt); }, REWRITE_AFTER_MS);
    }
    return false;
  }
}

// The second try at what recordRun could not write, and the last in this session.
function rewriteRun(rt) {
  if (!rt.unwritten) return;
  try {
    updateRun(rt.runId, rt.unwritten);
    rt.unwritten = null;
  } catch (e) {
    console.error(`[supervisor] run ${rt.runId}: its row is still not written (${e.message})`);
  }
}

// Build the spawn argv from a profile: canonical args in saved order, unrecognized
// tokens verbatim (validation has already warned; the M9 crash-card path depends
// on being able to launch a deliberately bad config), profile --host/--port
// stripped, Sindri's own injected.
function buildArgv(profile, registryFlags, port) {
  // startProfile has already refused a corrupt args_json; order/unrecognized
  // are bookkeeping, and a corrupt copy degrades to "no remembered order"
  // (logged by safeJsonParse) rather than a throw after the run row exists.
  const args = safeJsonParse(profile.args_json || '{}', {}, 'profile.args_json');
  const seq = safeJsonParse(profile.order_json || 'null', null, 'profile.order_json'); // { order: [...], boolAliases: {...} }
  const boolAliases = (seq && seq.boolAliases) || {};
  const order = (seq && Array.isArray(seq.order)) ? seq.order : null;
  const unrecognized = safeJsonParse(profile.unrecognized_json || '[]', [], 'profile.unrecognized_json');
  const byName = new Map(registryFlags.map((f) => [f.name, f]));

  const argv = [];
  const emitted = new Set();
  const MANAGED = new Set(['--host', '--port']);

  const emit = (name) => {
    if (emitted.has(name) || MANAGED.has(name)) return;
    const def = byName.get(name);
    const value = args[name];
    if (value === undefined) return;
    emitted.add(name);
    if (!def) { argv.push(name); if (value !== true) argv.push(String(value)); return; }
    if (def.valueType === 'flag') { if (value) argv.push(name); return; }
    if (def.valueType === 'bool') {
      // Same polarity guard as generateArgs: the remembered pasted alias wins
      // only while it still matches the value (2026-07-19: stale
      // --no-mmproj-offload overrode the user's re-enabled toggle at spawn).
      const alias = boolAliases[name];
      const negatives = Array.isArray(def.negativeAliases) ? def.negativeAliases : [];
      if (alias && negatives.includes(alias) === !value) argv.push(alias);
      else if (value) argv.push(name);
      else argv.push(negatives.find((a) => a.startsWith('--no-')) || negatives[0] || name);
      return;
    }
    // One `name v…` per occurrence — repeatable flags carry several (2026-09-02).
    for (const occ of occurrencesOf(def, value)) argv.push(name, ...occ.map(String));
  };

  if (order) {
    for (const entry of order) {
      if (entry.kind === 'flag') emit(entry.name);
      else if (entry.kind === 'unrecognized' && unrecognized[entry.index]) argv.push(...unrecognized[entry.index].tokens);
    }
  }
  for (const name of Object.keys(args)) emit(name);
  if (order == null) for (const u of unrecognized) argv.push(...u.tokens);

  // Recent llama-server builds (observed at b10068) suppress the model-load
  // narration at default verbosity — no offload counts, no buffer sizes — which
  // starves the requested-vs-actual panel. Inject a higher threshold when the
  // build supports it and the profile didn't set its own.
  // A CPU-only profile (`--device none`) gets 3 instead (2026-10-17, b11715):
  // at 4 llama-server prints device_info at startup, and querying the card
  // opens a CUDA context — 228 MiB dedicated + 74 MiB shared on a process
  // that keeps nothing on the GPU. 3 costs nothing and still logs the load,
  // every W/E line and each request; the offload and buffer lines it drops
  // describe a card the process does not use.
  const verbosityDef = registryFlags.find((f) => f.aliases.includes('--log-verbosity') || f.aliases.includes('-lv'));
  if (verbosityDef && args[verbosityDef.name] === undefined) {
    argv.push(verbosityDef.name, isCpuOnlyArgs(args) ? '3' : '4');
  }

  // An embedding server gets no prompt cache (2026-10-15). llama-server saves
  // every request's prompt to it at 0 MiB of state, so the 8 GiB limit never
  // evicts and only the token cap does (~5,000 short texts); at the verbosity
  // above, each save then prints the whole cache, one line per entry. The
  // embeddinggemma-2 companion fell from ~280 to ~27 rows/s over 8,000 rows
  // with a 2 GB log; `--cache-ram 0` held ~285 rows/s for 25,000 (b11617).
  // An embedding never resumes from a cached prompt, so nothing is lost.
  const cacheRamDef = registryFlags.find((f) => f.aliases.includes('--cache-ram'));
  if (cacheRamDef && args[cacheRamDef.name] === undefined && isEmbeddingArgs(args)) {
    argv.push(cacheRamDef.name, '0');
  }

  argv.push('--host', '127.0.0.1', '--port', String(port));
  return argv;
}

// Launch a profile -> { ok, runId } once the child is SPAWNED (never once it is
// ready: readiness is the run's state after /health, hard rule 2), or
// { ok: false, reason: 'no-such-profile' | 'corrupt-args' | 'exclusive-conflict'
// (+ active: the runs in the way) | 'no-build-registered' | 'build-missing' |
// 'port-alloc-failed' | 'spawn-error' (+ runId, already finished), detail? }.
//   stopActive    under exclusive residency, preempt whatever is running
//                 instead of returning exclusive-conflict
//   askedBy       the app this launch is for (the proxy's swap), so that what
//                 it displaces can say so; a person's click passes nothing
//   restartOf / restartCount
//                 the restart policy re-entering for a crashed run (the new
//                 run row points back; the count bounds the loop)
//   argsOverride  a sweep candidate's canonical args for THIS run only
//                 (restart_on_crash forced off — a crashing candidate is data)
// A companion may not run twice, and the twin check below is not enough on
// its own: it runs before the awaits (VRAM read, port allocation) that come
// ahead of active.set, so two callers in that window both pass it. Field case
// 2026-10-23: the boot launch of embeddinggemma-2 and an embed request through
// the proxy, 244 ms apart, left two copies running. A second launch of a
// companion while one is in flight waits for it and is refused as
// already-running with the first one's runId.
const companionLaunches = new Map(); // profileId -> the in-flight launch's promise

// One launch at a time (3.5.4, review B10). startProfileOnce checks who is
// resident and, three awaits later — stop the others, read the card's memory,
// allocate a port — adds its run to `active`. Two launches inside that window
// each saw nothing running, and "exclusive" loaded two models: a double-click
// on Launch, or a click racing the tray, the proxy or a crash restart. The
// companion case above is the same window, closed for one caller in October;
// this closes it for every launch. Each one waits for the one before it to
// have joined `active`, been refused, or thrown — for its spawn, never for
// its server to become ready.
let launches = Promise.resolve();
function launchInTurn(profileId, opts) {
  const mine = launches.then(() => startProfileOnce(profileId, opts));
  launches = mine.then(() => {}, () => {}); // a launch that throws does not hold up the next
  return mine;
}

async function startProfile(profileId, opts = {}) {
  if (opts.argsOverride) return launchInTurn(profileId, opts);
  const pending = companionLaunches.get(profileId);
  if (pending) {
    const first = await pending;
    return first.ok
      ? { ok: false, reason: 'already-running', runId: first.runId, detail: 'this profile was launched by another caller a moment ago' }
      : first;
  }
  const row = getDb().prepare('SELECT companion FROM profiles WHERE id = ?').get(profileId);
  if (!row || !row.companion) return launchInTurn(profileId, opts);
  const p = launchInTurn(profileId, opts);
  companionLaunches.set(profileId, p);
  try { return await p; } finally { companionLaunches.delete(profileId); }
}

async function startProfileOnce(profileId, { stopActive = false, askedBy = null, restartOf = null, restartCount = 0, argsOverride = null } = {}) {
  const db = getDb();
  let profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!profile) return { ok: false, reason: 'no-such-profile' };
  if (argsOverride) {
    // Sweep candidate (PRD §9.2): canonical args replace the profile's for THIS
    // run only — estimator, argv, and the runs.args_json freeze all read this
    // effective profile. restart_on_crash forced off: a crashing candidate is a
    // data point, and the restart path re-enters startProfile WITHOUT the
    // override, which would respawn the profile's own args mid-sweep.
    profile = { ...profile, args_json: JSON.stringify(argsOverride), restart_on_crash: 0 };
  }
  // A profile whose args_json will not parse is refused HERE, before any
  // residency change or runs row: launching it as `{}` would start a server
  // with none of its settings and blame the model file, and letting the throw
  // out left the renderer with a bare rejection (2026-09-05).
  let args;
  try { args = JSON.parse(profile.args_json || '{}'); }
  catch (e) { return { ok: false, reason: 'corrupt-args', detail: `profile args_json is not valid JSON: ${e.message}` }; }

  // A held card (hold.js, 2026-10-18): nothing that would touch the GPU
  // starts until the holder releases it — whoever asks (the UI, the proxy,
  // a boot companion, a crash restart). A CPU-only profile is not affected.
  const cpuOnly = isCpuOnlyArgs(args);
  const held = readHold();
  if (held && !cpuOnly) return { ok: false, reason: 'held', detail: heldMessage(held) };

  // Residency policy (PRD §4.8): exclusive by default. A COMPANION profile
  // (schema v13 — an embedder that apps call between chat requests) is
  // outside it in both directions: launching one displaces nothing, and
  // launching anything else leaves it resident. What it may not do is run
  // twice — exclusive mode used to make that impossible by accident.
  const mode = getSetting(SETTINGS.residencyMode, 'exclusive');
  const live = [...active.values()].filter((rt) => !TERMINAL_STATES.includes(rt.state));
  if (profile.companion && !argsOverride) {
    const twin = live.find((rt) => rt.profile.id === profile.id);
    if (twin) return { ok: false, reason: 'already-running', runId: twin.runId, detail: `this profile is already running on port ${twin.port}` };
  }
  const others = profile.companion ? [] : live.filter((rt) => !rt.profile.companion);
  if (others.length && mode === 'exclusive') {
    if (!stopActive) {
      return {
        ok: false, reason: 'exclusive-conflict',
        active: others.map((rt) => ({ runId: rt.runId, profileName: rt.profile.name, port: rt.port })),
      };
    }
    const stoppedFor = askedBy ? { by: 'swap', who: askedBy, profileName: profile.name } : null;
    for (const rt of others) await stopRun(rt.runId, EXCLUSIVE_PREEMPT, stoppedFor);
  }

  const build = resolveForProfile(profile);
  if (!build) return { ok: false, reason: 'no-build-registered' };
  if (!fs.existsSync(build.path)) return { ok: false, reason: 'build-missing', detail: build.path };

  const registryFlags = loadRegistry(build.id);
  const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
  const vramTotal = await vramTotalMB();
  const est = meta ? estimateWithObservations({ meta, args, vramTotalMb: vramTotal }) : { ok: false };

  let port;
  try { port = await portAlloc.allocatePort(); }
  catch (e) { return { ok: false, reason: 'port-alloc-failed', detail: e.message }; }

  // The hold, read again (3.5.4, review B13). The look at the top of this
  // function is several awaits back — stopping the others, the card's memory,
  // the port — and a hold taken in between lists what is running and writes
  // its state: this launch was in neither, so it was not refused and not
  // stopped, and loaded a model onto a card just promised to another program.
  // From here to the spawn nothing waits: a hold is either seen now, or finds
  // this run in `active` and stops it.
  const heldNow = cpuOnly ? null : readHold();
  if (heldNow) {
    portAlloc.releasePort(port);
    return { ok: false, reason: 'held', detail: heldMessage(heldNow) };
  }

  const startedAt = nowIso();
  // args_json: the profile's canonical args FROZEN at spawn — profiles mutate,
  // runs don't. This is what makes run history queryable per setting (AD-6).
  const ins = db.prepare(`
    INSERT INTO runs (profile_id, started_at, port, status, vram_estimate_mb, restart_of, args_json)
    VALUES (?, ?, ?, 'spawning', ?, ?, ?)
  `).run(profileId, startedAt, port, est.ok ? est.totalMb : null, restartOf, profile.args_json || '{}');
  const runId = ins.lastInsertRowid;
  const logPath = paths.runLogPath(runId);
  updateRun(runId, { log_path: logPath });

  const rt = {
    runId, profile, build, registryFlags, meta, port, cpuOnly,
    startedAt, startedT0: Date.now(),
    state: 'spawning',
    child: null, hJob: null, hProcess: null,
    parser: null, logStream: null,
    actuals: {}, vramActualByDevice: {}, vramBuffers: {},
    restartCount, portRetries: 0,
    stopRequested: false,
    healthAbort: new AbortController(),
    vramEstimateMb: est.ok ? est.totalMb : null,
    logBatch: [], logTimer: null,
  };
  active.set(runId, rt);
  spawnChild(rt);
  // A spawn that failed synchronously has already been finished with a card;
  // say so to the caller instead of handing back a runId that looks alive.
  if (TERMINAL_STATES.includes(rt.state)) {
    return { ok: false, reason: 'spawn-error', detail: rt.spawnError || null, runId };
  }
  return { ok: true, runId };
}

// A card in classifyCrash's shape for a failure llama-server never logged —
// Sindri's own (a refused spawn, a health timeout, a port that could not be
// re-allocated, a restart that could not start). The Servers page renders a
// card or nothing, so a finish without one was a bare 'failed' with the
// reason only in the DB row.
function makeCard(rt, { mode, title, message, suggestions = [], exitCode = null }) {
  return {
    mode, detail: {}, title, message,
    exitCode, exitCodeHex: hexExit(exitCode),
    lastStderr: rt.parser ? rt.parser.lastLines(CARD_LINES) : [],
    suggestions,
  };
}

function spawnChild(rt) {
  try {
    spawnChildInner(rt);
  } catch (e) {
    // Everything in here runs after active.set(): a throw that escaped left an
    // rt at 'spawning' with no child — counted resident, blocking every
    // exclusive launch, impossible to stop (hygiene review 2026-09-05). If a
    // process did get spawned before the throw it must not outlive this.
    console.error(`[supervisor] run ${rt.runId} spawn setup failed:`, e);
    rt.spawnError = e.message;
    if (rt.child && rt.pid) {
      if (rt.hProcess) jobObject.terminateProcessHandle(rt.hProcess);
      else { try { rt.child.kill(); } catch { /* already gone */ } }
    }
    if (!TERMINAL_STATES.includes(rt.state)) {
      finishRun(rt, {
        status: 'failed', failure_mode: 'spawn-error', stop_reason: e.message,
        card: makeCard(rt, {
          mode: 'spawn-error', title: 'Sindri could not set up the launch',
          message: `The server was not started: ${e.message}`,
          suggestions: ['Check the profile (its saved args, order and unrecognized tokens) and the registered build', 'See logs/main-errors.log for the stack'],
        }),
      });
    }
  }
}

// The OS process, or null after the run has been finished with a card: a
// spawn() that throws, or one that returns without a pid.
function spawnProcess(rt, argv) {
  let child;
  try {
    child = spawn(rt.build.path, argv, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    rt.spawnError = e.message;
    finishRun(rt, {
      status: 'failed', failure_mode: 'spawn-error', stop_reason: e.message,
      card: makeCard(rt, {
        mode: 'spawn-error', title: 'llama-server could not be started',
        message: `spawn failed: ${e.message}`,
        suggestions: ['Check the registered build path in Setup'],
      }),
    });
    return null;
  }
  rt.child = child;
  if (child.pid === undefined) {
    // spawn() returned but the OS refused (EACCES on a locked exe, ENOENT in
    // the race after existsSync, a folder where the exe should be): Node
    // leaves pid undefined NOW, reports on 'error' one tick later, and never
    // emits 'exit' (verified 2026-09-05). Finish on that message and leave —
    // everything after needs a pid, and updateRun(undefined) threw out of
    // startProfile with this rt stranded in `active` as a phantom resident
    // that blocked every exclusive launch and could not be stopped.
    child.once('error', (e) => {
      rt.spawnError = e.message;
      finishRun(rt, {
        status: 'failed', failure_mode: 'spawn-error', stop_reason: e.message,
        card: makeCard(rt, {
          mode: 'spawn-error', title: 'Windows refused to start llama-server',
          message: `${e.message} — the registered build path (${rt.build.path}) is not a runnable exe, is locked, or vanished.`,
          suggestions: ['Check the build path in Setup', 'Re-register the build if it was moved or updated'],
        }),
      });
    });
    return null;
  }
  return child;
}

// Job Object wrap — the hard rule 1 mechanism. Degrades visibly, never silently.
function attachJobObject(rt, child) {
  if (jobObject.isAvailable()) {
    try {
      rt.hJob = jobObject.createKillOnCloseJob();
      const { hProcess, ctime } = jobObject.assignPid(rt.hJob, child.pid);
      rt.hProcess = hProcess;
      updateRun(rt.runId, { pid: child.pid, pid_ctime: ctime });
    } catch (e) {
      degradedCleanup = true;
      send('proc:cleanup:degraded', { reason: 'job-object-assign-failed: ' + e.message });
      updateRun(rt.runId, { pid: child.pid });
    }
  } else {
    if (!degradedCleanup) {
      degradedCleanup = true;
      const err = jobObject.getInitError();
      send('proc:cleanup:degraded', { reason: 'koffi-init-failed: ' + (err ? err.message : 'unknown') });
    }
    updateRun(rt.runId, { pid: child.pid });
  }
}

// Log tee + parse: every stdout/stderr line to the run log on disk (bounded,
// run-log.js), to the live-log batch, and through the parser whose events feed
// handleLogEvent.
function attachLogTee(rt, child) {
  rt.logStream = createRunLog(paths.runLogPath(rt.runId), { onError: (e) => {
    // ENOSPC, an AV lock on the file, a logs folder gone read-only: a write
    // stream reports these on 'error', and with no listener that was an
    // uncaught exception in the main process — Sindri died, the Job Object
    // took llama-server with it, and an overnight queue ended there. Keep
    // supervising, stop teeing, and say so in the live log (never silent);
    // the UI tail keeps working from the parser's ring buffer.
    const msg = `[sindri] run log write failed (${e.code || 'error'}): ${e.message} — tee stopped, server still supervised`;
    console.error(`[supervisor] run ${rt.runId}: ${msg}`);
    rt.logStream = null;
    rt.logWriteError = e.message;
    queueLogLine(rt, 'sindri', msg);
  } });
  rt.parser = createLogParser({
    onLine: ({ stream, line }) => {
      if (rt.logStream) rt.logStream.write(line);
      queueLogLine(rt, stream, line);
    },
    onEvent: (ev) => handleLogEvent(rt, ev),
  });
  child.stdout.on('data', (d) => rt.parser.push(d, 'stdout'));
  child.stderr.on('data', (d) => rt.parser.push(d, 'stderr'));
}

// spawn → Job Object → log tee → exit/error listeners → the health gate.
// One function per concern since session 8 (2026-09-06); same order of
// runs-table writes, state changes and pushes as the one body before.
function spawnChildInner(rt) {
  const argv = buildArgv(rt.profile, rt.registryFlags, rt.port);
  setState(rt, 'spawning');

  const child = spawnProcess(rt, argv);
  if (!child) return;
  rt.pid = child.pid;
  attachJobObject(rt, child);
  attachLogTee(rt, child);

  child.on('exit', (code) => handleExit(rt, code));
  child.on('error', (e) => {
    // The process exists (pid checked above), so this is a post-spawn error —
    // a failed kill() or signal, not an exit. 'exit' stays the liveness truth;
    // the listener must exist regardless, or the emit is uncaught.
    console.error(`[supervisor] run ${rt.runId} child error: ${e.message}`);
  });

  updateRun(rt.runId, { status: 'loading' });
  setState(rt, 'loading', { loadLimit: health.loadLimit(argv, HEALTH_BASE_MS) });
  awaitReadiness(rt);
}

// Live-log batching: lines land in a 100 ms batch before one IPC push, so a
// llama-server load (thousands of lines) does not become thousands of sends.
function queueLogLine(rt, stream, line) {
  rt.logBatch.push({ ts: Date.now(), stream, line });
  if (!rt.logTimer) {
    rt.logTimer = setTimeout(() => {
      rt.logTimer = null;
      const lines = rt.logBatch.splice(0, rt.logBatch.length);
      if (lines.length) send('proc:server:log', { runId: rt.runId, lines });
    }, 100);
  }
}

async function awaitReadiness(rt) {
  const res = await health.waitUntilReady(rt.port, {
    timeoutMs: rt.loadLimit.ms, intervalMs: 500, signal: rt.healthAbort.signal,
  });
  if (rt.state !== 'loading') return; // exited/stopped while waiting
  if (res.ok) {
    rt.loadTimeMs = res.loadTimeMs;
    const ready = { status: 'running', load_time_ms: res.loadTimeMs };
    recordRun(rt, 'that it became ready', () => ({
      ...ready,
      actual_json: JSON.stringify(rt.actuals),
      vram_actual_mb: sumVramActual(rt),
      vram_projector_mb: projectorMb(rt),
    }), ready);
    setState(rt, 'running', { runningSince: Date.now() });
  } else if (res.reason === 'timeout') {
    // The kill below produces an 'exit', and handleExit owns the finish —
    // routed on this flag so the row and the card both say health-timeout.
    // Finishing here as well wrote the terminal row twice with two different
    // modes (the card generic, the row health-timeout) and armed two eviction
    // timers (hygiene review 2026-09-05). Only a child that would not die
    // within the stop grace is finished from here.
    rt.healthTimedOut = `no /health ready within ${rt.loadLimit.text}`;
    await stopChildHard(rt);
    if (!TERMINAL_STATES.includes(rt.state)) {
      finishRun(rt, {
        status: 'failed', failure_mode: 'health-timeout', stop_reason: rt.healthTimedOut,
        card: healthTimeoutCard(rt, null),
      });
    }
  }
  // 'aborted': exit/stop path owns the finish
}

function healthTimeoutCard(rt, exitCode) {
  return makeCard(rt, {
    mode: 'health-timeout', exitCode,
    title: 'Server never became ready',
    message: `${rt.healthTimedOut || 'the health gate timed out'} — Sindri stopped it. The last log lines usually say what it was doing (still loading a large model from a slow disk? waiting on something?).`,
    suggestions: ['Check the last log lines below', 'A model on a slow drive can take minutes to load — try again once it is cached'],
  });
}

// The projector's device cost, when it is on a GPU. Broken out because the wall
// discounts it (schema v8) — it is resident but cold, and the driver evicts it
// before anything the token loop is actually reading.
function projectorMb(rt) {
  if (!rt.mmprojMb || !rt.clipDevice || !GPU_DEVICE_RE.test(rt.clipDevice)) return null;
  return rt.mmprojMb;
}

// Our own device footprint, from llama.cpp's own announcements.
//
// Calibrated 2026-08-21 over 1,945 stored run logs (`npm run vram:validate`).
// This used to sum model + compute ONLY, which under-reported by a median
// 2.2 GB — and by 4.6 GB on a hybrid-SSM model at long context, where the KV
// and recurrent buffers alone are 4.6 GB. The shortfall did not sit still: it
// scaled with the model, so `foreignMb` (peak minus this) blamed other
// applications for memory we had allocated ourselves, and the sweep's wall
// gated on a whole-card number instead of a footprint.
//
// Every category the harness scored is counted. Adding each one lowered both
// the residual floor and its spread monotonically; the full set leaves a floor
// that no longer correlates with model size (r = -0.06), which is the signature
// of complete accounting.
function sumVramActual(rt) {
  let sum = 0;
  for (const [key, mb] of Object.entries(rt.vramBuffers || {})) {
    if (GPU_DEVICE_RE.test(key.split('|')[0])) sum += mb;
  }
  // The vision projector, when it is on a GPU backend. llama.cpp's own
  // worst-case figure covers the whole projector including its compute buffer,
  // which is why `clip_compute` is parsed separately and deliberately NOT added
  // here — adding both double-counts it. The projector IS device-resident:
  // vision runs carry ~1,420 MB that the other categories cannot explain, and
  // counting it collapses that gap to 225 MB of noise.
  if (rt.mmprojMb && rt.clipDevice && GPU_DEVICE_RE.test(rt.clipDevice)) sum += rt.mmprojMb;
  return sum > 0 ? Math.round(sum) : null;
}

// --- log events → runtime state ---------------------------------------------------
// handleLogEvent runs six recorders in a fixed order (2026-09-05; one body
// before). Order matters twice: compareDry rewrites `ev` BEFORE recordActual
// stores it, and scheduleActualsFlush runs last so the row it writes carries
// everything above.

// Device buffers, keyed (device, section, kind) and kept at their MAX rather
// than summed: llama.cpp RE-reserves and reprints the same buffer (run 2426
// prints the drafter's 193.02 MiB compute buffer twice), so accumulating
// would count it more than once. Section keeps the drafter's buffers distinct
// from the target's while still counting both — they are all our VRAM.
//
// Cache buffers are the exception (3.5.5, B23): a model with a sliding window
// has two, and both are there. They are printed once each, after the context
// they belong to (6,585 stored runs, no other order), so they are added up from
// one target context to the next. Until then the smaller was dropped: 3,515 of
// 6,293 runs short, the middle one by 253 MiB.
//
// A compute buffer the drafter shares with the model (3.5.6) is the model's: it
// is printed in both sections and is on the card once. Until then it was counted
// twice on every drafting run of b13359, by 760 to 6,354 MiB against nvidia-smi,
// and the sweep judges its limit on this sum.
function accountVram(rt, ev) {
  if (ev.id === 'n_ctx' && ev.ofContext) rt.cacheSums = {}; // a new load: the drafter's follow the target's
  if (ev.id === 'compute_shared') rt.draftSharesCompute = true;
  if (ev.id === 'model_buf' || ev.id === 'compute_buf' || ev.id === 'kv_buf' || ev.id === 'rs_buf') {
    const section = ev.id === 'compute_buf' && rt.draftSharesCompute ? 'main' : ev.section || 'main';
    const key = `${ev.device}|${section}|${ev.kind}`;
    let mb = ev.mb;
    if (ev.id === 'kv_buf') {
      rt.cacheSums = rt.cacheSums || {};
      mb = rt.cacheSums[key] = (rt.cacheSums[key] || 0) + ev.mb;
    }
    rt.vramBuffers = rt.vramBuffers || {};
    rt.vramBuffers[key] = Math.max(rt.vramBuffers[key] || 0, mb);
    // Kept for the per-device panel breakdown, unchanged in meaning.
    rt.vramActualByDevice[ev.device] = (rt.vramActualByDevice[ev.device] || 0) + ev.mb;
  }
  if (ev.id === 'mmproj_mem' && ev.mmprojMb) rt.mmprojMb = ev.mmprojMb;
  if (ev.id === 'clip_backend' && ev.clipDevice) rt.clipDevice = ev.clipDevice;
  // The recurrent (hybrid-SSM) state, recorded per run. Surfaced in the notes
  // since 2026-08-20; now also counted, because it is unambiguously resident.
  if (ev.id === 'rs_buf' && GPU_DEVICE_RE.test(ev.device || '')) {
    rt.recurrentMib = Math.max(rt.recurrentMib || 0, ev.mb);
  }
}

// Observed cache geometry (schema v7). rt.actuals keeps LAST-per-id, which is
// right for a panel row and useless here: a model builds 2-4 cache groups and
// the estimator needs all of them. They get their own accumulator (lesson #16
// — the parser firing is not the same as the value being stored, and only a
// DB assertion proves the latter). The parser already suppresses the draft
// section, so these are the TARGET's.
//
// `windowed` is llama.cpp's own word, said just before the cache it is about; a
// cache it did not name carries none (kvObservedJson).
function recordCacheGeometry(rt, ev) {
  if (ev.id === 'kv_kind') rt.kvKind = ev.windowed;
  if (ev.id === 'kv_types') {
    const windowed = rt.kvKind;
    rt.kvKind = undefined;
    rt.kvGroups = rt.kvGroups || [];
    const dup = rt.kvGroups.some((g) => g.cells === ev.cells && g.layers === ev.layers && g.embdPerLayer === ev.embdPerLayer && g.windowed === windowed);
    if (ev.embdPerLayer > 0 && ev.cells > 0 && ev.layers > 0 && !dup) {
      rt.kvGroups.push({
        cells: ev.cells, layers: ev.layers, embdPerLayer: ev.embdPerLayer,
        kType: ev.kType, vType: ev.vType, mib: ev.cacheMib, windowed,
      });
    }
  }
  if (ev.id === 'recurrent_size' && ev.recurrentMb > 0) rt.recurrentMib = ev.recurrentMb;
  if (ev.id === 'n_ctx' && ev.ofContext && ev.nCtx > 0) rt.observedCtx = ev.nCtx;
  if (ev.id === 'slots' && ev.nSlots > 0) rt.observedSlots = ev.nSlots;
  if (ev.id === 'n_ubatch' && ev.nUbatch > 0) rt.observedUbatch = ev.nUbatch;
}

// Throughput: the tok_s the run history keeps, the live readout the Servers
// page shows, and the draft acceptance that rides the same readout.
function recordThroughput(rt, ev) {
  // A generation that stops on its very first token logs "0.00 ms / 1 tokens"
  // = exactly 1e6 t/s. That's a timing artifact, not throughput — never persist
  // it to run history or flash it on the Servers page (2026-08-08, sweeps
  // 139/144 were poisoned by exactly this).
  const degenerateTps = ev.id === 'gen_tps' && (ev.genTokens === 1 || ev.tokS >= MAX_SANE_TOK_S);
  if (ev.id === 'gen_tps' && ev.tokS && !degenerateTps) {
    updateRun(rt.runId, { tok_s: ev.tokS });
  }
  // Live speed readout (2026-07-20): the parser already extracts per-request
  // t/s — surface it to the Servers page instead of making the user read logs.
  if ((ev.id === 'prompt_tps' || ev.id === 'gen_tps') && !degenerateTps) {
    rt.speeds = { ...(rt.speeds || {}) };
    if (ev.id === 'prompt_tps') rt.speeds.promptTokS = ev.promptTokS;
    else rt.speeds.tokS = ev.tokS;
    rt.speeds.at = Date.now();
    send('proc:server:speed', { runId: rt.runId, ...rt.speeds });
  }
  // Draft acceptance rides the same readout (2026-08-25). llama-server prints
  // it in the SAME print_timing block as the t/s, per request, so it arrives
  // at the t/s cadence for free — and on a drafting profile the t/s wobble IS
  // the acceptance wobble (live, a 26B MoE with draft-mtp: 0.53 → 69 t/s,
  // 0.66 → 80 t/s). Last request in the readout; the session total is exact
  // because the line carries raw accepted/generated counts, not just a ratio.
  // Zero drafted (a first-token stop) says nothing — skip it, never divide.
  if (ev.id === 'spec_accept' && ev.drafted > 0) {
    rt.speeds = { ...(rt.speeds || {}) };
    rt.speeds.acceptRate = ev.acceptRate;
    rt.speeds.meanLen = ev.meanLen;
    rt.speeds.draftAccepted = (rt.speeds.draftAccepted || 0) + ev.accepted;
    rt.speeds.draftGenerated = (rt.speeds.draftGenerated || 0) + ev.drafted;
    rt.speeds.at = Date.now();
    send('proc:server:speed', { runId: rt.runId, ...rt.speeds });
  }
}

// DRY (2026-09-01): the profile asked for a multiplier; the per-request
// sampler line says what the request actually ran with. A mismatch is a
// client sending its own dry_multiplier (web UI Settings, SillyTavern) — say
// so in the row, the way a silently-disabled speculation run is flagged, so
// DRY that is on and changes nothing has its answer in the panel. Only when
// the profile SET the flag: a client turning DRY on by itself is its business.
// Rewrites `ev` in place; recordActual stores the rewritten row.
function compareDry(rt, ev) {
  if (!(ev.id === 'dry' && rt.profile && ev.dryMultiplier != null)) return;
  let want;
  try { want = JSON.parse(rt.profile.args_json || '{}')['--dry-multiplier']; } catch { want = undefined; }
  const wantN = want === undefined ? NaN : Number(want);
  if (Number.isFinite(wantN) && Math.abs(wantN - ev.dryMultiplier) > 1e-6) {
    ev.warn = true;
    ev.actual = `${ev.actual} — client override (profile asked ${wantN})`;
  }
}

// The requested-vs-actual row, stored and pushed. Which ids are rows is the
// shared list the panel renders from — a row the panel lists reaches storage
// by construction (2026-09-07: `mmproj_mem` was listed and never stored, the
// template rows stored and never listed; three lists, no check between them).
function recordActual(rt, ev) {
  if (!PANEL_ROW_IDS.has(ev.id)) return;
  // spec_accept is keyless but IS a panel row — before 2026-08-16 it never
  // reached actuals and "Draft accepted" could not render (the m8 gate
  // asserted on parser events, not this pipeline: lesson #16's blind spot).
  // warn and the speculation-evidence fields must survive storage too: the
  // panel styles on `warn`, and the sweep's draft dimension (§9.5 SD-3)
  // reads specMode/acceptRate from runs.actual_json as its proof-it-ran.
  const entry = { key: ev.key, actual: ev.actual, raw: ev.raw };
  if (ev.warn) entry.warn = true;
  if (ev.specMode) entry.specMode = ev.specMode;
  if (ev.acceptRate != null) {
    entry.acceptRate = ev.acceptRate; entry.accepted = ev.accepted;
    entry.drafted = ev.drafted; entry.meanLen = ev.meanLen;
  }
  rt.actuals[ev.id] = entry;
  send('proc:server:actual', { runId: rt.runId, id: ev.id, ...entry });
}

// Throttled actual_json refresh once running.
function scheduleActualsFlush(rt) {
  if (rt.state !== 'running' || rt.actualsDirty) return;
  rt.actualsDirty = true;
  setTimeout(() => {
    rt.actualsDirty = false;
    const vramActualMb = sumVramActual(rt);
    if (vramActualMb !== rt.vramSentMb) pushStatus(rt); // a buffer grew after the run was ready
    updateRun(rt.runId, {
      actual_json: JSON.stringify(rt.actuals),
      vram_actual_mb: vramActualMb,
      vram_projector_mb: projectorMb(rt),
      kv_observed_json: kvObservedJson(rt),
    });
  }, 2000);
}

function handleLogEvent(rt, ev) {
  accountVram(rt, ev);
  recordCacheGeometry(rt, ev);
  recordThroughput(rt, ev);
  compareDry(rt, ev);
  recordActual(rt, ev);
  scheduleActualsFlush(rt);
}

// The largest compute buffer each context announced on the card, from the same
// tally vram_actual_mb is summed from (accountVram). The fullest card, if there
// are several: the estimate prices one.
function observedCompute(rt) {
  const largest = (section) => Math.max(0, ...Object.entries(rt.vramBuffers || {})
    .filter(([key]) => { const [device, s, kind] = key.split('|'); return kind === 'compute' && s === section && GPU_DEVICE_RE.test(device); })
    .map(([, mb]) => mb));
  const mainMib = largest('main');
  return mainMib > 0 ? { mainMib, draftMib: largest('draft'), ...(rt.draftSharesCompute ? { draftShared: true } : {}) } : null;
}

// The v7 payload: what llama.cpp actually built, in the shape the estimator can
// re-price at any context. Null until the cache lines have been seen, so a run
// that dies during load never overwrites a good earlier observation.
function kvObservedJson(rt) {
  if (!rt.kvGroups || !rt.kvGroups.length) return null;
  const nCtx = rt.observedCtx || null;
  if (!nCtx) return null;
  return JSON.stringify({
    nCtx,
    nSeq: rt.observedSlots || null,
    nUbatch: rt.observedUbatch || null,
    // A windowed (SWA) cache: its size is window-derived and does NOT move with
    // -c. Its kind is what llama.cpp called it. By size alone (the rule until
    // 3.5.5, kept for a build that stops naming them) a launch at a context no
    // longer than the window taught that every layer holds the whole context:
    // 2,448 MiB for a 755 MiB cache.
    groups: rt.kvGroups.map((g) => ({ ...g, windowed: g.windowed ?? g.cells < nCtx })),
    recurrentMib: rt.recurrentMib || null,
    // The card's compute buffers (3.5.5): the model's own context and, with a
    // drafter, the second one. No schema step: a key of this JSON.
    compute: observedCompute(rt),
    // The model's WHOLE recurrent state, wherever its layers were: the line is
    // `llama_memory_recurrent: size =`, the sum of the per-device buffers (so in
    // every stored run that prints both, 2026-12-16). Until 3.5.5 it was divided
    // by the offload share as if it were the card's part and stored beside this
    // as `recurrentFullMib`: 10,534 MiB for a 2,394 MiB state after one run at
    // -ngl 15 of 66. Rows from then still carry that key; nothing reads it.
    observedAt: nowIso(),
  });
}

// Internal port-bind retry: config is fine, the port was taken between probe
// and bind. Invisible to the restart budget. True when the retry owns the rt
// from here (a fresh spawn, or a finish because no port could be found).
function retryPortBind(rt, code, card) {
  if (!(card.mode === 'port-bind' && rt.state === 'loading' && rt.portRetries < PORT_RETRY_MAX)) return false;
  rt.portRetries += 1;
  portAlloc.releasePort(rt.port);
  portAlloc.allocatePort().then((p) => {
    rt.port = p;
    rt.healthAbort = new AbortController();
    updateRun(rt.runId, { port: p });
    spawnChild(rt);
  }).catch((e) => {
    // The retry itself failed: say THAT, not the previous port-bind story.
    console.error(`[supervisor] run ${rt.runId} port re-allocation failed:`, e);
    finishRun(rt, {
      status: 'failed', exit_code: code, failure_mode: 'port-alloc-failed', stop_reason: e.message,
      card: makeCard(rt, {
        mode: 'port-alloc-failed', exitCode: code,
        title: 'Could not find a free port to retry on',
        message: `llama-server lost its port to another process and Sindri could not allocate a replacement: ${e.message}`,
        suggestions: ['Launch again', 'Check what else is binding localhost ports'],
      }),
    });
  });
  return true;
}

// Restart policy (hard rule 4): NEVER on unknown-flag — that's a config error,
// and it also means validation missed it. Deterministic failures don't restart.
// The set lives in log-parser beside the modes themselves; the sweep uses the
// same list to decide that a candidate failure is a config error, not a k.
// Decided BEFORE the finish so eviction is explicit: a run that will not be
// restarted (gave up, deterministic mode, died while loading) is evicted
// like any other terminal run instead of lingering in `active` for the
// session because its profile happens to have restart on. Resets the restart
// count when the run had been up for RESTART_RESET_MS — that is part of the
// decision, not a side effect of it.
function decideRestart(rt, card, wasLoading) {
  const deterministic = DETERMINISTIC_FAILURE_MODES.includes(card.mode);
  const restartEnabled = !!rt.profile.restart_on_crash;
  if (rt.runningSince && Date.now() - rt.runningSince > RESTART_RESET_MS) rt.restartCount = 0;
  return !deterministic && restartEnabled && !rt.stopRequested && !wasLoading
    && rt.restartCount < MAX_RESTARTS;
}

// Exponential backoff, then a fresh run through startProfile. The old rt is
// dropped from `active` only when the new one is about to be made.
function scheduleRestart(rt) {
  const delay = RESTART_DELAYS_MS[Math.min(rt.restartCount, RESTART_DELAYS_MS.length - 1)];
  rt.restartInfo = { attempt: rt.restartCount + 1, maxAttempts: MAX_RESTARTS, nextAttemptAt: Date.now() + delay };
  setState(rt, 'waiting-restart');
  rt.restartTimer = setTimeout(async () => {
    rt.restartTimer = null;
    if (rt.stopRequested) { cancelPendingRestart(rt, rt.stopReason || 'stop'); return; }
    active.delete(rt.runId);
    // A restart that cannot start (build gone, port allocation failed, the
    // profile's row corrupted or deleted, an exclusive conflict with a run
    // the user started meanwhile) used to vanish: no new run, and the old
    // card already deleted from `active`, so the UI simply lost the server.
    let res;
    try { res = await startProfile(rt.profile.id, { restartOf: rt.runId, restartCount: rt.restartCount + 1 }); }
    catch (e) { res = { ok: false, reason: 'exception', detail: e.message }; }
    if (!res || !res.ok) restartFailed(rt, res || { reason: 'no-response' });
  }, delay);
}

// The child exited: a deliberate stop, a health timeout, a port-bind retry,
// or a crash — classified, finished, and maybe restarted. One function per
// concern since session 8 (2026-09-06); same order of finishes, state
// changes and row writes as the one body before.
function handleExit(rt, code) {
  // Idempotent: an 'exit' landing after a finish already written (a spawn
  // 'error' followed by a late 'exit', or two paths racing to kill) must not
  // write a second terminal row or arm a second eviction timer.
  if (TERMINAL_STATES.includes(rt.state)) return;
  rt.exitCode = code;
  rt.healthAbort.abort();
  if (rt.parser) rt.parser.flush();
  if (rt.logStream) rt.logStream.end();
  rt.logStream = null;

  if (rt.state === 'stopping') {
    // Carry the reason stopRun recorded — finishRun's null default was wiping
    // stop_reason on every deliberate stop (found by the p2 gate, 2026-07-19).
    finishRun(rt, { status: 'stopped', exit_code: code, stop_reason: rt.stopReason || null });
    return;
  }
  if (rt.healthTimedOut) {
    // awaitReadiness killed it: one finish, one mode, one card (see there).
    finishRun(rt, {
      status: 'failed', exit_code: code, failure_mode: 'health-timeout',
      stop_reason: rt.healthTimedOut, card: healthTimeoutCard(rt, code),
    });
    return;
  }

  const card = classifyCrash({
    exitCode: code,
    lastLines: rt.parser ? rt.parser.lastLines(CARD_LINES) : [],
    vramEstimateMb: rt.vramEstimateMb,
    ubatch: rt.actuals.n_ubatch ? Number(rt.actuals.n_ubatch.actual) : null,
  });
  if (retryPortBind(rt, code, card)) return;

  rt.crashCard = card;
  const wasLoading = rt.state === 'loading';
  const willRestart = decideRestart(rt, card, wasLoading);

  finishRun(rt, {
    status: wasLoading ? 'failed' : 'crashed',
    exit_code: code,
    failure_mode: card.mode,
    card,
    keepActive: willRestart,
  });

  if (willRestart) scheduleRestart(rt);
}

// The scheduled restart did not produce a new run: put the old one back on
// the board as what it is (crashed), with the reason on its restart info and
// a card, and let it age out like any other finished run.
function restartFailed(rt, res) {
  const why = `${res.reason || 'unknown'}${res.detail ? ` (${res.detail})` : ''}`;
  console.error(`[supervisor] run ${rt.runId}: restart ${rt.restartInfo ? rt.restartInfo.attempt : '?'} could not start: ${why}`);
  rt.restartInfo = { ...(rt.restartInfo || {}), failed: why, nextAttemptAt: null };
  const crash = rt.crashCard;
  rt.crashCard = makeCard(rt, {
    mode: 'restart-failed', exitCode: rt.exitCode != null ? rt.exitCode : null,
    title: 'Automatic restart could not start the server',
    message: `After the crash (${crash ? crash.title : 'see history'}), restart attempt ${rt.restartInfo.attempt || '?'} was refused: ${why}. The server is NOT running.`,
    suggestions: ['Fix the reason above and launch the profile again', res.reason === 'exclusive-conflict' ? 'Another server was started in the meantime — exclusive mode keeps one resident' : null].filter(Boolean),
  });
  recordRun(rt, 'that its restart failed', () => ({ stop_reason: `restart-failed: ${why}` }));
  active.set(rt.runId, rt);
  setState(rt, 'crashed');
  armEviction(rt);
}

// A deliberate stop while a restart is pending cancels the restart. The run
// itself already finished (crashed, row written); nothing here rewrites that —
// it only stops the timer and lets the card age out. Before 2026-09-05 this
// path went through stopChildHard, which returns at once for an exited child,
// and the rt sat at 'stopping' for the rest of the session: not resident to
// the proxy, but an exclusive conflict for every launch and a card that said
// 'stopping' forever.
function cancelPendingRestart(rt, reason) {
  if (rt.restartTimer) { clearTimeout(rt.restartTimer); rt.restartTimer = null; }
  rt.stopRequested = true;
  rt.stopReason = reason;
  rt.restartInfo = { ...(rt.restartInfo || {}), cancelled: reason, nextAttemptAt: null };
  recordRun(rt, 'that its restart was cancelled', () => ({ stop_reason: `restart-cancelled: ${reason}` }));
  setState(rt, 'crashed');
  armEviction(rt);
}

// Keep a finished run's card on the board for a beat, then drop it.
function armEviction(rt) {
  if (rt.evictTimer) clearTimeout(rt.evictTimer);
  rt.evictTimer = setTimeout(() => {
    rt.evictTimer = null;
    if (TERMINAL_STATES.includes(rt.state) && active.get(rt.runId) === rt) active.delete(rt.runId);
  }, EVICT_AFTER_MS);
}

function finishRun(rt, { status, exit_code = null, failure_mode = null, stop_reason = null, card = null, keepActive = false }) {
  // What the run ended as, kept on the runtime for waitForRun's rejection:
  // the same facts the row gets, without a read-back.
  rt.finish = { status, failureMode: failure_mode, stopReason: stop_reason };
  // The row, then the state — and the state whatever the row does (B11).
  const ended = { status, ended_at: nowIso(), exit_code, failure_mode, stop_reason };
  recordRun(rt, `its end (${status})`, () => ({
    ...ended,
    actual_json: JSON.stringify(rt.actuals),
    vram_actual_mb: sumVramActual(rt),
    vram_projector_mb: projectorMb(rt),
    kv_observed_json: kvObservedJson(rt),
  }), ended);
  portAlloc.releasePort(rt.port);
  jobObject.closeHandles({ hJob: rt.hJob, hProcess: rt.hProcess });
  rt.hJob = rt.hProcess = null;
  if (card) rt.crashCard = card;
  setState(rt, status);
  // keepActive: handleExit is about to schedule a restart and owns the rt's
  // fate; everything else ages out of `active` from here.
  if (!keepActive) armEviction(rt);
}

async function stopChildHard(rt) {
  // Three shapes arrive here: a spawned child (rt.child), an adopted orphan
  // (no child; a pid and, outside degraded mode, an hProcess), and a run that
  // never got a process. Keying on rt.child made Stop a silent no-op for
  // adopted runs until 2026-09-05: 'stopping' was written, ok returned, and
  // the process kept its VRAM.
  if (!rt.pid) return;
  if (rt.child && rt.child.exitCode != null) return;
  const exited = rt.child
    ? new Promise((resolve) => rt.child.once('exit', resolve))
    : waitForPidExit(rt.pid, STOP_GRACE_MS + 2500);
  if (rt.hProcess) jobObject.terminateProcessHandle(rt.hProcess);
  else {
    if (rt.child) { try { rt.child.kill(); } catch { /* already gone */ } }
    // Degraded mode sledgehammer:
    try { require('node:child_process').execFile('taskkill', ['/PID', String(rt.pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* best effort */ }
  }
  const timeout = sleep(STOP_GRACE_MS).then(() => 'timeout');
  const winner = await Promise.race([exited, timeout]);
  if (winner === 'timeout' && rt.hJob) {
    jobObject.terminateJob(rt.hJob);
    await Promise.race([exited, sleep(2000)]);
  }
  // An adopted run has no 'exit' event; its finish is written here.
  if (rt.adopted && !isPidAlive(rt.pid)) handleAdoptedExit(rt);
}

// signal-0 liveness. libuv answers from GetExitCodeProcess != STILL_ACTIVE, so
// the hProcess we still hold open does not keep a dead pid looking alive.
function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function waitForPidExit(pid, maxMs, intervalMs = 100) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const t = setInterval(() => {
      if (!isPidAlive(pid)) { clearInterval(t); resolve('exited'); }
      else if (Date.now() - t0 > maxMs) { clearInterval(t); resolve('timeout'); }
    }, intervalMs);
  });
}

// Adopted runs have no child 'exit': the liveness poll (or the stop path,
// which polls faster) is their exit, and it honours a deliberate stop the way
// handleExit does — 'stopped' with the reason, not 'crashed'.
function handleAdoptedExit(rt) {
  if (rt.livenessTimer) { clearInterval(rt.livenessTimer); rt.livenessTimer = null; }
  if (TERMINAL_STATES.includes(rt.state)) return;
  if (rt.state === 'stopping') finishRun(rt, { status: 'stopped', stop_reason: rt.stopReason || null });
  else finishRun(rt, { status: 'crashed', failure_mode: 'adopted-process-died' });
}

// `stoppedFor` is for a stop some program asked for, not a person: what it was
// for, as slow-load.js words it ({ by: 'swap' | 'unload' | 'hold' | 'sweep',
// who, profileName }). A person who stops a model knows; left out, nothing is
// said of it. The run's row keeps `reason` alone.
async function stopRun(runId, reason = 'user-stop', stoppedFor = null) {
  const rt = active.get(runId);
  if (!rt) return { ok: false, reason: 'not-active' };
  // A finished run lingers in `active` for 60 s; stopping it again must not
  // overwrite the recorded status with 'stopping'.
  if (TERMINAL_STATES.includes(rt.state)) return { ok: false, reason: 'already-terminal', state: rt.state };
  // Nothing to kill: the process is already gone and only the restart is
  // pending. Cancel that instead of walking a dead child through 'stopping'.
  if (rt.state === 'waiting-restart') {
    cancelPendingRestart(rt, reason);
    return { ok: true, cancelledRestart: true };
  }
  rt.stopRequested = true;
  rt.stopReason = reason;
  rt.stoppedFor = stoppedFor;
  rt.healthAbort.abort();
  // Stop stops, whether or not 'stopping' reaches the row (B11, hard rule 1).
  recordRun(rt, 'that it is being stopped', () => ({ status: 'stopping', stop_reason: reason }));
  setState(rt, 'stopping');
  await stopChildHard(rt);
  return { ok: true };
}

async function stopAll(reason = 'app-quit') {
  await Promise.all([...active.keys()].map((id) => stopRun(id, reason)));
}

function listActive() {
  return [...active.values()].map(statusPayload);
}

// The runs that hold (or are about to hold) a llama-server process — what the
// residency policy, the proxy, the sweep and the queue mean by "resident".
function listResident() {
  return listActive().filter((r) => LIVE_STATES.includes(r.state));
}

// The args a live run was launched with (the profile row as it was at spawn,
// not as edited since): what the proxy reads a run's system prompt from, so
// the web UI and API callers get the same text until the next launch. Null
// for a run that is not on the board.
function runProfileArgs(runId) {
  const rt = active.get(runId);
  if (!rt) return null;
  return safeJsonParse(rt.profile.args_json || '{}', {}, 'profile.args_json');
}

// How many answers a server is in the middle of, by its own word: GET /slots,
// `is_processing` — true from the first token of the prompt to the last of the
// answer, whoever asked (measured on b13171, 2026-12-15: 1 to 3 ms, busy or
// not). The proxy only knows what came through it; this also sees the server's
// own chat page. null = it cannot say: not running yet, --no-slots (501), a key
// Sindri does not have, no reply in time.
const SLOTS_TIMEOUT_MS = 1500;
async function busySlots(runId) {
  const rt = active.get(runId);
  if (!rt || rt.state !== 'running') return null;
  try {
    const key = String(safeJsonParse(rt.profile.args_json, {}, `run ${runId} args_json`)['--api-key'] || '').split(',')[0].trim();
    const res = await fetch(`http://127.0.0.1:${rt.port}/slots`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(SLOTS_TIMEOUT_MS),
    });
    if (!res.ok) { await res.arrayBuffer(); return null; }
    const slots = await res.json();
    return Array.isArray(slots) ? slots.filter((s) => s && s.is_processing === true).length : null;
  } catch {
    return null;
  }
}

function getActuals(runId) {
  const rt = active.get(runId);
  if (rt) return rt.actuals;
  const row = getDb().prepare('SELECT actual_json FROM runs WHERE id = ?').get(runId);
  return row && row.actual_json ? JSON.parse(row.actual_json) : {};
}

function logTail(runId, n = RING_SIZE) {
  const rt = active.get(runId);
  if (rt && rt.parser) return rt.parser.lastLines(n).map((line) => ({ line }));
  const row = getDb().prepare('SELECT log_path FROM runs WHERE id = ?').get(runId);
  // The end of the file only: a finished run's log can be far bigger than a
  // string (run-5246.log reached 22.5 GB before run logs were bounded).
  if (row && row.log_path && fs.existsSync(row.log_path)) {
    return readTail(row.log_path, n).map((line) => ({ line }));
  }
  return [];
}

// Adopt an already-running llama-server (orphans.js hands us the pid).
function adoptExternal({ pid, port, profileId = null, restartOf = null }) {
  const db = getDb();
  // The profile is looked up FIRST: the orphan scan hands over the profile_id
  // of a historical runs row, and that profile may have been deleted since.
  // Inserting with it failed the FK (foreign_keys ON) and threw out of the
  // startup reconcile; past the insert, an undefined rt.profile made
  // listActive() throw for every caller (hygiene review 2026-09-05). A gone
  // profile adopts as anonymous, and the card says why.
  let profile = profileId ? db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId) : null;
  if (profileId && !profile) {
    console.warn(`[supervisor] adopt pid ${pid}: profile #${profileId} no longer exists — adopting without a profile`);
    profile = { id: null, name: `adopted pid ${pid} (profile #${profileId} deleted)`, restart_on_crash: 0 };
    profileId = null;
  }
  if (!profile) profile = { id: null, name: `adopted pid ${pid}`, restart_on_crash: 0 };

  let hJob = null, hProcess = null, ctime = null;
  if (jobObject.isAvailable()) {
    hJob = jobObject.createKillOnCloseJob();
    ({ hProcess, ctime } = jobObject.assignPid(hJob, pid));
  }
  const ins = db.prepare(`
    INSERT INTO runs (profile_id, started_at, port, pid, pid_ctime, status, restart_of)
    VALUES (?, ?, ?, ?, ?, 'running', ?)
  `).run(profileId, nowIso(), port, pid, ctime, restartOf);
  const runId = ins.lastInsertRowid;

  const rt = {
    runId, profile, build: null, registryFlags: [], meta: null, port, pid,
    startedAt: nowIso(), startedT0: Date.now(),
    state: 'running', runningSince: Date.now(),
    child: null, hJob, hProcess, adopted: true,
    parser: null, logStream: null, actuals: {}, vramActualByDevice: {}, vramBuffers: {},
    restartCount: 0, portRetries: 0, stopRequested: false,
    healthAbort: new AbortController(),
    logBatch: [], logTimer: null,
  };
  active.set(runId, rt);

  // No child handle: poll liveness via the process signal-0 trick. The stop
  // path shares handleAdoptedExit, so a deliberate stop lands as 'stopped'.
  rt.livenessTimer = setInterval(() => { if (!isPidAlive(pid)) handleAdoptedExit(rt); }, 3000);
  pushStatus(rt);
  return { ok: true, runId };
}

// Rendered-prompt preview (2026-09-02): POST the running server's own
// /apply-template with a one-line user turn and return what the Jinja template
// produces — no inference, no VRAM. This is how a thinking-level setting is
// PROVED rather than trusted: --reasoning-effort is a soft instruction the
// template writes into the system block, and the only way to see whether it
// (or an override template, or a client kwarg) took is to read the render.
// A template that rejects the level answers HTTP 500 here exactly as it would
// on a real request, so the error is shown verbatim instead of swallowed.
async function applyTemplate(runId, opts = {}) {
  const rt = active.get(runId);
  if (!rt || rt.state !== 'running' || !rt.port) return { ok: false, reason: 'not-running' };
  const messages = Array.isArray(opts.messages) && opts.messages.length
    ? opts.messages
    : [{ role: 'user', content: String(opts.content || 'hi') }];
  const body = { messages };
  if (opts.reasoningEffort) body.reasoning_effort = String(opts.reasoningEffort);
  if (opts.kwargs && typeof opts.kwargs === 'object') body.chat_template_kwargs = opts.kwargs;
  try {
    const res = await fetch(`http://127.0.0.1:${rt.port}/apply-template`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON: shown raw */ }
    if (!res.ok) {
      const msg = (json && json.error && json.error.message) || text;
      return { ok: false, reason: `http-${res.status}`, error: String(msg).slice(0, 2000) };
    }
    return { ok: true, prompt: json && typeof json.prompt === 'string' ? json.prompt : text };
  } catch (e) {
    return { ok: false, reason: 'fetch-failed', error: e.message };
  }
}

function registerSupervisor(windowGetter) {
  setWindowGetter(windowGetter);
  taskbarBadge.init(windowGetter);
  handle('proc:server:start', (e, profileId, opts) => startProfile(profileId, opts || {}));
  handle('proc:server:stop', (e, runId) => stopRun(runId, 'user-stop'));
  handle('proc:server:restart', async (e, runId) => {
    const rt = active.get(runId);
    if (!rt) return { ok: false, reason: 'not-active' };
    const profileId = rt.profile.id;
    await stopRun(runId, 'user-restart');
    return startProfile(profileId, { stopActive: true });
  });
  handle('proc:server:list', () => listActive());
  handle('proc:server:actual', (e, runId) => getActuals(runId));
  handle('proc:server:log-tail', (e, runId, opts) => logTail(runId, (opts && opts.lines) || RING_SIZE));
  handle('proc:server:apply-template', (e, runId, opts) => applyTemplate(runId, opts || {}));
  handle('proc:cleanup:status', () => ({
    degraded: degradedCleanup || !jobObject.isAvailable(),
    error: jobObject.getInitError() ? jobObject.getInitError().message : null,
  }));
}

module.exports = {
  registerSupervisor, startProfile, stopRun, stopAll, listActive, listResident, adoptExternal,
  waitForRun, // the proxy's swap and the sweep's candidate load wait here, not on a poll
  MAX_TIMER_MS, // the proxy's other limit out of the settings
  EXCLUSIVE_PREEMPT, // the stop reason the sweep reads as "the user launched something"
  busySlots, // the proxy: what reaches a server past it
  getActuals, // sweep draft-dimension evidence guard (§9.5 SD-3) + IPC
  runProfileArgs, // the proxy's default system prompt (3.3.1)
  buildArgv, handleLogEvent, kvObservedJson, sumVramActual, statusPayload, // exported for smoke tests (d2 covers the actuals pipeline, m9 the v7 payload, m8 what a run holds)
  TERMINAL_STATES, LIVE_STATES, // the one definition of "finished" / "resident" — callers should stop re-typing them
};
