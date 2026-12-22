'use strict';
// Hold / release (2026-10-18): one call clears the GPU for another program,
// one call gives it back. A voice or image program may need the whole card,
// and freeing it used to take three steps — unload, proxy off so nothing
// reloads, proxy back on afterwards — with nothing to say why Sindri's routes
// were dead in between.
//
//   hold({ reason, by })  stop every resident that uses the card, each after
//                         its in-flight requests drain; CPU-only residents
//                         (the --device none embedder) stay and keep
//                         answering. The state is written BEFORE anything
//                         stops, so a request arriving mid-hold cannot load
//                         a model back in.
//   release()             clear the state, then bring back what the hold
//                         stopped: GPU companions first, then the chat model
//                         (the sweep's restore order, residency.js), then any
//                         pinned companion that is not running.
//
// While held, supervisor.startProfile refuses every non-CPU launch (reason
// 'held'), the proxy answers a GPU route with 503 sindri_held, and Sweep /
// Test / Queue refuse before they start. A hold during a sweep or a queue is
// refused — the unload endpoint's busy test: a sweep owns the card.
// A holder that dies without releasing is caught by the card going idle
// (watchTick, below): the hold lets go by itself after ten idle minutes.
// The state itself, and why it survives a restart, is in hold-state.js.

const { handle } = require('./ipc-handle');
const { getSettingNum } = require('./db');
const supervisor = require('./supervisor');
const proxy = require('./proxy');
const companionWatch = require('./companion-watch');
const cutWarning = require('./cut-warning');
const { readHold, writeHold, clearHold } = require('./hold-state');
const { nowIso, sleep } = require('./util');

const HOLD_STOP_REASON = 'held';
const SETTLE_MS = 400; // the driver frees VRAM a beat after the process exits (the unload's settle)

const row = (r) => ({ profileId: r.profileId, profile: r.profileName, runId: r.runId, companion: !!r.companion });
const profileIds = (list) => [...new Set(list.map((r) => r.profileId).filter(Boolean))];

// -> { ok: true, held: true, state, unloaded, kept, failed, alreadyHeld? }
//  | { ok: false, reason: 'busy', message }
// "Unloaded" means the process is gone, as the unload endpoint means it: the
// caller's next act is loading its own models into the space.
async function hold({ reason = null, by = null } = {}) {
  const already = readHold();
  if (already) return { ok: true, held: true, alreadyHeld: true, state: already, unloaded: [], kept: [], failed: [] };
  const busy = proxy.busyReason();
  if (busy) return { ok: false, reason: 'busy', message: busy };

  const residents = supervisor.listResident();
  const onCard = residents.filter((r) => !r.cpuOnly);
  const state = {
    at: nowIso(), by, reason,
    prior: {
      residentProfileIds: profileIds(onCard.filter((r) => !r.companion)),
      companionProfileIds: profileIds(onCard.filter((r) => r.companion)),
    },
  };
  writeHold(state);
  idleSince = null;
  proxy.pushStatus();

  const unloaded = [];
  const failed = [];
  const drainS = getSettingNum('proxy_unload_drain_s', 30);
  const warning = cutWarning.forProgram({ who: reason || by, seconds: drainS });
  await warning.waiting(onCard.map((r) => r.runId));
  for (const rt of onCard) {
    const entry = row(rt);
    // An in-flight generation finishes first (bounded), as with an unload.
    if (!(await proxy.drainRuns([rt.runId], drainS * 1000))) { entry.drained = false; await warning.cut(rt.runId); }
    // stopRun REPORTS failure ({ok:false}); it does not throw.
    const r = await supervisor.stopRun(rt.runId, HOLD_STOP_REASON, { by: 'hold', who: reason || by });
    if (r && r.ok) unloaded.push(entry);
    else failed.push({ ...entry, reason: (r && r.reason) || 'stop-failed' });
  }
  if (unloaded.length) await sleep(SETTLE_MS);
  warning.done();
  proxy.pushStatus();
  console.log(`[hold] GPU held${reason ? ` for ${reason}` : ''} by ${by || 'unknown'}: stopped ${unloaded.map((u) => u.profile).join(', ') || 'nothing'}`
    + `${failed.length ? `; could NOT stop ${failed.map((f) => `${f.profile} (${f.reason})`).join(', ')}` : ''}`);
  return { ok: true, held: true, state, unloaded, kept: residents.filter((r) => r.cpuOnly).map(row), failed };
}

