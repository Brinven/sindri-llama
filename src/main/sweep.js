'use strict';
// v2 integrated tuning sweep (PRD §9.2, milestones S1-S4). Guided 1-D search
// over the primary offload knob: --n-cpu-moe for MoE models, --n-gpu-layers for
// dense (detected via GGUF expert_count). Measured under Sindri's own
// supervision — every candidate is a full kill + fresh spawn through the
// supervisor (Job Object path, hard rule 1), the first generation after load is
// DISCARDED (JIT warmup), and the search samples the range rather than
// hill-climbing (the throughput-vs-offload curve is non-monotonic on Windows:
// driver VRAM spillover collapses throughput ~20x past the wall).
//
// Not to be confused with proxy.js's idle-unload sweep() timer — unrelated.
//
// Measurement sources: tok/s primarily from the /completion response's
// timings.predicted_per_second (live-verified against b10068, 2026-07-22),
// falling back to runs.tok_s (written by the supervisor on the gen_tps log
// line). Device VRAM from nvidia-smi (hardware.vramUsedMB) — whole-card truth.

const { handle } = require('./ipc-handle');
const { SETTINGS, SETTING_DEFAULTS } = require('./shared/settings-keys.js');
const { OTHER_GPU_APPS } = require('./shared/prose.js');

const { getDb, getSettingNum, safeJsonParse } = require('./db');
const supervisor = require('./supervisor');
const residency = require('./residency');
const { resolveForProfile } = require('./builds');
const { send, setWindowGetter } = require('./ipc-send');
const { nowIso, sleep, appendNote } = require('./util');

// A sweep in one of these is over; anything else (gating … restoring) is
// mid-measurement and must not be disturbed. The queue and the proxy read this
// list instead of keeping their own.
const SWEEP_TERMINAL_STATES = ['done', 'cancelled', 'failed'];
const profiles = require('./profiles');
const { getModelMeta } = require('./gguf-meta');
const { estimateWithObservations } = require('./kv-observations');
const { contextFloats } = require('./vram-estimator');
const { isSweepContext } = require('./shared/tiers.js');
const hardware = require('./hardware');
const { MAX_SANE_TOK_S, DETERMINISTIC_FAILURE_MODES } = require('./log-parser');
const { enumerateDraftVariants, enumerateDepthVariants, draftFlagNames, DEPTH_LADDER, SKIP_REASON_TEXT } = require('./draft-dim');
const { draftModelPathOf } = require('./shared/draft-flag.js');
const { isEmbeddingArgs, isEmbeddingModel } = require('./shared/serving.js');
const { readHold, heldMessage } = require('./hold-state');

let current = null;      // the one live/last sweep context (one sweep at a time)
let loopPromise = null;  // resolves when the driver loop fully unwinds (smokes await this)

const N_PREDICT = 128;
// A sweep that measures any drafting config generates 256 tokens instead
// (2026-10-07). With a drafter the throughput is mostly the
// acceptance rate, and the acceptance rate rides the exact text: 128 tokens of
// it moved a same-config relaunch 4.4% at the median (PRD §9.2); twice the
// text averages it over twice as much. The length is ONE per sweep — the walk,
// the confirmations and every draft variant share it, so a draft-on candidate
// is never scored against a draft-off one of a different length — and it is
// stamped on every candidate, because a 128-token and a 256-token reading of a
// drafting config are not the same measurement. Rows without the stamp are 128.
const N_PREDICT_DRAFTING = 256;
const MEASURED_GENS = 2;         // after the discarded warmup
const COLLAPSE_RATIO = 0.25;     // tok/s below this fraction of best-ok = spillover collapse
const GEN_TIMEOUT_MS = 180_000;  // one generation slower than this IS the cliff
const VRAM_SETTLE_MS = 15_000;   // wait for the driver to release a stopped candidate's VRAM
const VRAM_SETTLE_SLACK_MB = 500;
const REFINE_RESERVE = 3;        // coarse leaves this many of the budget for refinement
const MIN_BUDGET = 3;            // fewer candidates than this is not a search
// Below this measured per-step VRAM cost, nextTowardWall does not trust the
// slope: it bisects a bracket and single-steps an extrapolation instead.
const MIN_TRUSTED_MB_PER_STEP = 50;
// After the snapshot the baseline has to SETTLE (two readings within this many
// MB) or time out before it is baked into every candidate's price.
const BASELINE_SETTLE_MS = 10_000;
const BASELINE_SETTLE_MB = 128;
// A candidate rejected by a hair. The wall stays a HARD line — this only labels
// how badly a candidate missed, so a near-miss stops being invisible.
//
// Sized against the noise in the figure being compared, not picked round.
// `vram_actual_mb` is exact (parsed from llama.cpp's own announcements, to
// 0.01 MiB); all the uncertainty is in the foreign baseline, an nvidia-smi
// reading taken once before the sweep. Observed 2026-08-21 across three sweeps
// on an idle machine: 321 / 399 / 430 MB — a ~110 MB spread. So a miss of a few
// tens of MB says nothing about whether the config actually fits.
const MARGINAL_FRACTION = 0.05;  // of the headroom the user deliberately chose
const MARGINAL_MIN_MB = 50;
// Two measurements within this fraction of each other are a tie: chooseWinner
// resolves it toward headroom, chooseRefinePivot toward the wall (lesson #36),
// and a near miss has to beat the best legal candidate by MORE than it to be
// worth reporting. Sized from the corpus on 2026-09-07 — every same-profile,
// byte-identical-args candidate pair relaunched within a day at the same
// announced footprint since 2026-08-21: without a drafter (27 pairs) the median
// relaunch moved 1.4% and one in ten more than 4.6%; with one (57 pairs) 4.4%,
// and one in four more than 7% — the acceptance rate rides the exact text, and
// the text flips with the CPU/GPU split. The flat 2% before this sat inside the
// noise of a third of plain relaunches and four in five drafting ones (sweep
// 512: k=10 and k=13 "tied" at 121.7 / 120.8, then k=10 relaunched at 129.3).
// A candidate confirmed by a second launch carries the mean of both readings,
// whose noise is 1/√n of one launch's — the confirmation round below.
const TIE_BAND_PLAIN = 0.04;
const TIE_BAND_DRAFTING = 0.07;
const CONFIRM_MAX = 3; // finalists relaunched once more after the walk

// Does this candidate draft? Stamped at creation from its effective args (the
// registry-free reading queue.speculationOf uses: a spec type set, or a draft
// model named). Rows stored before the stamp existed fall back to their kind.
function argsDrafting(args) {
  const raw = args ? args['--spec-type'] : undefined;
  const modes = raw == null ? [] : String(raw).split(',').map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'none');
  return modes.length > 0 || draftModelPathOf(args) != null;
}
function isDrafting(c) {
  if (!c) return false;
  if (typeof c.drafting === 'boolean') return c.drafting;
  return !!(c.kind && c.kind !== 'draft-off' && c.kind !== 'confirm');
}
function noiseBandOf(c) {
  const base = isDrafting(c) ? TIE_BAND_DRAFTING : TIE_BAND_PLAIN;
  const n = c && Array.isArray(c.readings) && c.readings.length > 1 ? c.readings.length : 1;
  return base / Math.sqrt(n);
}
function tieBandBetween(a, b) { return Math.max(noiseBandOf(a), noiseBandOf(b)); }

// Near-miss labelling (2026-08-21; moved here from the renderer 2026-09-05,
// which carried a hand-copied 51 MB band and a 1.02 that had to stay equal to
// the tie above). A candidate rejected by a hair, when it was materially
// faster than anything that fit. Both figures are derivable from what every
// sweep stored (attributable VRAM and the wall), so pre-v10 rows are labelled
// retroactively by listSweeps.
function marginOf(c, wallMb, bandMb) {
  if (!c || c.verdict !== 'over-wall') return null;
  const over = c.overByMb != null ? c.overByMb
    : (c.attributableMb != null && wallMb != null ? Math.round(c.attributableMb - wallMb) : null);
  if (over == null || over < 0) return null;
  return { overByMb: over, marginal: c.marginal === true || over <= bandMb };
}

function nearMissOf(candidates, wallMb, bandMb) {
  const list = Array.isArray(candidates) ? candidates : [];
  const ok = list.filter((c) => c.verdict === 'ok' && c.tokS != null && c.kind !== 'confirm');
  if (!ok.length) return null;
  const best = ok.reduce((a, b) => (b.tokS > a.tokS ? b : a));
  const bestOk = best.tokS;
  const near = list
    .map((c) => ({ c, m: marginOf(c, wallMb, bandMb) }))
    .filter((x) => x.m && x.m.marginal && x.c.tokS != null)
    .sort((a, b) => b.c.tokS - a.c.tokS)[0];
  if (!near || !(near.c.tokS > bestOk * (1 + tieBandBetween(best, near.c)))) return null;
  return {
    k: near.c.k, runId: near.c.runId != null ? near.c.runId : null, tokS: near.c.tokS,
    overByMb: near.m.overByMb, bestOk, gainPct: ((near.c.tokS / bestOk) - 1) * 100,
  };
}

// The contenders: every ok candidate within the noise band of the fastest
// (confirmation relaunches are readings, not candidates — they fold into the
// finalist they confirm). One set for the winner rule, the refine pivot, the
// confirmation round and the tie report.
function contendersOf(candidates) {
  const ok = candidates.filter((c) => c.verdict === 'ok' && c.tokS != null && c.kind !== 'confirm');
  if (!ok.length) return { top: null, contenders: [] };
  const top = ok.reduce((a, b) => (b.tokS > a.tokS ? b : a));
  return { top, contenders: ok.filter((c) => c.tokS >= top.tokS * (1 - tieBandBetween(top, c))) };
}

// The tie behind a winner, for the report: the contenders with their readings,
// the band that made them a tie, and which k the headroom rule chose. Null
// when the winner stood alone. Computed for the live payload and for stored
// rows alike (2026-09-07: sweep 512 presented k=13 as THE winner over a k=10
// and a k=11 it could not distinguish from it).
function tieOf(candidates, knobInfo) {
  const list = Array.isArray(candidates) ? candidates : [];
  const { top, contenders } = contendersOf(list);
  if (!top || contenders.length < 2) return null;
  const chosen = chooseWinner(list, knobInfo);
  return {
    bandPct: Math.round(Math.max(...contenders.map((c) => tieBandBetween(top, c))) * 1000) / 10,
    chosenK: chosen ? chosen.k : null,
    chosenRunId: chosen && chosen.runId != null ? chosen.runId : null,
    contenders: contenders.slice().sort((a, b) => b.tokS - a.tokS).map((c) => ({
      k: c.k, runId: c.runId != null ? c.runId : null, tokS: c.tokS,
      readings: Array.isArray(c.readings) ? c.readings : null, variant: c.variant || null,
    })),
  };
}

// The sweep's tunables, read from settings with their defaults beside the
// keys (shared/settings-keys.js). startSweep, planSweep and the stored-sweep
// labelling (whose own band was not recorded) all derive them here; they used
// to derive them separately. wallMb is null when no card size is known.
function sweepLimits(vramTotalMb = null) {
  const headroomMb = getSettingNum(SETTINGS.sweepHeadroomMb, SETTING_DEFAULTS.sweepHeadroomMb);
  return {
    headroomMb,
    wallMb: vramTotalMb != null ? vramTotalMb - headroomMb : null,
    thresholdMb: getSettingNum(SETTINGS.sweepForeignVramMb, SETTING_DEFAULTS.sweepForeignVramMb),
    budget: Math.max(MIN_BUDGET, Math.round(getSettingNum(SETTINGS.sweepBudget, SETTING_DEFAULTS.sweepBudget))),
    marginalBandMb: Math.max(MARGINAL_MIN_MB, Math.round(
      getSettingNum(SETTINGS.sweepMarginalMb, Math.round(headroomMb * MARGINAL_FRACTION)))),
  };
}
// Draft dimension (v3.1 §9.5 SD-2): drafting moves the wall, so a draft-on
// variant that measures over it retreats the offload knob toward safety. The
// LAUNCHES are bounded, not the distance (3.5.5): one step at a time and three
// at most never reached a setting that held Qwen4's head, five steps back, and
// 5 of 10 real sweeps read the driver's spill instead of the drafter.
const DRAFT_MAX_LAUNCHES = 4;
// Short fixed prompt: content is irrelevant, only generation throughput is
// measured; cache_prompt:false keeps every generation a clean full pass.
const PROMPT = 'Write a long, detailed essay about the history of metallurgy and forging.';
const SEED = 42;

// --- pure search functions (exported for the s2 gate) ---------------------------

// The primary knob and its geometry. moreVramDir is the knob direction that
// INCREASES VRAM use; safeDir = -moreVramDir points toward less VRAM.
//   MoE:   higher --n-cpu-moe = more experts on CPU = LESS VRAM  -> moreVramDir -1
//   dense: higher --n-gpu-layers = more layers on GPU = MORE VRAM -> moreVramDir +1
// Canonical names only (CLAUDE.md §8); +1 on the dense domain is the output
// layer, matching -ngl semantics (vram-estimator.js).
function knobForProfile(meta) {
  if (meta.isMoE) {
    return { flag: '--n-cpu-moe', domain: [0, meta.numLayers], moreVramDir: -1 };
  }
  return { flag: '--n-gpu-layers', domain: [0, meta.numLayers + 1], moreVramDir: +1 };
}

// The knob value a profile is ALREADY set to, resolved the way llama-server
// resolves it. Unset `-ngl` means "all layers"; unset `--n-cpu-moe` means none;
// `--cpu-moe` is the boolean "all". These are the estimator's own semantics
// (vram-estimator.estimate), kept identical on purpose — a test that measured a
// different config than the estimate priced would be worse than no test.
//
// `-ngl 99` resolves to the real unit count rather than echoing 99 back, which
// is llama.cpp's own clamping behaviour (CLAUDE.md §5).
function currentKnobValue(profileArgs, knobInfo, meta) {
  const [lo, hi] = knobInfo.domain;
  const clip = (v) => Math.min(hi, Math.max(lo, v));
  const raw = profileArgs[knobInfo.flag];
  if (knobInfo.flag === '--n-gpu-layers') {
    if (raw === undefined || raw === null || raw === '' || /^(auto|all)$/i.test(String(raw))) return hi;
    const n = Number(raw);
    return Number.isFinite(n) ? clip(n) : hi;
  }
  if (profileArgs['--cpu-moe'] === true) return clip(Number(meta.numLayers) || hi);
  if (raw === undefined || raw === null || raw === '') return lo;
  const n = Number(raw);
  return Number.isFinite(n) ? clip(n) : lo;
}

