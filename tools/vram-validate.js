'use strict';
// VRAM accounting validation against the stored run logs (2026-08-21).
//
// Not a gate — a calibration harness, the same shape as kv-validate.js.
// `sumVramActual` currently counts two buffers (model + compute) out of the six
// or more that `llama-server` reports allocating on the device, so `vram_actual_mb`
// under-reports our own footprint and `foreignMb` absorbs the difference.
//
// Which buffers are ACTUALLY simultaneously resident is an empirical question:
// naively summing every CUDA0 line in run-2426 gives 16,789 MiB on a 16,302 MiB
// card, which is over the physical card, so at least one category is not resident
// the way the log reads (lesson #20 — do not fit a rule to one sample).
//
// This replays candidate accounting rules against every run log on disk and
// reports each rule's residual against the whole-card peak the sweep recorded.
//
//   npm run vram:validate            one line per rule, plus the worst offenders
//   npm run vram:validate -- --all   one line per RUN
//   npm run vram:validate -- --run=2426
// A plain node script since session 8 (2026-09-06), like kv-validate.js.
const fs = require('node:fs');
const path = require('node:path');

const VERBOSE = process.argv.includes('--all');
const ONE_RUN = (process.argv.find((a) => a.startsWith('--run=')) || '').slice(6);

// --- log parsing ---------------------------------------------------------------
// Every device buffer llama.cpp announces, tagged by the section it appears in.
// Section markers mirror log-parser.js's draft suppression (2026-08-08) so the
// harness models the production path rather than a convenient fiction.
const DRAFT_START = /creating MTP draft context|loading draft model/;
// clip_* became mtmd_* in November 2026. Not mtmd_model_loader: that one also
// prints before the target loads, when the projector is only being measured.
// The drafter's context works in the model's buffer and prints it again (3.5.6,
// supervisor.js accountVram): it belongs to the target, once.
const DRAFT_SHARES = /sharing the compute buffers of the parent context/;
const CLIP_START = /clip_model_loader:|clip_ctx:|mtmd_backends:/;

const LINE_RES = [
  { cat: 'model', re: /load_tensors:\s+(CUDA\d+|Vulkan\d+|ROCm\d+) model buffer size\s*=\s*([\d.]+) MiB/ },
  { cat: 'kv', re: /llama_kv_cache:\s+(CUDA\d+|Vulkan\d+|ROCm\d+) KV buffer size\s*=\s*([\d.]+) MiB/ },
  { cat: 'rs', re: /llama_memory_recurrent:\s+(CUDA\d+|Vulkan\d+|ROCm\d+) RS buffer size\s*=\s*([\d.]+) MiB/ },
  { cat: 'compute', re: /sched_reserve:\s+(CUDA\d+|Vulkan\d+|ROCm\d+) compute buffer size\s*=\s*([\d.]+) MiB/ },
  { cat: 'clipCompute', re: /(?:reserve_compute_meta|mtmd_context):\s+(CUDA\d+|Vulkan\d+|ROCm\d+) compute buffer size\s*=\s*([\d.]+) MiB/ },
];

// The device's own report of the card, before we allocate anything:
//   common_param:   - CUDA0 : NVIDIA GeForce RTX 5080 (16302 MiB, 14985 MiB free)
const CARD_RE = /(CUDA\d+)\s+:\s+.*?\((\d+) MiB,\s*(\d+) MiB free\)/;
// The vision encoder's weights are announced by the clip loader, not load_tensors.
const CLIP_SIZE_RE = /load_hparams: model size:\s+([\d.]+) MiB/;
const CLIP_ON_GPU_RE = /(?:clip_ctx: CLIP|mtmd_backends:) using (CUDA\d+|Vulkan\d+|ROCm\d+) backend/;
const MMPROJ_EST_RE = /estimated worst-case memory usage of mmproj is ([\d.]+) MiB/;
const SEQS_RE = /llama_kv_cache: size =.*?,\s*(\d+)\/(\d+) seqs/;
const NSEQMAX_RE = /n_seq_max\s*=\s*(\d+)/;
const OFFLOAD_RE = /offloaded (\d+)\/(\d+) layers to GPU/;

