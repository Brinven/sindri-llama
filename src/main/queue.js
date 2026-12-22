'use strict';
// v3 overnight frontier sweep (PRD §9.4, milestones F1-F4). A time-budgeted
// queue of (profile × context tier) jobs over the EXISTING v2 sweep engine —
// this module never spawns anything itself; it asks sweep.js, which asks the
// supervisor (PD-4 spirit). Coordinate descent, never a grid (FD-1):
//   tier jobs   — the v2 offload sweep at each context tier (inner loop)
//   kv jobs     — q8_0 KV-cache variant, ONLY where the estimator says it
//                 changes feasibility (FD-5), always quality-labelled
//   polish jobs — thread ladder on CPU-offloaded winners only (FD-6)
// Snapshot/restore wraps the QUEUE, not each job (FD-8); the foreign-VRAM gate
// re-runs per job inside startSweep. Nothing auto-applies (FD-4).

const { handle } = require('./ipc-handle');
const { SETTINGS, SETTING_DEFAULTS } = require('./shared/settings-keys.js');
const { DEFAULT_TIERS, DEFAULT_MIN_TIER, MAX_TIER, tierLabel } = require('./shared/tiers.js');
const { draftModelPathOf } = require('./shared/draft-flag.js');

const { getDb, getSettingNum, safeJsonParse } = require('./db');
const residency = require('./residency');
const { readHold, heldMessage } = require('./hold-state');
const profiles = require('./profiles');
const sweep = require('./sweep');
const hardware = require('./hardware');
const { getModelMeta } = require('./gguf-meta');
const { estimateWithObservations } = require('./kv-observations');
const { send, setWindowGetter } = require('./ipc-send');
const { nowIso, sleep, appendNote } = require('./util');

let qcur = null;       // the one live/last queue (one at a time)
let loopPromise = null;

// The ladder (FD-2) — DEFAULT_TIERS / DEFAULT_MIN_TIER / MAX_TIER / tierLabel
// live in shared/tiers.js so the Overnight page's choices and this runner
// cannot drift apart (2026-09-05).
const FOREIGN_RETRY_MS = 60_000;                   // one retry per job before giving up (overnight robustness)
const POLISH_GAIN = 1.02;                          // a thread rec must beat the base by >2% (noise floor)

// A queue in one of these owns the card. The proxy's unload endpoint reads
// this list instead of keeping its own copy (2026-09-05).
const QUEUE_RUNNING_STATES = ['snapshotting', 'running', 'restoring'];

// --- pure decision functions (exported for the f-series gates) --------------------

// FD-2: resolve a tier ladder against the model's trained context. Requested
// tiers are clamped to trained max, floored at minTier, deduped, ascending.
// trained == null (no metadata value) -> no clamp, requested values stand.
function resolveTiers(meta, requested, minTier = DEFAULT_MIN_TIER) {
  const trained = meta && Number.isFinite(meta.trainedCtx) && meta.trainedCtx > 0 ? meta.trainedCtx : null;
  const base = Array.isArray(requested) && requested.length
    ? requested.map(Number).filter((t) => Number.isFinite(t) && t > 0)
    : [...DEFAULT_TIERS, ...(trained ? [trained] : [])];
  // "max" (MAX_TIER) means the model's trained context. Without a trained
  // figure it cannot be resolved and must never reach llama-server as a
  // literal `-c 999999999` — it is dropped and reported (2026-09-05; before
  // this it survived the clamp untouched whenever the metadata lacked one).
  const unresolved = trained ? [] : [...new Set(base.filter((t) => t === MAX_TIER))];
  const usable = trained ? base : base.filter((t) => t !== MAX_TIER);
  const clamped = usable.map((t) => (trained ? Math.min(t, trained) : t));
  const kept = [...new Set(clamped.filter((t) => t >= minTier))].sort((a, b) => a - b);
  const dropped = [...new Set(clamped.filter((t) => t < minTier))];
  return { tiers: kept, dropped, trained, unresolved };
}

// FD-5: is a q8_0 KV variant worth measuring at this tier? Only when the
// estimator says quantized KV changes FEASIBILITY (deeper offload reachable, or
// f16 does not fit at all). Otherwise it is pruned — and the pruning is recorded,
// never silent.
function kvDecision({ meta, args, wallMb, baselineMb, predict }) {
  const k = args['--cache-type-k'], v = args['--cache-type-v'];
  if ((k && k !== 'f16') || (v && v !== 'f16')) {
    return { run: false, reason: 'already-quantized' };
  }
  const knobInfo = sweep.knobForProfile(meta);
  const [lo, hi] = knobInfo.domain;
  const budgetMb = baselineMb != null ? wallMb - baselineMb : wallMb;
  const bound = (a) => {
    const predicted = new Map();
    for (let kk = lo; kk <= hi; kk++) {
      const est = predict({ meta, args: { ...a, [knobInfo.flag]: String(kk) }, vramTotalMb: null });
      // planMb, not the total shown: the estimator's plainComputeMb says why.
      predicted.set(kk, est && est.ok ? (est.planMb != null ? est.planMb : est.totalMb) : null);
    }
    return sweep.feasibleBoundary(predicted, budgetMb, knobInfo);
  };
  const bF16 = bound(args);
  const bQ8 = bound({ ...args, '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0' });
  if (bF16 == null && bQ8 != null) return { run: true, reason: 'f16-wont-fit' };
  if (bF16 != null && bQ8 != null && (bQ8 - bF16) * knobInfo.moreVramDir >= 1) {
    return { run: true, reason: 'deeper-offload', f16Boundary: bF16, q8Boundary: bQ8 };
  }
  return { run: false, reason: bQ8 == null ? 'q8-wont-fit-either' : 'no-feasibility-change' };
}

