'use strict';
// Keeping companions in dedicated VRAM (2026-10-15). A companion is a service:
// other programs call it all day, and some will not start without it. Two
// things here:
//
//   startPinnedCompanions()  at app start, launch every pinned, proxied
//                            companion BEFORE a chat model can claim the
//                            card, instead of on its first request.
//   startWatch()             every minute, read each running companion's
//                            WDDM memory split. When the driver has put its
//                            buffers in shared system memory and the card now
//                            has room for them, restart it: WDDM does not
//                            reliably move them back on its own. The field
//                            case: started while VRAM was full, ~750 MB stayed
//                            in shared memory after VRAM freed, ~7-10 rows/s
//                            and ~230 ms per query instead of ~280 rows/s.
//
// The split comes from the `\GPU Process Memory(pid_N_*)` counters. A fresh
// embeddinggemma-2 on an empty card already reads ~116 MB "shared" beside
// 748 MB dedicated (13%: host-visible staging, not a spill), so a spill is
// judged as a SHARE of the footprint, never as shared > 0.
//
// A restart is a few seconds without an embedder, so it is earned: two spilled
// samples in a row, room on the card for the whole footprint plus headroom,
// no sweep or queue running (the proxy's own busy test), and at most one per
// profile per cooldown. Every restart is said in the console and stored as the
// stopped run's stop_reason. Setting `companion_spill_watch` = 0 turns it off.

const { execFile } = require('node:child_process');
const { getDb, getSetting } = require('./db');
const supervisor = require('./supervisor');
const hardware = require('./hardware');

const WATCH_MS = 60_000;
const SPILL_MIN_MB = 256;        // shared memory below this is never a spill
const SPILL_SHARE = 0.35;        // ...nor is a share of the footprint below this (fresh: 13%)
const SAMPLES_TO_ACT = 2;        // consecutive spilled samples before a restart
const ROOM_HEADROOM_MB = 512;    // free VRAM beyond the footprint the restart needs
const COOLDOWN_MS = 10 * 60_000; // per profile, between restarts
const MIN_AGE_MS = 90_000;       // a run this young is still settling its buffers
const SPILL_STOP_REASON = 'vram-spill-restart';

// Per pid: { dedicatedMb, sharedMb } from one Get-Counter call. Null when the
// read failed (no counters, PowerShell missing) — the watch then does nothing.
function readGpuMemory(pids) {
  if (!pids.length) return Promise.resolve(new Map());
  const paths = pids.flatMap((p) => [
    `'\\GPU Process Memory(pid_${Number(p)}_*)\\Shared Usage'`,
    `'\\GPU Process Memory(pid_${Number(p)}_*)\\Dedicated Usage'`,
  ]).join(',');
  const cmd = `(Get-Counter -Counter ${paths} -ErrorAction SilentlyContinue).CounterSamples | ForEach-Object { $_.Path + '|' + $_.CookedValue }`;
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { timeout: 20_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => resolve(err && !stdout ? null : parseCounterLines(stdout || '')));
  });
}

// `\\host\gpu process memory(pid_123_luid_…_phys_0)\shared usage|255852544`
// → Map(123 → { sharedMb, dedicatedMb }), summed over a process's adapters.
function parseCounterLines(text) {
  const out = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/\(pid_(\d+)_[^)]*\)\\(shared|dedicated) usage\|([\d.]+)/i);
    if (!m) continue;
    const pid = Number(m[1]);
    const row = out.get(pid) || { sharedMb: 0, dedicatedMb: 0 };
    row[m[2].toLowerCase() === 'shared' ? 'sharedMb' : 'dedicatedMb'] += Number(m[3]) / 1048576;
    out.set(pid, row);
  }
  return out;
}

function isSpilled({ sharedMb, dedicatedMb }) {
  const total = sharedMb + dedicatedMb;
  return total > 0 && sharedMb >= SPILL_MIN_MB && sharedMb / total >= SPILL_SHARE;
}

// The whole decision, pure: what to do about one companion given its sample,
// its streak so far, the free VRAM, and when it was last restarted.
//   -> { action: 'ok' | 'wait' | 'restart', streak, why }
function decide({ sample, streak = 0, freeMb, ageMs, lastRestartAt = 0, now = Date.now(), busy = null }) {
  if (!sample || ageMs < MIN_AGE_MS) return { action: 'ok', streak: 0, why: 'no sample yet' };
  if (!isSpilled(sample)) return { action: 'ok', streak: 0, why: 'in dedicated VRAM' };
  const n = streak + 1;
  const footprint = Math.round(sample.sharedMb + sample.dedicatedMb);
  const what = `${Math.round(sample.sharedMb)} MB of ${footprint} MB in shared memory`;
  if (n < SAMPLES_TO_ACT) return { action: 'wait', streak: n, why: `${what}; confirming` };
  if (busy) return { action: 'wait', streak: n, why: `${what}; ${busy}` };
  if (now - lastRestartAt < COOLDOWN_MS) return { action: 'wait', streak: n, why: `${what}; restarted ${Math.round((now - lastRestartAt) / 60000)} min ago` };
  if (freeMb == null) return { action: 'wait', streak: n, why: `${what}; free VRAM unknown` };
  if (freeMb < footprint + ROOM_HEADROOM_MB) return { action: 'wait', streak: n, why: `${what}; ${Math.round(freeMb)} MB free, needs ${footprint + ROOM_HEADROOM_MB}` };
  return { action: 'restart', streak: 0, why: `${what}; ${Math.round(freeMb)} MB free` };
}