// Highest-throughput-side knob value whose PREDICTED footprint fits the budget:
// walk from the most-VRAM end toward the safe end, first fit wins. null = nothing fits.
function feasibleBoundary(predictedMb, budgetMb, { domain, moreVramDir }) {
  const [lo, hi] = domain;
  const start = moreVramDir === -1 ? lo : hi;
  const step = -moreVramDir; // toward less VRAM
  for (let k = start; k >= lo && k <= hi; k += step) {
    const p = predictedMb.get(k);
    if (p != null && p <= budgetMb) return k;
  }
  return null;
}

// Coarse candidate set: boundary cluster + a spread across the whole safe span
// (the structural sample-don't-hillclimb guard) + ONE probe a step past the
// boundary on the unsafe side (tests estimator error; the wall is enforced on
// MEASURED VRAM, the estimator only seeds the plan). Measurement order is
// safest-first so a running best exists before the risky ones, making the
// collapse early-abort effective; the probe always runs LAST.
function pickCoarse(boundary, { domain, moreVramDir }, maxCount) {
  const [lo, hi] = domain;
  const safeDir = -moreVramDir;
  const safeEnd = moreVramDir === -1 ? hi : lo;
  const span = Math.abs(safeEnd - boundary);
  const clip = (k) => Math.min(hi, Math.max(lo, k));

  // safest-first: distance along safeDir descending
  const main = [...new Set([
    boundary,
    clip(boundary + safeDir),
    clip(boundary + Math.round(span * 0.25) * safeDir),
    clip(boundary + Math.round(span * 0.5) * safeDir),
    safeEnd,
  ])].sort((a, b) => (b - a) * safeDir);

  // Boundary at the domain's most-VRAM end = whole domain feasible = no unsafe
  // side to probe.
  const probeK = boundary + moreVramDir;
  if (probeK < lo || probeK > hi) return main.slice(0, Math.max(2, maxCount));
  const keep = main.slice(0, Math.max(1, maxCount - 1));
  return [...keep, probeK]; // probe survives the cap and always runs LAST
}

// Refinement around the measured best: immediate neighbours first, safer side
// on ties. Skips anything already measured or pruned.
function pickRefine(bestK, measured, pruned, { domain }, maxCount) {
  const [lo, hi] = domain;
  const out = [];
  for (const d of [1, 2]) {
    for (const k of [bestK + d, bestK - d].sort((a, b) => a - b)) {
      if (k < lo || k > hi) continue;
      if (measured.has(k) || pruned(k) || out.includes(k)) continue;
      out.push(k);
    }
  }
  return out.slice(0, Math.max(0, maxCount));
}

// Winner: fastest among verdict 'ok' ONLY (over-wall/collapsed are never
// eligible, even if numerically fastest). Ties within 2% prefer the safer side
// — headroom is worth more than measurement noise.
function chooseWinner(candidates, { moreVramDir }) {
  return pickContender(candidates, -moreVramDir, true); // most safe-side first; at equal k, the least VRAM
}

// Refinement PIVOT: the winner's 2% tie band, broken the OTHER way. A tie
// says the curve is flat there within noise, and the unexplored side that can
// still pay is the one toward the wall — the PRD's practical optimum is the
// highest offload that stays under it. Sweeps 406/409 (2026-09-02): k=14 and
// k=19 tied (63.4 / 62.8 tok/s), the winner rule handed the pivot to 19,
// refinement walked 18-22 and never came back, and k=12/13 sat unmeasured at
// 70-71. Ties in the ANSWER still prefer headroom — that is chooseWinner.
function chooseRefinePivot(candidates, { moreVramDir }) {
  return pickContender(candidates, moreVramDir, false); // most more-VRAM side first
}

// The fastest 'ok' candidate, ties within the noise band broken toward `dir`
// (+1 = higher k first, -1 = lower k first), and at EQUAL k — a variant
// against its base, a depth against another — toward less VRAM for the
// winner (`lessVramFirst`) and more for the pivot: the same headroom rule the
// knob direction expresses (2026-09-07). chooseWinner and chooseRefinePivot
// are this one rule with opposite tie directions; they used to be two copies.
function pickContender(candidates, dir, lessVramFirst) {
  const { contenders } = contendersOf(candidates);
  if (!contenders.length) return null;
  const vram = (c) => (c.attributableMb != null ? c.attributableMb : 0);
  const sorted = contenders.slice().sort((a, b) =>
    ((b.k - a.k) * dir) || ((vram(a) - vram(b)) * (lessVramFirst ? 1 : -1)));
  return sorted[0];
}

// The next k to measure between the deepest OK candidate and the wall, or
// null once that gap is closed. One rule for what used to be two — the
// measured-feedback wall jump and the plateau guard — and both anchored on the
// deepest candidate that actually FITS. The old plateau guard anchored on the
// deepest DONE candidate, which after an over-wall probe was the probe itself,
// so its "next step" was always pruned and the walk ended with the band
// between the deepest OK and the wall never measured (sweeps 406/409: k=14
// ok, k=10 over, 11-13 never tried; k=20 shipped at 66 tok/s, k=13 ran 86).
//
// Bracketed (an over-wall/collapsed k is known): both ends carry a measured
// ATTRIBUTABLE figure — never the saturating whole-card peak — and per-step
// VRAM cost is physically linear (one layer's block per knob step, a steady
// ~310 MB on one MoE model), so interpolate to the k predicted to
// sit just under the wall: 14 @ 14,298 and 10 @ 16,143 give 461 MB/step and
// k=12 in ONE candidate. Clamped to at least one step (confirm the edge) and
// at most one short of the bad end. Bisect when the bad end has no figure (it
// died at load) or the per-step cost is too small to trust.
//
// Unbracketed: extrapolate from the two deepest OK figures, aim one step safe
// of predicted contact (one model burned a 16-candidate budget walking 30→13 in
// single steps with 3.5 GB unexplored, 2026-07-23), never less than one step.
// Walking toward the wall is safe: it is enforced on MEASURED VRAM, and an
// over-wall or collapsed answer prunes everything deeper.
function nextTowardWall(ctx, measured, pruned) {
  const dir = ctx.moreVramDir;
  const [dlo, dhi] = ctx.knobInfo.domain;
  const open = (k) => k >= dlo && k <= dhi && !measured.has(k) && !pruned(k);
  if (ctx.wallMb == null) return null;
  const ok = ctx.candidates
    .filter((c) => c.state === 'done' && c.verdict === 'ok' && c.attributableMb != null)
    .sort((a, b) => (b.k - a.k) * dir); // deepest (most VRAM) first
  if (!ok.length) return null;
  const deep = ok[0];

  if (ctx.badBound != null) {
    const gap = (ctx.badBound - deep.k) * dir; // knob steps from the deepest ok to the bad end
    if (gap <= 1) return null; // adjacent — the edge is found
    const bad = ctx.candidates.find((c) => c.k === ctx.badBound && c.attributableMb != null);
    let steps = Math.floor(gap / 2);
    if (bad) {
      const perStep = (bad.attributableMb - deep.attributableMb) / gap;
      if (perStep > MIN_TRUSTED_MB_PER_STEP) steps = Math.floor((ctx.wallMb - deep.attributableMb) / perStep);
    }
    steps = Math.min(gap - 1, Math.max(1, steps));
    for (let s = steps; s >= 1; s--) { // back toward known-good past anything already tried
      const k = deep.k + dir * s;
      if (open(k)) return k;
    }
    return null;
  }

  let steps = 1;
  if (ok.length >= 2) {
    const d1 = ok[1];
    const perStep = Math.abs(deep.attributableMb - d1.attributableMb) / Math.max(1, Math.abs(deep.k - d1.k));
    if (perStep > MIN_TRUSTED_MB_PER_STEP) steps = Math.max(1, Math.floor((ctx.wallMb - deep.attributableMb) / perStep) - 1);
  }
  for (let s = steps; s >= 1; s = Math.floor(s / 2)) { // a blocked jump bisects back
    const k = Math.min(dhi, Math.max(dlo, deep.k + dir * s));
    if (open(k)) return k;
  }
  return null;
}

// --- real dependency implementations (injectable seam for s2/s4) ----------------
// The one DI seam in the codebase, deliberately: the S2 gate requires running
// the search against a fixture measurement curve, and S4 requires a fake
// nvidia-smi reading. Everything else uses these defaults.

//
// onSpawn(runId) is called the moment the candidate has a process, minutes
// before this resolves: what it throws ends the start (startCandidate, below).
async function startCandidateReal(profileId, argsOverride, { onSpawn = null } = {}) {
  // NOT stopActive — residents were stopped by the snapshot phase. If something
  // is resident now, the user launched it mid-sweep and the user wins.
  const res = await supervisor.startProfile(profileId, { argsOverride });
  if (!res.ok) return res;
  if (onSpawn) onSpawn(res.runId);
  let rt;
  try {
    // Wait on the specific RUN, never the profile — the supervisor keeps
    // terminal runtimes visible for a while (lessons.md #10b). It settles this
    // from its own state changes; the facts about a failure ride the error.
    // No clock here: how long a load may take goes by the size of its files
    // (health.js loadLimit), and the supervisor ends every load that runs out.
    rt = await supervisor.waitForRun(res.runId);
  } catch (e) {
    const reason = e.gone ? 'candidate disappeared'
      : `candidate ${e.state}${e.card ? `: ${e.card.title}` : ''}`;
    // card: the sweep names the cause when it stops on a config error.
    return { ok: false, runId: res.runId, reason, failureMode: e.failureMode || null, stopReason: e.stopReason || null, card: e.card || null };
  }
  return { ok: true, runId: res.runId, port: rt.port };
}

// A candidate failure that no value of the knob can change — the drafter file
// is not a model, a flag is unknown to the build, the model file is gone. The
// sweep used to record it as `failed` and walk every remaining k into the same
// exit, then report `no-feasible-candidate`, which the PRD reserves for a SEARCH
// coming up empty (2026-08-22, sweep 318: six identical draft-load failures).
// Only BASE candidates abort the sweep; a draft-dimension variant failing this
// way is a legitimate per-variant outcome (SD-3) and the walk's winner stands.
// cuda-oom is the wall, not a config error: it is a function of k by definition.
// host-oom is one too, the other way round: the less k keeps in RAM the better
// its chance, so it ends neither the sweep nor the deeper candidates.
function configErrorFor(cand, failureMode, card, reason) {
  if (cand.variant) return null;
  if (!failureMode || ['cuda-oom', 'host-oom'].includes(failureMode) || !DETERMINISTIC_FAILURE_MODES.includes(failureMode)) return null;
  const title = (card && card.title) || reason || failureMode;
  const err = new Error(`${title} (k=${cand.k}) — a configuration error, not a function of the offload knob: the sweep stopped instead of trying every value against it.${card && card.message ? ` ${card.message}` : ''}`);
  err.code = `config-error: ${title}`;
  err.configError = true;
  return err;
}

// A failure this sweep has already watched the same config SURVIVE is not a
// config error — it is a function of k by demonstration. Sweeps 362/363
// (2026-08-26): the assistant drafter loaded at k=30/18/12 and died at k=7,
// `error loading model: invalid vector subscript` inside its load_tensors, once
// the target held ~14.8 GB of the 16 GB card — the drafter's own weights, KV
// and compute buffer had nowhere to go. The 2026-08-22 rule read it as "the
// drafter file is bad" and stopped the sweep; the user swapped drafters, hit the
// same wall, and gave up drafting on a model that had just measured +33% with
// it at k=18. Only modes that CAN depend on memory get this reading — a file
// that vanishes mid-sweep (file-not-found) still stops the walk, because every
// remaining k would fail the same way.
//
// A draft-dimension VARIANT gets the same reading (2026-09-07; it used to be
// excluded and settled as `failed`, so SD-2's retreat never fired on a drafter
// that died at load instead of measuring over — the field shape of 362/363).
// Its survivors are the BASE candidates only: the winner loaded and served at
// this very k without the variant's flags, so what the variant adds is what
// did not fit. Another drafter surviving proves nothing about this one.
const CAPACITY_SENSITIVE_MODES = ['draft-load-error', 'model-load-error', 'spec-batch'];
function capacityFailure(ctx, cand, failureMode) {
  if (!CAPACITY_SENSITIVE_MODES.includes(failureMode)) return null;
  const survived = ctx.candidates.filter((c) => c !== cand && !c.variant && c.state === 'done' && c.tokS != null);
  if (!survived.length) return null;
  // Cite the nearest measured k: "loaded at 12, died at 7" is the whole argument.
  const nearest = survived.reduce((a, c) => (Math.abs(c.k - cand.k) < Math.abs(a.k - cand.k) ? c : a));
  return { atK: nearest.k };
}

// The note that carries that argument. `verb` is what the survivor did —
// "loaded" for a failed start, "served" for a crash under the measurement;
// `baseTail` is the base walk's wording, kept as it was.
function capacityNote(cand, cap, title, verb, baseTail) {
  return cand.variant
    ? `${title} at k=${cand.k} — the base config ${verb} at k=${cap.atK} without this variant's flags; read as the wall (what the variant adds did not fit beside the target), not a config error`
    : `${title} at k=${cand.k}, after the same config ${verb} at k=${cap.atK} — read as the wall${baseTail}, not a config error`;
}

// Over-wall and collapsed both mean "the wall is here": prune everything deeper
// in the more-VRAM direction. One place, so a candidate that died AT LOAD (cuda-
// oom, or a capacity failure above) prunes exactly like one that measured over —
// it used to return early and leave the walk to spend the rest of its budget
// stepping deeper into the same exit.
function markWall(ctx, cand) {
  const safeDir = -ctx.moreVramDir;
  if (ctx.badBound == null || (cand.k - ctx.badBound) * safeDir > 0) ctx.badBound = cand.k;
}