// FD-6: does this winning config leave real per-token work on the CPU?
function needsThreadsPolish(meta, winnerArgs) {
  if (meta.isMoE) return Number(winnerArgs['--n-cpu-moe'] || 0) > 0;
  const n = Number(winnerArgs['--n-gpu-layers']);
  return Number.isFinite(n) && n < meta.numLayers + 1;
}

// --- queue state ------------------------------------------------------------------


function statusPayload() {
  if (!qcur) return { state: 'idle' };
  return {
    queueId: qcur.queueId, state: qcur.state,
    budgetMin: qcur.budgetMin, deadline: qcur.deadline,
    startedAt: qcur.startedAt, endedAt: qcur.endedAt || null,
    note: qcur.note || null, error: qcur.error || null,
    allowForeign: !!qcur.allowForeign,
    jobs: qcur.jobs.map((j) => ({
      idx: j.idx, kind: j.kind, profileId: j.profileId, profileName: j.profileName,
      tier: j.tier, tierLabel: tierLabel(j.tier), kv: j.kv, threads: j.threads,
      status: j.status, sweepId: j.sweepId || null, note: j.note || null,
      winner: j.winner || null,
    })),
    // Annotated on the way out, not stored: keeps report_json the plain
    // convenience snapshot PRD §9.4 describes, and keeps the live view and the
    // history view answering the drafting question the same way.
    report: qcur.report ? annotateReport(JSON.parse(JSON.stringify(qcur.report))) : null,
  };
}

function pushStatus() { send('queue:progress', statusPayload()); }

function persistReport() {
  if (!qcur) return;
  try {
    getDb().prepare('UPDATE sweep_queues SET report_json = ? WHERE id = ?')
      .run(JSON.stringify(qcur.report || null), qcur.queueId);
  } catch (e) { console.error('queue report persist failed:', e); }
}

// The frontier report, regenerated from job state after every completion so a
// crash mid-night keeps everything finished so far (FD-8).
function buildReport(q) {
  const models = [];
  for (const pid of [...new Set(q.jobs.map((j) => j.profileId))]) {
    const pJobs = q.jobs.filter((j) => j.profileId === pid);
    const rows = [];
    for (const tier of [...new Set(pJobs.map((j) => j.tier))]) {
      const base = pJobs.find((j) => j.kind === 'tier' && j.tier === tier) || null;
      const kv = pJobs.find((j) => j.kind === 'kv' && j.tier === tier) || null;
      const polishes = pJobs.filter((j) => j.kind === 'polish' && j.tier === tier && j.status === 'done');
      if (!base) continue;
      const cands = [base, kv].filter((j) => j && j.winner);
      const best = cands.length
        ? cands.reduce((a, b) => ((b.winner.tokS || 0) > (a.winner.tokS || 0) ? b : a))
        : null;
      const bestPolish = polishes.filter((j) => j.winner && j.winner.tokS != null)
        .reduce((a, b) => (a == null || b.winner.tokS > a.winner.tokS ? b : a), null);
      const threadsRec = best && bestPolish && bestPolish.winner.tokS > (best.winner.tokS || 0) * POLISH_GAIN
        ? { threads: bestPolish.threads, tokS: bestPolish.winner.tokS, sweepId: bestPolish.sweepId }
        : null;
      rows.push({
        tier, tierLabel: tierLabel(tier),
        status: base.status, note: base.note || null, sweepId: base.sweepId || null,
        // Ran beside a foreign VRAM tenant (2026-08-28) — a flag, so the page
        // does not have to parse the note.
        besideForeign: !!(base.note && /beside-foreign ~\d+ MB/.test(base.note)),
        winner: base.winner || null,
        kv: kv
          ? { status: kv.status, sweepId: kv.sweepId || null, winner: kv.winner || null, note: kv.note || null, quality: 'quantized KV cache — small quality cost' }
          : (base.kvNote ? { status: 'pruned', note: base.kvNote } : null),
        bestVariant: best ? (best.kind === 'kv' ? 'kv-q8' : 'base') : null,
        bestTokS: best ? best.winner.tokS : null,
        bestSweepId: best ? best.sweepId : null,
        threadsRec,
        polishChecked: polishes.length > 0,
      });
    }
    models.push({ profileId: pid, name: pJobs[0].profileName, rows });
  }
  // Beside a foreign tenant (2026-08-28): derived from what the sweeps actually
  // recorded, not from the checkbox — a queue allowed to run beside a tenant
  // that never showed up ran on an empty card and says nothing.
  const beside = q.jobs.filter((j) => j.note && /beside-foreign ~\d+ MB/.test(j.note));
  const besideMax = beside.length
    ? Math.max(...beside.map((j) => Number((j.note.match(/beside-foreign ~(\d+) MB/) || [])[1] || 0)))
    : null;
  return {
    models,
    driftCaveat: 'cross-sweep thermal drift ~4% — configs are compared within a tier; tier-to-tier numbers carry this noise',
    foreignCaveat: beside.length
      ? `${beside.length} of ${q.jobs.length} sweeps ran beside VRAM held outside Sindri (up to ~${besideMax.toLocaleString()} MB — see each row's note). Every such winner is the fastest config that fits BESIDE that app; numbers are noisier if it was actively using the GPU.`
      : null,
  };
}

