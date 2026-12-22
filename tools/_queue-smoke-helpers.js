'use strict';
// Shared stub deps for the sweep-engine gates (s2 precedent; generalised
// 2026-09-05 so s2 / d2 / d3 / d4 stopped carrying their own copies): a
// synthetic 16GB card, fixture measurement curves, REAL runs rows
// (winner_run_id is a real FK and applyFrontierRow reads the frozen args) —
// no processes behind them. Fixture fns receive (k, args) so curves can depend
// on tier / KV / threads / drafting flags.
//
//   trueVram(k, args)    the candidate's own footprint while resident
//   tok(k, args)         the measured tok/s
//   predictMb(k, args)   what the estimator claims (default: trueVram)
//   drift(k, args)       device memory the reading sees that is NOT the
//                        candidate's; it never reaches vram_actual_mb
//   logEntry(k, args)    what startLog records per start and what runActuals
//                        receives for that run (default { k, args }) — each
//                        gate keeps its own log shape and its own assertions
//   runActuals(entry, args), draftSiblings(), registryFlags()
//                        the draft dimension's seams (§9.5). Unset means the
//                        sweep sees no drafting surface at all and records the
//                        skip reason — the f-series never draft.
//   startFailure(k, args) a start that never reaches ready: return
//                        { failureMode, reason?, card? } and the stub answers
//                        the way startCandidateReal does (a crashed runs row,
//                        { ok: false, … }, nothing resident); null starts
//                        normally (2026-09-07, d2 leg F)

const TOTAL = 16384, BASELINE = 600, WALL = TOTAL - 1024;

function makeStubDeps(getDb, { trueVram, tok, predictMb, drift, logEntry, runActuals, draftSiblings, registryFlags, startFailure }) {
  let currentK = null;
  let currentArgs = null;
  let currentNth = 0; // how many times this exact k + args has been started (1 = first)
  const startLog = [];
  const genLog = []; // the nPredict of every generation asked for (2026-10-07)
  const byRun = new Map();
  const startsOf = new Map();
  const knobOf = (args) => Number(args['--n-cpu-moe'] !== undefined ? args['--n-cpu-moe'] : args['--n-gpu-layers']);
  const entryOf = logEntry || ((k, args) => ({ k, args }));
  const deps = {
    vramTotal: async () => TOTAL,
    // Device-capped, like real spillover: nvidia-smi reads near-total while
    // shared RAM soaks the rest.
    vramUsed: async () => (currentK == null ? BASELINE
      : Math.min(TOTAL, BASELINE + trueVram(currentK, currentArgs) + (drift ? drift(currentK, currentArgs) : 0))),
    predict: ({ args }) => {
      const k = knobOf(args);
      return { ok: true, totalMb: (predictMb || trueVram)(k, args) };
    },
    startCandidate: async (profileId, args) => {
      currentK = knobOf(args);
      currentArgs = args;
      const startKey = `${currentK}|${JSON.stringify(args)}`;
      currentNth = (startsOf.get(startKey) || 0) + 1;
      startsOf.set(startKey, currentNth);
      const entry = entryOf(currentK, args);
      startLog.push(entry);
      const fail = startFailure ? startFailure(currentK, args) : null;
      if (fail) {
        const now = new Date().toISOString();
        const dead = getDb().prepare(`
          INSERT INTO runs (profile_id, started_at, ended_at, status, exit_code, failure_mode, args_json)
          VALUES (?, ?, ?, 'crashed', 1, ?, ?)
        `).run(profileId, now, now, fail.failureMode, JSON.stringify(args));
        currentK = null; currentArgs = null;
        return { ok: false, runId: dead.lastInsertRowid, reason: fail.reason || fail.failureMode,
          failureMode: fail.failureMode, card: fail.card || null };
      }
      const info = getDb().prepare(`
        INSERT INTO runs (profile_id, started_at, status, args_json)
        VALUES (?, ?, 'running', ?)
      `).run(profileId, new Date().toISOString(), JSON.stringify(args));
      byRun.set(info.lastInsertRowid, { k: currentK, args, entry });
      return { ok: true, runId: info.lastInsertRowid, port: 0 };
    },
    stopCandidate: async (runId) => {
      const rec = byRun.get(runId);
      currentK = null; currentArgs = null;
      const v = rec ? trueVram(rec.k, rec.args) : null;
      getDb().prepare("UPDATE runs SET status = 'stopped', ended_at = ?, stop_reason = 'sweep-candidate', vram_actual_mb = ? WHERE id = ?")
        .run(new Date().toISOString(), v, runId);
      return { vramActualMb: v };
    },
    // The third argument is the launch ordinal of this exact config (1 = the
    // first launch): a fixture can answer a confirmation relaunch differently
    // (2026-09-07). Every earlier fixture ignores it.
    measureGen: async ({ nPredict } = {}) => {
      genLog.push(nPredict);
      return { tokS: tok(currentK, currentArgs, currentNth), source: 'fixture' };
    },
  };
  if (runActuals) {
    deps.runActuals = async (runId) => {
      const rec = byRun.get(runId);
      return runActuals(rec ? rec.entry : null, rec ? rec.args : null);
    };
  }
  if (draftSiblings) deps.draftSiblings = draftSiblings;
  if (registryFlags) deps.registryFlags = registryFlags;
  return { startLog, genLog, deps };
}

module.exports = { makeStubDeps, TOTAL, BASELINE, WALL };