async function stopCandidateReal(runId) {
  await supervisor.stopRun(runId, 'sweep-candidate');
  // stopRun resolves after the child's 'exit' (finishRun is synchronous on it)
  // OR after the stop grace ran out on a child that would not die; on that
  // second path the row is not final yet, which is what this short poll covers.
  const db = getDb();
  for (let i = 0; i < 25; i++) {
    const row = db.prepare('SELECT ended_at, vram_actual_mb, vram_projector_mb FROM runs WHERE id = ?').get(runId);
    if (row && row.ended_at) return { vramActualMb: row.vram_actual_mb, vramProjectorMb: row.vram_projector_mb };
    await sleep(200);
  }
  const row = db.prepare('SELECT vram_actual_mb, vram_projector_mb FROM runs WHERE id = ?').get(runId);
  return { vramActualMb: row ? row.vram_actual_mb : null, vramProjectorMb: row ? row.vram_projector_mb : null };
}

// Degenerate-generation guards (2026-08-08, sweeps 139/144): at certain -ngl
// values this can happen — the model greedily emits an EOG token as its FIRST
// benchmark token, llama-server reports 1 token / 0.00 ms = exactly 1,000,000
// t/s, and one such reading poisons bestOkTokS, misverdicts every honest
// candidate as 'collapsed', and crowns the degenerate k as winner. ignore_eos
// pins the generation length (llama-server logit-biases EOG tokens to -inf;
// content is irrelevant here anyway), and the checks below refuse any reading
// that still stopped short or is physically absurd.
async function measureGenReal({ port, runId, signal, nPredict = N_PREDICT }) {
  const minTokens = Math.floor(nPredict / 2);
  const before = getDb().prepare('SELECT tok_s FROM runs WHERE id = ?').get(runId);
  const res = await fetch(`http://127.0.0.1:${port}/completion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: PROMPT, n_predict: nPredict, cache_prompt: false, temperature: 0, seed: SEED, ignore_eos: true }),
    signal,
  });
  if (!res.ok) throw new Error(`completion HTTP ${res.status}`);
  const json = await res.json();
  const timings = (json && json.timings) || {};
  const t = Number(timings.predicted_per_second);
  const n = Number(timings.predicted_n);
  if (Number.isFinite(n) && n < minTokens) {
    throw new Error(`degenerate generation: stopped after ${n} of ${nPredict} tokens despite ignore_eos — reading discarded`);
  }
  if (Number.isFinite(t) && t >= MAX_SANE_TOK_S) {
    throw new Error(`absurd throughput reading (${Math.round(t)} t/s) — timing artifact, not a measurement`);
  }
  if (Number.isFinite(t) && t > 0) return { tokS: t, source: 'timings' };
  // Fallback: the supervisor writes runs.tok_s on the gen_tps log line. Poll
  // for a CHANGED value (the previous generation already left one behind).
  const t0 = Date.now();
  while (Date.now() - t0 < 3000) {
    const row = getDb().prepare('SELECT tok_s FROM runs WHERE id = ?').get(runId);
    if (row && row.tok_s != null && (!before || row.tok_s !== before.tok_s)) {
      if (row.tok_s >= MAX_SANE_TOK_S) {
        throw new Error(`absurd throughput reading (${Math.round(row.tok_s)} t/s) from the log — timing artifact, not a measurement`);
      }
      return { tokS: row.tok_s, source: 'log' };
    }
    await sleep(100);
  }
  throw new Error('no tok/s available from response timings or the log');
}

const defaultDeps = {
  vramUsed: () => hardware.vramUsedMB(),
  vramTotal: () => hardware.vramTotalMB(),
  predict: (input) => estimateWithObservations(input),
  startCandidate: startCandidateReal,
  stopCandidate: stopCandidateReal,
  measureGen: measureGenReal,
  // --- draft dimension (v3.1 §9.5) ---
  // Evidence the run actually speculated (SD-3): spec_mode/spec_accept out of
  // runs.actual_json via the supervisor.
  runActuals: (runId) => supervisor.getActuals(runId),
  // Sibling drafters WITH their metadata — the drafter's own GGUF decides the
  // mode (companion head vs plain small LM, lesson #17).
  draftSiblings: (modelPath) => require('./models').findDraftSiblings(modelPath)
    .map((s) => {
      // null when the file is unreadable (getModelMeta catches internally and
      // never throws): no variant is offered for it.
      return { ...s, meta: getModelMeta(s.path) };
    }),
  // Registry of the build this profile actually spawns on — resolved by the
  // same function the supervisor uses (builds.resolveForProfile).
  registryFlags: (profileRow) => {
    const build = resolveForProfile(profileRow);
    return build ? require('./flag-registry').loadRegistry(build.id) : [];
  },
};

// --- progress ---------------------------------------------------------------------

function progressPayload() {
  if (!current) return { state: 'idle' };
  const c = current;
  return {
    sweepId: c.sweepId, profileId: c.profileId, profileName: c.profileName,
    state: c.state, knob: c.knob, isMoE: c.isMoE, mode: c.mode || 'sweep',
    wallMb: c.wallMb, baselineMb: c.baselineMb, vramTotalMb: c.vramTotalMb,
    headroomMb: c.headroomMb, marginalBandMb: c.marginalBandMb,
    genTokens: c.genTokens || N_PREDICT,
    nearMiss: nearMissOf(c.candidates, c.wallMb, c.marginalBandMb),
    // Beside a foreign tenant (2026-08-28): what this sweep is running beside,
    // once the post-teardown reading settled. Null = under the threshold.
    allowForeign: !!c.allowForeign, thresholdMb: c.thresholdMb,
    besideForeignMb: c.besideForeignMb != null ? c.besideForeignMb : null,
    candidates: c.candidates.map((cd) => ({
      k: cd.k, order: cd.order, state: cd.state, runId: cd.runId,
      predictedMb: cd.predictedMb, gens: cd.gens, tokS: cd.tokS,
      vramPeakMb: cd.vramPeakMb, vramActualMb: cd.vramActualMb,
      attributableMb: cd.attributableMb, vramProjectorMb: cd.vramProjectorMb,
      verdict: cd.verdict, source: cd.source, foreignMb: cd.foreignMb,
      overByMb: cd.overByMb != null ? cd.overByMb : null,
      marginal: !!cd.marginal,
      note: cd.note || null,
      // The noise band's inputs (2026-09-07): does this config draft, and the
      // readings of a finalist confirmed by a second launch (tokS is their
      // mean). `confirms` on a confirm row is the finalist's order.
      drafting: !!cd.drafting,
      genTokens: cd.genTokens || N_PREDICT,
      readings: Array.isArray(cd.readings) ? cd.readings : null,
      confirmRunId: cd.confirmRunId != null ? cd.confirmRunId : null,
      confirms: cd.confirms != null ? cd.confirms : null,
      // Draft-dimension fields (§9.5): variant label + the exact flag delta,
      // persisted verbatim into result_json so applySweep can replay it and the
      // frontier can answer "was this drafting" without a migration.
      variant: cd.variant || null, kind: cd.kind || null,
      patch: cd.patch || null, drop: cd.drop || null,
      draftAccept: cd.draftAccept || null,
    })),
    currentK: c.currentK, phase: c.phase,
    draft: c.draft || null,
    confirm: c.confirm || null,
    tie: c.winner ? tieOf(c.candidates, c.knobInfo) : null,
    winner: c.winner ? {
      k: c.winner.k, runId: c.winner.runId, tokS: c.winner.tokS, vramPeakMb: c.winner.vramPeakMb,
      variant: c.winner.variant || null, draftAccept: c.winner.draftAccept || null,
      readings: Array.isArray(c.winner.readings) ? c.winner.readings : null,
    } : null,
    error: c.error || null, note: c.note || null,
    startedAt: c.startedAt, endedAt: c.endedAt || null,
  };
}

function pushProgress() { send('sweep:progress', progressPayload()); }

function setState(state) {
  if (!current) return;
  current.state = state;
  pushProgress();
}

// --- gates and snapshot -------------------------------------------------------------

// Foreign VRAM = device usage minus what Sindri's own residents account for.
// The desktop baseline (~0.5-1GB of DWM/browser) is why the threshold defaults
// well above zero. This is an ESTIMATE like everything VRAM (hard rule 5).
async function foreignVramMb(deps) {
  const used = await deps.vramUsed();
  if (used == null) return null; // no nvidia-smi — cannot tell
  return Math.max(0, Math.round(used - sindriResidentMb()));
}

// --- candidate execution -----------------------------------------------------------
// runCandidate = start → measure → stop → attribute → verdict → settle
// (2026-09-05; one 209-line body before). Each stage is a function below; the
// two failure classifiers share capacityFailure / configErrorFor / markWall.

// The user launched something mid-sweep: the sweep yields, and the driver
// loop records it as preempted rather than failed.
function preemptedError(message) {
  const e = new Error(message);
  e.preempted = true;
  return e;
}

// Spawn the candidate through the supervisor and tag its run with the sweep.
// Draft variants carry a flag delta on top of the base config (§9.5): patch
// adds/overrides, drop removes (the draft-off variant on an already-drafting
// profile). The knob is applied last so a patch can never displace it.
async function startCandidate(ctx, cand, deps) {
  const candidateArgs = { ...ctx.profileArgs, ...(cand.patch || {}), [ctx.knob]: String(cand.k) };
  for (const f of cand.drop || []) delete candidateArgs[f];
  // The candidate's run is known from its spawn on, not from the end of its
  // load (3.5.4, B14): a cancel looks for the run to stop, found none while a
  // candidate was loading, and waited the whole load out.
  const spawned = (runId) => {
    if (!runId || cand.runId) return;
    cand.runId = runId;
    // Tag after insert — keeps the supervisor sweep-agnostic; better-sqlite3 is
    // synchronous so there is no race. (No-op for s2's stub runIds.)
    getDb().prepare('UPDATE runs SET sweep_id = ? WHERE id = ?').run(ctx.sweepId, runId);
    // A cancel that came while the launch was under way had nothing to stop yet.
    if (ctx.aborted) throw cancelledError();
  };
  const res = await deps.startCandidate(ctx.profileId, candidateArgs, { onSpawn: spawned });
  spawned(res.runId); // a seam that only answers at the end (the gates' stubs)
  return res;
}

// A candidate that never reached ready. A cancel and a preemption end the
// sweep; a capacity failure is the wall; a config-class failure ends the search.
function classifyStartFailure(ctx, cand, res) {
  if (ctx.aborted) throw cancelledError(); // stopped by the cancel: says nothing about this k
  if (res.stopReason === supervisor.EXCLUSIVE_PREEMPT) throw preemptedError('candidate preempted by a user launch');
  if (res.reason === 'exclusive-conflict') throw preemptedError('another server was started mid-sweep — user wins');
  const cap = capacityFailure(ctx, cand, res.failureMode);
  cand.verdict = res.failureMode === 'cuda-oom' || cap ? 'over-wall' : 'failed';
  cand.note = cap
    ? capacityNote(cand, cap, (res.card && res.card.title) || res.failureMode, 'loaded', ' (no room left for it at this offload)')
    : (res.reason || res.failureMode || 'failed to start');
  if (cand.verdict === 'over-wall') markWall(ctx, cand);
  cand.state = 'done';
  pushProgress();
  const cfgErr = cap ? null : configErrorFor(cand, res.failureMode, res.card, res.reason);
  if (cfgErr) throw cfgErr;
}

// Warmup, the measured generations, and a third one for a contender, with a
// VRAM sample after each. Whatever measureGen throws (an abort, a timeout, a
// backend dying under the request) reaches classifyMeasureFailure.
async function measureCandidate(ctx, cand, deps, port, sample) {
  await sample(); // after health-ready — weights + KV are resident
  const genSignal = () => AbortSignal.any([ctx.abortController.signal, AbortSignal.timeout(GEN_TIMEOUT_MS)]);
  const gen = () => deps.measureGen({ port, runId: cand.runId, signal: genSignal(), nPredict: ctx.genTokens || N_PREDICT });

  cand.state = 'warmup';
  pushProgress();
  // Measurement truth #1: the first generation after a model load is
  // JIT warmup. Run it, record it for the table, EXCLUDE it from the score.
  const warm = await gen();
  cand.gens.push(warm.tokS);
  cand.source = warm.source;
  await sample();

  cand.state = 'measuring';
  pushProgress();
  let collapsedEarly = false;
  for (let i = 0; i < MEASURED_GENS; i++) {
    if (ctx.aborted) throw cancelledError();
    const g = await gen();
    cand.gens.push(g.tokS);
    await sample();
    pushProgress();
    // Spillover collapse: don't burn another 100s generation proving it twice.
    if (ctx.bestOkTokS != null && g.tokS < COLLAPSE_RATIO * ctx.bestOkTokS) { collapsedEarly = true; break; }
  }
  cand.tokS = mean(cand.gens.slice(1));
  // Contenders earn a third measured generation: near the top of the curve
  // the per-step differences are the same order as two-gen noise (live
  // 2026-07-23: one candidate drew gens 58.0/48.9/59.8, and the same k
  // measured 57.8 and 61.5 across two sweeps). Losers stay cheap.
  if (!collapsedEarly && !ctx.aborted && cand.tokS != null &&
      (ctx.bestOkTokS == null || cand.tokS >= 0.9 * ctx.bestOkTokS)) {
    const g = await gen();
    cand.gens.push(g.tokS);
    await sample();
    cand.tokS = mean(cand.gens.slice(1));
    pushProgress();
  }
}

// The measurement threw. An abort is the user's cancel; a timeout is the
// cliff, once there is something to fall from; anything else is the backend
// dying under us, classified from the runs row. Stops the candidate and rethrows when the sweep must end here.
async function classifyMeasureFailure(ctx, cand, deps, e) {
  if (ctx.aborted || e.aborted || (e.name === 'AbortError' && ctx.aborted)) {
    await safeStop(ctx, cand, deps);
    throw cancelledError();
  }
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    // A generation slower than GEN_TIMEOUT_MS is the cliff — once something has
    // measured well. Before that there is nothing it fell from (3.5.4, B14):
    // the first candidate is the safest and so the slowest, and on a slow PC
    // calling it a collapse pruned everything faster than it. assignVerdict
    // decides then, from the memory measured and from the generations that did
    // finish; with neither, the candidate reads failed, which prunes nothing.
    if (ctx.bestOkTokS != null && cand.tokS == null) { cand.verdict = 'collapsed'; return; }
    cand.note = `a generation got no answer within ${GEN_TIMEOUT_MS / 1000} s${cand.tokS == null ? ' — not read as the wall, because no candidate had been measured yet' : ''}`;
    return;
  }
  // The run may have crashed under us — classify from the runs row.
  const row = cand.runId ? getDb().prepare('SELECT failure_mode, stop_reason FROM runs WHERE id = ?').get(cand.runId) : null;
  if (row && row.stop_reason === supervisor.EXCLUSIVE_PREEMPT) {
    await safeStop(ctx, cand, deps);
    throw preemptedError('candidate preempted by a user launch');
  }
  const cap = capacityFailure(ctx, cand, row && row.failure_mode);
  cand.verdict = (row && row.failure_mode === 'cuda-oom') || cap ? 'over-wall' : 'failed';
  cand.note = cap
    ? capacityNote(cand, cap, e.message, 'served', '')
    : e.message;
  if (cand.verdict === 'over-wall') markWall(ctx, cand);
  // Crashed on the first request with a config-class mode (e.g. spec-batch:
  // a drafter paired in the wrong mode) — same rule as a failed start.
  const cfgErr = cap ? null : configErrorFor(cand, row && row.failure_mode, null, e.message);
  if (cfgErr) {
    await safeStop(ctx, cand, deps);
    throw cfgErr;
  }
}

// What this candidate cost the card, from the samples and the teardown figures.
//
// ATTRIBUTABLE VRAM — what this candidate costs the card: our own device
// footprint (llama.cpp's own announced buffers, §4.9) plus the foreign floor
// measured after teardown. This, not the whole-card peak, is what the wall
// gates on (2026-08-21).
//
// The peak is `nvidia-smi used`, and near the ceiling it stops being a
// function of the knob: Windows evicts the desktop under pressure and the
// driver reserves opaquely, so it SATURATES. Measured on sweep 269, whole-card
// peak moved 233 MB per step from k=48-53 and then 29 MB per step from
// k=53-65, while our own footprint kept climbing a linear ~125 MB per step.
// Gating on the saturating number made a 184 MB overshoot at k=53 condemn the
// entire k=54..64 band via `badBound` — the band holding a 4.3x throughput
// win, since the losing config ran 13.7 t/s and k=65 ran 59.6 t/s without
// collapsing. A spilled config collapses ~20x; it does not run four
// times faster than the winner it lost to.
//
// The peak is still recorded and shown. It is evidence, no longer the gate.
//
// The vision projector is DISCOUNTED here, and only here. It is real resident
// VRAM and stays in `vramActualMb` and in everything the user is shown — but
// it is cold during token generation, and Windows evicts cold pages first.
// The corpus is unambiguous: every stored run whose declared footprint exceeds
// the card is a vision model, and every one of them turned 59-65 tok/s with no
// collapse. Counting it against the wall would have priced profile 128 over
// the wall at EVERY offload setting, including the k=52 that demonstrably
// runs. Charging the token loop for memory it never reads is what the wall is
// for, and the projector is not that.
function attributeVram(ctx, cand, samples) {
  cand.vramPeakMb = samples.length ? Math.round(Math.max(...samples)) : null;
  cand.foreignMb = cand.vramActualMb != null && cand.vramPeakMb != null
    ? Math.max(0, cand.vramPeakMb - cand.vramActualMb - (ctx.baselineMb || 0))
    : null;
  cand.attributableMb = cand.vramActualMb != null
    ? Math.round(cand.vramActualMb - (cand.vramProjectorMb || 0) + (ctx.baselineMb || 0))
    : null;
}

// Verdicts, in precedence order. Wall enforcement uses MEASURED device VRAM —
// the estimator only seeded the plan. A candidate that died before llama.cpp
// announced its buffers has no attributable figure; fall back to the peak
// rather than waving it through. A verdict the failure path already wrote
// (collapsed / over-wall / failed) stands.
function assignVerdict(ctx, cand) {
  const wallGateMb = cand.attributableMb != null ? cand.attributableMb : cand.vramPeakMb;
  if (!cand.verdict) {
    if (wallGateMb != null && ctx.wallMb != null && wallGateMb > ctx.wallMb) {
      cand.verdict = 'over-wall';
      // By how much. Recorded for EVERY over-wall candidate, not just close
      // ones — "it missed by 3 GB" is as useful to see as "it missed by 41 MB".
      cand.overByMb = Math.round(wallGateMb - ctx.wallMb);
      cand.marginal = cand.overByMb <= ctx.marginalBandMb;
    } else if (ctx.bestOkTokS != null && cand.tokS != null && cand.tokS < COLLAPSE_RATIO * ctx.bestOkTokS) {
      cand.verdict = 'collapsed';
    } else if (cand.tokS != null) {
      cand.verdict = 'ok';
      if (ctx.bestOkTokS == null || cand.tokS > ctx.bestOkTokS) ctx.bestOkTokS = cand.tokS;
    } else {
      cand.verdict = 'failed';
    }
  }

  // Over-wall and collapsed both mean "the wall is here": prune everything
  // deeper in the more-VRAM direction. Plain failures prune nothing.
  if (cand.verdict === 'over-wall' || cand.verdict === 'collapsed') markWall(ctx, cand);
}

// Let the driver actually release the VRAM before the next spawn, or the next
// candidate's first sample reads its predecessor's memory and falsely trips
// the wall.
async function settleVram(ctx, deps) {
  if (ctx.baselineMb == null) return;
  const t0 = Date.now();
  while (!ctx.aborted && Date.now() - t0 < VRAM_SETTLE_MS) {
    const v = await deps.vramUsed();
    if (v == null || v <= ctx.baselineMb + VRAM_SETTLE_SLACK_MB) break;
    await sleep(500);
  }
}

// One candidate's turn. Its server does not outlive it, however the turn ends
// (3.5.4, review B14): an error between the launch and the stop used to leave
// the candidate loaded, and the restore then took it for a server the user had
// started meanwhile — their own model did not come back.
async function runCandidate(ctx, cand, deps) {
  try {
    await launchAndMeasure(ctx, cand, deps);
  } finally {
    await stopLeftover(ctx, cand, deps);
  }
  await settleVram(ctx, deps);
  // Asked after every candidate, not only before the next one: after the last
  // there is no next, and a cancelled sweep ended "done", with a winner.
  if (ctx.aborted) throw cancelledError();
}

// The stop of last resort: nothing to do after a turn that ended as it should.
// What it learns about the candidate's memory is not recorded — a load that
// was given up on has no footprint worth comparing.
async function stopLeftover(ctx, cand, deps) {
  if (!cand.runId || cand.stopped) return;
  cand.stopped = true;
  try {
    await deps.stopCandidate(cand.runId);
  } catch (e) {
    console.error(`[sweep] candidate k=${cand.k} (run ${cand.runId}) was left running and its stop failed:`, e);
  }
}

async function launchAndMeasure(ctx, cand, deps) {
  ctx.currentK = cand.k;
  cand.state = 'spawning';
  pushProgress();

  const res = await startCandidate(ctx, cand, deps);
  if (!res.ok) { classifyStartFailure(ctx, cand, res); return; }

  cand.state = 'loading';
  pushProgress();

  const samples = [];
  const sample = async () => {
    const v = await deps.vramUsed();
    if (v != null) samples.push(v);
    return v;
  };

  try {
    await measureCandidate(ctx, cand, deps, res.port, sample);
  } catch (e) {
    await classifyMeasureFailure(ctx, cand, deps, e);
  }

  await safeStop(ctx, cand, deps);
  attributeVram(ctx, cand, samples);
  assignVerdict(ctx, cand);

  cand.state = 'done';
  pushProgress();

  // The aggregate is written AFTER the run is terminal (parser flushed in
  // handleExit), so a straggling gen_tps event can't overwrite it.
  if (cand.runId && cand.tokS != null) {
    getDb().prepare('UPDATE runs SET tok_s = ? WHERE id = ?').run(cand.tokS, cand.runId);
  }
}

async function safeStop(ctx, cand, deps) {
  if (!cand.runId || cand.stopped) return;
  cand.stopped = true;
  try {
    const r = await deps.stopCandidate(cand.runId);
    if (r && r.vramActualMb != null) cand.vramActualMb = r.vramActualMb;
    if (r && r.vramProjectorMb != null) cand.vramProjectorMb = r.vramProjectorMb;
  } catch (e) {
    // stopRun does not throw; what lands here is the DB poll in
    // stopCandidateReal failing. The candidate keeps whatever VRAM figure it
    // already has — say so rather than pretend the stop was clean.
    console.error(`[sweep] stop of candidate k=${cand.k} (run ${cand.runId}) did not complete cleanly:`, e);
  }
}

// The abort signal as an error: the driver loop reads `.aborted` and records
// the sweep as cancelled rather than failed.
function cancelledError() {
  const e = new Error('cancelled');
  e.aborted = true;
  return e;
}

// One candidate row, appended to the sweep in measurement order. `extra`
// carries the draft dimension's fields (variant, kind, patch, drop) and an
// explicit predictedMb where the plan's table does not apply.
function newCandidate(ctx, k, extra = {}) {
  // The effective args, for the noise band: the profile's, the variant's
  // patch over them, its drops, the knob (the same composition startCandidate
  // launches). Stamped now so stored rows carry it.
  const eff = { ...(ctx.profileArgs || {}), ...(extra.patch || {}), [ctx.knob]: String(k) };
  for (const f of extra.drop || []) delete eff[f];
  const cand = {
    k, order: ctx.candidates.length, state: 'pending', runId: null,
    predictedMb: ctx.predicted ? ctx.predicted.get(k) : null,
    gens: [], tokS: null, vramPeakMb: null, vramActualMb: null,
    verdict: null, source: null, foreignMb: null,
    drafting: argsDrafting(eff),
    genTokens: ctx.genTokens || N_PREDICT,
    ...extra,
  };
  ctx.candidates.push(cand);
  return cand;
}

// CONFIRM — the finalists get a second launch (2026-09-07). When the walk
// ends with more than one contender inside the noise band of the fastest,
// the top CONFIRM_MAX are relaunched once more — fresh spawn, same args, a
// `confirm` row in the table so the launch is on the record — and each
// finalist's tokS becomes the mean of its two launches (readings), which the
// band functions read as 1/√2 the noise. A relaunch that fails or lands over
// the wall leaves the first reading standing and says so. A clear leader is
// not relaunched; a test (explicit candidates) never gets here; the queue's
// deadline is honoured. Sweep 512's k=10 read 121.7 once and 129.3 on the
// user's relaunch — one launch is not a measurement of a drafting config.
//
// The draft dimension gets the same round (`afterDraft`, 2026-10-07): a draft
// variant or a depth measured once sat inside the 7% band of its base, so a
// real 5% gain read as a tie and the base stood (sweep 715: depth 4 at 247.8
// against 235.9). After the draft phase, a tie that involves a draft-dimension
// candidate relaunches the contenders that have only one reading — a finalist
// the walk already confirmed keeps its two — and the record is
// `ctx.draft.confirm`, beside the walk's `ctx.confirm`.
async function confirmFinalists(ctx, deps, { afterDraft = false } = {}) {
  const record = (r) => {
    if (afterDraft) ctx.draft.confirm = r; else ctx.confirm = r;
    return r;
  };
  const { contenders } = contendersOf(ctx.candidates);
  if (contenders.length < 2) {
    record({ ran: false, reason: contenders.length ? 'clear-leader' : 'no-ok' });
    pushProgress();
    return;
  }
  const single = contenders.filter((c) => !(Array.isArray(c.readings) && c.readings.length > 1));
  if (afterDraft && (!single.length || !contenders.some((c) => c.kind))) {
    record({ ran: false, reason: 'no-new-tie' });
    pushProgress();
    return;
  }
  const finalists = single.slice().sort((a, b) => b.tokS - a.tokS).slice(0, CONFIRM_MAX);
  ctx.phase = 'confirm';
  const rec = record({ ran: true, ks: finalists.map((f) => f.k), relaunched: 0 });
  pushProgress();
  for (const f of finalists) {
    if (ctx.aborted) throw cancelledError();
    if (deadlinePassed(ctx)) return; // partials are results (FD-3)
    const cand = newCandidate(ctx, f.k, {
      kind: 'confirm', variant: 'confirmation', patch: f.patch || null, drop: f.drop || null,
      confirms: f.order, predictedMb: f.predictedMb,
    });
    pushProgress();
    await runCandidate(ctx, cand, deps);
    rec.relaunched++;
    if (cand.verdict === 'ok' && cand.tokS != null) {
      f.readings = [f.tokS, cand.tokS];
      f.tokS = mean(f.readings);
      f.confirmRunId = cand.runId;
    } else {
      f.note = appendNote(f.note, `confirmation relaunch ${cand.verdict || 'failed'} — the first reading stands`);
    }
    pushProgress();
  }
}

function mean(arr) {
  const xs = arr.filter((x) => Number.isFinite(x));
  return xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null;
}

// --- draft dimension (v3.1, PRD §9.5) ----------------------------------------------

// Post-winner variant phase. For each applicable drafting variant (SD-1,
// enumerated pure in draft-dim.js): measure at the winner's k; if the drafter
// pushes measured VRAM over the wall, retreat the knob toward safety, bounded
// (SD-2). A draft-on measurement only counts with acceptance evidence in the
// run's log — llama.cpp can silently disable speculation and serve normally,
// which would be draft-off measured twice (SD-3, lesson #17).
async function runDraftPhase(ctx, deps, winner) {
  ctx.phase = 'draft';
  setState('measuring');

  const registryFlags = deps.registryFlags ? await deps.registryFlags(ctx.profileRow) : [];
  const modelPath = ctx.profileArgs['--model'] ? String(ctx.profileArgs['--model']) : null;
  const siblings = deps.draftSiblings && modelPath ? await deps.draftSiblings(modelPath) : [];
  const winnerArgs = { ...ctx.profileArgs, [ctx.knob]: String(winner.k) };
  const { variants, skipReason } = enumerateDraftVariants({
    meta: ctx.meta, args: winnerArgs, registryFlags, siblings,
  });
  if (!variants.length) {
    ctx.draft = { ran: false, skipReason: skipReason || 'no-prerequisites' };
    pushProgress();
    return;
  }
  ctx.draft = { ran: true, skipReason: null, variantCount: variants.length };
  pushProgress();

  for (const v of variants) {
    await measureDraftVariant(ctx, deps, v, winnerArgs, winner.k);
    if (deadlinePassed(ctx)) return; // partials are results (FD-3)
  }

  // SD-6 — the depth ladder. --spec-draft-n-max is measured on the best
  // evidence-backed drafting config, INCLUDING one that lost to the baseline:
  // depth is why it might have lost (deep drafts at mediocre acceptance cost
  // more than they pay), so losing at the default depth is not evidence about
  // depth 2. When the PROFILE itself drafts, its own config is the base. No
  // drafting base at all → provably not run, with the reason (F3).
  const draftOk = ctx.candidates.filter((c) =>
    c.kind && c.kind !== 'draft-off' && c.kind !== 'confirm' && c.verdict === 'ok' && c.draftAccept);
  let base = null;
  let baseK = winner.k;
  if (draftOk.length) {
    const best = draftOk.reduce((a, b) => (b.tokS > a.tokS ? b : a));
    base = { label: best.variant, patch: best.patch || {}, drop: best.drop || [] };
    baseK = best.k; // the base may have backed off the wall — depths start where it settled
  } else if (variants.some((x) => x.kind === 'draft-off')) {
    // Already-drafting profile: the 1-D walk measured WITH its drafting, so
    // depth patches ride directly on the winner's args (patch {} = base config).
    base = { label: 'profile drafting', patch: {}, drop: [] };
  }
  if (!base) {
    ctx.draft.depth = { ran: false, skipReason: 'no-draft-base' };
    pushProgress();
    return;
  }
  const baseArgs = { ...winnerArgs, ...base.patch };
  for (const f of base.drop) delete baseArgs[f];
  const depth = enumerateDepthVariants({
    baseLabel: base.label, basePatch: base.patch, baseDrop: base.drop,
    args: baseArgs, registryFlags,
  });
  if (!depth.variants.length) {
    ctx.draft.depth = { ran: false, skipReason: depth.skipReason };
    pushProgress();
    return;
  }
  ctx.draft.depth = { ran: true, skipReason: null, count: depth.variants.length };
  pushProgress();
  for (const v of depth.variants) {
    await measureDraftVariant(ctx, deps, v, winnerArgs, baseK);
    if (deadlinePassed(ctx)) return;
  }
}

// What one step of the knob is worth between two measured candidates, or null
// when it is too little to trust.
function mbPerStep(a, b) {
  if (!a || !b || a.k === b.k || a.attributableMb == null || b.attributableMb == null) return null;
  const mb = Math.abs(a.attributableMb - b.attributableMb) / Math.abs(a.k - b.k);
  return mb > MIN_TRUSTED_MB_PER_STEP ? mb : null;
}

// How many steps toward safety bring an over-wall variant back under the wall.
// The reading says by how much it was over. What a step frees is read from the
// variant's own last two launches, or before there are two from the base runs
// nearest to it. With no figure (it died at load) or no step to trust the
// retreat is blind: 1, then 2, then 4. Returns { steps, blind }.
function draftRetreat(ctx, cand, previous, blindSoFar) {
  if (cand.overByMb > 0) {
    const base = ctx.candidates
      .filter((c) => !c.variant && c.state === 'done' && c.attributableMb != null)
      .sort((a, b) => Math.abs(a.k - cand.k) - Math.abs(b.k - cand.k));
    const perStep = mbPerStep(previous, cand) || mbPerStep(base[0], base.find((c) => c.k !== base[0].k));
    if (perStep) return { steps: Math.ceil(cand.overByMb / perStep), blind: false };
  }
  return { steps: 2 ** blindSoFar, blind: true };
}

// One drafting variant, measured with the SD-2 wall backoff: start at startK;
// if the variant pushes measured VRAM over the wall — or dies at load with a
// memory-shaped reason, which capacityFailure reads as over-wall because the
// base config loaded at that k without it (2026-09-07) — retreat the offload
// knob to where it should fit (draftRetreat) and re-measure, at most
// DRAFT_MAX_LAUNCHES times. Returns the last candidate it created, or null when
// nothing ran (deadline before the first attempt).
async function measureDraftVariant(ctx, deps, v, winnerArgs, startK) {
  const safeDir = -ctx.moreVramDir;
  const [dlo, dhi] = ctx.knobInfo.domain;
  const budgetMb = ctx.baselineMb != null ? ctx.wallMb - ctx.baselineMb : ctx.wallMb;
  const predictAt = (kk) => {
    const variantArgs = { ...winnerArgs, ...v.patch, [ctx.knob]: String(kk) };
    for (const f of v.drop || []) delete variantArgs[f];
    const est = deps.predict({ meta: ctx.meta, args: variantArgs, vramTotalMb: ctx.vramTotalMb });
    return est && est.ok ? (est.hotMb != null ? est.hotMb : est.totalMb) : null;
  };
  const hopeless = (mb) => mb != null && mb > budgetMb * 1.15;

  let k = startK;
  let cand = null;
  let launches = 0;
  let blind = 0;
  let previous = null; // this variant's launch before the last one
  while (launches < DRAFT_MAX_LAUNCHES) {
    if (ctx.aborted) throw cancelledError();
    if (deadlinePassed(ctx)) return cand; // partials are results (FD-3)

    const predictedMb = predictAt(k);

    cand = newCandidate(ctx, k, { predictedMb, variant: v.label, kind: v.kind, patch: v.patch, drop: v.drop });
    pushProgress();

    // FD-5-style estimator prune — only the OBVIOUSLY infeasible (the
    // estimator over-predicts on some models, so the margin is generous and
    // the wall itself is always enforced on measured VRAM). One row says so, and
    // the walk goes on at the first k the estimate does not rule out.
    if (hopeless(predictedMb)) {
      cand.state = 'skipped';
      cand.note = `estimator-pruned: ~${predictedMb.toLocaleString()} MB predicted vs ${Math.round(budgetMb).toLocaleString()} MB budget`;
      pushProgress();
      do k += safeDir; while (k >= dlo && k <= dhi && hopeless(predictAt(k)));
      if (k < dlo || k > dhi) break;
      continue;
    }

    launches++;
    await runCandidate(ctx, cand, deps);

    // SD-3 evidence guard: verdict 'ok' on a draft-on variant is only a
    // drafting measurement if the log proves speculation ran.
    if (v.kind !== 'draft-off' && cand.verdict === 'ok' && cand.runId != null) {
      const actuals = deps.runActuals ? await deps.runActuals(cand.runId) : {};
      const specMode = actuals && actuals.spec_mode ? actuals.spec_mode.specMode : null;
      const accept = actuals && actuals.spec_accept ? actuals.spec_accept : null;
      if (specMode === 'failed' || !accept) {
        cand.verdict = 'no-spec';
        cand.note = specMode === 'failed'
          ? 'speculation silently disabled — this measured draft-off in disguise'
          : 'no draft-acceptance evidence in the log — not countable as a drafting measurement';
      } else {
        cand.draftAccept = {
          rate: accept.acceptRate, accepted: accept.accepted,
          drafted: accept.drafted, meanLen: accept.meanLen,
        };
      }
      pushProgress();
    }

    if (cand.verdict === 'over-wall' || cand.verdict === 'collapsed') {
      // The drafter moved the wall: go to where it should fit and re-measure.
      // Past the end of the knob a counted retreat means no setting holds it; a
      // blind one only guessed, so it tries the end itself.
      const r = draftRetreat(ctx, cand, previous, blind);
      if (r.blind) blind++;
      const to = k + safeDir * r.steps;
      const next = r.blind ? Math.min(dhi, Math.max(dlo, to)) : to;
      if (next === k || next < dlo || next > dhi) break;
      previous = cand;
      k = next;
      continue;
    }
    break; // ok / failed / no-spec: this variant is settled
  }
  return cand;
}

// --- driver -----------------------------------------------------------------------

// Start a sweep (or a one-candidate test) for a profile -> { ok, sweepId,
// foreignMb, thresholdMb, allowedForeign } or { ok: false, reason: 'sweep-active'
// | 'queue-active' (any sweep but the queue's own) | 'held' | 'no-such-profile'
// | 'no-model-meta' | 'no-context' | 'context-not-saved' | 'no-vram-probe' | 'validation-blocked' | 'foreign-vram', ... }. The sweep itself runs detached (runSweepLoop);
// progress arrives over IPC and the row settles in `sweeps`.
//   opts.candidates   explicit knob values (a test, or a queue-driven sweep);
//                     absent = plan the coarse set from the model and the wall
//   opts.mode         'test' badges a one-candidate measurement; anything else
//                     is a sweep
//   opts.draftDim     false skips the post-winner drafting dimension (§9.5)
//   opts.allowForeign run beside a foreign VRAM tenant the caller has already
//                     warned about (2026-08-28) instead of refusing
//   opts.unloadCompanions  the snapshot stops companion profiles too and the
//                     restore starts them first (2026-10-17; off = they stay
//                     loaded and count in the baseline, the default since v13)
//   opts.argsPatch    args laid over the profile's for every candidate (the
//                     queue's per-tier ctx / KV types, §9.4)
//   opts.ctxTier, opts.queueId, opts.deadline, opts.managed
//                     the queue's bookkeeping: tier label, owning queue row,
//                     wall-clock deadline, and managed = the queue owns the
//                     snapshot/restore instead of this sweep
//   opts.ctx          the context for a profile that has none: written to the
//                     profile, then held for every candidate (3.5.5). Not read
//                     when the profile has one
//   deps              the process seam (defaultDeps; the s2 / d2 gates stub it)
// Everything that can refuse a sweep before a row exists, once the card is
// known to be free to ask for (cardTaken), in the order the user meets the
// reasons: the profile, its model, its context, the VRAM probe, validation, the
// foreign-VRAM gate. Returns { refusal } — the exact reply startSweep hands
// back — or the inputs newSweepContext needs.
async function sweepPreflight(profileId, opts, deps) {
  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!profile) return { refusal: { ok: false, reason: 'no-such-profile' } };
  // Nothing to measure, or nothing to measure it against (2026-10-07). An
  // embedding server generates no tokens — the benchmark request is an HTTP
  // 500 — and a companion stays resident through a sweep, so its own
  // candidates would launch beside itself.
  // The embedding check comes first and reads the MODEL as well as the flag:
  // an embedding GGUF launched without --embedding still cannot generate.
  const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
  if (isEmbeddingModel(meta)) {
    return { refusal: { ok: false, reason: 'embedding-profile', message: 'this is an embedding model — it turns text into vectors and generates no tokens, so there is no tok/s to sweep or test. Nothing is wrong with it.' } };
  }
  if (isEmbeddingArgs(safeJsonParse(profile.args_json, {}, `profile ${profile.id} args_json`))) {
    return { refusal: { ok: false, reason: 'embedding-profile', message: 'this profile serves embeddings (--embedding) — an embedding server generates no tokens, so there is no tok/s to sweep or test' } };
  }
  if (profile.companion) {
    return { refusal: { ok: false, reason: 'companion-profile', message: 'this profile is set to run beside other models, and a sweep leaves such profiles loaded — untick "beside others" to sweep or test it' } };
  }
  if (!meta) return { refusal: { ok: false, reason: 'no-model-meta', message: 'profile has no readable model — the knob and its bounds come from GGUF metadata' } };

  // No context, no sweep (3.5.5, B24): llama-server would lower it at each step
  // until the card fits, so every candidate would run at another one and the
  // smallest would win. Asked of the args the candidates get: a queue's tier is
  // a context. A test is one launch, and measures what the user will get. The
  // one handed in goes into this copy of the row, for the checks below and the
  // candidates; startSweep writes it to the profile once nothing refuses.
  const storedArgs = safeJsonParse(profile.args_json, {}, `profile ${profile.id} args_json`);
  let setContext = null;
  if (opts.mode !== 'test' && contextFloats({ ...storedArgs, ...(opts.argsPatch || {}) })) {
    if (!isSweepContext(opts.ctx)) {
      return { refusal: { ok: false, reason: 'no-context', message: 'no context is set for this profile, so llama-server would choose another one at every step and the results could not be compared. Set one on the Sweep page or in the profile, then start again.' } };
    }
    setContext = String(Number(opts.ctx));
    profile.args_json = JSON.stringify({ ...storedArgs, '--ctx-size': setContext });
  }

  const vramTotalMb = await deps.vramTotal();
  if (vramTotalMb == null) {
    return { refusal: { ok: false, reason: 'no-vram-probe', message: 'nvidia-smi unavailable — without a VRAM reading the wall cannot be enforced, and a sweep without a wall is meaningless (multi-GPU is out of scope)' } };
  }

  // Validation pre-flight (2026-08-22): a profile the validator BLOCKS cannot
  // launch, so it cannot be measured — every candidate would fail the same way
  // and the "search" would report no feasible candidate (sweep 318). Launch has
  // a "launch anyway" for the user's own risk; a sweep has no one watching.
  // Validated against the build the supervisor will spawn with (authored
  // build, else the newest) — the same choice, made the same way.
  const blocked = validationBlocks(profile, meta, vramTotalMb);
  if (blocked.length) {
    return {
      refusal: {
        ok: false, reason: 'validation-blocked', blocks: blocked,
        message: `validation blocks this profile, so no candidate could launch — fix it first: ${blocked.map((b) => b.message).join(' | ')}`,
      },
    };
  }

  // Foreign-consumer gate, BEFORE anything is touched (PRD §9.2): a resident
  // diffusion model would thrash every candidate into garbage numbers.
  //
  // Override (2026-08-28): `opts.allowForeign` turns the refusal into a warning
  // the caller has already shown. No new wall math is needed — the
  // post-teardown baseline is folded into every candidate's attributable VRAM
  // and into the plan budget, so a sweep run beside a resident tenant (a voice
  // program, say) finds the fastest config that fits BESIDE it. The gate only
  // ever guarded against noisy numbers from an app that is actively using the
  // GPU; that is the caller's risk to take, explicitly, per sweep.
  const limits = sweepLimits(vramTotalMb);
  const foreignMb = await foreignVramMb(deps);
  const foreignOver = foreignMb != null && foreignMb > limits.thresholdMb;
  if (foreignOver && !opts.allowForeign) {
    return {
      refusal: {
        ok: false, reason: 'foreign-vram', foreignMb, thresholdMb: limits.thresholdMb,
        message: `~${foreignMb} MB of VRAM is held by something outside Sindri (threshold ${limits.thresholdMb} MB) — another app (${OTHER_GPU_APPS}). Close it, or run anyway: the wall already prices it, so the result is the fastest config that fits BESIDE it — noisy if that app is actively using the GPU.`,
      },
    };
  }

  return { db, profile, meta, vramTotalMb, limits, foreignMb, foreignOver, setContext };
}

// The sweep's context: its row (inserted here), the knob, the limits, and the
// bookkeeping every phase reads and writes. Plain data on purpose — it is the
// source of progressPayload, which crosses the bridge — so the functions that
// need it take it as an argument (isPruned, deadlinePassed, the phases).
function newSweepContext({ profileId, db, profile, meta, vramTotalMb, limits, foreignMb, opts }) {
  const { headroomMb, wallMb, thresholdMb, budget, marginalBandMb } = limits;

  // v3 queue surface (PRD §9.4): argsPatch substitutes tier/KV/threads values
  // into the effective profile for EVERY candidate; deadline is the queue's
  // wall-clock budget (checked between candidates, never mid-candidate);
  // managed = the queue owns snapshot/restore, this sweep must not fight it.
  const profileArgs = { ...JSON.parse(profile.args_json || '{}'), ...(opts.argsPatch || {}) };
  const knobInfo = knobForProfile(meta);

  const mode = opts.mode === 'test' ? 'test' : 'sweep';
  const ins = db.prepare(`
    INSERT INTO sweeps (profile_id, knob_flag, status, started_at, queue_id, ctx_tier, mode)
    VALUES (?, ?, 'running', ?, ?, ?, ?)
  `).run(profileId, knobInfo.flag, nowIso(), opts.queueId || null, opts.ctxTier || null, mode);

  return {
    sweepId: ins.lastInsertRowid,
    profileId, profileName: profile.name,
    profileArgs, meta,
    knob: knobInfo.flag, knobInfo, moreVramDir: knobInfo.moreVramDir,
    isMoE: !!meta.isMoE,
    vramTotalMb, headroomMb, wallMb, marginalBandMb,
    baselineMb: null,
    budget, thresholdMb,
    // Beside a foreign tenant (2026-08-28): the caller's explicit choice, the
    // pre-flight figure, and — once the card has settled after teardown — the
    // tenant this sweep actually ran beside (null when under the threshold).
    allowForeign: !!opts.allowForeign,
    unloadCompanions: !!opts.unloadCompanions,
    foreignMb: foreignMb != null ? foreignMb : null,
    besideForeignMb: null,
    explicitCandidates: Array.isArray(opts.candidates) ? opts.candidates.slice(0, budget) : null,
    mode,
    deadline: opts.deadline || null, deadlineHit: false,
    managed: !!opts.managed,
    // Draft dimension (§9.5): on by default for planned sweeps, per-sweep
    // opt-out from the UI; never runs on explicit-candidate harness sweeps.
    draftDim: opts.draftDim !== false,
    // The generation length (resolveGenTokens, once the loop starts). A
    // caller that must stay comparable with another sweep passes it: the
    // queue's KV and polish jobs are scored against their tier's winner.
    genTokens: [N_PREDICT, N_PREDICT_DRAFTING].includes(opts.genTokens) ? opts.genTokens : null,
    draft: null, profileRow: profile,
    candidates: [], currentK: null, phase: null,
    bestOkTokS: null, badBound: null,
    winner: null, error: null, note: null,
    startedAt: nowIso(), endedAt: null,
    state: 'gating',
    aborted: false, abortController: new AbortController(),
    priorState: null,
  };
}

// A start is under way: the preflight has been asked and `current` is not this
// sweep's yet. The two are several awaits apart (the card's memory, read
// twice), and two starts inside them each saw nothing running (3.5.4, B14).
// The queue's start and the proxy's busyReason ask it too.
let starting = false;
const isStarting = () => starting;

// Who has the card already, as startSweep's refusal, or null. Asked before
// `starting` is set and without waiting for anything, so that a start refused
// here is never in the way of another one — the queue's next job, above all.
function cardTaken(opts) {
  if (starting) return { ok: false, reason: 'sweep-active', message: 'a sweep is already being started' };
  if (current && !SWEEP_TERMINAL_STATES.includes(current.state)) {
    return { ok: false, reason: 'sweep-active', message: 'a sweep is already running' };
  }
  // Between two of the queue's jobs no sweep is running, and the card is still
  // the queue's: a sweep started there made its next job fail.
  if (!opts.managed) {
    const queue = require('./queue');
    if (queue.QUEUE_RUNNING_STATES.includes(queue.statusPayload().state)) {
      return { ok: false, reason: 'queue-active', message: 'the overnight queue is running — cancel it or let it finish' };
    }
  }
  // Every candidate would be refused at launch on a held GPU (hold.js); say
  // so once, before a row exists, instead of a sweep of failures.
  const held = readHold();
  if (held) return { ok: false, reason: 'held', message: heldMessage(held) };
  return null;
}

async function startSweep(profileId, opts = {}, deps = defaultDeps) {
  const taken = cardTaken(opts);
  if (taken) return taken;
  starting = true;
  let pre;
  try {
    pre = await sweepPreflight(profileId, opts, deps);
    if (pre.refusal) return pre.refusal;
    if (pre.setContext) {
      const shape = profiles.getProfile(profileId);
      if (!shape) return { ok: false, reason: 'no-such-profile' };
      const saved = await profiles.saveProfileFrom(shape, { args: { ...shape.args, '--ctx-size': pre.setContext } });
      if (!saved.ok) return { ok: false, reason: 'context-not-saved', message: `the context could not be saved to the profile: ${saved.message || saved.reason}` };
    }
    current = newSweepContext({ profileId, ...pre, opts });
  } finally {
    starting = false;
  }
  pushProgress();

  loopPromise = runSweepLoop(current, deps).catch((e) => {
    // runSweepLoop handles its own errors; this catch is a last-resort belt.
    console.error('sweep loop escaped:', e);
  });
  // Say what it is running beside: the UI names the tenant, and a main process
  // that ignored the flag would have refused above — so an ok reply carrying
  // `allowedForeign` is the proof the override was honoured (lesson #25).
  return {
    ok: true, sweepId: current.sweepId, foreignMb: pre.foreignMb, thresholdMb: pre.limits.thresholdMb,
    allowedForeign: pre.foreignOver && !!opts.allowForeign,
  };
}

// The validator's BLOCK findings for a profile as the supervisor would spawn it.
// No registered build at all (fresh install, smoke fixtures) → nothing to
// validate against → no blocks; the spawn path fails loudly on its own then.
function validationBlocks(profile, meta, vramTotalMb) {
  try {
    const build = resolveForProfile(profile);
    if (!build) return [];
    const registryFlags = require('./flag-registry').loadRegistry(build.id);
    if (!registryFlags || !registryFlags.length) return [];
    const { overlay } = require('./overlay').loadOverlay();
    const findings = require('./validation').validate({
      args: JSON.parse(profile.args_json || '{}'), meta, registryFlags, overlay,
      buildNumber: build.build_number, vramTotalMb,
    });
    return findings.filter((f) => f.severity === 'block');
  } catch (e) {
    console.error('sweep pre-flight validation failed (not blocking):', e);
    return [];
  }
}

// TEST — measure the profile exactly as configured, once.
//
// Deliberately not a second measurement path: it is startSweep with a
// single explicit candidate at the profile's CURRENT knob value, so it inherits
// the warmup discard, the two measured generations plus the contender third,
// the degenerate-reading guards, the wall verdict, the Job Object teardown and
// the snapshot/restore — every one of which took a bug to get right. The only
// things it skips are the ones that only make sense for a search: planning,
// refinement, and the post-winner draft dimension (a test measures the drafting
// config the profile already has, which is the point).
// opts (2026-08-28): `allowForeign` — a test beside a resident foreign tenant
// takes the same explicit override a sweep does (PRD §4.15, §9.2). deps stays
// the second argument: the s2 gate calls testProfile(id, deps).
async function testProfile(profileId, deps = defaultDeps, opts = {}) {
  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!profile) return { ok: false, reason: 'no-such-profile' };
  const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
  if (!meta) return { ok: false, reason: 'no-model-meta', message: 'profile has no readable model' };
  const args = JSON.parse(profile.args_json || '{}');
  const k = currentKnobValue(args, knobForProfile(meta), meta);
  return startSweep(profileId, {
    candidates: [k], mode: 'test', draftDim: false,
    allowForeign: !!(opts && opts.allowForeign), unloadCompanions: !!(opts && opts.unloadCompanions),
  }, deps);
}

// --- the driver loop ----------------------------------------------------------------
// snapshot → settle the baseline → plan → measure (coarse, then refine) →
// select (→ the draft dimension) → the record, with restore + persist on EVERY
// exit path. One function per phase (2026-09-05; one 200-line body before,
// which the last four search fixes each had to be threaded through).

// How many tokens each generation of this sweep runs: 256 when any candidate
// will draft — the profile already does, or the draft dimension has a variant
// to measure — 128 otherwise. Decided before the first candidate so the whole
// sweep shares one length. A test measures the profile as it is, so only the
// profile's own drafting decides.
async function resolveGenTokens(ctx, deps) {
  if (ctx.genTokens) return ctx.genTokens;
  if (argsDrafting(ctx.profileArgs)) return N_PREDICT_DRAFTING;
  if (!ctx.draftDim || ctx.explicitCandidates) return N_PREDICT;
  try {
    const registryFlags = deps.registryFlags ? await deps.registryFlags(ctx.profileRow) : [];
    const modelPath = ctx.profileArgs['--model'] ? String(ctx.profileArgs['--model']) : null;
    const siblings = deps.draftSiblings && modelPath ? await deps.draftSiblings(modelPath) : [];
    const { variants } = enumerateDraftVariants({ meta: ctx.meta, args: ctx.profileArgs, registryFlags, siblings });
    return variants.length ? N_PREDICT_DRAFTING : N_PREDICT;
  } catch (e) {
    console.error('sweep: could not tell whether the draft dimension applies — generating', N_PREDICT, 'tokens:', e);
    return N_PREDICT;
  }
}

// Past the wall in the more-VRAM direction: pruned, not measured.
function isPruned(ctx, k) {
  return ctx.badBound != null && (k - ctx.badBound) * -ctx.moreVramDir <= 0;
}

// Queue budget: checked BETWEEN candidates, never mid-candidate (FD-3).
// Partial results are results — the loop falls through to SELECT.
function deadlinePassed(ctx) {
  if (ctx.deadline && Date.now() > ctx.deadline) { ctx.deadlineHit = true; return true; }
  return false;
}

// SNAPSHOT — record what the user had, then take the card. Under a queue
// (managed) the QUEUE holds the snapshot and already cleared the card
// (FD-8: restore wraps the queue, not each job) — priorState stays null so
// the per-sweep restore no-ops.
async function snapshotPhase(ctx, db) {
  setState('snapshotting');
  if (ctx.managed) return;
  await residency.takeSnapshot({
    stopReason: 'sweep-snapshot',
    includeCompanions: ctx.unloadCompanions,
    // Known here before the teardown, as the row is: an error half-way, or a
    // quit, has to find what to put back (3.5.4, B14).
    persist: (prior) => {
      ctx.priorState = prior;
      db.prepare('UPDATE sweeps SET prior_state_json = ? WHERE id = ?').run(JSON.stringify(prior), ctx.sweepId);
    },
  });
}

// Baseline + re-check the foreign gate now that the card should be quiet.
// With the override (2026-08-28) the gate does not throw; instead the
// reading has to SETTLE — two consecutive samples within 128 MB, up to the
// same 10 s — so an app still unloading is not baked into the baseline
// every candidate is priced against.
async function settleBaseline(ctx, deps, db) {
  setState('gating');
  let baseline;
  let prevBaseline = null;
  const tRel = Date.now();
  for (;;) {
    baseline = await deps.vramUsed();
    const foreign = await foreignVramMb(deps);
    if (foreign == null || foreign <= ctx.thresholdMb) break;
    if (ctx.allowForeign) {
      const settled = prevBaseline != null && Math.abs(baseline - prevBaseline) <= BASELINE_SETTLE_MB;
      if (settled || Date.now() - tRel > BASELINE_SETTLE_MS) { ctx.besideForeignMb = Math.round(foreign); break; }
      prevBaseline = baseline;
      await sleep(500);
      continue;
    }
    if (Date.now() - tRel > BASELINE_SETTLE_MS) {
      const err = new Error(`foreign VRAM still resident after teardown (~${foreign} MB > ${ctx.thresholdMb} MB)`);
      err.code = 'foreign-vram';
      throw err;
    }
    await sleep(500);
  }
  ctx.baselineMb = baseline != null ? Math.round(baseline) : null;
  db.prepare('UPDATE sweeps SET wall_mb = ?, baseline_mb = ? WHERE id = ?')
    .run(ctx.wallMb, ctx.baselineMb, ctx.sweepId);
}

// PLAN — estimator pass over the domain, boundary, coarse set. The
// estimator SEEDS the plan; the wall is enforced on measured VRAM. Returns
// the coarse k list.
function planCoarse(ctx, deps) {
  setState('planning');
  if (ctx.explicitCandidates) return ctx.explicitCandidates; // S1 harness / smoke surface: no planning
  const [lo, hi] = ctx.knobInfo.domain;
  const predicted = new Map();
  for (let k = lo; k <= hi; k++) {
    const est = deps.predict({ meta: ctx.meta, args: { ...ctx.profileArgs, [ctx.knob]: String(k) }, vramTotalMb: ctx.vramTotalMb });
    // Price the plan on the HOT figure (total minus the cold vision
    // projector) so the boundary agrees with the wall the measurements are
    // judged against. A fixture returning no hotMb falls back to the total.
    predicted.set(k, est && est.ok ? (est.hotMb != null ? est.hotMb : est.totalMb) : null);
  }
  ctx.predicted = predicted;
  const budgetMb = ctx.baselineMb != null ? ctx.wallMb - ctx.baselineMb : ctx.wallMb;
  const boundary = feasibleBoundary(predicted, budgetMb, ctx.knobInfo);
  if (boundary == null) {
    const err = new Error('no knob value is predicted to fit under the wall — model too large for this card at this context');
    err.code = 'nothing-fits';
    throw err;
  }
  ctx.boundary = boundary;
  return pickCoarse(boundary, ctx.knobInfo, Math.max(2, ctx.budget - REFINE_RESERVE));
}

// MEASURE — the coarse set. No early exit on a throughput dip in the safe
// direction: the fixed coarse set IS the sample-don't-hillclimb rule,
// structurally.
async function measureCoarse(ctx, deps) {
  setState('measuring');
  ctx.phase = 'coarse';
  for (const cand of ctx.candidates) {
    if (ctx.aborted) throw cancelledError();
    if (deadlinePassed(ctx)) { cand.state = 'skipped'; pushProgress(); continue; }
    if (isPruned(ctx, cand.k)) { cand.state = 'skipped'; cand.verdict = null; pushProgress(); continue; }
    await runCandidate(ctx, cand, deps);
  }
}

// REFINE — walk the measured best's neighbourhood until it stops moving,
// the neighbourhood is exhausted, or the budget runs out. A single fixed
// ±2 window is NOT enough when the estimator over-predicts and parks the
// boundary well inside the true wall (live 2026-07-23: a MoE model
// @63k ctx predicted ~14.9GB vs ~9.2GB measured — one refine round left
// ~6GB of headroom unexplored; the 35B standard profile stopped at k=23
// with the curve still rising). Walking toward more VRAM stays safe: the
// wall is enforced on MEASURED VRAM and over-wall/collapse still prunes.
async function refinePhase(ctx, deps) {
  ctx.phase = 'refine';
  const pruned = (k) => isPruned(ctx, k);
  for (;;) {
    if (deadlinePassed(ctx)) break;
    const pivot = chooseRefinePivot(ctx.candidates, ctx.knobInfo);
    if (!pivot) break;
    const room = ctx.budget - ctx.candidates.filter((c) => c.state === 'done').length;
    if (room <= 0) break;
    const measured = new Set(ctx.candidates.filter((c) => c.state !== 'pending').map((c) => c.k));

    // Toward the wall first (nextTowardWall: the measured-feedback jump,
    // the bracket interpolation once an over-wall k is known, and the
    // plateau walk — the top of a real curve is flat within noise, live
    // 2026-07-23: 62.0/61.8/61.5 across three neighbouring ks, so
    // "the pivot's neighbourhood is measured" must not end the search a GB
    // short of the wall). Then the pivot's ±2 neighbourhood. When both are
    // exhausted the search is done: the edge is found and the top is
    // measured. Leftover budget is not a reason to keep walking away from
    // the wall — that is where the old loop spent its last eight candidates.
    const toward = nextTowardWall(ctx, measured, pruned);
    const batch = toward != null
      ? [toward]
      : pickRefine(pivot.k, measured, pruned, ctx.knobInfo, Math.min(2, room));
    if (!batch.length) break;
    for (const k of batch) {
      const cand = newCandidate(ctx, k);
      pushProgress();
      if (ctx.aborted) throw cancelledError();
      if (deadlinePassed(ctx)) { cand.state = 'skipped'; pushProgress(); continue; }
      if (isPruned(ctx, cand.k)) { cand.state = 'skipped'; pushProgress(); continue; }
      await runCandidate(ctx, cand, deps);
    }
  }
}

// SELECT — first over the 1-D walk alone, then the DRAFT DIMENSION (v3.1
// §9.5): applicable speculative-decoding variants measured at the winner's
// k, wall re-checked on measured VRAM with bounded backoff (SD-2), and the
// final winner chosen over everything. Never on harness sweeps (explicit
// candidates), never past the deadline, and the skip reason is recorded —
// absence is a statement, not a gap (F3).
async function selectWinner(ctx, deps) {
  setState('selecting');
  let winner = chooseWinner(ctx.candidates, ctx.knobInfo);
  if (!ctx.explicitCandidates && winner && !ctx.aborted && !ctx.deadlineHit) {
    // The finalists' second launch, then the choice again over the means —
    // the draft phase measures at the winner's k, so the winner settles first.
    setState('measuring');
    await confirmFinalists(ctx, deps);
    setState('selecting');
    winner = chooseWinner(ctx.candidates, ctx.knobInfo);
    if (!winner) return null;
    if (!ctx.draftDim) {
      ctx.draft = { ran: false, skipReason: 'disabled' };
    } else {
      await runDraftPhase(ctx, deps, winner);
      if (ctx.draft && ctx.draft.ran && !ctx.aborted && !deadlinePassed(ctx)) {
        setState('measuring');
        await confirmFinalists(ctx, deps, { afterDraft: true });
      }
      setState('selecting');
      winner = chooseWinner(ctx.candidates, ctx.knobInfo);
    }
    if (ctx.draft && !ctx.draft.ran && ctx.draft.skipReason !== 'disabled') {
      ctx.note = appendNote(ctx.note, `draft-dim-skipped: ${ctx.draft.skipReason}`);
    }
    // Depth ladder not-run reason persists too (SD-6, same F3 convention).
    if (ctx.draft && ctx.draft.ran && ctx.draft.depth && !ctx.draft.depth.ran) {
      ctx.note = appendNote(ctx.note, `draft-depth-skipped: ${ctx.draft.depth.skipReason}`);
    }
  }
  return winner;
}

// The record: the winner and the notes that qualify it.
function finalizeNotes(ctx, winner, db) {
  ctx.winner = winner || null;
  if (ctx.deadlineHit) ctx.note = appendNote(ctx.note, 'queue-budget');
  // Ran beside a foreign tenant: the record must say so — a winner found
  // beside another program is not a winner on an empty card.
  if (ctx.besideForeignMb != null) ctx.note = appendNote(ctx.note, `beside-foreign ~${ctx.besideForeignMb} MB`);
  // 'no-feasible-candidate' is a statement about a SEARCH coming up empty. A
  // test searched nothing — it measured the config it was handed, and an
  // over-wall verdict on that config is the answer, not a failure to find one.
  if (!winner && ctx.mode !== 'test') ctx.note = appendNote(ctx.note, 'no-feasible-candidate');
  db.prepare('UPDATE sweeps SET winner_run_id = ? WHERE id = ?')
    .run(winner ? winner.runId : null, ctx.sweepId);
}

// What the loop's exit means for the sweep row: cancelled (the user's abort or
// a launch that preempted it) or failed (everything else, with the reason).
function outcomeOf(ctx, e) {
  if (e.aborted || ctx.aborted) {
    if (e.preempted) ctx.note = 'preempted-by-user';
    return 'cancelled';
  }
  if (e.preempted) {
    ctx.note = 'preempted-by-user';
    return 'cancelled';
  }
  ctx.error = e.message;
  if (e.code) ctx.note = e.code;
  return 'failed';
}

// Any candidate still loaded when the sweep is over — its own stop failed — is
// stopped here (3.5.4, B14): the restore brings the user's model back only
// when nothing else is resident, and under a queue the next job's launch would
// meet this one and read it as the user's. Known by its run and by nothing
// else: the user may have launched this very profile meanwhile, and that stays.
async function stopStrayCandidates(ctx) {
  const mine = new Set(ctx.candidates.map((c) => c.runId).filter(Boolean));
  for (const rt of supervisor.listResident()) {
    if (!mine.has(rt.runId)) continue;
    console.error(`[sweep] run ${rt.runId} (sweep ${ctx.sweepId}) was still ${rt.state} at the end of the sweep — stopping it`);
    try {
      await supervisor.stopRun(rt.runId, 'sweep-candidate');
    } catch (e) {
      console.error(`[sweep] stop of run ${rt.runId} failed:`, e);
    }
  }
}

// RESTORE — runs on EVERY exit path. A sweep that leaves the user with a
// benchmark config loaded instead of their working model is a bug (PRD §9.2).
async function restoreAndPersist(ctx, db, outcome) {
  setState('restoring');
  await stopStrayCandidates(ctx);
  const restoreFailed = await residency.restoreSnapshot(ctx.priorState, { quitting: ctx.quitting });
  if (restoreFailed) ctx.note = appendNote(ctx.note, restoreFailed);
  ctx.endedAt = nowIso();
  ctx.state = outcome;
  try {
    db.prepare('UPDATE sweeps SET status = ?, ended_at = ?, result_json = ?, note = ? WHERE id = ?')
      .run(outcome, ctx.endedAt, JSON.stringify(progressPayload().candidates), ctx.note, ctx.sweepId);
  } catch (e3) { console.error('sweep result persist failed:', e3); }
  pushProgress();
}

async function runSweepLoop(ctx, deps) {
  const db = getDb();
  let outcome = 'done';
  try {
    await snapshotPhase(ctx, db);
    await settleBaseline(ctx, deps, db);
    ctx.genTokens = await resolveGenTokens(ctx, deps);
    const coarse = planCoarse(ctx, deps);
    for (const k of coarse) newCandidate(ctx, k);
    pushProgress();
    await measureCoarse(ctx, deps);
    if (!ctx.explicitCandidates) await refinePhase(ctx, deps);
    const winner = await selectWinner(ctx, deps);
    finalizeNotes(ctx, winner, db);
  } catch (e) {
    outcome = outcomeOf(ctx, e);
  } finally {
    await restoreAndPersist(ctx, db, outcome);
  }
}

function cancelSweep() {
  if (!current || SWEEP_TERMINAL_STATES.includes(current.state)) {
    return { ok: false, reason: 'not-running' };
  }
  current.aborted = true;
  current.abortController.abort();
  // If a candidate is mid-flight, kill it now rather than waiting for the loop
  // to notice — the fetch abort plus this stop unwind together.
  const running = current.candidates.find((c) => c.runId && !c.stopped && ['spawning', 'loading', 'warmup', 'measuring'].includes(c.state));
  if (running) {
    supervisor.stopRun(running.runId, 'sweep-cancel')
      .catch((e) => console.error(`[sweep] cancel: stop of candidate run ${running.runId} failed:`, e));
  }
  return { ok: true };
}

// --- plan preview (UI, read-only) ---------------------------------------------------

// opts.ctx: the context typed on the page for a profile that has none.
async function planSweep(profileId, deps = defaultDeps, opts = {}) {
  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  if (!profile) return { ok: false, reason: 'no-such-profile' };
  const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
  if (!meta) return { ok: false, reason: 'no-model-meta', message: 'profile has no readable model' };
  const vramTotalMb = await deps.vramTotal();
  if (vramTotalMb == null) return { ok: false, reason: 'no-vram-probe', message: 'nvidia-smi unavailable — the VRAM wall cannot be enforced' };

  const knobInfo = knobForProfile(meta);
  const { headroomMb, wallMb, thresholdMb, budget } = sweepLimits(vramTotalMb);
  const baselineNowMb = await deps.vramUsed();
  const foreignMb = await foreignVramMb(deps);
  const storedArgs = JSON.parse(profile.args_json || '{}');

  // A profile with no context (3.5.5, B24): the one the estimate arrives at for
  // the profile as it is set up is offered, and every number below is worked
  // out at it. The start writes it; a plan writes nothing.
  const asksContext = contextFloats(storedArgs);
  let offered = null;
  if (asksContext && isSweepContext(opts.ctx)) {
    offered = Number(opts.ctx);
  } else if (asksContext) {
    const est = deps.predict({ meta, args: storedArgs, vramTotalMb });
    offered = (est && est.ok && est.ctx) || meta.trainedCtx || null;
  }
  const args = offered ? { ...storedArgs, '--ctx-size': String(offered) } : storedArgs;

  const [lo, hi] = knobInfo.domain;
  const predicted = new Map();
  for (let k = lo; k <= hi; k++) {
    const est = deps.predict({ meta, args: { ...args, [knobInfo.flag]: String(k) }, vramTotalMb });
    predicted.set(k, est && est.ok ? (est.hotMb != null ? est.hotMb : est.totalMb) : null);
  }
  // Preview budget assumes the card empties to today's foreign+desktop floor.
  const budgetMb = baselineNowMb != null ? wallMb - Math.max(0, Math.round(baselineNowMb - sindriResidentMb())) : wallMb;
  const boundary = feasibleBoundary(predicted, budgetMb, knobInfo);
  const coarse = boundary != null ? pickCoarse(boundary, knobInfo, Math.max(2, budget - REFINE_RESERVE)) : [];

  // Draft-dimension preview (§9.5): what the post-winner phase WOULD measure,
  // with the skip reason when it wouldn't — same enumeration the sweep runs.
  let draft;
  try {
    const registryFlags = deps.registryFlags ? await deps.registryFlags(profile) : [];
    const siblings = deps.draftSiblings && args['--model'] ? await deps.draftSiblings(String(args['--model'])) : [];
    const en = enumerateDraftVariants({ meta, args, registryFlags, siblings });
    // SD-6 preview: the depth ladder runs on the best drafting config found at
    // sweep time, so the preview can only say whether the build can drive it
    // and which depths would be tried — not which base they'll ride on.
    const names = draftFlagNames(registryFlags);
    draft = {
      variants: en.variants.map((v) => ({ label: v.label, kind: v.kind })),
      skipReason: en.skipReason,
      skipText: en.skipReason ? (SKIP_REASON_TEXT[en.skipReason] || en.skipReason) : null,
      depth: {
        flag: names.nMax,
        ladder: DEPTH_LADDER,
        skipText: names.nMax ? null : SKIP_REASON_TEXT['build-lacks-draft-depth'],
      },
    };
  } catch (e) {
    draft = { variants: [], skipReason: 'enumeration-failed', skipText: e.message };
  }

  return {
    ok: true,
    knob: knobInfo.flag, isMoE: !!meta.isMoE, domain: knobInfo.domain,
    currentValue: args[knobInfo.flag] != null ? String(args[knobInfo.flag]) : null,
    vramTotalMb, headroomMb, wallMb,
    // Context is held FIXED across a 1-D sweep (§9.2) but dominates both speed
    // and VRAM, so the plan has to say which one these numbers describe —
    // otherwise two sweeps of the same profile are silently incomparable.
    ctx: args['--ctx-size'] != null && args['--ctx-size'] !== ''
      ? Number(args['--ctx-size']) : null,
    asksContext, trainedCtx: meta.trainedCtx || null,
    baselineNowMb, foreignMb, thresholdMb,
    // What the plan priced against: wall minus today's foreign+desktop floor.
    // Shown when the tenant is over the threshold, so "Sweep anyway" can say
    // what budget it is accepting (2026-08-28).
    effectiveBudgetMb: Math.round(budgetMb),
    wouldRefuse: foreignMb != null && foreignMb > thresholdMb ? 'foreign-vram' : (boundary == null ? 'nothing-fits' : null),
    budget, boundary, draft,
    candidates: coarse.map((k) => ({ k, predictedMb: predicted.get(k), feasible: predicted.get(k) != null && predicted.get(k) <= budgetMb })),
  };
}

// What Sindri's own resident servers announced they hold (their runs rows'
// vram_actual_mb): the part of the card that is not foreign. Companions are
// left out on purpose — the snapshot does not stop them (residency.js), so
// they are still on the card when candidates run and count with the baseline.
function sindriResidentMb() {
  const db = getDb();
  let mb = 0;
  for (const rt of supervisor.listResident()) {
    if (rt.companion) continue;
    const row = db.prepare('SELECT vram_actual_mb FROM runs WHERE id = ?').get(rt.runId);
    if (row && row.vram_actual_mb) mb += row.vram_actual_mb;
  }
  return mb;
}

// --- apply / revert (S3 — winner persists only on an explicit click) -----------------

// Apply a measured config to the profile. Defaults to the winner; any OTHER
// candidate of the same sweep can be named explicitly.
//
// The named-candidate path exists for the near-miss case (2026-08-21): the wall
// is a hard line and rejects a candidate that is over it by any amount, but a
// miss smaller than the run-to-run movement in the foreign-VRAM baseline is not
// evidence the config does not fit — and sweep 270 discarded a 24% gain for
// 41 MB. Choosing it is the user's call to make deliberately, per candidate,
// with the overshoot stated. Nothing auto-applies (FD-4 intact), and the undo is
// the same prior_args_json round-trip the winner path uses.
async function applySweep(sweepId, runId = null) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM sweeps WHERE id = ?').get(sweepId);
  if (!row) return { ok: false, reason: 'no-such-sweep' };
  if (row.status !== 'done') return { ok: false, reason: 'no-winner' };

  let results;
  try { results = row.result_json ? JSON.parse(row.result_json) : null; } catch { results = null; }

  let targetRunId = row.winner_run_id;
  if (runId != null && runId !== row.winner_run_id) {
    // Only a candidate OF THIS SWEEP. Without this an arbitrary run id from
    // anywhere in the history could be written into a profile.
    const cand = results ? results.find((c) => c.runId === runId) : null;
    if (!cand) return { ok: false, reason: 'not-a-candidate', message: 'that run is not a candidate of this sweep' };
    if (cand.tokS == null) return { ok: false, reason: 'candidate-unmeasured', message: 'that candidate never produced a throughput measurement' };
    targetRunId = runId;
  }
  if (!targetRunId) return { ok: false, reason: 'no-winner' };

  const run = db.prepare('SELECT args_json FROM runs WHERE id = ?').get(targetRunId);
  if (!run || !run.args_json) return { ok: false, reason: 'winner-run-missing' };
  const value = JSON.parse(run.args_json)[row.knob_flag];
  if (value === undefined) return { ok: false, reason: 'winner-args-missing-knob' };
  const shape = profiles.getProfile(row.profile_id);
  if (!shape) return { ok: false, reason: 'profile-deleted' };

  // Draft-dimension winners (§9.5 SD-5) carry their exact flag delta in the
  // stored candidate row — replay it, don't guess. A baseline winner has no
  // patch/drop and behaves exactly as before; pre-v3.1 sweeps have neither.
  let draftPatch = {};
  let draftDrop = [];
  const appliedCand = results ? results.find((c) => c.runId === targetRunId) : null;
  if (appliedCand) {
    draftPatch = appliedCand.patch || {};
    draftDrop = appliedCand.drop || [];
  }
  const nextArgs = { ...shape.args, [row.knob_flag]: value, ...draftPatch };
  for (const f of draftDrop) delete nextArgs[f];

  db.prepare('UPDATE sweeps SET prior_args_json = ?, applied_at = ?, applied_run_id = ? WHERE id = ?')
    .run(JSON.stringify(shape.args), nowIso(), targetRunId, sweepId);
  // Full round-trip through saveProfile so quant/ctx/hardware columns stay
  // coherent. If the user edited the profile after the sweep, the knob
  // overwrites and the rest of their edits are preserved.
  const saved = await profiles.saveProfileFrom(shape, { args: nextArgs });
  // saveProfile reports failure instead of throwing (2026-07-27). Un-stamp the
  // sweep rather than leave it marked applied against an unchanged profile.
  if (!saved.ok) {
    db.prepare('UPDATE sweeps SET applied_at = NULL, applied_run_id = NULL WHERE id = ?').run(sweepId);
    return { ok: false, reason: saved.reason, message: saved.message };
  }
  return { ok: true, profileId: shape.id, knob: row.knob_flag, value, runId: targetRunId };
}

async function revertSweep(sweepId) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM sweeps WHERE id = ?').get(sweepId);
  if (!row) return { ok: false, reason: 'no-such-sweep' };
  if (!row.applied_at || !row.prior_args_json) return { ok: false, reason: 'not-applied' };
  const shape = profiles.getProfile(row.profile_id);
  if (!shape) return { ok: false, reason: 'profile-deleted' };
  const reverted = await profiles.saveProfileFrom(shape, { args: JSON.parse(row.prior_args_json) });
  // Keep applied_at stamped if the restore failed — clearing it would claim an
  // undo that never happened.
  if (!reverted.ok) return { ok: false, reason: reverted.reason, message: reverted.message };
  db.prepare('UPDATE sweeps SET applied_at = NULL, applied_run_id = NULL WHERE id = ?').run(sweepId);
  return { ok: true };
}

function listSweeps(profileId = null) {
  const db = getDb();
  // The context a past sweep ran at is not on the sweeps row for a standalone
  // sweep (ctx_tier is only set by v3 queue tier jobs), but every candidate
  // froze its args at spawn (schema v3) — so read it from the first run. This
  // is the same "runs.args_json is the record of what actually launched"
  // principle the frontier's Drafting column already relies on.
  const CTX_SUBQUERY = `(SELECT json_extract(r.args_json, '$."--ctx-size"')
                           FROM runs r
                          WHERE r.sweep_id = sweeps.id AND r.args_json IS NOT NULL
                          ORDER BY r.id LIMIT 1) AS ctx_ran`;
  const rows = profileId
    ? db.prepare(`SELECT *, ${CTX_SUBQUERY} FROM sweeps WHERE profile_id = ? ORDER BY id DESC LIMIT 20`).all(profileId)
    : db.prepare(`SELECT *, ${CTX_SUBQUERY} FROM sweeps ORDER BY id DESC LIMIT 20`).all();
  const bandMb = sweepLimits().marginalBandMb;
  return rows.map((r) => shapeSweep(r, bandMb));
}

// The IPC shape of a sweeps row (camelCase, JSON columns parsed, the near-miss
// judged here — the renderer used to re-derive it with its own constants).
function shapeSweep(r, bandMb) {
  const raw = safeJsonParse(r.result_json, null, `sweep ${r.id} result_json`);
  // Rows stored before overByMb/marginal existed get them the same way a live
  // sweep computes them, so history is labelled consistently.
  const results = Array.isArray(raw) ? raw.map((c) => {
    const m = marginOf(c, r.wall_mb, bandMb);
    return m ? { ...c, overByMb: m.overByMb, marginal: m.marginal } : c;
  }) : raw;
  return {
    id: r.id, profileId: r.profile_id, knob: r.knob_flag, status: r.status,
    mode: r.mode || 'sweep', startedAt: r.started_at, endedAt: r.ended_at,
    winnerRunId: r.winner_run_id, wallMb: r.wall_mb, baselineMb: r.baseline_mb,
    queueId: r.queue_id != null ? r.queue_id : null, ctxTier: r.ctx_tier != null ? r.ctx_tier : null,
    note: r.note || null,
    priorState: safeJsonParse(r.prior_state_json, null, `sweep ${r.id} prior_state_json`),
    results,
    applied: !!r.applied_at, appliedAt: r.applied_at || null,
    // Which candidate. An apply used to be the winner by construction; a
    // near-miss can now be chosen deliberately, so "applied" needs a subject.
    appliedRunId: r.applied_run_id != null ? r.applied_run_id : null,
    // ctx_tier wins when the queue set one; otherwise what the runs actually used.
    ctx: r.ctx_tier != null ? r.ctx_tier : (r.ctx_ran != null ? Number(r.ctx_ran) : null),
    marginalBandMb: bandMb,
    // One length per sweep; a row stored before the stamp existed is 128.
    genTokens: (Array.isArray(results) && results.length && results[0].genTokens) || N_PREDICT,
    nearMiss: nearMissOf(results, r.wall_mb, bandMb),
    // The tie behind the stored winner, judged here like the near miss. The
    // headroom direction is the knob's (knobForProfile).
    tie: r.winner_run_id && Array.isArray(results)
      ? tieOf(results, { moreVramDir: r.knob_flag === '--n-cpu-moe' ? -1 : +1 }) : null,
  };
}

// --- lifecycle ----------------------------------------------------------------------

// Boot reconcile: a hard crash mid-sweep leaves status='running' and possibly a
// disabled proxy. Children died with the Job Objects; put the settings right and
// mark the row. The user's model is deliberately NOT auto-restarted at boot —
// Sindri never auto-launches servers on startup.
function reconcileSweeps() {
  const db = getDb();
  const stale = db.prepare("SELECT * FROM sweeps WHERE status = 'running'").all();
  for (const row of stale) {
    db.prepare("UPDATE sweeps SET status = 'failed', ended_at = ?, note = ? WHERE id = ?")
      .run(nowIso(), 'interrupted', row.id);
    residency.restoreProxyFromRow(row.prior_state_json, `sweep ${row.id} reconcile`);
  }
  return stale.length;
}

// Clean-quit path: children are stopped by before-quit -> supervisor.stopAll;
// this puts the proxy setting right and marks the row so it doesn't read as
// 'interrupted' next boot. Synchronous by design — quit is in progress.
function onAppQuit() {
  if (!current || SWEEP_TERMINAL_STATES.includes(current.state)) return;
  current.aborted = true;
  current.quitting = true;
  current.abortController.abort();
  try {
    const db = getDb();
    db.prepare("UPDATE sweeps SET status = 'cancelled', ended_at = ?, note = ? WHERE id = ? AND status = 'running'")
      .run(nowIso(), 'app-quit', current.sweepId);
    residency.restoreProxy(current.priorState, { settingOnly: true }); // no listener at quit
  } catch (e) { console.error('sweep quit cleanup failed:', e); }
}

// `reconcile: false` registers the handlers WITHOUT the boot reconcile. Read-only
// tooling (ui-shot) attaches to the real database while the app may be running,
// and reconcileSweeps() closes anything still marked 'running' — a screenshot
// must never mark the user's live sweep interrupted.
function registerSweep(windowGetter, { reconcile = true } = {}) {
  setWindowGetter(windowGetter);
  if (reconcile) {
    try {
      const n = reconcileSweeps();
      if (n) console.log(`sweep reconcile: ${n} interrupted sweep(s) closed`);
    } catch (e) { console.error('sweep reconcile failed:', e); }
  }

  handle('sweep:plan', (e, profileId, opts) => planSweep(profileId, undefined, opts || {}));
  handle('sweep:start', async (e, profileId, opts) => {
    const r = await startSweep(profileId, opts || {});
    // Plain data only over IPC (no promises/context in the reply).
    return { ok: r.ok, sweepId: r.sweepId, reason: r.reason, message: r.message, foreignMb: r.foreignMb, thresholdMb: r.thresholdMb, allowedForeign: !!r.allowedForeign };
  });
  // opts gained 2026-08-28 ({ allowForeign }). A main process older than the
  // renderer drops it and refuses again — a visible refusal, not a silent
  // success, so no version check is needed here (lesson #25's safe direction).
  handle('sweep:test', async (e, profileId, opts) => {
    const r = await testProfile(profileId, undefined, opts || {});
    return { ok: r.ok, sweepId: r.sweepId, reason: r.reason, message: r.message, foreignMb: r.foreignMb, thresholdMb: r.thresholdMb, allowedForeign: !!r.allowedForeign };
  });
  handle('sweep:cancel', () => cancelSweep());
  handle('sweep:status', () => progressPayload());
  handle('sweep:apply', (e, sweepId, runId) => applySweep(sweepId, runId == null ? null : runId));
  handle('sweep:revert', (e, sweepId) => revertSweep(sweepId));
  handle('sweep:list', (e, profileId) => listSweeps(profileId || null));
}

// waitForSweepEnd: smokes await the driver loop; never crosses IPC.
function waitForSweepEnd() { return loopPromise || Promise.resolve(); }

module.exports = {
  registerSweep, startSweep, testProfile, cancelSweep, planSweep, applySweep, revertSweep,
  onAppQuit, progressPayload, waitForSweepEnd, isStarting, SWEEP_TERMINAL_STATES,
  foreignVramMb, // the queue's plan preview reads the same figure the gate does (2026-08-28)
  // pure search functions. The s2 gate imports knobForProfile and
  // currentKnobValue; the rest are exported for scratch replay scripts (replay a
  // stored result_json through the search) and have no importer in the app or
  // the gates.
  knobForProfile, currentKnobValue, feasibleBoundary, pickCoarse, pickRefine, chooseWinner,
  chooseRefinePivot, nextTowardWall,
  marginOf, nearMissOf, tieOf, // near-miss and tie labelling, judged here since 2026-09-05 / 2026-09-07
  TIE_BAND_PLAIN, TIE_BAND_DRAFTING, CONFIRM_MAX, noiseBandOf, // the noise floor (s2)
  listSweeps, // the stored-row shape (tie, near miss) — the s2 gate reads it back
  defaultDeps,
};