// --- queue driver -----------------------------------------------------------------

async function startQueue(spec, deps = sweep.defaultDeps) {
  if (qcur && QUEUE_RUNNING_STATES.includes(qcur.state)) {
    return { ok: false, reason: 'queue-active', message: 'a queue is already running' };
  }
  const sw = sweep.progressPayload();
  if (sweep.isStarting() || (sw.state !== 'idle' && !sweep.SWEEP_TERMINAL_STATES.includes(sw.state))) {
    return { ok: false, reason: 'sweep-active', message: 'a sweep is already running — cancel it or let it finish' };
  }
  const held = readHold();
  if (held) return { ok: false, reason: 'held', message: heldMessage(held) };

  const db = getDb();
  const minTier = Number.isFinite(Number(spec.minTier)) ? Number(spec.minTier) : DEFAULT_MIN_TIER;
  const budgetMin = Number(spec.budgetMin) > 0 ? Number(spec.budgetMin) : getSettingNum(SETTINGS.sweepQueueBudgetMin, SETTING_DEFAULTS.sweepQueueBudgetMin);

  const jobs = [];
  for (const item of spec.items || []) {
    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(item.profileId);
    if (!profile) return { ok: false, reason: 'no-such-profile', message: `profile ${item.profileId} not found` };
    const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
    if (!meta) return { ok: false, reason: 'no-model-meta', message: `${profile.name}: model metadata unreadable` };
    const resolved = item.tiers === null || item.tiers === undefined
      ? null // F1 shape: sweep at the profile's own context, no patch
      : resolveTiers(meta, item.tiers, minTier);
    const tiers = resolved ? resolved.tiers : [null];
    if (!tiers.length) {
      // FD-2 (2026-08-26): a model whose trained context cannot reach the floor
      // does not fit — one row in the morning report says so, and the
      // queue moves on. It used to refuse the WHOLE queue for one small model.
      const shown = resolved.trained || (resolved.dropped.length ? Math.max(...resolved.dropped) : null);
      jobs.push({
        idx: jobs.length, kind: 'tier', profileId: profile.id, profileName: profile.name,
        tier: shown, kv: null, threads: null, candidates: null,
        status: 'below-floor', sweepId: null, winner: null, retried: false,
        note: `trained context ${resolved.trained ? resolved.trained.toLocaleString() : 'unknown'} cannot reach the ${tierLabel(minTier)} floor — not measured`,
      });
      continue;
    }
    for (const tier of tiers) {
      jobs.push({
        idx: jobs.length, kind: 'tier', profileId: profile.id, profileName: profile.name,
        tier, kv: null, threads: null, candidates: item.candidates || null,
        status: 'pending', sweepId: null, winner: null, note: null, retried: false,
      });
    }
  }
  if (!jobs.length) return { ok: false, reason: 'empty-queue' };

  const ins = db.prepare(`
    INSERT INTO sweep_queues (created_at, status, budget_min) VALUES (?, 'running', ?)
  `).run(nowIso(), budgetMin);

  qcur = {
    queueId: ins.lastInsertRowid,
    jobs, budgetMin, minTier,
    kvEnabled: spec.kv !== false,        // F3 dimension on by default
    polishEnabled: spec.polish !== false, // F4 dimension on by default
    // Beside a foreign VRAM tenant (2026-08-28): FD-8's per-job regate still
    // MEASURES the tenant; with the override it records instead of refusing.
    allowForeign: !!spec.allowForeign,
    // Unload companions too (2026-10-17): the queue's one snapshot owns them.
    unloadCompanions: !!spec.unloadCompanions,
    deadline: Date.now() + budgetMin * 60_000,
    startedAt: nowIso(), endedAt: null,
    state: 'snapshotting', aborted: false, quitting: false,
    priorState: null, note: null, error: null, report: null,
    kvEvaluated: new Set(), polishEvaluated: new Set(),
  };
  pushStatus();

  loopPromise = runQueueLoop(qcur, deps).catch((e) => {
    console.error('queue loop escaped:', e);
  });
  return { ok: true, queueId: qcur.queueId };
}

