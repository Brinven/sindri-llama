'use strict';
// Observed memory geometry, learned from llama-server's own load narration.
//
// The estimator's GGUF derivation is inference: it reads per-layer arrays and
// architecture keys and reasons about what llama.cpp will build. That reasoning
// needed two hand-maintained per-architecture tables (vram-estimator's
// SWA_PERIOD_BY_ARCH and LAYERS_PER_BLOCK_BY_ARCH) and still leaves residuals,
// because some of what llama.cpp does is hardcoded in its loader and appears
// nowhere in the file.
//
// But llama.cpp SAYS what it built, every launch, and Sindri tails that output.
// This module keeps the useful part of it. An observation OUTRANKS the GGUF
// derivation wherever it exists — measurement beats inference (PRD §4.6: "the
// delta between estimate and actual should be persisted so the estimator can be
// improved empirically over time").
//
// What is stored is the SHAPE, not the size:
//   embdPerLayer (= n_embd_k_gqa) and the layer count per cache group are
//   context-INDEPENDENT, so a single observation re-prices the model at every
//   context tier a sweep will try. Sizes would not generalise; shapes do.

const { getDb } = require('./db');
const { estimate } = require('./vram-estimator');

// What this model's runs taught, newest first. A run teaches once it became
// ready (3.5.5, B17): one that died while loading may have built only some of
// its caches. And only with this very model: a profile that was pointed at
// another file keeps its old runs. Checked here, for every reader below, row by
// row and before any of them counts its rows, so newer runs that teach nothing
// never hide an older one that does.
function* taughtBy(modelPath) {
  const rows = getDb().prepare(`
    SELECT r.kv_observed_json, r.args_json
      FROM runs r JOIN profiles p ON p.id = r.profile_id
     WHERE p.model_path = ? AND r.load_time_ms IS NOT NULL AND r.kv_observed_json IS NOT NULL
     ORDER BY r.id DESC`).iterate(modelPath);
  for (const row of rows) {
    let obs, args;
    try { obs = JSON.parse(row.kv_observed_json); args = JSON.parse(row.args_json); } catch { continue; } // an unreadable row teaches nothing
    if (obs && args && args['--model'] === modelPath) yield { obs, args };
  }
}

const _cache = new Map(); // modelPath -> { at, value }
const TTL_MS = 30_000;    // a live sweep writes new rows constantly

// Is this observation complete enough to price a model with?
function isUsable(obs) {
  return !!(obs && Array.isArray(obs.groups) && obs.groups.length &&
    obs.nCtx > 0 && obs.groups.every((g) => g.layers > 0 && g.cells > 0 && g.embdPerLayer > 0));
}

// Most recent usable observation for a model. Null when it has never run, which
// is the normal case for a freshly scanned model — callers fall back to GGUF.
function latestForModel(modelPath) {
  if (!modelPath) return null;
  const hit = _cache.get(modelPath);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;

  let value = null;
  try {
    for (const { obs } of taughtBy(modelPath)) if (isUsable(obs)) { value = obs; break; }
  } catch {
    // A missing column (pre-migration) or a closed DB must never break an
    // estimate — the GGUF path is always available.
    value = null;
  }
  _cache.set(modelPath, { at: Date.now(), value });
  return value;
}

// MAX observed recurrent (hybrid-SSM) state for a model: the whole model's, not
// the slice any one run put on the card. The estimator takes the part that
// belongs to the layers it is pricing.
//
// The derivation was backed out on 2026-08-20 because it has a free parameter:
// `(rs_seq + 1)` is a runtime decision that swings 1x-5x between runs of the
// SAME model with the SAME profile, so a formula matching three hand-picked runs
// was +400% across 671 of them (lesson #20). Measurement sidesteps it — but the
// LATEST observation is the wrong statistic for the same reason the derivation
// was: it samples one roll of that die.
//
// MAX is the right one. The estimator's job here is to gate a sweep candidate
// against a wall, so being over-cautious costs a candidate while being
// under-cautious costs a false 'ok' that the wall then has to catch on measured
// VRAM. Max is also monotone in evidence: it can only rise as more runs land,
// never oscillate between sweeps and make two identical plans disagree.
const RECURRENT_SCAN_LIMIT = 40;
function maxRecurrentForModel(modelPath) {
  if (!modelPath) return 0;
  try {
    let max = 0;
    let seen = 0;
    for (const { obs } of taughtBy(modelPath)) {
      // Never `recurrentFullMib`, which rows stored before 3.5.5 carry: it is
      // this figure divided by the run's offload share, several times too
      // large (supervisor.js kvObservedJson).
      const v = Number(obs.recurrentMib);
      if (Number.isFinite(v) && v > max) max = v;
      if (++seen >= RECURRENT_SCAN_LIMIT) break;
    }
    return max;
  } catch {
    return 0; // pre-migration or closed DB — cold start, never a broken estimate
  }
}

// What this model's runs allocated for compute, newest first (3.5.5): the
// estimator picks the one nearest to what it is pricing, by the run's own frozen
// args. Remembered like the shape above: a sweep's plan asks once per step, and
// the search took 27 ms on the busiest model here.
const COMPUTE_SCAN_LIMIT = 40;
const _computeCache = new Map(); // modelPath -> { at, runs }
function computeRunsForModel(modelPath) {
  if (!modelPath) return [];
  const hit = _computeCache.get(modelPath);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.runs;
  const runs = readComputeRuns(modelPath);
  _computeCache.set(modelPath, { at: Date.now(), runs });
  return runs;
}

function readComputeRuns(modelPath) {
  try {
    const runs = [];
    for (const { obs, args } of taughtBy(modelPath)) {
      if (!obs.compute || !isUsable(obs)) continue;
      // 3.5.5 did not know that a drafter can share the model's buffer, and stored
      // that one under both names: the same figure to the hundredth.
      const { mainMib, draftMib = 0, draftShared = draftMib > 0 && draftMib === mainMib } = obs.compute;
      runs.push({
        ctx: Math.max(...obs.groups.map((g) => g.cells)), ub: obs.nUbatch || Number(args['--ubatch-size']) || 512,
        args, mainMib, draftMib: draftShared ? 0 : draftMib, draftShared,
      });
      if (runs.length >= COMPUTE_SCAN_LIMIT) break;
    }
    return runs;
  } catch {
    return []; // pre-migration or closed DB — the estimator's rule stands
  }
}

function clearCache() { _cache.clear(); _computeCache.clear(); }

// The one place the lookup happens. Every caller that estimates for a REAL
// profile goes through here, so the observed path cannot be half-wired — and
// vram-estimator stays a pure function the smokes can drive without a database.
function estimateWithObservations({ meta, args, vramTotalMb }) {
  const modelPath = args && args['--model'];
  const observed = latestForModel(modelPath);
  // The recurrent state is a per-RUN maximum, not a property of the newest run,
  // so it is looked up across the model's history rather than read off the one
  // observation. Cold start leaves it 0 and the estimator keeps today's
  // surfaced-but-not-counted behaviour.
  const recurrentMaxMib = maxRecurrentForModel(modelPath);
  return estimate({ meta, args, vramTotalMb, observed: { ...observed, recurrentMaxMib, computeRuns: computeRunsForModel(modelPath) } });
}

module.exports = { latestForModel, estimateWithObservations, clearCache };