function parseLog(txt) {
  const out = {
    cardTotalMb: null, cardFreeAtStartMb: null,
    // Re-reservation prints the SAME buffer again (run-2426 prints the draft's
    // 193.02 MiB compute buffer twice). Summing would double-count it, so each
    // (section, category) keeps its MAX, not its total. Caches are added: a
    // model with a sliding window has two (3.5.5, supervisor.js accountVram).
    target: {}, draft: {}, clip: {},
    mmprojEstMb: null, clipOnGpu: false, hasDraftSection: false, nSeq: 0, nSeqMax: 0, offloaded: 0, layersTotal: 0,
  };
  let section = 'target';
  let draftShares = false;
  for (const line of txt.split(/\r?\n/)) {
    if (!out.cardTotalMb) {
      const c = CARD_RE.exec(line);
      if (c) { out.cardTotalMb = +c[2]; out.cardFreeAtStartMb = +c[3]; }
    }
    if (!out.nSeq) {
      const sq = SEQS_RE.exec(line);
      if (sq) out.nSeq = +sq[1];
    }
    if (!out.offloaded) {
      const of = OFFLOAD_RE.exec(line);
      if (of) { out.offloaded = +of[1]; out.layersTotal = +of[2]; }
    }
    if (!out.nSeqMax) {
      const nm = NSEQMAX_RE.exec(line);
      if (nm) out.nSeqMax = +nm[1];
    }
    const me = MMPROJ_EST_RE.exec(line);
    if (me) out.mmprojEstMb = +me[1];
    if (CLIP_ON_GPU_RE.test(line)) out.clipOnGpu = true;
    if (DRAFT_SHARES.test(line)) draftShares = true;

    // Section transitions are one-way and ordered: target -> draft -> clip.
    if (section !== 'clip' && CLIP_START.test(line)) section = 'clip';
    else if (section === 'target' && DRAFT_START.test(line)) { section = 'draft'; out.hasDraftSection = true; }

    if (section === 'clip') {
      const cs = CLIP_SIZE_RE.exec(line);
      if (cs) out.clip.weights = Math.max(out.clip.weights || 0, +cs[1]);
    }
    for (const { cat, re } of LINE_RES) {
      const m = re.exec(line);
      if (!m) continue;
      const bucket = cat === 'compute' && draftShares ? out.target : out[section];
      const key = cat === 'clipCompute' ? 'compute' : cat;
      bucket[key] = cat === 'kv' ? (bucket[key] || 0) + +m[2] : Math.max(bucket[key] || 0, +m[2]);
    }
  }
  // A clip compute buffer parsed while still in the target section belongs to
  // the projector regardless — reserve_compute_meta is only emitted for it.
  return out;
}

function cats(p) {
  return {
    model: p.target.model || 0,
    kv: p.target.kv || 0,
    rs: p.target.rs || 0,
    compute: p.target.compute || 0,
    draftKv: p.draft.kv || 0,
    draftCompute: p.draft.compute || 0,
    clipWeights: p.clipOnGpu ? (p.clip.weights || 0) : 0,
    clipCompute: p.clip.compute || 0,
    // llama.cpp's own worst-case figure for the projector, which is what it
    // budgets against — distinct from the clip weights it reports loading.
    mmprojEst: p.mmprojEstMb || 0,
    hasClip: !!p.clipOnGpu,
    hasDraft: !!p.hasDraftSection,
  };
}

// Candidate accounting rules, cheapest to fullest.
const RULES = [
  { id: 'R1 model+compute (today)', of: (c) => c.model + c.compute },
  { id: 'R2 +kv', of: (c) => c.model + c.compute + c.kv },
  { id: 'R3 +rs', of: (c) => c.model + c.compute + c.kv + c.rs },
  { id: 'R4 +draft', of: (c) => c.model + c.compute + c.kv + c.rs + c.draftKv + c.draftCompute },
  { id: 'R5 +clip (all)', of: (c) => c.model + c.compute + c.kv + c.rs + c.draftKv + c.draftCompute + c.clipWeights + c.clipCompute },
  { id: 'R6 R4 + mmprojEst', of: (c) => c.model + c.compute + c.kv + c.rs + c.draftKv + c.draftCompute + c.mmprojEst },
];