function winnerFromSweepRow(row) {
  if (!row || !row.winner_run_id || !row.result_json) return null;
  try {
    const c = JSON.parse(row.result_json).find((x) => x.runId === row.winner_run_id);
    return c ? { k: c.k, tokS: c.tokS, vramPeakMb: c.vramPeakMb, runId: c.runId } : null;
  } catch { return null; }
}

// The generation length a sweep ran at (256 when it measured drafting, 128
// otherwise — sweep.js). A KV or polish job is scored against its tier's
// winner, so it runs at the tier's length, whatever its own args would pick.
function genTokensOfSweepRow(row) {
  try {
    const c = JSON.parse((row && row.result_json) || '[]');
    return (Array.isArray(c) && c.length && c[0].genTokens) || null;
  } catch { return null; }
}

function winnerRunArgs(row) {
  if (!row || !row.winner_run_id) return null;
  const run = getDb().prepare('SELECT args_json FROM runs WHERE id = ?').get(row.winner_run_id);
  return run && run.args_json ? JSON.parse(run.args_json) : null;
}

// FD-5: once a profile's tier jobs are all terminal, decide q8_0 variants.
function appendKvJobs(q, profileId, deps) {
  if (!q.kvEnabled || q.kvEvaluated.has(profileId)) return;
  q.kvEvaluated.add(profileId);
  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  const meta = profile && profile.model_path ? getModelMeta(profile.model_path) : null;
  if (!meta) return;
  const profileArgs = JSON.parse(profile.args_json || '{}');
  for (const job of q.jobs.filter((j) => j.kind === 'tier' && j.profileId === profileId)) {
    if (job.status !== 'done' || !job.winner || !job.sweepId) continue;
    const srow = db.prepare('SELECT wall_mb, baseline_mb FROM sweeps WHERE id = ?').get(job.sweepId);
    if (!srow || srow.wall_mb == null) continue;
    const args = job.tier != null ? { ...profileArgs, '--ctx-size': String(job.tier) } : profileArgs;
    const decision = kvDecision({
      meta, args, wallMb: srow.wall_mb, baselineMb: srow.baseline_mb,
      predict: deps.predict || ((input) => estimateWithObservations(input)),
    });
    if (decision.run) {
      q.jobs.push({
        idx: q.jobs.length, kind: 'kv', profileId, profileName: job.profileName,
        tier: job.tier, kv: 'q8_0', threads: null, candidates: job.candidates,
        genTokens: job.genTokens || null,
        status: 'pending', sweepId: null, winner: null, note: decision.reason, retried: false,
      });
    } else {
      job.kvNote = decision.reason; // pruning is recorded, never silent (FD-5)
    }
  }
}

// FD-6: once tier + kv jobs are terminal, polish CPU-offloaded winners.
async function appendPolishJobs(q, profileId) {
  if (!q.polishEnabled || q.polishEvaluated.has(profileId)) return;
  q.polishEvaluated.add(profileId);
  const db = getDb();
  const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
  const meta = profile && profile.model_path ? getModelMeta(profile.model_path) : null;
  if (!meta) return;
  const cores = await hardware.physicalCoreCount();
  for (const tier of [...new Set(q.jobs.filter((j) => j.profileId === profileId && j.kind === 'tier').map((j) => j.tier))]) {
    const variants = q.jobs.filter((j) => j.profileId === profileId && j.tier === tier
      && ['tier', 'kv'].includes(j.kind) && j.status === 'done' && j.winner);
    if (!variants.length) continue;
    const best = variants.reduce((a, b) => ((b.winner.tokS || 0) > (a.winner.tokS || 0) ? b : a));
    const row = db.prepare('SELECT * FROM sweeps WHERE id = ?').get(best.sweepId);
    const wArgs = winnerRunArgs(row);
    if (!wArgs || !needsThreadsPolish(meta, wArgs)) continue; // full-GPU winners skip — the F4 proof
    const currentT = wArgs['--threads'] != null ? Number(wArgs['--threads']) : null;
    const ladder = [...new Set([cores, Math.max(1, cores - 1)])].filter((t) => t !== currentT);
    for (const t of ladder) {
      q.jobs.push({
        idx: q.jobs.length, kind: 'polish', profileId, profileName: best.profileName,
        tier, kv: best.kind === 'kv' ? 'q8_0' : null, threads: t,
        candidates: [best.winner.k], // one candidate: re-measure the winner at this thread count
        genTokens: best.genTokens || null,
        status: 'pending', sweepId: null, winner: null, note: null, retried: false,
      });
    }
  }
}

// The args a job lays over its profile for every candidate: the tier's
// context, the KV variant's cache types, the polish's thread count.
function jobArgsPatch(job) {
  const argsPatch = {};
  if (job.tier != null) argsPatch['--ctx-size'] = String(job.tier);
  if (job.kv) { argsPatch['--cache-type-k'] = job.kv; argsPatch['--cache-type-v'] = job.kv; }
  if (job.threads != null) argsPatch['--threads'] = String(job.threads);
  return argsPatch;
}

