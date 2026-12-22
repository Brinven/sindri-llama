'use strict';
// Residency snapshot / restore for the sweep and the overnight queue (PRD §9.2
// "Snapshot / restore guard", §9.4 FD-8). Owned once since 2026-09-05: the
// two copies had already diverged — the queue's drain wait counted 'stopping'
// runs and the sweep's did not — and every fix here used to land twice.
//
//   takeSnapshot({ stopReason, persist })   record → persist → proxy off →
//                                           stop every resident → drain
//   restoreSnapshot(prior, { quitting })    proxy back, then the user's model
//                                           back if nothing else is resident
//   restoreProxy(prior, { settingOnly })    the proxy half alone (reconcile
//                                           at boot, the quit hooks)
//
// The proxy goes off FIRST: an incoming request would startProfile with
// stopActive and kill a candidate mid-measurement. `persist` runs before any
// teardown so a crash mid-snapshot still finds the prior state on the row.

const { getSetting, setSetting, safeJsonParse } = require('./db');
const supervisor = require('./supervisor');
const proxy = require('./proxy');
const { sleep } = require('./util');

const PROXY_ENABLED_KEY = 'proxy_enabled';
// How long the snapshot waits for stopped residents to actually leave. A
// stopRun resolves when the child is gone, but 'stopping' can linger past a
// terminateJob, and a candidate must not spawn beside a dying resident.
const SNAPSHOT_DRAIN_MS = 30_000;
const DRAIN_POLL_MS = 400;

// Companion profiles (schema v13) stay resident through a sweep or a queue:
// they are what the tuned model will run beside, so their VRAM belongs in the
// baseline the wall is measured from, not in the snapshot. Everything here
// that says "resident" means the residents the snapshot owns.
const owned = (r) => !r.companion;

// "Unload companions too" (2026-10-17): a per-sweep choice, off by default.
// When it is on the snapshot owns every resident, companions included, and
// waits for all of them to drain.
const ownedBy = (includeCompanions) => (includeCompanions ? () => true : owned);

function anythingResidentOrStopping(isOwned = owned) {
  return supervisor.listActive().some((r) => isOwned(r) && [...supervisor.LIVE_STATES, 'stopping'].includes(r.state));
}

async function waitForDrain(maxMs = SNAPSHOT_DRAIN_MS, isOwned = owned) {
  const t0 = Date.now();
  while (anythingResidentOrStopping(isOwned) && Date.now() - t0 < maxMs) await sleep(DRAIN_POLL_MS);
}

// The stored shape is a contract: every sweeps.prior_state_json and
// sweep_queues.prior_state_json row written since v2 carries exactly this.
// `companionProfileIds` is added only when the sweep unloaded companions, so
// a default row is byte-for-byte what it always was; readers treat a missing
// field as "none".
function snapshotOf(residents) {
  const prior = {
    residentProfileIds: [...new Set(residents.filter(owned).map((r) => r.profileId).filter(Boolean))],
    proxyEnabled: getSetting(PROXY_ENABLED_KEY, '0'),
  };
  const companionIds = [...new Set(residents.filter((r) => r.companion).map((r) => r.profileId).filter(Boolean))];
  if (companionIds.length) prior.companionProfileIds = companionIds;
  return prior;
}

async function takeSnapshot({ stopReason, persist, includeCompanions = false } = {}) {
  const isOwned = ownedBy(includeCompanions);
  const residents = supervisor.listResident().filter(isOwned);
  const prior = snapshotOf(residents);
  if (persist) persist(prior);
  if (prior.proxyEnabled === '1') proxy.setConfig({ enabled: false });
  for (const rt of residents) await supervisor.stopRun(rt.runId, stopReason, { by: 'sweep' });
  await waitForDrain(SNAPSHOT_DRAIN_MS, isOwned);
  return prior;
}

// Returns null on success, or the note to record ('restore-failed: …').
// Never throws: restore runs in a finally block on every exit path.
async function restoreSnapshot(prior, { quitting = false } = {}) {
  if (!prior) return null;
  try {
    proxy.setConfig({ enabled: prior.proxyEnabled === '1' });
    if (quitting) return null;
    // Companions the sweep unloaded come back first, while the card is as
    // empty as it will be (the boot load order, companion-watch.js). One the
    // user already started again is left alone.
    const failed = [];
    for (const id of prior.companionProfileIds || []) {
      if (supervisor.listResident().some((r) => r.profileId === id)) continue;
      const r = await supervisor.startProfile(id, { stopActive: false });
      if (!r.ok && r.reason !== 'already-running') failed.push(r.reason);
    }
    // Restart the user's model only if nothing is resident — if they launched
    // something mid-sweep, their choice stands. Never at quit.
    if (prior.residentProfileIds.length && !supervisor.listResident().some(owned)) {
      const r = await supervisor.startProfile(prior.residentProfileIds[0], { stopActive: false });
      if (!r.ok) failed.push(r.reason);
    }
    return failed.length ? `restore-failed: ${failed.join(', ')}` : null;
  } catch (e) {
    return `restore-failed: ${e.message}`;
  }
}

// The proxy half alone. settingOnly: quit is in progress and the proxy's
// listener is going away, so only the setting is put right for the next boot.
function restoreProxy(prior, { settingOnly = false } = {}) {
  if (!prior || prior.proxyEnabled !== '1') return;
  if (settingOnly) setSetting(PROXY_ENABLED_KEY, '1');
  else proxy.setConfig({ enabled: true });
}

// Boot reconcile: a row's stored snapshot → proxy back on. Logs and swallows,
// because one bad row must not stop the reconcile of the rest.
function restoreProxyFromRow(priorStateJson, label) {
  try {
    restoreProxy(safeJsonParse(priorStateJson, null, `${label} prior_state_json`));
  } catch (e) { console.error(`${label}: proxy restore failed:`, e); }
}

module.exports = { takeSnapshot, restoreSnapshot, restoreProxy, restoreProxyFromRow, waitForDrain, SNAPSHOT_DRAIN_MS };