// -> { ok: true, released: false } when nothing was held (idempotent), else
//    { ok: true, released: true, heldSince, restored, failed }. Returns once
//    the restored servers have SPAWNED; their loads continue after.
async function release({ by = null } = {}) {
  const h = readHold();
  if (!h) return { ok: true, released: false, restored: [], failed: [] };
  clearHold();
  idleSince = null;
  proxy.pushStatus();

  const restored = [];
  const failed = [];
  const start = async (profileId) => {
    const r = await supervisor.startProfile(profileId, { stopActive: false });
    if (r.ok) restored.push({ profileId, runId: r.runId });
    else if (r.reason !== 'already-running') failed.push({ profileId, reason: r.reason, detail: r.detail || null });
  };
  const prior = h.prior || {};
  for (const id of prior.companionProfileIds || []) {
    if (!supervisor.listResident().some((r) => r.profileId === id)) await start(id);
  }
  // The chat model only if nothing else took its place — the restore rule.
  if ((prior.residentProfileIds || []).length && !supervisor.listResident().some((r) => !r.companion)) {
    await start(prior.residentProfileIds[0]);
  }
  // A pinned companion the boot could not start while the card was held.
  for (const runId of await companionWatch.startPinnedCompanions()) {
    const rt = supervisor.listActive().find((r) => r.runId === runId);
    if (rt) restored.push({ profileId: rt.profileId, runId });
  }
  const names = new Map(supervisor.listActive().map((r) => [r.runId, r.profileName]));
  for (const r of restored) r.profile = names.get(r.runId) || null;
  proxy.pushStatus();
  console.log(`[hold] released by ${by || 'unknown'} (held since ${h.at}): restored ${restored.map((r) => r.profile).join(', ') || 'nothing'}`
    + `${failed.length ? `; could NOT restore ${failed.map((f) => `#${f.profileId} (${f.reason})`).join(', ')}` : ''}`);
  return { ok: true, released: true, heldSince: h.at, restored, failed };
}

// --- auto-release when the holder is gone --------------------------------------
// The holder normally releases on exit, but one that crashes or is closed by
// hand never does, and nobody may be at the PC to see it.
// So Sindri watches the card: while held, nothing on it is Sindri's (a
// CPU-only resident holds 0 MiB), so the card's whole usage is the holder's
// plus the desktop's (~0.5-1 GB). Usage under `hold_release_below_mb`
// (default 2048) for `hold_idle_release_min` minutes in a row (default 10)
// means the holder has let go of the card, and the hold is released as if it
// had called release. 0 minutes turns it off. No reading (no nvidia-smi)
// is never "idle" — an unknown is not a reason to load a model over the holder.
// The idle clock starts at the first idle reading, so a hold carried across a
// Sindri restart gets the full grace period after boot.
const WATCH_MS = 60_000;
let idleSince = null;
let watchTimer = null;
let ticking = false;

// Pure: -> { idleSince, release: bool }
function decideIdle({ usedMb, now, idleSince: since, belowMb, afterMin }) {
  if (!afterMin || usedMb == null || usedMb >= belowMb) return { idleSince: null, release: false };
  const start = since == null ? now : since;
  return { idleSince: start, release: now - start >= afterMin * 60_000 };
}

async function watchTick({ readUsed = () => require('./hardware').vramUsedMB(), now = Date.now() } = {}) {
  if (ticking) return null;
  ticking = true;
  try {
    const h = readHold();
    if (!h) { idleSince = null; return null; }
    const belowMb = getSettingNum('hold_release_below_mb', 2048);
    const afterMin = getSettingNum('hold_idle_release_min', 10);
    const usedMb = await readUsed();
    const d = decideIdle({ usedMb, now, idleSince, belowMb, afterMin });
    const wasIdle = idleSince != null;
    idleSince = d.idleSince;
    if (wasIdle !== (idleSince != null)) proxy.pushStatus();
    if (!d.release) return null;
    idleSince = null;
    console.log(`[hold] the card has been under ${belowMb} MB (${usedMb} MB now) for ${afterMin} min — the holder is gone; releasing`);
    return await release({ by: `Sindri (auto: GPU idle ${afterMin} min, holder gone)` });
  } catch (e) {
    console.error('[hold] idle watch failed:', e);
    return null;
  } finally {
    ticking = false;
  }
}

// For the Servers page banner: when an auto-release will happen, if the card
// is idle now.
function idleInfo() {
  const afterMin = getSettingNum('hold_idle_release_min', 10);
  return {
    idleSince, afterMin,
    belowMb: getSettingNum('hold_release_below_mb', 2048),
    releaseAt: idleSince != null && afterMin ? idleSince + afterMin * 60_000 : null,
  };
}

function registerHold() {
  handle('hold:state:get', () => readHold());
  handle('hold:state:release', () => release({ by: 'Sindri (Servers page)' }));
  if (!watchTimer) {
    watchTimer = setInterval(() => { watchTick(); }, WATCH_MS);
    watchTimer.unref();
  }
}

module.exports = { hold, release, registerHold, watchTick, decideIdle, idleInfo, HOLD_STOP_REASON };