// The wall-clock budget, checked BETWEEN jobs and never mid-candidate (FD-3).
// Past it, everything still pending is marked and the loop stops; partial
// results are results.
function budgetExhausted(q, i) {
  if (Date.now() <= q.deadline) return false;
  for (const j of q.jobs.slice(i)) if (j.status === 'pending') j.status = 'budget-exhausted';
  q.note = 'budget-exhausted';
  return true;
}

// What the job became, read off the sweep row the engine wrote — so the
// queue's view of a job and the Sweep page's view of its sweep agree.
function settleJob(q, job, row) {
  job.note = row ? row.note : 'sweep row missing';
  if (row && row.status === 'done') {
    job.winner = winnerFromSweepRow(row);
    job.genTokens = genTokensOfSweepRow(row);
    job.status = row.note && row.note.includes('queue-budget')
      ? 'budget-exhausted' // partial — winner (if any) still stands
      : (job.winner ? 'done' : 'no-winner');
    if (job.status === 'budget-exhausted' && job.winner) job.status = 'done';
  } else if (row && row.status === 'failed') {
    job.status = row.note === 'nothing-fits' ? 'wont-fit' : 'failed';
  } else {
    job.status = 'cancelled';
    if (row && row.note === 'preempted-by-user') {
      q.aborted = true; q.note = 'preempted-by-user'; // user launched something — user wins
    }
  }
}

// One job: start its sweep, wait for the engine, read the row back. Returns
// 'retry' when the job is to be run again in place (the foreign-VRAM regate,
// once), 'failed' when the sweep refused to start, 'settled' otherwise.
async function runJob(q, job, deps, db) {
  job.status = 'running'; pushStatus();
  const res = await sweep.startSweep(job.profileId, {
    argsPatch: jobArgsPatch(job), deadline: q.deadline, managed: true,
    queueId: q.queueId, ctxTier: job.tier,
    candidates: job.candidates || undefined,
    allowForeign: !!q.allowForeign,
    // Draft dimension (§9.5) runs on tier jobs only: kv variants and thread
    // polishes are refinements of a tier's winner, and re-measuring drafting
    // inside each would multiply the night for no new information.
    draftDim: job.kind === 'tier',
    genTokens: job.genTokens || undefined,
  }, deps);

  if (!res.ok) {
    // FD-8: the per-job foreign-VRAM regate lives inside startSweep. A
    // nightly scheduled task may hold VRAM transiently — retry once, then
    // record and MOVE ON; one bad hour must not kill the night.
    if (res.reason === 'foreign-vram' && !job.retried) {
      job.retried = true; job.status = 'pending'; job.note = 'foreign-vram — retrying in 60s';
      pushStatus();
      await sleep(FOREIGN_RETRY_MS);
      return 'retry';
    }
    job.status = 'failed';
    job.note = res.message || res.reason;
    return 'failed';
  }

  job.sweepId = res.sweepId;
  // The queue was cancelled while this sweep was being started: cancelSweep
  // found none to cancel then (3.5.4, B14).
  if (q.aborted) sweep.cancelSweep();
  await sweep.waitForSweepEnd();
  settleJob(q, job, db.prepare('SELECT * FROM sweeps WHERE id = ?').get(res.sweepId));
  return 'settled';
}

// Dynamic coordinate descent (FD-1): KV variants once a profile's tiers
// settle, thread polish once its tiers + KV settle.
async function advanceDescent(q, profileId, deps) {
  const pending = (kind) => q.jobs.some((j) => j.profileId === profileId && j.kind === kind && ['pending', 'running'].includes(j.status));
  if (!pending('tier')) appendKvJobs(q, profileId, deps);
  if (!pending('tier') && !pending('kv')) await appendPolishJobs(q, profileId);
}

// After every job: the report regenerated, persisted, pushed — so a crash
// mid-night keeps everything finished so far (FD-8).
function publishReport(q) {
  q.report = buildReport(q); persistReport(); pushStatus();
}

// RESTORE — queue-level, every exit path (FD-8) — then the row.
async function closeQueue(q, db, outcome) {
  q.state = 'restoring'; pushStatus();
  const restoreFailed = await residency.restoreSnapshot(q.priorState, { quitting: q.quitting });
  if (restoreFailed) q.note = appendNote(q.note, restoreFailed);
  q.endedAt = nowIso();
  q.state = outcome;
  q.report = buildReport(q);
  try {
    db.prepare('UPDATE sweep_queues SET status = ?, ended_at = ?, report_json = ? WHERE id = ?')
      .run(outcome, q.endedAt, JSON.stringify(q.report), q.queueId);
  } catch (e3) { console.error('queue persist failed:', e3); }
  pushStatus();
}

