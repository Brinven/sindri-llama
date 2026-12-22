'use strict';
// v1.5 swap proxy (PRD §9.1). One stable front port; OpenAI-compatible requests
// routed by the `model` field to the profile that owns that route; backends
// spun up on demand through the SUPERVISOR (PD-4 — the proxy never spawns a
// process itself), previous resident drained and stopped per the residency
// policy.
//
// PD-1: lives in the main process — up while Sindri is up, no daemon.
// PD-2: binds 127.0.0.1 only; port from settings (default 4610); bind failure
//       is loud, never a silent port shift.
// PD-5: SSE passes through unbuffered via node:http.
// PD-6: requests for an unloaded route queue (time-bounded — proxy_queue_max_s,
//       default 120 s; not count-bounded); in-flight generations
//       are never killed by a swap — it waits for them to end, however long,
//       and that wait is not counted against the bound (3.5.4); streaming
//       clients get comment heartbeats (": sindri-loading") while they wait.

const http = require('node:http');
const { handle: ipcHandle } = require('./ipc-handle');

const { getDb, getSetting, getSettingNum, setSetting } = require('./db');
const supervisor = require('./supervisor');
const { routeSlug } = require('./profiles');
const { send, setWindowGetter } = require('./ipc-send');
const { nowIso, sleep } = require('./util');
const { isEmbeddingArgs, isCpuOnlyArgs } = require('./shared/serving.js');
const { systemMessageOfArgs, withDefaultSystemMessage } = require('./shared/webui-config.js');
const callerMod = require('./caller');
const { readHold, heldMessage } = require('./hold-state');
const requestGate = require('./request-gate');
const slowLoad = require('./slow-load');
const cutWarning = require('./cut-warning');

const DEFAULT_PORT = 4610;
const MAX_BODY_BYTES = 128 * 1024 * 1024; // vision requests carry base64 images
const POLL_MS = 250;                      // the in-flight drain's poll
const HEALTH_PATH_DEFAULT = '/health';    // an external route's probe path when none is stored
const PROXY_ERROR_TYPE = 'sindri_proxy_error'; // the `type` in every OpenAI-shaped error body
const HELD_ERROR_TYPE = 'sindri_held';         // ...but one: a route whose card is held (hold.js)
const LOADING_HEARTBEAT = ': sindri-loading\n\n'; // SSE comment that keeps a streaming client alive through a load (PD-6)
const CLIENT_CLOSED = 499; // logged status of a request whose client hung up before the answer ended (nginx's code; never sent)

let server = null;
let lastError = null;

// Per-run bookkeeping the supervisor doesn't have: which PROXIED requests are
// in flight against a backend, when it last served one, and whether the
// proxy started it (idle-unload only ever touches runs the proxy started).
const inFlight = new Map();      // runId -> Set of { caller }, one per request
const inFlightOn = (runId) => { const s = inFlight.get(runId); return s ? s.size : 0; };
const lastServed = new Map();    // runId -> epoch ms
const startedByProxy = new Set(); // runId
// Who asked (2026-10-11): per run, the caller whose request loaded it and
// everyone it has served since. In memory for this session's runs — the
// Servers page shows exactly those; the durable record is proxy_requests.
const runCallers = new Map();    // runId -> { loadedFor: {caller, at, route} | null, served: Map(pid|'?' -> {caller, n, lastAt}) }
const RUN_CALLERS_MAX = 200;
let lastSwapMs = null;
let queueDepth = 0;
let sweepTimer = null;

// One swap at a time. Every ensure() chains behind the previous one, so two
// simultaneous requests for different routes cannot interleave their
// drain/stop/start sequences.
let swapChain = Promise.resolve();
// How many requests for a chat model (any route that is not a companion) are
// in that chain, waiting or being served by it. See readyBackend.
let chatSwaps = 0;
// The time that chain has spent waiting for answers in flight to end, in ms
// since start-up, the wait under way included. See waitOf.
let drainedMs = 0;
let drainingSince = 0;
const drainedTotal = () => drainedMs + (drainingSince ? Date.now() - drainingSince : 0);

// --- route table ---------------------------------------------------------------
// Routes are opted-in profiles (PD-3). First profile to claim a route name wins;
// later collisions are reported, not silently renamed.
function routeTable() {
  const rows = getDb().prepare(
    'SELECT id, name, proxy_route, proxy_pinned, companion, args_json, quant, ctx FROM profiles WHERE proxy_enabled = 1 ORDER BY id'
  ).all();
  const routes = new Map();
  const conflicts = [];
  for (const r of rows) {
    const route = r.proxy_route || routeSlug(r.name);
    if (routes.has(route)) { conflicts.push({ route, profileId: r.id, profileName: r.name }); continue; }
    let vision = false;
    let embedding = false;
    let cpuOnly = false;
    try {
      const args = JSON.parse(r.args_json || '{}');
      vision = args['--mmproj'] !== undefined;
      embedding = isEmbeddingArgs(args);
      cpuOnly = isCpuOnlyArgs(args);
    } catch { /* malformed args: none of the three */ }
    routes.set(route, {
      route, profileId: r.id, profileName: r.name, pinned: !!r.proxy_pinned,
      companion: !!r.companion, embedding, cpuOnly,
      vision, quant: r.quant || null, ctx: r.ctx || null,
    });
  }
  // v1.7 external routes (PRD §9.6). Merged AFTER profile routes: a name
  // collision is reported, never silently shadowed (XR-1); a non-localhost
  // target with the LAN gate off is EXCLUDED and surfaced via the panel, so a
  // setting flipped back off cannot leave a LAN route quietly serving (XR-2).
  for (const r of externalRows()) {
    if (!r.enabled) continue;
    if (routes.has(r.route)) {
      conflicts.push({ route: r.route, external: true, profileName: '(external route)' });
      continue;
    }
    if (!isLocalUrl(r.base_url) && !lanAllowed()) continue;
    routes.set(r.route, {
      route: r.route, external: true, baseUrl: r.base_url,
      healthPath: r.health_path || HEALTH_PATH_DEFAULT,
      vision: r.declared_type === 'vlm',
      quant: r.quant || null, ctx: r.ctx || null, note: r.note || null,
    });
  }
  return { routes, conflicts };
}

// Route lookup by the client's `model` field: exact first, then
// case-insensitive (apps have been seen sending either).
function findRoute(routes, name) {
  if (!name) return null;
  const want = String(name);
  return routes.get(want) ||
    [...routes.values()].find((e) => e.route.toLowerCase() === want.toLowerCase()) || null;
}

// --- external routes (v1.7, PRD §9.6) ------------------------------------------
// Sindri never spawns, stops, or supervises these targets (XR-1/PD-4). State
// shown for them comes from on-demand probes only — panel open or a request
// failure — never a timer (XR-5), and never fabricated (XR-4).
const extProbe = new Map(); // route -> { ok, status, loading, error, at }

function isLocalUrl(u) {
  try {
    const url = new URL(u);
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase());
  } catch { return false; }
}

function lanAllowed() { return getSetting('proxy_allow_lan_targets', '0') === '1'; }

function externalRows() {
  try {
    return getDb().prepare('SELECT * FROM external_routes ORDER BY route').all();
  } catch (e) {
    // Every external route vanishing from the table, the panel and /v1/models
    // with no trace was the silent shape (hygiene review 2026-09-05).
    console.error('[proxy] external_routes read failed — external routes unavailable:', e);
    return [];
  }
}

function listExternal() {
  return externalRows().map((r) => ({
    id: r.id, route: r.route, baseUrl: r.base_url, healthPath: r.health_path,
    declaredType: r.declared_type, quant: r.quant, ctx: r.ctx, note: r.note,
    enabled: !!r.enabled, local: isLocalUrl(r.base_url),
    blocked: !isLocalUrl(r.base_url) && !lanAllowed(),
    probe: extProbe.get(r.route) || null,
  }));
}