// --- the loop --------------------------------------------------------------------
const state = new Map(); // profileId -> { streak, lastRestartAt, lastWhy }
let timer = null;
let ticking = false;

// `read` and `freeVram` are injectable: a scratch script drives the restart
// against a real supervised companion with a spilled reading and a free card.
async function freeVramMb() {
  const [used, total] = await Promise.all([hardware.vramUsedMB(), hardware.vramTotalMB()]);
  return used != null && total != null ? total - used : null;
}

async function tick({ read = readGpuMemory, freeVram = freeVramMb } = {}) {
  if (ticking || getSetting('companion_spill_watch', '1') === '0') return;
  ticking = true;
  try {
    const runs = supervisor.listActive().filter((r) => r.companion && r.state === 'running' && r.pid);
    if (!runs.length) return;
    const mem = await read(runs.map((r) => r.pid));
    if (!mem) return;
    const freeMb = await freeVram();
    const busy = require('./proxy').busyReason();
    for (const r of runs) {
      const st = state.get(r.profileId) || { streak: 0, lastRestartAt: 0, lastWhy: null };
      const d = decide({ sample: mem.get(r.pid), streak: st.streak, freeMb, ageMs: r.elapsedMs, lastRestartAt: st.lastRestartAt, busy });
      st.streak = d.streak;
      if (d.action !== 'ok' && d.why !== st.lastWhy) console.log(`[companion-watch] ${r.profileName} (run ${r.runId}): ${d.why}`);
      st.lastWhy = d.action === 'ok' ? null : d.why;
      state.set(r.profileId, st);
      if (d.action === 'restart') {
        st.lastRestartAt = Date.now();
        await restartCompanion(r, d.why);
      }
    }
  } catch (e) {
    console.error('[companion-watch] tick failed:', e);
  } finally {
    ticking = false;
  }
}

async function restartCompanion(r, why) {
  console.log(`[companion-watch] restarting ${r.profileName} (run ${r.runId}) to reload into dedicated VRAM: ${why}`);
  await supervisor.stopRun(r.runId, `${SPILL_STOP_REASON}: ${why}`);
  // The proxy may already have started it again for a request that arrived
  // during the stop; that is the same outcome.
  const res = await supervisor.startProfile(r.profileId, {});
  if (!res.ok && res.reason !== 'already-running') {
    console.error(`[companion-watch] ${r.profileName} did not come back: ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
  }
}

function startWatch() {
  if (timer) return;
  timer = setInterval(() => tick(), WATCH_MS);
  timer.unref();
}

function stopWatch() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Launch order: the companions other apps depend on load first, while the card
// is as empty as it will be. Only pinned, proxied companions (a pin says the
// model stays loaded), only with the proxy on, and never when the orphan scan
// found leftover llama-servers — one of those may BE the companion, and the
// user decides about it on the Servers page.
async function startPinnedCompanions({ orphansFound = 0 } = {}) {
  if (getSetting('proxy_enabled', '0') !== '1') return [];
  const rows = getDb().prepare(
    'SELECT id, name FROM profiles WHERE companion = 1 AND proxy_enabled = 1 AND proxy_pinned = 1 ORDER BY id'
  ).all();
  if (!rows.length) return [];
  if (orphansFound) {
    console.log(`[companion-watch] ${orphansFound} leftover llama-server(s) found; not starting companions at boot`);
    return [];
  }
  const started = [];
  for (const p of rows) {
    const res = await supervisor.startProfile(p.id, {});
    if (res.ok) {
      started.push(res.runId);
      console.log(`[companion-watch] started companion ${p.name} at boot (run ${res.runId})`);
    } else if (res.reason !== 'already-running') {
      console.error(`[companion-watch] could not start companion ${p.name} at boot: ${res.reason}${res.detail ? ` (${res.detail})` : ''}`);
    }
  }
  return started;
}

module.exports = {
  startWatch, stopWatch, startPinnedCompanions,
  // pure, for the m9 gate
  decide, isSpilled, parseCounterLines, readGpuMemory, tick,
  SPILL_STOP_REASON,
};