// snapshot → one job at a time (budget between jobs, descent after each) →
// restore + persist on EVERY exit path. One function per concern since
// session 8 (2026-09-06); same order of status pushes, report writes and
// row writes as the one body before.
async function runQueueLoop(q, deps) {
  const db = getDb();
  let outcome = 'done';
  try {
    // SNAPSHOT — queue-level (FD-8): record and clear once, restore once at the end.
    q.state = 'snapshotting'; pushStatus();
    await residency.takeSnapshot({
      stopReason: 'queue-snapshot',
      includeCompanions: !!q.unloadCompanions,
      // Known here before the teardown, as in the sweep (3.5.4, B14).
      persist: (prior) => {
        q.priorState = prior;
        db.prepare('UPDATE sweep_queues SET prior_state_json = ? WHERE id = ?').run(JSON.stringify(prior), q.queueId);
      },
    });

    q.state = 'running'; pushStatus();

    let i = 0;
    while (i < q.jobs.length) {
      const job = q.jobs[i];
      if (q.aborted) break;
      if (budgetExhausted(q, i)) break;
      if (job.status !== 'pending') { i++; continue; }

      const r = await runJob(q, job, deps, db);
      if (r === 'retry') continue;
      if (r === 'settled') await advanceDescent(q, job.profileId, deps);
      publishReport(q);
      i++;
    }

    if (q.aborted) {
      outcome = 'cancelled';
      for (const j of q.jobs) if (j.status === 'pending') j.status = 'cancelled';
    }
  } catch (e) {
    outcome = 'failed';
    q.error = e.message;
    console.error('queue failed:', e);
  } finally {
    await closeQueue(q, db, outcome);
  }
}

function cancelQueue() {
  if (!qcur || !QUEUE_RUNNING_STATES.includes(qcur.state)) return { ok: false, reason: 'not-running' };
  qcur.aborted = true;
  sweep.cancelSweep(); // no-op if between jobs
  return { ok: true };
}

// --- plan preview (UI, read-only) --------------------------------------------------

async function planQueue(spec) {
  const db = getDb();
  const minTier = Number.isFinite(Number(spec.minTier)) ? Number(spec.minTier) : DEFAULT_MIN_TIER;
  const budgetMin = Number(spec.budgetMin) > 0 ? Number(spec.budgetMin) : getSettingNum(SETTINGS.sweepQueueBudgetMin, SETTING_DEFAULTS.sweepQueueBudgetMin);
  const items = [];
  let jobCount = 0;
  for (const it of spec.items || []) {
    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(it.profileId);
    if (!profile) continue;
    const meta = profile.model_path ? getModelMeta(profile.model_path) : null;
    if (!meta) { items.push({ profileId: it.profileId, name: profile.name, error: 'model metadata unreadable' }); continue; }
    const { tiers, dropped, trained, unresolved } = resolveTiers(meta, it.tiers || null, minTier);
    jobCount += tiers.length;
    // belowFloor: nothing to measure — the report will carry a `below-floor`
    // row for it rather than the queue refusing (FD-2, 2026-08-26).
    items.push({ profileId: profile.id, name: profile.name, tiers, dropped, trained, unresolved, isMoE: !!meta.isMoE, belowFloor: tiers.length === 0 });
  }
  // ~8 candidates/tier × ~45s each — an ESTIMATE for pacing, nothing more.
  const estMin = Math.round(jobCount * 8 * 0.75);
  // What the card holds outside Sindri right now — so the page can say, before
  // the night starts, whether the jobs would refuse or run beside a tenant
  // (2026-08-28). Best-effort: no nvidia-smi → null, never a throw.
  let foreignMb;
  try { foreignMb = await sweep.foreignVramMb(sweep.defaultDeps); } catch { foreignMb = null; }
  const thresholdMb = getSettingNum(SETTINGS.sweepForeignVramMb, SETTING_DEFAULTS.sweepForeignVramMb);
  return { ok: true, items, jobCount, estMin, budgetMin, minTier, foreignMb, thresholdMb };
}

// --- frontier apply (FD-7) ---------------------------------------------------------

// The keys a frontier row is allowed to write onto a profile. Everything else
// in the winner run's frozen args is the profile's own config unchanged.
const APPLY_KEYS = ['--ctx-size', '--cache-type-k', '--cache-type-v', '--threads'];

