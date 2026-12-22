'use strict';
// Orphan reaping (M9). On every app start: scan for stray llama-server.exe
// processes, classify, display, offer adopt-or-kill. Assume the previous session
// died badly, because eventually it did (PRD §4.8).
//
// Classification is an EXACT (pid, pid_ctime) match against open `runs` rows —
// the kernel creation FILETIME makes PID reuse impossible to confuse. No cmdline
// markers: --alias would poison /v1/models for the future swap proxy, and env
// vars are unreadable cross-process. Foreign processes are display + opt-in kill
// only; Sindri never auto-kills a process it did not spawn.

const { execFile } = require('node:child_process');
const { getDb } = require('./db');
const jobObject = require('./job-object');
const health = require('./health');
const supervisor = require('./supervisor');

function ps(cmd) {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd],
      { timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

async function enumerateLlamaServers() {
  const out = await ps(
    `Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" | Select-Object ProcessId,ExecutablePath,CommandLine,CreationDate | ConvertTo-Json -Compress`
  );
  if (!out || !out.trim()) return [];
  try {
    const parsed = JSON.parse(out.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function portFromCmdline(cmdline) {
  const m = String(cmdline || '').match(/--port\s+(\d+)/);
  return m ? Number(m[1]) : null;
}

// CIM CreationDate ("/Date(1690000000000)/" in JSON, or WMI datetime string) → ms epoch.
function cimDateToMs(v) {
  if (!v) return null;
  const m1 = String(v).match(/\/Date\((\d+)\)\//);
  if (m1) return Number(m1[1]);
  const m2 = String(v).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/);
  if (m2) return new Date(`${m2[1]}-${m2[2]}-${m2[3]}T${m2[4]}:${m2[5]}:${m2[6]}`).getTime();
  return null;
}

function filetimeToMs(ftString) {
  // FILETIME = 100ns intervals since 1601-01-01; epoch offset 11644473600s.
  try { return Number(BigInt(ftString) / 10000n - 11644473600000n); } catch { return null; }
}

async function scanForOrphans() {
  const db = getDb();
  const procs = await enumerateLlamaServers();
  if (!procs.length) return [];

  const openRuns = db.prepare(
    `SELECT id, pid, pid_ctime, port, profile_id FROM runs WHERE ended_at IS NULL AND pid IS NOT NULL`
  ).all();

  // Exclude anything the live supervisor is already managing.
  const managedPids = new Set(supervisor.listActive().map((r) => r.pid).filter(Boolean));

  const results = [];
  for (const p of procs) {
    const pid = p.ProcessId;
    if (!pid || managedPids.has(pid)) continue;

    const exactCtime = jobObject.getPidCreationTime(pid); // null in degraded mode
    let match = null;
    for (const run of openRuns) {
      if (run.pid !== pid) continue;
      if (exactCtime && run.pid_ctime) {
        if (run.pid_ctime === exactCtime) { match = run; break; }
      } else {
        // Degraded fallback: CIM CreationDate vs stored FILETIME, ±2s tolerance.
        const cimMs = cimDateToMs(p.CreationDate);
        const runMs = run.pid_ctime ? filetimeToMs(run.pid_ctime) : null;
        if (cimMs != null && runMs != null && Math.abs(cimMs - runMs) < 2000) { match = run; break; }
        if (runMs == null) { match = run; break; } // no ctime recorded: pid match is all we have
      }
    }

    const port = match ? match.port : portFromCmdline(p.CommandLine);
    const healthState = port ? await health.probe(port) : 'down';

    results.push({
      pid,
      exePath: p.ExecutablePath || null,
      cmdline: p.CommandLine || null,
      port,
      ctime: exactCtime,
      classification: match ? 'sindri-stray' : 'foreign',
      runId: match ? match.id : null,
      profileId: match ? match.profile_id : null,
      health: healthState,
    });
  }
  return results;
}

// Adopt: wrap in a fresh kill-on-close job, resume supervision. Honest limitation:
// stderr of an already-running process cannot be re-piped, so live
// requested-vs-actual is unavailable; the old run's tee file covers history.
async function adoptOrphan(pid) {
  const orphans = await scanForOrphans();
  const o = orphans.find((x) => x.pid === pid);
  if (!o) return { ok: false, reason: 'pid-not-found' };
  // Only a server Sindri itself started. The dialog offers no Adopt for a
  // foreign one; main holds the same line, because an adopted process dies
  // with Sindri (the kill-on-close job).
  if (o.classification !== 'sindri-stray') return { ok: false, reason: 'not-sindri', detail: 'that llama-server was not started by Sindri' };
  try {
    return supervisor.adoptExternal({
      pid, port: o.port, profileId: o.profileId, restartOf: o.runId,
    });
  } catch (e) {
    return { ok: false, reason: 'adopt-failed', detail: e.message };
  }
}

// Kill: only ever invoked from an explicit user click — and only if the pid
// is STILL a llama-server. The dialog's list is made at startup and can sit
// open for hours; Windows reuses pids, and `taskkill /T /F` on a reused one
// would take down some other program and everything it started (3.5.1).
async function killOrphan(pid) {
  const still = await scanForOrphans();
  if (!still.some((x) => x.pid === pid)) {
    return { ok: false, detail: `process ${pid} is no longer a llama-server (it has ended) — nothing was stopped` };
  }
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true },
      (err) => resolve({ ok: !err, detail: err ? err.message : null }));
  });
}

// Startup reconciliation: close out runs rows stuck open whose process no longer
// exists (previous session died). Runs before the orphan scan reports.
function reconcileRunsTable() {
  const db = getDb();
  const open = db.prepare(
    `SELECT id, pid, pid_ctime FROM runs WHERE ended_at IS NULL`
  ).all();
  let closed = 0;
  for (const run of open) {
    let alive = false;
    if (run.pid) {
      const ctime = jobObject.getPidCreationTime(run.pid);
      if (ctime && run.pid_ctime) alive = ctime === run.pid_ctime;
      else if (ctime) alive = true; // process with this pid exists; ambiguous without ctime
    }
    if (!alive) {
      db.prepare(
        `UPDATE runs SET ended_at = ?, status = 'crashed', stop_reason = 'lost-at-startup' WHERE id = ?`
      ).run(new Date().toISOString(), run.id);
      closed += 1;
    }
  }
  return { closed };
}

module.exports = { scanForOrphans, adoptOrphan, killOrphan, reconcileRunsTable, enumerateLlamaServers };