// Create (no id) or update (id) an external route (§9.6 XR-1) -> { ok, id } or
// { ok: false, reason: 'route-required' | 'bad-url' | 'lan-disabled' |
// 'route-taken' | 'not-found' | <sqlite message>, detail? }. The route is
// slugged; baseUrl must be http(s) and localhost unless proxy_allow_lan_targets
// is on (XR-2); a proxy-enabled profile's claim on the name wins (PD-3);
// healthPath defaults to /health; declaredType is llm | vlm | null; ctx a
// positive integer or null; enabled defaults to on.
function saveExternal({ id, route, baseUrl, healthPath, declaredType, quant, ctx, note, enabled } = {}) {
  const slug = routeSlug(String(route || ''));
  if (!slug) return { ok: false, reason: 'route-required' };
  let u;
  try { u = new URL(String(baseUrl || '').trim()); } catch { return { ok: false, reason: 'bad-url' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, reason: 'bad-url' };
  if (!isLocalUrl(u.href) && !lanAllowed()) {
    // XR-2: a LAN target is an explicit decision, not a default.
    return {
      ok: false, reason: 'lan-disabled',
      detail: `"${u.hostname}" is not localhost — non-local targets are refused unless the proxy_allow_lan_targets setting is deliberately enabled`,
    };
  }
  // A profile's claim on the name wins (first-claim convention, PD-3).
  const profileRows = getDb().prepare(
    'SELECT name, proxy_route FROM profiles WHERE proxy_enabled = 1'
  ).all();
  for (const p of profileRows) {
    if ((p.proxy_route || routeSlug(p.name)) === slug) {
      return { ok: false, reason: 'route-taken', detail: `"${slug}" is already the route of profile "${p.name}"` };
    }
  }
  const hp = (() => {
    const h = String(healthPath || '').trim() || HEALTH_PATH_DEFAULT;
    return h.startsWith('/') ? h : `/${h}`;
  })();
  const dt = ['llm', 'vlm'].includes(declaredType) ? declaredType : null;
  const ctxN = Number.isFinite(Number(ctx)) && Number(ctx) > 0 ? Math.floor(Number(ctx)) : null;
  const now = nowIso();
  try {
    if (id) {
      const prev = getDb().prepare('SELECT route FROM external_routes WHERE id = ?').get(id);
      if (!prev) return { ok: false, reason: 'not-found' };
      getDb().prepare(`
        UPDATE external_routes SET route = ?, base_url = ?, health_path = ?, declared_type = ?,
               quant = ?, ctx = ?, note = ?, enabled = ?, updated_at = ? WHERE id = ?
      `).run(slug, u.href, hp, dt, quant || null, ctxN, note || null, enabled === false ? 0 : 1, now, id);
      if (prev.route !== slug) extProbe.delete(prev.route);
      pushStatus();
      return { ok: true, id };
    }
    const r = getDb().prepare(`
      INSERT INTO external_routes (route, base_url, health_path, declared_type, quant, ctx, note, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(slug, u.href, hp, dt, quant || null, ctxN, note || null, enabled === false ? 0 : 1, now, now);
    pushStatus();
    return { ok: true, id: r.lastInsertRowid };
  } catch (e) {
    if (/UNIQUE/.test(e.message)) return { ok: false, reason: 'route-taken', detail: `an external route named "${slug}" already exists` };
    return { ok: false, reason: e.message };
  }
}

function removeExternal(id) {
  const prev = getDb().prepare('SELECT route FROM external_routes WHERE id = ?').get(id);
  if (!prev) return { ok: false, reason: 'not-found' };
  getDb().prepare('DELETE FROM external_routes WHERE id = ?').run(id);
  extProbe.delete(prev.route);
  pushStatus();
  return { ok: true };
}

// On-demand health probe (XR-5): a 2xx answer marks the route reachable; a body
// carrying {"status":"loading"} (FreeToken's honest loading phase) is kept so
// the shim can say `loading` instead of overclaiming `loaded`.
// An external route's target, decomposed once for the probe and the forward:
// the http module for its scheme, host and port (the scheme's default when
// unstated), and a path prefix that survives (target /llm + request /v1/x ->
// /llm/v1/x). Throws on an unparseable URL, like `new URL` does.
function externalTarget(baseUrl) {
  const base = new URL(baseUrl);
  const https = base.protocol === 'https:';
  return {
    mod: https ? require('node:https') : http,
    host: base.hostname,
    port: base.port || (https ? 443 : 80),
    basePath: base.pathname === '/' ? '' : base.pathname.replace(/\/$/, ''),
  };
}

function probeExternal(routeName) {
  const row = externalRows().find((r) => r.route === routeName);
  if (!row) return Promise.resolve({ ok: false, error: 'not-an-external-route' });
  let target;
  try { target = externalTarget(row.base_url); } catch { return Promise.resolve({ ok: false, error: 'bad-url' }); }
  const hp = row.health_path || HEALTH_PATH_DEFAULT;
  return new Promise((resolve) => {
    const done = (result) => {
      extProbe.set(routeName, { ...result, at: Date.now() });
      pushStatus();
      resolve(extProbe.get(routeName));
    };
    const r = target.mod.get({
      host: target.host, port: target.port,
      path: target.basePath + hp, timeout: 3000,
    }, (bres) => {
      let buf = '';
      bres.on('data', (c) => { buf += c; });
      bres.on('end', () => {
        let loading = false;
        try { loading = JSON.parse(buf).status === 'loading'; } catch { /* not JSON: fine */ }
        done({ ok: bres.statusCode >= 200 && bres.statusCode < 300, status: bres.statusCode, loading });
      });
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', (err) => done({ ok: false, error: err.message }));
  });
}

// --- backend lifecycle ---------------------------------------------------------
// Wait on a specific RUN, never a profile: the supervisor keeps terminal
// runtimes visible for a while, so a profile that ran earlier in the session
// resolves to its old stopped run if you match by profileId (found by p2).
// The supervisor settles the wait from its own state changes (no poll); only
// the wording of a failure is the proxy's. A request that ran out of time
// carries the run it gave up on (`gaveUp`): that load goes on (slow-load.js).
async function waitForRunning(runId, wait) {
  try {
    return await supervisor.waitForRun(runId, { timeoutMs: Math.max(1, wait.deadline() - Date.now()) });
  } catch (e) {
    if (e.timedOut) {
      const rt = supervisor.listResident().find((r) => r.runId === runId && r.state !== 'running') || null;
      const err = new Error(slowLoad.stillLoadingText(rt, wait), { cause: e });
      err.gaveUp = { on: 'load', rt };
      throw err;
    }
    if (e.gone) throw new Error('backend disappeared while loading', { cause: e });
    throw new Error(e.card ? `backend ${e.state}: ${e.card.title}` : `backend ${e.state}`, { cause: e });
  }
}

// Answers these servers are giving past the proxy (the server's own chat page).
async function answeringDirectly(runIds) {
  return (await Promise.all(runIds.map((id) => supervisor.busySlots(id)))).some((n) => n > 0);
}

// Wait for the answers in flight on these runs to end: the proxied ones, and
// since 3.5.4 what the servers themselves say they are busy with, so that a
// chat on a server's own page is not cut where an app's answer is waited for.
// A server that cannot say is waited for by the proxied count alone. A swap passes
// no deadline (Infinity): it waits an answer out — for as long as the client
// it is swapping for is still there (`gone`). An unload and a hold pass a
// deadline — their caller asked for the VRAM, and is not kept waiting for it.
async function drain(runIds, deadline, gone = null) {
  for (;;) {
    const proxied = () => runIds.some((id) => inFlightOn(id) > 0);
    const busy = proxied() || await answeringDirectly(runIds) || proxied();
    // Asked before the way out, so that the look which finds nothing in flight
    // any more also finds a client that left since the look before it.
    if (gone && gone()) throw clientGone();
    if (!busy) return;
    if (Date.now() > deadline) throw new Error('timed out draining in-flight requests before swap');
    await sleep(POLL_MS);
  }
}

// What ends a request's wait when nobody is waiting any more (3.5.4, review
// B12). Nothing is stopped or loaded for it; forwardWithSwap logs the 499.
function clientGone() {
  const e = new Error('the client hung up while its request waited');
  e.clientGone = true;
  return e;
}

// The drain for a caller outside the proxy (hold.js): true once the runs'
// proxied requests have finished, false when maxMs ran out first.
async function drainRuns(runIds, maxMs) {
  try { await drain(runIds, Date.now() + maxMs); return true; } catch { return false; }
}

function runCallerEntry(runId) {
  let e = runCallers.get(runId);
  if (!e) {
    if (runCallers.size >= RUN_CALLERS_MAX) runCallers.delete(runCallers.keys().next().value);
    e = { loadedFor: null, served: new Map() };
    runCallers.set(runId, e);
  }
  return e;
}

function noteServed(runId, caller) {
  const served = runCallerEntry(runId).served;
  const key = caller ? caller.proc.pid : '?';
  const row = served.get(key) || { caller, n: 0, lastAt: 0 };
  row.n += 1;
  row.lastAt = Date.now();
  served.set(key, row);
}

// A route's server, when a request for it need not take a turn in the swap
// queue (3.5.4, review B12): it is running, and no swap that is queued or
// under way will stop it. Every request used to take a turn, so an embedding
// call waited out a chat model's whole load: 3 to 17 s, on a route whose median
// is 47 ms.
//
// No swap stops a companion, so a running companion always answers at once. A
// chat model is stopped by the swap for any other chat model: while one of
// those is queued or under way (`chatSwaps`), the running chat model is that
// swap's to drain and stop, and a request for it takes its turn behind the
// swap as before. Served at once instead, steady traffic would keep the model
// from ever being idle when the drain looks (every POLL_MS), the swap would
// wait for as long as the traffic lasted, and the last request in could reach
// a server in the instant it is stopped.
// (Whether a server is a companion is asked of the run, as the supervisor
// will ask it when it decides what to stop — not of the profile's row, which
// may have been edited since the launch.)
function readyBackend(entry) {
  const rt = supervisor.listResident().find((r) => r.profileId === entry.profileId && r.state === 'running');
  if (!rt) return null;
  if (!rt.companion && chatSwaps > 0) return null;
  return { port: rt.port, runId: rt.runId, swapMs: null };
}

// Resolve a route to a ready backend port, swapping if needed. Serialized,
// except for a request that needs no swap (readyBackend).
// `caller` is who asked (or null): a load is recorded against it.
function ensureBackend(entry, caller, wait) {
  const ready = readyBackend(entry);
  if (ready) return Promise.resolve(ready);
  const p = swapChain.then(() => ensureBackendInner(entry, caller, wait));
  // The chain must survive failures or one bad route wedges the proxy forever.
  swapChain = p.catch(() => {});
  if (!entry.companion) {
    chatSwaps++;
    const done = () => { chatSwaps--; };
    p.then(done, done);
  }
  return p;
}

// A load that just failed is not tried again for a few seconds (3.5.4, review
// B12). The requests queued behind it used to launch the model again, each in
// its turn: ten requests, ten loads, ten failures. They are answered with the
// failure's own reason instead. Kept: a load that ended by itself — the
// process died, or never became ready. Not kept: a launch the supervisor
// refused — nothing was loaded, asking again costs nothing, and a hold is
// such a refusal: its release must be followed by a load, not by a remembered
// "no"; a request that ran out of time — its model is still loading, and the
// next request waits on that run; a load somebody stopped.
const FAILED_LOAD_MEMORY_MS = 5000;
const failedLoads = new Map(); // profileId -> { at, message }

function recentFailure(profileId) {
  const f = failedLoads.get(profileId);
  if (!f) return null;
  if (Date.now() - f.at < FAILED_LOAD_MEMORY_MS) return f;
  failedLoads.delete(profileId);
  return null;
}

// waitForRunning's error, read through to the supervisor's own (its cause):
// a run that ended has a state, one that is off the board is `gone`, and a
// wait that ran out of time has neither.
function loadEndedByItself(e) {
  const c = e && e.cause;
  return !!c && (!!c.gone || ['failed', 'crashed', 'waiting-restart'].includes(c.state));
}

// How long a request may wait (PD-6): proxy_queue_max_s from its arrival —
// for its turn in the swap queue, and for the load — not counting the time the
// queue spends waiting for answers in flight to end. Those are waited out,
// however long (2026-12-15): answers longer than the bound are ordinary, and a
// swap asked for during one used to fail at the bound. So the deadline moves: it is
// pushed back by every millisecond of such waiting since the request arrived,
// its own swap's or one ahead of it in the queue.
// Before 3.5.4 (review B12) the bound was stamped at the start of a request's
// turn, so each request waited its bound on top of the waits of those ahead.
// `gone` is the other end of a wait: true once the client has hung up.
function waitOf(arrivedAt, res) {
  const boundMs = getSettingNum('proxy_queue_max_s', 120) * 1000;
  const drained0 = drainedTotal();
  return {
    deadline: () => arrivedAt + boundMs + (drainedTotal() - drained0),
    waitedMs: () => Date.now() - arrivedAt,
    boundMs,
    gone: () => res.destroyed,
  };
}

async function ensureBackendInner(entry, caller, wait) {
  const awaitLoad = async (runId) => {
    try { return await waitForRunning(runId, wait); }
    catch (e) {
      if (loadEndedByItself(e)) failedLoads.set(entry.profileId, { at: Date.now(), message: e.message });
      throw e;
    }
  };

  // The client left while it queued: its turn is given up before it begins.
  // Its swap used to go ahead — one model stopped, another loaded, for nobody.
  if (wait.gone()) throw clientGone();

  const existing = supervisor.listResident().find((r) => r.profileId === entry.profileId);
  if (existing) {
    const rt = existing.state === 'running' ? existing : await awaitLoad(existing.runId);
    return { port: rt.port, runId: rt.runId, swapMs: null };
  }
  // Out of time before its turn came: the answer is already a 503, so nothing
  // is drained, stopped or loaded for it.
  if (Date.now() >= wait.deadline()) {
    const err = new Error(slowLoad.noTurnText(wait));
    err.gaveUp = { on: 'turn' };
    throw err;
  }
  const failed = recentFailure(entry.profileId);
  if (failed) {
    throw new Error(`${failed.message} — not tried again yet: that load failed ${Math.round((Date.now() - failed.at) / 1000)} s ago`);
  }

  // Swap: wait for OUR in-flight traffic on other backends to end first
  // (PD-6) — however long that is, see waitOf — then let the supervisor's
  // exclusive residency stop them. A companion route swaps nothing out, and a
  // companion already resident is never swapped out — so neither waits on the
  // other's in-flight requests.
  const t0 = Date.now();
  const others = entry.companion ? [] : supervisor.listResident().filter((r) => !r.companion);
  drainingSince = Date.now();
  try { await drain(others.map((r) => r.runId), Infinity, wait.gone); }
  finally { drainedMs += Date.now() - drainingSince; drainingSince = 0; }

  const asker = callerMod.describe(caller);
  const res = await supervisor.startProfile(entry.profileId, { stopActive: true, askedBy: (asker && asker.label) || 'An app' });
  // A companion the boot (or a restart) launched while this request waited:
  // wait on that run instead of failing the request.
  const twin = !res.ok && res.reason === 'already-running' && res.runId;
  if (!res.ok && !twin) throw new Error(`could not start profile: ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
  if (twin) {
    const rt = await awaitLoad(res.runId);
    return { port: rt.port, runId: rt.runId, swapMs: null };
  }
  startedByProxy.add(res.runId);
  // Recorded before the health wait: a load that then fails was still asked for.
  runCallerEntry(res.runId).loadedFor = { caller, at: Date.now(), route: entry.route };
  const rt = await awaitLoad(res.runId);
  lastSwapMs = Date.now() - t0;
  pushStatus();
  return { port: rt.port, runId: rt.runId, swapMs: lastSwapMs };
}

// --- request handling ----------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function jsonReply(res, status, obj) {
  if (res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// OpenAI-style error body so clients surface something readable.
function errorReply(res, status, message, sse, type = PROXY_ERROR_TYPE) {
  const payload = { error: { message, type } };
  if (sse && res.headersSent) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  jsonReply(res, status, payload);
}

// The answer to a forwarded request that failed — the backend refused the
// connection, or died while answering. Told in the usual way when nothing has
// gone to the client yet, or the answer is a stream. But when the backend's
// headers are out on an answer that is not a stream — a JSON body cut off
// half-way — no error can be put into it, so the connection is cut: the client
// learns now that the answer is not whole. Nothing was done in that case
// before 3.5.4 (review B12), and the response stayed open until the client's
// own timeout.
// Only for a forward that failed: its response has not been ended, which is
// what makes cutting it safe. errorReply itself stays as it was for every
// other caller — an error that is not the answer's must never cut an answer
// that was already whole.
function forwardFailed(res, status, message, sse) {
  if (res.headersSent && !sse) { res.destroy(); return; }
  errorReply(res, status, message, sse);
}

// The request log keeps 90 days (review C11). It had
// never lost a row: five months were 91 of the database's 123 MB. Looked at
// with the first request after a start and once a day after that, since Sindri
// sits in the tray for weeks; the first time over 33,900 rows took 63 ms. The
// file does not get smaller, the space is used again. A delete that fails is
// logged and tried the next day: the log must never take a request down.
const REQUEST_LOG_DAYS = 90;
const DAY_MS = 86_400_000;
let requestLogPrunedAt = 0;
function pruneRequestLog() {
  const now = Date.now();
  if (now - requestLogPrunedAt < DAY_MS) return;
  requestLogPrunedAt = now;
  try {
    const { changes } = getDb().prepare('DELETE FROM proxy_requests WHERE ts < ?')
      .run(new Date(now - REQUEST_LOG_DAYS * DAY_MS).toISOString());
    if (changes) console.log(`[proxy] request log: ${changes} row(s) older than ${REQUEST_LOG_DAYS} days deleted`);
  } catch (e) {
    console.error('[proxy] request log: the rows past 90 days were not deleted:', e);
  }
}

// The row is written at once with what is known of the caller (its PID and
// exe-based label), then corrected when the command line and PM2 name arrive —
// so a reader a millisecond later sees the row, and an app that quits in
// between still has the floor.
function logRequest({ profileId, route, method, path, status, durationMs, streamed, swapMs, caller = null }) {
  pruneRequestLog();
  try {
    const d = callerMod.describe(caller);
    const r = getDb().prepare(`
      INSERT INTO proxy_requests (profile_id, route, ts, method, path, status, duration_ms, streamed, swap_ms, caller, caller_pid, caller_detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(profileId, route, nowIso(), method, path, status, durationMs, streamed ? 1 : 0, swapMs,
      d ? d.label : null, d ? d.pid : null, d ? JSON.stringify(d) : null);
    if (!caller) return;
    caller.ready.then(() => {
      const late = callerMod.describe(caller);
      if (JSON.stringify(late) === JSON.stringify(d)) return;
      getDb().prepare('UPDATE proxy_requests SET caller = ?, caller_detail = ? WHERE id = ?')
        .run(late.label, JSON.stringify(late), r.lastInsertRowid);
    }).catch((e) => console.error('[proxy] caller detail not stored:', e.message));
  } catch { /* stats must never take a request down */ }
}

// An app that has taken nothing for two minutes while bytes wait for it counts
// as one that has left (3.5.5). Its answer is held back
// rather than collected here, so it never ended by itself: it stayed in flight
// for as long as the app's connection was open, every swap waited behind it,
// and the idle unload never came.
//
// Only a wait for the APP counts: `writableNeedDrain` is true while bytes lie
// ready that it is not taking, and 'drain' says it took some. A model that
// thinks for five minutes has nothing lying ready and is not cut. What Windows
// lets the sender see comes in steps of about 128 KB (measured on loopback,
// 2026-12-16: a reader at 32 KB/s showed one 'drain' every 4 s), so an app has
// to take about 1 KB a second to be seen taking anything.
//
// Looks are counted, not time: a PC that slept through an answer wakes to one
// look, not to two minutes gone.
const STALL_LOOKS = 12;
function watchForStall(res, onStalled) {
  const limitMs = getSettingNum('proxy_client_stall_s', 120) * 1000;
  if (!limitMs) return () => {}; // 0 = never
  let quiet = 0;
  res.on('drain', () => { quiet = 0; });
  const timer = setInterval(() => {
    quiet = res.writableNeedDrain ? quiet + 1 : 0;
    // One look more than the limit holds: the first may come at once.
    if (quiet > STALL_LOOKS) onStalled(limitMs);
  }, Math.min(limitMs / STALL_LOOKS, supervisor.MAX_TIMER_MS));
  return () => clearInterval(timer);
}

// Forward the buffered request to a target and pipe the response back
// byte-faithfully (PD-5). Returns the target's status code, or CLIENT_CLOSED
// when the client hung up first. `reqOpts` names the destination; profile
// backends and external routes share this path so the two cannot drift in
// streaming behaviour.
function proxyRequest({ req, res, body, reqOpts, mod = http }) {
  return new Promise((resolveP, rejectP) => {
    // Settled once: a hang-up destroys the backend request, which then also
    // errors, and that second word must not turn the 499 into a 502.
    let settled = false;
    let stopWatching = () => {};
    const resolve = (v) => { if (!settled) { settled = true; stopWatching(); resolveP(v); } };
    const reject = (e) => { if (!settled) { settled = true; stopWatching(); rejectP(e); } };
    // A client that left before this point — while its model loaded, most
    // likely — is not noticed below: the 'close' it would be noticed by has
    // already been emitted, and a listener added now never hears it. Its
    // request was sent on and run to the end for nobody (3.5.4, review B12).
    if (res.destroyed) { resolve(CLIENT_CLOSED); return; }
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['content-length'];
    if (body && body.length) headers['content-length'] = body.length;

    const breq = mod.request({ ...reqOpts, headers }, (bres) => {
      // Asked BEFORE writeHead, which sets headersSent itself: until 3.5.1 the
      // test below read it afterwards, so every non-200 answer — a 400 for a
      // context that is too long, a 500 from a chat request to an embedder —
      // reached a plain JSON client as SSE text under the backend's own
      // status and Content-Length.
      const sseAlreadyOpen = res.headersSent;
      if (!sseAlreadyOpen) {
        res.writeHead(bres.statusCode, bres.headers);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
      }
      // If we already sent SSE headers (loading heartbeat path) and the backend
      // answered non-200, translate to an SSE error event instead of dying.
      if (sseAlreadyOpen && bres.statusCode !== 200 && !bres.headers['content-type']?.includes('event-stream')) {
        let buf = '';
        bres.on('data', (c) => { buf += c; });
        bres.on('end', () => {
          errorReply(res, bres.statusCode, `backend answered ${bres.statusCode}: ${buf.slice(0, 500)}`, true);
          resolve(bres.statusCode);
        });
        return;
      }
      // pipe, not a 'data' listener that writes (3.5.4, review B12): a write
      // the client is not taking has to stop the read from the backend. Every
      // chunk used to be written regardless, so for a client that had stalled
      // the whole answer piled up in this process. pipe also ends `res`.
      bres.pipe(res);
      bres.on('end', () => resolve(bres.statusCode));
      bres.on('error', reject);
    });
    breq.on('error', reject);
    // Client hung up before the answer ended -> drop the backend connection,
    // and llama-server stops generating for nobody (2026-10-18). This listened
    // on `req` until then, which never fires here: Node emits a request's
    // 'close' once its body has been read, and readBody had already read it —
    // so a client that timed out left the model generating and the next
    // request queued behind it. The response's 'close' is the hang-up.
    res.on('close', () => {
      if (res.writableFinished) return;
      breq.destroy();
      resolve(CLIENT_CLOSED);
    });
    stopWatching = watchForStall(res, (limitMs) => {
      console.warn(`[proxy] ${req.method} ${req.url}: the app took nothing for ${limitMs / 1000} s while its answer waited for it — dropped, as if it had hung up`);
      res.destroy(); // the 'close' above does the rest
    });
    if (body && body.length) breq.write(body);
    breq.end();
  });
}

function forward({ req, res, body, backendPort }) {
  return proxyRequest({
    req, res, body,
    reqOpts: { host: '127.0.0.1', port: backendPort, path: req.url, method: req.method },
  });
}

// External targets (XR-5): same piping, destination from the stored base URL.
// A base URL with a path prefix keeps it (target /llm + request /v1/x -> /llm/v1/x).
function forwardExternal({ req, res, body, baseUrl }) {
  const target = externalTarget(baseUrl);
  return proxyRequest({
    req, res, body,
    mod: target.mod,
    reqOpts: { host: target.host, port: target.port, path: target.basePath + req.url, method: req.method },
  });
}

// In-flight accounting around one forwarded request: the swap's drain waits
// on the count and the idle sweeper reads lastServed. The passthrough and the
// routed forward used to keep this bookkeeping by hand, each.
async function withInFlight(runId, caller, fn) {
  const request = { caller };
  if (!inFlight.has(runId)) inFlight.set(runId, new Set());
  const requests = inFlight.get(runId);
  requests.add(request);
  try {
    return await fn();
  } finally {
    requests.delete(request);
    lastServed.set(runId, Date.now());
  }
}

// What these servers are in the middle of answering (null = every server), for
// whoever is about to stop one (cut-warning.js, the pages):
//   [{ runId, profileName, count, callers: [label, …], direct }], busy ones only.
// callers came through this proxy; `direct` is what the server itself reports
// on top of them — its own chat page, or a program that calls its port. While a
// sweep or the queue has the card, what its candidate generates is nobody's
// answer.
async function answersOn(runIds = null, { measuring = !!busyReason() } = {}) {
  const asked = supervisor.listResident().filter((r) => !runIds || runIds.includes(r.runId));
  const answers = await Promise.all(asked.map(async (r) => {
    const slots = measuring && !r.companion ? 0 : (await supervisor.busySlots(r.runId)) || 0;
    const requests = [...(inFlight.get(r.runId) || [])];
    const label = ({ caller }) => { const d = callerMod.describe(caller); return (d && d.label) || 'an app'; };
    return {
      runId: r.runId, profileName: r.profileName,
      count: Math.max(requests.length, slots), direct: Math.max(0, slots - requests.length),
      callers: [...new Set(requests.map(label))],
    };
  }));
  return answers.filter((a) => a.count > 0);
}

// --- request handling ------------------------------------------------------------
// handle = Sindri's own endpoints (the ENDPOINTS table), else an OpenAI-shaped
// request routed by its model field: passthrough, external, or managed with a
// swap (2026-09-05; one 190-line body before, five endpoints inline).

function healthEndpoint(req, res, { routes, conflicts }) {
  return jsonReply(res, 200, {
    status: 'ok', service: 'sindri-proxy',
    routes: routes.size, conflicts,
    held: readHold(),
    resident: supervisor.listResident().map((r) => ({ profile: r.profileName, state: r.state, port: r.port })),
  });
}

function modelsEndpoint(req, res, { routes }) {
  return jsonReply(res, 200, {
    object: 'list',
    data: [...routes.values()].map((e) => ({
      id: e.route, object: 'model', created: 0,
      owned_by: e.external ? 'external' : 'sindri', // XR-4: external routes are marked, never disguised
    })),
  });
}

// LM Studio native model list, shimmed (shape captured live from LM Studio
// 2026-07-21). Apps built against LM Studio sniff vision capability
// from type === 'vlm' here and never look at /v1/models capabilities —
// answering it is what "zero client changes" (PRD §9.1) actually requires.
// Read-only; vision = the profile carries --mmproj.
function lmstudioModelsEndpoint(req, res, { routes }) {
  const act = supervisor.listActive();
  const stateFor = (profileId) => {
    const rt = act.find((r) => r.profileId === profileId && supervisor.LIVE_STATES.includes(r.state));
    return rt ? (rt.state === 'running' ? 'loaded' : 'loading') : 'not-loaded';
  };
  // External rows (XR-4): declared fields or null, state from the last
  // on-demand probe — `unknown` when nothing has looked, never invented.
  const stateForExternal = (e) => {
    const p = extProbe.get(e.route);
    if (!p) return 'unknown';
    if (p.ok) return p.loading ? 'loading' : 'loaded';
    return 'not-loaded';
  };
  return jsonReply(res, 200, {
    object: 'list',
    data: [...routes.values()].map((e) => ({
      id: e.route,
      object: 'model',
      // LM Studio's third type. An app that picks a chat model from
      // this list must not be handed the embedder (it answers chat with 500).
      type: e.embedding ? 'embeddings' : (e.vision ? 'vlm' : 'llm'),
      publisher: e.external ? 'external' : 'sindri',
      compatibility_type: e.external ? null : 'gguf',
      quantization: e.quant,
      state: e.external ? stateForExternal(e) : stateFor(e.profileId),
      max_context_length: e.ctx,
      capabilities: [],
    })),
  });
}

// LM Studio-shaped unload (H2). Another program may need the VRAM back before
// a batch of its own (a video render can take 13 GB), and the only other way
// to free it is the GUI — which is no use to a headless render queue.
// Deliberately a POST with an optional body so `curl -X POST .../unload` with
// no arguments does the obvious thing: unload everything.
async function unloadEndpoint(req, res, { t0 }) {
  let ubody;
  try { ubody = await readBody(req); }
  catch (e) { return errorReply(res, 413, e.message); }
  let want = null;
  let all = false;
  if (ubody && ubody.length) {
    try {
      const parsed = JSON.parse(ubody.toString('utf8'));
      if (parsed && typeof parsed.model === 'string') want = parsed.model;
      if (parsed && typeof parsed.route === 'string') want = parsed.route;
      if (parsed && parsed.all === true) all = true;
    } catch { return errorReply(res, 400, 'unload body must be JSON: {"model":"<route>"} or {"all":true}'); }
  }
  return unload({ res, want, all, t0, caller: callerMod.identify(req) });
}

// Hold / release (hold.js). The body is optional: {"reason": "Voice app"} names the
// holder in every refusal while the hold lasts; the caller is recorded too.
async function holdEndpoint(req, res, { t0 }) {
  let hbody;
  try { hbody = await readBody(req); }
  catch (e) { return errorReply(res, 413, e.message); }
  let reason = null;
  if (hbody && hbody.length) {
    try {
      const parsed = JSON.parse(hbody.toString('utf8'));
      if (parsed && typeof parsed.reason === 'string' && parsed.reason.trim()) reason = parsed.reason.trim().slice(0, 80);
    } catch { return errorReply(res, 400, 'hold body must be JSON: {"reason":"<who needs the GPU>"} or empty'); }
  }
  const caller = callerMod.identify(req);
  const d = callerMod.describe(caller);
  const r = await require('./hold').hold({ reason, by: d ? d.label : null });
  const status = r.ok ? 200 : 409;
  logRequest({ profileId: null, route: '(hold)', method: 'POST', path: '/api/v0/hold', status, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller });
  if (!r.ok) return jsonReply(res, 409, { ok: false, error: { message: r.message, type: 'sindri_busy' } });
  return jsonReply(res, 200, r);
}

async function releaseEndpoint(req, res, { t0 }) {
  try { await readBody(req); } catch (e) { return errorReply(res, 413, e.message); }
  const caller = callerMod.identify(req);
  const d = callerMod.describe(caller);
  const r = await require('./hold').release({ by: d ? d.label : null });
  logRequest({ profileId: null, route: '(release)', method: 'POST', path: '/api/v0/release', status: 200, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller });
  return jsonReply(res, 200, r);
}

function holdStatusEndpoint(req, res) {
  const h = readHold();
  return jsonReply(res, 200, { held: !!h, state: h });
}

// Sindri's own endpoints, tried before any routing. First match wins.
const ENDPOINTS = [
  { method: 'GET', match: (url) => url === '/health', run: healthEndpoint },
  { method: 'GET', match: (url) => url.startsWith('/v1/models'), run: modelsEndpoint },
  { method: 'GET', match: (url) => url.startsWith('/api/v0/models'), run: lmstudioModelsEndpoint },
  { method: 'POST', match: (url) => url.startsWith('/api/v0/unload'), run: unloadEndpoint },
  { method: 'GET', match: (url) => url.startsWith('/api/v0/hold'), run: holdStatusEndpoint },
  { method: 'POST', match: (url) => url.startsWith('/api/v0/hold'), run: holdEndpoint },
  { method: 'POST', match: (url) => url.startsWith('/api/v0/release'), run: releaseEndpoint },
];

// Route by the model field (PD-3). Requests without one (or non-JSON bodies)
// fall through to the single resident backend if there is exactly one.
// Where a JSON object starts in a body, or -1: past a UTF-8 byte-order mark
// and leading whitespace, on the bytes, so a 100 MB upload that is not JSON
// is never decoded to find that out.
function jsonObjectStart(body) {
  let i = (body.length >= 3 && body[0] === 0xEF && body[1] === 0xBB && body[2] === 0xBF) ? 3 : 0;
  while (i < body.length && (body[i] === 0x20 || body[i] === 0x09 || body[i] === 0x0A || body[i] === 0x0D)) i++;
  return i < body.length && body[i] === 0x7B ? i : -1;
}

function parseModelField(req, body) {
  let modelField = null;
  let wantStream = false;
  // Read by what the body is, not by its Content-Type (3.5.1): `curl -d` and
  // PowerShell's Invoke-RestMethod send a JSON body as form data unless told
  // otherwise, llama-server reads it all the same, and a request that named a
  // model must never be answered by whichever model happens to be loaded.
  const start = jsonObjectStart(body);
  if (start >= 0) {
    try {
      const parsed = JSON.parse(body.toString('utf8', start));
      if (parsed && typeof parsed.model === 'string') modelField = parsed.model;
      wantStream = parsed && parsed.stream === true;
    } catch { /* not JSON — passthrough rules apply */ }
  }
  return { modelField, wantStream };
}

// The profile's system prompt for an API request that brings none of its own
// (3.3.1). The text is the one the box in the
// profile editor writes into --ui-config for the web UI, read from the args
// the run was LAUNCHED with, so both get the same text until the next launch.
// Any other body (not JSON, not a chat shape, a system message of its own, a
// run with no prompt) is forwarded byte for byte.
function withProfileSystemPrompt(req, body, runId) {
  if (req.method !== 'POST' || !body || !body.length) return body;
  const text = systemMessageOfArgs(supervisor.runProfileArgs(runId));
  if (!text) return body;
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { return body; }
  const next = withDefaultSystemMessage(req.url, parsed, text);
  return next ? Buffer.from(JSON.stringify(next), 'utf8') : body;
}

// No model field: the single running backend, or a 400 that says why not.
async function passthrough({ req, res, body, wantStream, t0, caller }) {
  // A companion beside the chat model must not turn "the one running backend"
  // into two: the fall-through is the single non-companion, and a companion
  // only when it is the one thing running.
  const all = supervisor.listResident().filter((r) => r.state === 'running');
  const primaries = all.filter((r) => !r.companion);
  const running = primaries.length ? primaries : all;
  if (running.length !== 1) {
    return errorReply(res, 400,
      'request has no model field and there is not exactly one running backend to fall through to');
  }
  const rt = running[0];
  noteServed(rt.runId, caller);
  await withInFlight(rt.runId, caller, async () => {
    try {
      const status = await forward({ req, res, body: withProfileSystemPrompt(req, body, rt.runId), backendPort: rt.port, runId: rt.runId });
      logRequest({ profileId: rt.profileId, route: '(passthrough)', method: req.method, path: req.url, status, durationMs: Date.now() - t0, streamed: wantStream, swapMs: null, caller });
    } catch (e) {
      forwardFailed(res, 502, `backend request failed: ${e.message}`, wantStream);
    }
  });
}

// External route (XR-5): forward directly — no supervisor, no swap, no queue.
// A connect failure updates the probe cache and returns a readable 502 naming
// the route and target, not a bare socket error.
async function forwardToExternal({ req, res, body, entry, wantStream, t0, caller }) {
  try {
    const status = await forwardExternal({ req, res, body, baseUrl: entry.baseUrl });
    extProbe.set(entry.route, { ok: true, status, at: Date.now() });
    logRequest({ profileId: null, route: entry.route, method: req.method, path: req.url, status, durationMs: Date.now() - t0, streamed: wantStream, swapMs: null, caller });
  } catch (e) {
    extProbe.set(entry.route, { ok: false, error: e.message, at: Date.now() });
    forwardFailed(res, 502,
      `external route "${entry.route}" (${entry.baseUrl}) is not answering: ${e.message} — Sindri does not manage this backend; start it yourself and try again`, wantStream);
    logRequest({ profileId: null, route: entry.route, method: req.method, path: req.url, status: 502, durationMs: Date.now() - t0, streamed: wantStream, swapMs: null, caller });
  }
}

// The one answer for a route whose card is held (hold.js), whichever way the
// request met the hold — it arrived during it, it was queued when the hold
// landed, or the hold stopped the load it was waiting for (3.5.4, review B12;
// the last two read "could not start profile: held (…)" and "backend stopped"
// under the ordinary error type, so a caller that keys on the type saw three
// answers for one state). In a stream already opened it is the same error, as
// an event.
function heldReply(res, entry, held, sse) {
  return errorReply(res, 503, `route "${entry.route}": ${heldMessage(held)}`, sse, HELD_ERROR_TYPE);
}

// A request ran out of time and nothing has failed: the person using the app
// is told by Windows too, since an app may show no more of a 503 than "error".
function sayWhatIsGoingOn(entry, caller, wait, { on, rt }) {
  const d = callerMod.describe(caller);
  const facts = { who: d && d.label, waitedMs: wait.waitedMs() };
  if (on === 'turn') slowLoad.gaveUpOnTurn({ ...facts, profileId: entry.profileId, profileName: entry.profileName });
  else if (rt) slowLoad.gaveUpOnLoad({ ...facts, rt });
}

// A managed route: swap its backend in if needed (heartbeating a streaming
// client through the load), then forward with in-flight accounting.
async function forwardWithSwap({ req, res, body, entry, wantStream, t0, caller }) {
  // A held GPU (hold.js) is answered at once, not queued for two minutes —
  // the hold may last an hour. A CPU-only route keeps serving.
  const held = readHold();
  if (held && !entry.cpuOnly) {
    logRequest({ profileId: entry.profileId, route: entry.route, method: req.method, path: req.url, status: 503, durationMs: Date.now() - t0, streamed: wantStream, swapMs: null, caller });
    return heldReply(res, entry, held, wantStream);
  }
  // Slow path? If this request has to wait — for a load, or for its turn
  // behind someone else's swap — a streaming client gets SSE headers +
  // heartbeats immediately so it survives the wait (PD-6). The test was "is
  // its backend running", which is not the same thing: a request for the
  // model a queued swap is about to stop waits too, and waited in silence
  // (3.5.4, review B12).
  const ready = readyBackend(entry);
  const wait = waitOf(t0, res); // reads a setting: before anything is counted or timed, which a throw would leave behind
  let heartbeat = null;
  if (!ready && wantStream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(LOADING_HEARTBEAT);
    // A write after the client hung up throws; the disconnect itself is what
    // the request's own close/error path reports, so this swallow is deliberate.
    heartbeat = setInterval(() => { try { res.write(LOADING_HEARTBEAT); } catch { /* client gone */ } }, 5000);
  }

  queueDepth++;
  pushStatus();
  let backend;
  try {
    backend = await ensureBackend(entry, caller, wait);
  } catch (e) {
    queueDepth--;
    if (heartbeat) clearInterval(heartbeat);
    pushStatus();
    // (A client that has left is logged as the hang-up it is; the answer
    // below is then written to nobody.)
    logRequest({ profileId: entry.profileId, route: entry.route, method: req.method, path: req.url, status: e.clientGone ? CLIENT_CLOSED : 503, durationMs: Date.now() - t0, streamed: wantStream, swapMs: null, caller });
    // A hold taken while this request waited: whatever the swap died of — a
    // launch the supervisor refused, a load the hold stopped half-way — the
    // card is held now, and that is what a caller can act on.
    const heldNow = entry.cpuOnly ? null : readHold();
    if (heldNow) return heldReply(res, entry, heldNow, wantStream);
    if (e.gaveUp && !res.destroyed) sayWhatIsGoingOn(entry, caller, wait, e.gaveUp);
    return errorReply(res, 503, `route "${entry.route}": ${e.message}`, wantStream);
  }
  queueDepth--;
  if (heartbeat) clearInterval(heartbeat);

  // A client that left during the load is not counted as served: forward
  // will not send its request on.
  if (!res.destroyed) noteServed(backend.runId, caller);
  await withInFlight(backend.runId, caller, async () => {
    pushStatus();
    try {
      const status = await forward({ req, res, body: withProfileSystemPrompt(req, body, backend.runId), backendPort: backend.port, runId: backend.runId });
      logRequest({ profileId: entry.profileId, route: entry.route, method: req.method, path: req.url, status, durationMs: Date.now() - t0, streamed: wantStream, swapMs: backend.swapMs, caller });
    } catch (e) {
      // Backend died mid-request. Give the supervisor a beat to classify, then
      // hand the client the crash-card headline instead of a bare socket error.
      await sleep(750);
      const rt = supervisor.listActive().find((r) => r.runId === backend.runId);
      const card = rt && rt.crashCard;
      forwardFailed(res, 502, card ? `backend crashed: ${card.title} — ${card.message}` : `backend request failed: ${e.message}`, wantStream);
      logRequest({ profileId: entry.profileId, route: entry.route, method: req.method, path: req.url, status: 502, durationMs: Date.now() - t0, streamed: wantStream, swapMs: backend.swapMs, caller });
    }
  });
  pushStatus();
}

// A request the gate turned away (request-gate.js): a web page on another
// site, or a name that is not this PC. Its body is never read and the
// connection is closed. The answer carries no CORS header, so the page that
// sent it cannot read even the refusal. One row per kind per 10 s reaches the
// Callers panel — which browser, which page — because a hostile page can ask
// a thousand times a second and the log must not be the thing it fills.
const REFUSAL_LOG_EVERY_MS = 10_000;
const refusalLoggedAt = new Map();
function refuse(req, res, refused, t0) {
  const now = Date.now();
  if (now - (refusalLoggedAt.get(refused.why) || 0) >= REFUSAL_LOG_EVERY_MS) {
    refusalLoggedAt.set(refused.why, now);
    console.warn(`[proxy] ${req.method} ${String(req.url).slice(0, 120)} ${refused.message}`);
    logRequest({
      profileId: null, route: '(refused)', method: req.method, path: String(req.url).split('?')[0].slice(0, 200),
      status: 403, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller: callerMod.identify(req),
    });
  }
  if (res.headersSent) return;
  const body = JSON.stringify({ error: { message: refused.message, type: 'sindri_refused' } });
  res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
  res.end(body);
}

async function handle(req, res) {
  const t0 = Date.now();
  // First, before a byte of the body is read: is this a caller Sindri answers?
  const refused = requestGate.check(req);
  if (refused) return refuse(req, res, refused, t0);
  const { routes, conflicts } = routeTable();

  const endpoint = ENDPOINTS.find((e) => req.method === e.method && e.match(req.url));
  if (endpoint) return endpoint.run(req, res, { routes, conflicts, t0 });

  let body;
  try { body = await readBody(req); }
  catch (e) { return errorReply(res, 413, e.message); }

  // Taken now, while the connection is certainly open (a one-shot client is
  // gone the moment it has its answer).
  const caller = callerMod.identify(req);
  const { modelField, wantStream } = parseModelField(req, body);
  if (!modelField) return passthrough({ req, res, body, wantStream, t0, caller });

  const entry = findRoute(routes, modelField);
  if (!entry) {
    return errorReply(res, 404,
      `no Sindri route named "${modelField}" — available: ${[...routes.keys()].join(', ') || '(none opted in)'}`);
  }
  if (entry.external) return forwardToExternal({ req, res, body, entry, wantStream, t0, caller });
  return forwardWithSwap({ req, res, body, entry, wantStream, t0, caller });
}

// --- explicit unload (H2) ------------------------------------------------------
// Contract: POST /api/v0/unload  body optional
//   {}                  -> every resident backend
//   {"all": true}       -> same, explicitly
//   {"model": "<route>"} -> just that route's backend
// -> { ok, unloaded: [...], skipped: [...] }, idempotent (nothing resident is
//    still ok:true with an empty list).
//
// Two deliberate differences from the idle sweeper below:
//   - it unloads runs the USER started by hand, and ignores proxy_pinned. A pin
//     and the startedByProxy rule govern the AUTOMATIC sweeper; an explicit
//     request is the caller saying "I need this VRAM now". Both facts are
//     reported per row so nothing is silent.
//   - it waits for the process to actually exit before replying, because the
//     caller's next act is loading a 13 GB video model. "Unloaded" has to mean
//     the VRAM is already back, not that a stop was requested.
// Status providers are injectable so the gate can prove the refusal without
// paying for a real sweep — the 409 is the one branch a live smoke cannot reach
// cheaply, and an untested guard is a guard that fires wrong at 3am.
function busyReason({ sweepStatus, queueStatus } = {}) {
  // Reuse each subsystem's OWN definition of running rather than inventing a
  // third: sweep.cancelSweep treats done/cancelled/failed as terminal, and the
  // queue keeps an explicit RUNNING list. A sweep is the one thing an unload
  // would silently corrupt — it is mid-measurement by construction.
  try {
    const sweepMod = require('./sweep');
    if (!sweepStatus && sweepMod.isStarting()) return 'a sweep is starting — it is about to take the card';
    const s = sweepStatus ? sweepStatus() : sweepMod.progressPayload();
    if (s && s.state && s.state !== 'idle' && !sweepMod.SWEEP_TERMINAL_STATES.includes(s.state)) {
      return `a sweep is ${s.state} — unloading now would corrupt its measurements`;
    }
  } catch { /* sweep unavailable: not a reason to refuse */ }
  try {
    const queueMod = require('./queue');
    const q = queueStatus ? queueStatus() : queueMod.statusPayload();
    if (q && queueMod.QUEUE_RUNNING_STATES.includes(q.state)) {
      return `an overnight queue is ${q.state} — unloading now would corrupt its measurements`;
    }
  } catch { /* queue unavailable: not a reason to refuse */ }
  return null;
}

async function unload({ res, want, all, t0, caller }) {
  const busy = busyReason();
  if (busy) {
    logRequest({ profileId: null, route: '(unload)', method: 'POST', path: '/api/v0/unload', status: 409, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller });
    return jsonReply(res, 409, { ok: false, error: { message: busy, type: 'sindri_busy' }, unloaded: [], skipped: [] });
  }

  const { routes } = routeTable();
  const byProfile = new Map([...routes.values()].filter((e) => !e.external).map((e) => [e.profileId, e]));
  let entry = null;
  if (want && !all) {
    entry = findRoute(routes, want);
    if (!entry) {
      return jsonReply(res, 404, {
        ok: false, unloaded: [], skipped: [],
        error: { message: `no Sindri route named "${want}" — available: ${[...routes.keys()].join(', ') || '(none opted in)'}`, type: PROXY_ERROR_TYPE },
      });
    }
    // XR-3: the residency policy does not reach what Sindri does not own. The
    // row says so instead of reporting a vacuous success.
    if (entry.external) {
      logRequest({ profileId: null, route: '(unload)', method: 'POST', path: '/api/v0/unload', status: 200, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller });
      return jsonReply(res, 200, {
        ok: true, unloaded: [],
        skipped: [{ route: entry.route, reason: 'external', note: 'Sindri does not own this backend — stop it where it runs' }],
      });
    }
  }

  const targets = supervisor.listResident().filter((r) => (entry ? r.profileId === entry.profileId : true));
  const unloaded = [];
  const skipped = [];
  const asker = callerMod.describe(caller);
  const drainMaxS = getSettingNum('proxy_unload_drain_s', 30);
  const warning = cutWarning.forProgram({ who: asker ? asker.label : null, seconds: drainMaxS });
  await warning.waiting(targets.map((r) => r.runId));
  // Unload-everything still names the external routes it cannot touch (XR-3).
  if (!entry) {
    for (const e of routes.values()) {
      if (e.external) skipped.push({ route: e.route, reason: 'external' });
    }
  }

  for (const rt of targets) {
    const e = byProfile.get(rt.profileId) || null;
    const row = {
      route: e ? e.route : null,
      profile: rt.profileName,
      profileId: rt.profileId,
      pinned: !!(e && e.pinned),
      startedByProxy: startedByProxy.has(rt.runId),
    };
    // Let an in-flight generation finish rather than severing a client's
    // response mid-stream (PD-6's spirit). Bounded, then we stop anyway — the
    // caller asked for the VRAM.
    try { await drain([rt.runId], Date.now() + drainMaxS * 1000); }
    catch { row.drained = false; await warning.cut(rt.runId); }

    try {
      // stopRun REPORTS failure, it does not throw (`{ok:false, reason}`) —
      // counting a returned failure as success is how an unload endpoint ends
      // up lying about freed VRAM.
      const r = await supervisor.stopRun(rt.runId, 'api-unload', { by: 'unload', who: asker && asker.label });
      if (!r || !r.ok) { skipped.push({ ...row, reason: (r && r.reason) || 'stop-failed' }); continue; }
      startedByProxy.delete(rt.runId);
      inFlight.delete(rt.runId);
      lastServed.delete(rt.runId);
      unloaded.push(row);
    } catch (err) {
      skipped.push({ ...row, reason: err.message });
    }
  }

  // stopRun resolves when the child is gone, but the driver frees VRAM a beat
  // later; a short settle keeps "unloaded" honest for an nvidia-smi check.
  if (unloaded.length) await sleep(400);
  warning.done();
  pushStatus();
  logRequest({ profileId: entry ? entry.profileId : null, route: '(unload)', method: 'POST', path: '/api/v0/unload', status: 200, durationMs: Date.now() - t0, streamed: false, swapMs: null, caller });
  return jsonReply(res, 200, { ok: true, unloaded, skipped });
}

// --- idle unload (P3, opt-in) --------------------------------------------------
// Only ever stops runs the PROXY started: a backend the user launched by hand is
// theirs, and pinned profiles stay warm regardless.
function sweep() {
  const idleMin = getSettingNum('proxy_idle_unload_min', 0);
  if (!idleMin) return;
  const { routes } = routeTable();
  const pinnedProfiles = new Set([...routes.values()].filter((e) => e.pinned).map((e) => e.profileId));
  for (const rt of supervisor.listResident()) {
    if (rt.state !== 'running') continue;
    if (!startedByProxy.has(rt.runId)) continue;
    if (pinnedProfiles.has(rt.profileId)) continue;
    idleCheck(rt, idleMin * 60_000).catch((e) => console.error(`[proxy] idle check of run ${rt.runId} failed:`, e));
  }
}

async function idleCheck(rt, limitMs) {
  // A chat on the server's own page never reached this proxy's clock, and was
  // cut in the middle of an answer (3.5.4). The server is asked at every look,
  // not only when the limit is up: idle counts from the end of that answer.
  if (await answeringDirectly([rt.runId])) lastServed.set(rt.runId, Date.now());
  if (inFlightOn(rt.runId) > 0) return;
  // Idle since the last request it served — or, for a model that has
  // served none, since it became ready (3.5.4, review B12). The clock used
  // to start with the first request served, so a model loaded for a
  // request that then gave up (out of time, or its client gone) had no
  // clock and was never unloaded. It starts when the model is ready, not
  // at its launch: a load that takes longer than the idle limit is not
  // idleness, and unloading such a model the moment it is ready would send
  // the retry of the request that gave up round the same load again.
  const last = Math.max(lastServed.get(rt.runId) || 0, rt.runningSince || 0);
  if (!last || Date.now() - last <= limitMs) return;
  const r = await supervisor.stopRun(rt.runId, 'proxy-idle');
  if (!r || !r.ok) console.warn(`[proxy] idle unload of run ${rt.runId} refused: ${r ? r.reason : 'no response'}`);
}

// --- server lifecycle ----------------------------------------------------------
function statusPayload() {
  const { routes, conflicts } = routeTable();
  return {
    enabled: getSetting('proxy_enabled', '0') === '1',
    listening: !!server && server.listening,
    port: getSettingNum('proxy_port', DEFAULT_PORT),
    error: lastError,
    routes: [...routes.values()],
    conflicts,
    resident: supervisor.listResident().map((r) => ({
      profileId: r.profileId, profile: r.profileName, state: r.state, port: r.port,
      inFlight: inFlightOn(r.runId), startedByProxy: startedByProxy.has(r.runId),
    })),
    queueDepth,
    lastSwapMs,
    idleUnloadMin: getSettingNum('proxy_idle_unload_min', 0),
    externals: listExternal(),
    lanAllowed: lanAllowed(),
    hold: readHold(),
    holdIdle: readHold() ? require('./hold').idleInfo() : null,
  };
}

// Who has been calling (the Servers page's Callers panel and the "loaded for"
// line on a run): this session's runs from memory, the last day from the
// rollup. Rows from before schema v14 carry no caller and are left out of the
// per-caller table, but an on-demand load is listed either way.
const CALLERS_WINDOW_H = 24;
const RECENT_LOADS = 12;

function callersPayload() {
  const runs = {};
  for (const [runId, e] of runCallers) {
    runs[runId] = {
      loadedFor: e.loadedFor
        ? { ...(callerMod.describe(e.loadedFor.caller) || { label: null }), at: e.loadedFor.at, route: e.loadedFor.route }
        : null,
      served: [...e.served.values()]
        .map((s) => ({ ...(callerMod.describe(s.caller) || { label: null }), n: s.n, lastAt: s.lastAt }))
        .sort((a, b) => b.lastAt - a.lastAt),
    };
  }
  const since = new Date(Date.now() - CALLERS_WINDOW_H * 3600_000).toISOString();
  let byCaller = [];
  let recentLoads = [];
  try {
    // The newest row of each group supplies the detail shown in its tooltip.
    byCaller = getDb().prepare(`
      SELECT caller, route, COUNT(*) AS n, SUM(swap_ms IS NOT NULL) AS loads,
             SUM(status >= 400) AS failed, MAX(ts) AS lastTs, MAX(id) AS lastId
        FROM proxy_requests
       WHERE ts >= ? AND caller IS NOT NULL
       GROUP BY caller, route ORDER BY lastTs DESC
    `).all(since).map((r) => ({
      ...r,
      detail: safeDetail(getDb().prepare('SELECT caller_detail FROM proxy_requests WHERE id = ?').get(r.lastId)),
    }));
    recentLoads = getDb().prepare(`
      SELECT ts, route, status, swap_ms AS swapMs, caller, caller_detail FROM proxy_requests
       WHERE swap_ms IS NOT NULL ORDER BY ts DESC LIMIT ?
    `).all(RECENT_LOADS).map(({ caller_detail, ...r }) => ({ ...r, detail: safeDetail({ caller_detail }) }));
  } catch (e) {
    console.error('[proxy] callers read failed:', e);
  }
  return { windowHours: CALLERS_WINDOW_H, runs, byCaller, recentLoads };
}

function safeDetail(row) {
  if (!row || !row.caller_detail) return null;
  try { return JSON.parse(row.caller_detail); } catch { return null; }
}

function pushStatus() { send('proxy:status', statusPayload()); }

function startServer() {
  if (server) return;
  lastError = null;
  const port = getSettingNum('proxy_port', DEFAULT_PORT);
  server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      // The client gets a 500 with the message; Sindri's own log gets the stack.
      console.error(`[proxy] internal error on ${req.method} ${req.url}:`, e);
      errorReply(res, 500, `proxy internal error: ${e.message}`);
    });
  });
  // Generations run for minutes; never let node kill a slow response.
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  server.on('error', (e) => {
    // Loud, never a silent port shift (PD-2 / strictPort spirit).
    lastError = e.code === 'EADDRINUSE'
      ? `port ${port} is already in use — proxy NOT started. Free the port or change it in settings.`
      : `proxy server error: ${e.message}`;
    server = null;
    pushStatus();
  });
  server.listen(port, '127.0.0.1', () => pushStatus());
  const sweepMs = Math.min(getSettingNum('proxy_sweep_ms', 30_000), supervisor.MAX_TIMER_MS);
  sweepTimer = setInterval(sweep, sweepMs);
}

function stopServer() {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  if (!server) return;
  server.close();
  server = null;
  pushStatus();
}

// Change the proxy's settings -> { ok, status } or { ok: false, reason:
// 'bad-port' }. Every key is optional (undefined = unchanged): enabled flips
// proxy_enabled, port must be 1024-65535, idleUnloadMin 0 = never. The front
// server is always stopped and, if enabled, started again so the new values
// bind (PD-2: a bind failure is loud, never a silent port shift).
function setConfig({ enabled, port, idleUnloadMin } = {}) {
  if (port !== undefined) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) return { ok: false, reason: 'bad-port' };
    setSetting('proxy_port', n);
  }
  if (idleUnloadMin !== undefined) setSetting('proxy_idle_unload_min', Number(idleUnloadMin) || 0);
  if (enabled !== undefined) setSetting('proxy_enabled', enabled ? '1' : '0');
  const wantOn = getSetting('proxy_enabled', '0') === '1';
  stopServer();
  if (wantOn) startServer();
  return { ok: true, status: statusPayload() };
}

// `bind: false` registers the handlers without taking the front port — a second
// process attaching for a screenshot must not fight the running app for 4610
// (PD-2: a bind failure is loud, and it would be the TOOL's failure, not a real
// one).
function registerProxy(getWindowFn, { bind = true } = {}) {
  setWindowGetter(getWindowFn);
  ipcHandle('proxy:status', () => statusPayload());
  ipcHandle('proxy:set', (e, cfg) => setConfig(cfg || {}));
  ipcHandle('proxy:callers', () => callersPayload());
  ipcHandle('proxy:answers', (e, runIds) => module.exports.answersOn(Array.isArray(runIds) ? runIds : null));
  ipcHandle('proxy:external-save', (e, row) => saveExternal(row || {}));
  ipcHandle('proxy:external-remove', (e, id) => removeExternal(id));
  ipcHandle('proxy:external-probe', (e, route) => probeExternal(route));
  if (bind && getSetting('proxy_enabled', '0') === '1') startServer();
}

module.exports = {
  registerProxy, setConfig, statusPayload, callersPayload, startServer, stopServer, routeTable,
  answersOn, // cut-warning.js
  pushStatus, drainRuns, // hold.js
  busyReason, // exported for the h2 gate: the 409 branch is unreachable live
  listExternal, saveExternal, removeExternal, probeExternal, // v1.7 (x-gates)
};