// Apply a done sweep's winner to its profile (FD-7). The patch is the knob plus
// whatever the queue varied (APPLY_KEYS), the draft-dimension delta the winner
// ran with, and an accepted threads recommendation (opts.threads), laid over the
// profile's CURRENT args so edits since the sweep survive. Same context tier as
// the profile -> in place, undoable through revertSweep ({ ok, mode: 'applied',
// profileId }); a different tier is a different profile identity (AD-5) -> a
// named duplicate "<name> @ <tier>" ({ ok, mode: 'duplicated', profileId, name }).
// Failures: { ok: false, reason: 'no-such-sweep' | 'no-winner' |
// 'profile-deleted' | 'winner-args-missing' | the save's own reason }.
async function applyFrontierRow(sweepId, opts = {}) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM sweeps WHERE id = ?').get(sweepId);
  if (!row) return { ok: false, reason: 'no-such-sweep' };
  if (row.status !== 'done' || !row.winner_run_id) return { ok: false, reason: 'no-winner' };
  const shape = profiles.getProfile(row.profile_id);
  if (!shape) return { ok: false, reason: 'profile-deleted' };
  const wArgs = winnerRunArgs(row);
  if (!wArgs || wArgs[row.knob_flag] === undefined) return { ok: false, reason: 'winner-args-missing' };

  // Patch = the knob + whatever the queue varied, applied onto the CURRENT
  // profile args so user edits since the sweep survive (v2 apply semantics).
  const patch = { [row.knob_flag]: wArgs[row.knob_flag] };
  for (const key of APPLY_KEYS) if (wArgs[key] !== undefined) patch[key] = wArgs[key];
  if (opts.threads != null) patch['--threads'] = String(opts.threads); // an accepted threadsRec

  // Draft-dimension winner (§9.5 SD-5): the stored candidate row carries the
  // exact flag delta the winner ran with — replay it. removeKeys handles the
  // draft-off winner on a profile that was drafting. Pre-v3.1 rows have
  // neither, so nothing changes for them.
  let removeKeys = [];
  try {
    const results = row.result_json ? JSON.parse(row.result_json) : null;
    const winnerCand = results ? results.find((c) => c.runId === row.winner_run_id) : null;
    if (winnerCand) {
      Object.assign(patch, winnerCand.patch || {});
      removeKeys = winnerCand.drop || [];
    }
  } catch { /* malformed result_json: apply without the draft delta, as before */ }

  const profileCtx = shape.args['--ctx-size'] != null ? Number(shape.args['--ctx-size']) : shape.ctx;
  const sameCtx = row.ctx_tier == null || Number(row.ctx_tier) === profileCtx;

  const mergeArgs = () => {
    const a = { ...shape.args, ...patch };
    for (const f of removeKeys) delete a[f];
    return a;
  };

  if (sameCtx) {
    // Same identity -> in-place, undoable via the existing revertSweep path.
    db.prepare('UPDATE sweeps SET prior_args_json = ?, applied_at = ? WHERE id = ?')
      .run(JSON.stringify(shape.args), nowIso(), sweepId);
    const saved = await profiles.saveProfileFrom(shape, { args: mergeArgs() });
    // A failed save must not report as an apply (saveProfile reports instead of
    // throwing since 2026-07-27) — un-stamp so the row isn't marked applied.
    if (!saved.ok) {
      db.prepare('UPDATE sweeps SET applied_at = NULL WHERE id = ?').run(sweepId);
      return { ok: false, reason: saved.reason, message: saved.message };
    }
    return { ok: true, mode: 'applied', profileId: shape.id };
  }

  // Different ctx = different profile identity (AD-5) -> a named
  // duplicate. Visible and deletable, which is its own undo (FD-7).
  let name = `${shape.name} @ ${tierLabel(row.ctx_tier)}`;
  const exists = (n) => db.prepare('SELECT 1 FROM profiles WHERE name = ?').get(n);
  for (let n = 2; exists(name) && n < 50; n++) name = `${shape.name} @ ${tierLabel(row.ctx_tier)} (${n})`;
  const created = await profiles.saveProfileFrom(shape, {
    id: null, name, args: mergeArgs(),
    proxyEnabled: false, proxyRoute: null, proxyPinned: false, // a new route is an explicit choice
  });
  if (!created.ok) return { ok: false, reason: created.reason, message: created.message };
  return { ok: true, mode: 'duplicated', profileId: created.id, name };
}

// --- listing / lifecycle -----------------------------------------------------------

// Was speculative decoding running for this measurement? Derived from the
// candidate args frozen in runs.args_json (schema v3) rather than stored on the
// report, so EVERY historical frontier row answers the question — including the
// ones measured before Sindri could drive --spec-type at all. PRD §9.4 already
// says the frontier is derivable from existing rows and report_json is only a
// convenience snapshot; this is that promise being cashed rather than a
// migration (2026-07-28).
//
// Why it matters: drafting stacks on top of the offload knob and is worth ~18%
// on a model with a companion drafter (Gemma4 26B, 60 -> 71 t/s), so a frontier
// number measured without it understates that model's real ceiling.
const SPEC_MODES_OFF = new Set(['', 'none']);
function speculationOf(args) {
  if (!args) return null; // pre-v3 run: genuinely unknown, do not guess
  const raw = args['--spec-type'];
  const modes = raw == null ? [] : String(raw).split(',').map((s) => s.trim().toLowerCase())
    .filter((s) => s && !SPEC_MODES_OFF.has(s));
  const draftPath = draftModelPathOf(args);
  if (!modes.length) {
    // A draft model with no --spec-type still drafts: llama.cpp infers it
    // (verified b10152, 2026-07-28). So "no spec-type" alone is not "off".
    if (draftPath) return { drafting: true, mode: 'inferred', draftPath, label: 'drafting (inferred from draft model)' };
    return { drafting: false, mode: 'none', label: 'no speculative decoding' };
  }
  return { drafting: true, mode: modes.join(','), draftPath, label: `drafting: ${modes.join(',')}` };
}