main();
function main() {
  const Database = require('better-sqlite3');
  const dbPath = process.env.SINDRI_DB || path.join(process.env.APPDATA, 'Sindri', 'sindri.db');
  if (!fs.existsSync(dbPath)) {
    console.error('no Sindri database at ' + dbPath + ' (set SINDRI_DB to override)');
    return process.exit(1);
  }
  const db = new Database(dbPath, { readonly: true });

  // Ground truth for residency is the whole-card peak the sweep sampled while
  // the candidate was up. It lives per candidate in sweeps.result_json, not on
  // the runs row, so index it by runId first.
  const peakByRun = new Map();
  for (const s of db.prepare('SELECT id, baseline_mb, wall_mb, result_json FROM sweeps WHERE result_json IS NOT NULL').all()) {
    let cands;
    try { cands = JSON.parse(s.result_json) || []; } catch { continue; }
    for (const c of cands) {
      if (c && c.runId && c.vramPeakMb != null) {
        peakByRun.set(c.runId, { peak: c.vramPeakMb, baseline: s.baseline_mb, wall: s.wall_mb, sweepId: s.id, k: c.k, tokS: c.tokS, verdict: c.verdict });
      }
    }
  }

  const rows = db.prepare(`
    SELECT r.id, r.log_path, r.vram_actual_mb, r.args_json, p.name AS pname
    FROM runs r JOIN profiles p ON p.id = r.profile_id
    WHERE r.log_path IS NOT NULL ORDER BY r.id DESC`).all();

  const stats = RULES.map((r) => ({ ...r, resid: [], sizes: [], quiet: [], quietSizes: [], quietClip: [], quietNoClip: [], over: 0, n: 0 }));
  let checked = 0, skipped = 0, noPeak = 0, r1Mismatch = 0;
  const overflows = [];

  for (const r of rows) {
    if (ONE_RUN && String(r.id) !== ONE_RUN) continue;
    if (!fs.existsSync(r.log_path)) { skipped++; continue; }
    let txt;
    try { txt = fs.readFileSync(r.log_path, 'latin1'); } catch { skipped++; continue; }
    const p = parseLog(txt);
    if (!p.cardTotalMb || !p.target.model) { skipped++; continue; }
    const c = cats(p);
    checked++;

    // Sanity: R1 must reproduce what the app stored, or the harness is parsing
    // something other than what the supervisor summed.
    const r1 = Math.round(c.model + c.compute);
    if (r.vram_actual_mb != null && Math.abs(r1 - r.vram_actual_mb) > 2) r1Mismatch++;

    const gt = peakByRun.get(r.id);
    if (!gt) { noPeak++; }

    for (const st of stats) {
      const own = st.of(c);
      st.n++;
      // A rule that claims more than the physical card is refuted outright.
      if (own > p.cardTotalMb) {
        st.over++;
        if (st.id === 'R5 +clip (all)' && overflows.length < 12) {
          // Windows WDDM lets CUDA over-commit into shared system RAM, so a
          // declared footprint ABOVE the card is not a refutation of the rule —
          // it is the spillover the wall exists to prevent. nvidia-smi's `used`
          // saturates at the card and cannot show it. Record the outcome so the
          // corpus can say which reading is the better spillover detector.
          const g = peakByRun.get(r.id);
          overflows.push(`    run ${String(r.id).padStart(5)} card=${p.cardTotalMb} R5=${Math.round(own)} (+${Math.round(own - p.cardTotalMb)}) `
            + (g ? `peak=${g.peak} k=${g.k} verdict=${g.verdict} tokS=${g.tokS == null ? '-' : g.tokS.toFixed(1)}` : 'no-peak')
            + `  ${r.pname}`);
        }
      }
      if (gt) {
        st.resid.push(gt.peak - own);
        st.sizes.push(c.model);
        // UNCONGESTED runs only: peak well under the card, so nothing was
        // evicted and the desktop floor survived intact. In that regime the
        // residual IS the floor, and a correct rule holds it steady.
        if (gt.peak < p.cardTotalMb - 2000) { st.quiet.push(gt.peak - own); st.quietSizes.push(c.model); (c.hasClip ? st.quietClip : st.quietNoClip).push(gt.peak - own); }
      }
    }

    if (VERBOSE || ONE_RUN) {
      const g = gt ? `peak=${gt.peak} base=${gt.baseline} k=${gt.k} ${gt.verdict}` : 'no-peak';
      console.log(`run ${String(r.id).padStart(5)} card=${p.cardTotalMb} preUsed=${p.cardTotalMb - p.cardFreeAtStartMb} ${g}`);
      console.log(`   model=${c.model.toFixed(1)} kv=${c.kv.toFixed(1)} rs=${c.rs.toFixed(1)} compute=${c.compute.toFixed(1)} draft=${(c.draftKv + c.draftCompute).toFixed(1)} clip=${(c.clipWeights + c.clipCompute).toFixed(1)} mmprojEst=${p.mmprojEstMb ?? '-'}`);
      console.log('   ' + RULES.map((ru) => `${ru.id.split(' ')[0]}=${Math.round(ru.of(c))}`).join(' '));
    }
  }

  // --recurrent: what MAX-observed costs as a reserve. Counting the maximum a
  // model has ever allocated is only safe if the spread is tight — if max is 5x
  // the typical run, reserving max prunes good candidates on most launches.
  if (process.argv.includes('--recurrent')) {
    const byModel = new Map();
    for (const r of rows) {
      if (!fs.existsSync(r.log_path)) continue;
      let txt; try { txt = fs.readFileSync(r.log_path, 'latin1'); } catch { continue; }
      const p2 = parseLog(txt);
      const rs = p2.target.rs || 0;
      if (!rs) continue;
      const ns = p2.nSeq || p2.nSeqMax || 0;
      // Offload share: the RS buffer reported here is the CUDA0 slice, so it
      // should scale with how many layers actually landed on the GPU — exactly
      // as the model weights do.
      const share = p2.layersTotal > 0 ? p2.offloaded / p2.layersTotal : 0;
      if (!byModel.has(r.pname)) byModel.set(r.pname, []);
      byModel.get(r.pname).push({ rs, ns, share });
    }
    console.log('');
    console.log('RECURRENT (hybrid-SSM) state per model, across its recorded runs.');
    console.log('max/min is what reserving the MAX costs on a typical run.');
    console.log('');
    console.log('  n   raw max/min   PER-SEQ max/min   PER-OFFLOAD max/min   model');
    const ratios = [], perSeqRatios = [], shareRatios = [];
    for (const [name, a] of [...byModel.entries()].sort((x, y) => y[1].length - x[1].length)) {
      const raw = a.map((x) => x.rs);
      const ratio = Math.min(...raw) > 0 ? Math.max(...raw) / Math.min(...raw) : null;
      if (ratio) ratios.push(ratio);
      // Per-seq: llama.cpp allocates one recurrent slot per sequence, so the
      // ctx-independent SHAPE is the per-sequence size (lesson #21 again —
      // store the shape, derive the size from the config).
      const ps = a.filter((x) => x.ns > 0).map((x) => x.rs / x.ns);
      const psRatio = ps.length && Math.min(...ps) > 0 ? Math.max(...ps) / Math.min(...ps) : null;
      if (psRatio) perSeqRatios.push(psRatio);
      // Normalised by offload share: if this is what drives it, the ratio goes flat.
      const sh = a.filter((x) => x.share > 0).map((x) => x.rs / x.share);
      const shRatio = sh.length && Math.min(...sh) > 0 ? Math.max(...sh) / Math.min(...sh) : null;
      if (shRatio) shareRatios.push(shRatio);
      console.log(`  ${String(a.length).padStart(3)} ${(ratio ? ratio.toFixed(2) : '-').padStart(11)} ${(psRatio ? psRatio.toFixed(2) : '-').padStart(17)} ${(shRatio ? shRatio.toFixed(2) : '-').padStart(17)}   ${name}`);
    }
    const flat = (arr) => arr.filter((x) => x < 1.01).length;
    console.log('');
    console.log(`  ${byModel.size} hybrid models.`);
    console.log(`  RAW recurrent:     constant on ${flat(ratios)}/${ratios.length}, worst max/min ${Math.max(...ratios).toFixed(2)}`);
    console.log(`  PER-SEQUENCE:      constant on ${flat(perSeqRatios)}/${perSeqRatios.length}, worst max/min ${Math.max(...perSeqRatios).toFixed(2)}`);
    console.log(`  PER-OFFLOAD-SHARE: constant on ${flat(shareRatios)}/${shareRatios.length}, worst max/min ${Math.max(...shareRatios).toFixed(2)}`);
    db.close();
    return;
  }

  const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.floor(s.length / 2)]); };
  const sd = (a) => {
    if (a.length < 2) return null;
    const m = a.reduce((x, y) => x + y, 0) / a.length;
    return Math.round(Math.sqrt(a.reduce((t, v) => t + (v - m) ** 2, 0) / (a.length - 1)));
  };
  // Correlation of the residual with the model's own size. A rule that accounts
  // for everything leaves a residual that is just the desktop/driver floor —
  // independent of how big the model is. A rule that MISSES a category leaves a
  // residual that grows with the thing it missed, so it correlates.
  const corr = (xs, ys) => {
    if (xs.length < 3) return null;
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let sxy = 0, sxx = 0, syy = 0;
    for (let i = 0; i < xs.length; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
    return sxx && syy ? (sxy / Math.sqrt(sxx * syy)).toFixed(2) : null;
  };

  console.log(`\nruns checked ${checked}, skipped ${skipped} (no log / unparseable), without a sweep peak ${noPeak}`);
  console.log(`R1 reproduces the stored vram_actual_mb on ${checked - r1Mismatch}/${checked} runs (mismatches ${r1Mismatch})`);
  console.log('\nResidual = whole-card peak MINUS the rule\'s own-footprint, over runs with a sweep peak.');
  console.log('A correct rule leaves a SMALL POSITIVE residual (the desktop/driver floor that survives).');
  console.log('Negative means the rule claims more than the whole card held — it over-counts.\n');
  console.log('  rule                       n   median   mean    min     max   over-card');
  for (const st of stats) {
    const a = st.resid;
    const mean = a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
    console.log([
      '  ' + st.id.padEnd(24),
      String(a.length).padStart(5),
      String(med(a) ?? '-').padStart(7),
      String(mean ?? '-').padStart(7),
      String(a.length ? Math.round(Math.min(...a)) : '-').padStart(7),
      String(a.length ? Math.round(Math.max(...a)) : '-').padStart(7),
      String(st.over).padStart(9),
    ].join(' '));
  }

  console.log('');
  console.log('UNCONGESTED runs (peak < card - 2000 MiB, so nothing was evicted).');
  console.log('The residual here is the desktop/driver floor. The CORRECT rule holds it');
  console.log('steady: lowest spread, and no correlation with model size.');
  console.log('');
  console.log('  rule                       n   median   stdev   corr(resid, modelMb)');
  for (const st of stats) {
    const a = st.quiet;
    console.log([
      '  ' + st.id.padEnd(24),
      String(a.length).padStart(5),
      String(med(a) ?? '-').padStart(7),
      String(sd(a) ?? '-').padStart(7),
      String(corr(st.quietSizes, a) ?? '-').padStart(9),
    ].join(' '));
  }
  // THE DISCRIMINATOR. If the projector's weights are resident on the device,
  // a rule that omits them leaves a residual on vision runs that is larger than
  // on text-only runs by exactly the projector's size. If the residual floor is
  // the SAME either way, the projector is not on the device at rest and adding
  // it over-counts.
  console.log('');
  console.log('Residual floor split by whether the run loaded a vision projector.');
  console.log('Equal floors => the projector is NOT device-resident during text inference.');
  console.log('');
  console.log('  rule                     n(clip)  med(clip)  n(no-clip)  med(no-clip)   delta');
  for (const st of stats) {
    const a = st.quietClip, b = st.quietNoClip;
    const d = (med(a) != null && med(b) != null) ? med(a) - med(b) : null;
    console.log([
      '  ' + st.id.padEnd(24),
      String(a.length).padStart(6),
      String(med(a) ?? '-').padStart(10),
      String(b.length).padStart(11),
      String(med(b) ?? '-').padStart(13),
      String(d ?? '-').padStart(7),
    ].join(' '));
  }

  if (overflows.length) {
    console.log('\n  R5 over-card examples (proof that summing every line is wrong):');
    for (const o of overflows) console.log(o);
  }
  db.close();
}