// Attach speculation state to each frontier row, resolving the winning sweep's
// frozen args. Rows whose sweep or run is gone report null (unknown), never false.
function annotateReport(report) {
  if (!report || !Array.isArray(report.models)) return report;
  const db = getDb();
  const cache = new Map();
  const forSweep = (sweepId) => {
    if (sweepId == null) return null;
    if (!cache.has(sweepId)) {
      const row = db.prepare('SELECT winner_run_id FROM sweeps WHERE id = ?').get(sweepId);
      cache.set(sweepId, speculationOf(winnerRunArgs(row)));
    }
    return cache.get(sweepId);
  };
  let anyDrafting = false;
  for (const m of report.models) {
    for (const row of m.rows || []) {
      row.speculation = forSweep(row.bestSweepId != null ? row.bestSweepId : row.sweepId);
      if (row.speculation && row.speculation.drafting) anyDrafting = true;
    }
  }
  // One honest banner for the common case: the whole report predates drafting.
  report.speculationCaveat = anyDrafting
    ? null
    : 'measured without speculative decoding — a model with an MTP head or a companion drafter can go faster than these numbers';
  // The same fact without the lead-in, for a page that supplies its own
  // (it used to strip the prefix with a regex).
  report.speculationDetail = anyDrafting
    ? null
    : 'a model with an MTP head or a companion drafter can go faster than these numbers';
  return report;
}

// The IPC shape of a sweep_queues row (camelCase; the report parsed and
// annotated with what each winner's frozen args say about drafting).
function shapeQueue(r) {
  const report = safeJsonParse(r.report_json, null, `queue ${r.id} report_json`);
  return {
    id: r.id, createdAt: r.created_at, endedAt: r.ended_at, status: r.status,
    budgetMin: r.budget_min,
    report: report ? annotateReport(report) : null,
  };
}

function listQueues(limit = 10) {
  return getDb().prepare('SELECT * FROM sweep_queues ORDER BY id DESC LIMIT ?').all(limit).map(shapeQueue);
}

// Boot reconcile (FD-8): a crash mid-night leaves status='running'. Children
// died with their Job Objects; completed frontier rows are already persisted.
// Mark the row, put the proxy setting right, resume nothing without a click.
function reconcileQueues() {
  const db = getDb();
  const stale = db.prepare("SELECT * FROM sweep_queues WHERE status = 'running'").all();
  for (const row of stale) {
    db.prepare("UPDATE sweep_queues SET status = 'interrupted', ended_at = ? WHERE id = ?")
      .run(nowIso(), row.id);
    residency.restoreProxyFromRow(row.prior_state_json, `queue ${row.id} reconcile`);
  }
  return stale.length;
}

function onAppQuit() {
  if (!qcur || !QUEUE_RUNNING_STATES.includes(qcur.state)) return;
  qcur.aborted = true;
  qcur.quitting = true;
  sweep.onAppQuit(); // inner sweep marks its own row
  try {
    getDb().prepare("UPDATE sweep_queues SET status = 'cancelled', ended_at = ? WHERE id = ? AND status = 'running'")
      .run(nowIso(), qcur.queueId);
    residency.restoreProxy(qcur.priorState, { settingOnly: true }); // no listener at quit
  } catch (e) { console.error('queue quit cleanup failed:', e); }
}

// See registerSweep: `reconcile: false` is for read-only tooling attaching to a
// database the running app owns.
function registerQueue(windowGetter, { reconcile = true } = {}) {
  setWindowGetter(windowGetter);
  if (reconcile) {
    try {
      const n = reconcileQueues();
      if (n) console.log(`queue reconcile: ${n} interrupted queue(s) closed`);
    } catch (e) { console.error('queue reconcile failed:', e); }
  }

  handle('queue:plan', (e, spec) => planQueue(spec || {}));
  handle('queue:start', async (e, spec) => {
    const r = await startQueue(spec || {});
    return { ok: r.ok, queueId: r.queueId, reason: r.reason, message: r.message };
  });
  handle('queue:cancel', () => cancelQueue());
  handle('queue:status', () => statusPayload());
  handle('queue:list', () => listQueues());
  handle('queue:apply', (e, sweepId, opts) => applyFrontierRow(sweepId, opts || {}));
}

function waitForQueueEnd() { return loopPromise || Promise.resolve(); }

module.exports = {
  registerQueue, startQueue, cancelQueue, planQueue,
  applyFrontierRow, reconcileQueues, onAppQuit, statusPayload, waitForQueueEnd,
  QUEUE_RUNNING_STATES, // the proxy's unload endpoint asks "is a queue live" with this
  // pure decision surface: f2 imports resolveTiers, speculationOf and
  // annotateReport, f3 kvDecision, f4 needsThreadsPolish (d3 speculationOf
  // too).
  resolveTiers, kvDecision, needsThreadsPolish, speculationOf, annotateReport,
};
