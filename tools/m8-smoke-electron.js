'use strict';
// M8 gate: log tail parsing -> requested-vs-actual. "-ngl 99 on a 41-layer model
// reports 41/41, not 99." Deterministic half: drive the parser with REAL log
// lines (captured formats, verified 2026-07). Live half: set SINDRI_SMOKE_MODEL
// (+ SINDRI_SMOKE_LLAMA_REAL) to launch a real server through the supervisor
// and assert the live panel; SINDRI_SMOKE_HUGE_CTX=1 adds the absurd context.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, skip, envFile } = require('./_smoke-helpers');

setupSmokeEnv('M8');

// Character-for-character real llama-server output shapes (module prefixes vary
// by version — the parser must not care).
const REAL_LINES = [
  'I load_tensors: offloading 40 repeating layers to GPU',
  'I load_tensors: offloaded 41/41 layers to GPU',
  'load_tensors:  CUDA0 model buffer size  =  4680.82 MiB',
  'load_tensors:   CPU_Mapped model buffer size  =   480.82 MiB',
  'llama_context: n_ctx         = 170000',
  // Per-sequence context, verbatim from run 3943 (b10673); b10068 (run 5)
  // prints the same `n_ctx_seq` spelling — the row's old `n_ctx_per_seq`
  // regex matched 0 of 3,943 logs (2026-09-07).
  '0.04.222.704 I llama_context: n_ctx_seq             = 262144',
  'llama_context: n_batch       = 2048',
  'llama_context: n_ubatch      = 1024',
  'llama_context: flash_attn    = enabled',
  'I llama_kv_cache: size = 3328.00 MiB ( 32768 cells,  64 layers,  1/1 seqs), K (q8_0): 2176.00 MiB, V (q8_0): 1152.00 MiB',
  'llama_context:  CUDA0 compute buffer size  =   312.00 MiB',
  'srv  log_server_r: main: server is listening on http://127.0.0.1:54321',
  '0.11.503.091 I srv  llama_server: listening on http://127.0.0.1:52893',
  '14:22:31.123 srv  update_slots: n_slots = 4',
  // Load mode (2026-09-06): the W lines every deprecated flag prints before the
  // model loads, and the resolved mode on the target's load_tensors line —
  // verbatim from runs 3943 / 3935 (b10673).
  '0.00.128.224 W DEPRECATED: --mmap and --no-mmap are deprecated. use --load-mode mmap instead',
  '0.00.118.643 W DEPRECATED: --mlock is deprecated. use --load-mode mlock instead',
  '0.01.494.209 I load_tensors: loading model tensors, this can take a while... (load_mode = none)',
  'prompt eval time =     125.31 ms /   256 tokens (    0.49 ms per token,  2042.93 tokens per second)',
  '       eval time =    4183.11 ms /   100 tokens (   41.83 ms per token,    23.91 tokens per second)',
  // Per-request sampler block, verbatim from run 3364 (b10549, 2026-09-01).
  '0.08.809.367 I slot launch_slot_: id  3 | task -1 | sampler params: ',
  '\trepeat_last_n = 64, repeat_penalty = 1.080, frequency_penalty = 0.000, presence_penalty = 0.000',
  '\tdry_multiplier = 0.000, dry_base = 1.750, dry_allowed_length = 2, dry_penalty_last_n = 64',
];

app.whenReady().then(async () => {
  try {
    const { createLogParser, classifyCrash, normalizeLine, PATTERNS } = require('../src/main/log-parser');

    // --- pattern table against real line shapes ---
    const events = [];
    const parser = createLogParser({ onEvent: (e) => events.push(e) });
    parser.push(Buffer.from(REAL_LINES.join('\n') + '\n'), 'stderr');

    const byId = (id) => events.filter((e) => e.id === id);

    const off = byId('gpu_offload')[0];
    assert(off, 'gpu_offload event missing');
    assert(off.offloaded === 41 && off.total === 41 && off.actual === '41/41 layers',
      `THE M8 ROW: expected 41/41, got ${JSON.stringify(off)}`);
    assert(off.key === '--n-gpu-layers', 'gpu_offload key wrong');
    ok('-ngl 99 -> "41/41 layers" (the gate row)');

    assert(byId('moe_repeat')[0] && byId('moe_repeat')[0].repeating === 40, 'moe_repeat missing');
    assert(byId('n_ctx')[0] && byId('n_ctx')[0].nCtx === 170000, 'n_ctx missing');
    const kv = byId('kv_types')[0];
    assert(kv && kv.kType === 'q8_0' && kv.vType === 'q8_0' && kv.kMb === 2176, `kv_types wrong: ${JSON.stringify(kv)}`);
    assert(byId('flash_attn')[0] && byId('flash_attn')[0].actual === 'enabled', 'flash_attn missing');
    assert(byId('n_batch')[0] && byId('n_batch')[0].nBatch === 2048, 'n_batch missing');
    assert(byId('n_ubatch')[0] && byId('n_ubatch')[0].nUbatch === 1024, 'n_ubatch missing');
    assert(byId('slots')[0] && byId('slots')[0].nSlots === 4, 'n_slots missing (timestamped line)');
    const seq = byId('n_ctx_seq')[0];
    assert(seq && seq.nCtxPerSeq === 262144 && seq.actual === '262144 per sequence',
      `n_ctx_seq row missing on the modern spelling: ${JSON.stringify(seq)}`);
    assert(byId('n_ctx').length === 1 && byId('n_ctx')[0].nCtx === 170000,
      `n_ctx must not claim the n_ctx_seq line: ${JSON.stringify(byId('n_ctx'))}`);
    // The KV row leads with the cache total from the same line (the retired
    // keyless kv_size row never fired: first-match-wins, 2026-09-07).
    assert(kv.actual === '3328.00 MiB · K q8_0 (2176.00 MiB), V q8_0 (1152.00 MiB)',
      `kv_types text should lead with the total: ${kv.actual}`);
    assert(!events.some((e) => e.id === 'kv_size'), 'kv_size is retired; its line belongs to kv_types');
    ok('panel rows: moe, ctx, ctx/seq, kv types + total, flash-attn, batches, slots');

    // Load mode (2026-09-06): the actual is keyed to --load-mode so Requested
    // shows what the profile asked for ('—' when it used the old flags); the
    // W lines are keyless warn rows, one event each — the panel keeps the last.
    const lmEv = byId('load_mode')[0];
    assert(lmEv && lmEv.key === '--load-mode' && lmEv.loadMode === 'none' && lmEv.actual === 'none',
      `load_mode wrong: ${JSON.stringify(lmEv)}`);
    const depEv = byId('deprecated_flag');
    assert(depEv.length === 2 && depEv.every((e) => e.warn === true && e.key === null),
      `deprecated_flag events wrong: ${JSON.stringify(depEv)}`);
    assert(depEv[0].actual === '--mmap and --no-mmap — deprecated, use --load-mode mmap'
      && depEv[1].actual === '--mlock — deprecated, use --load-mode mlock',
      `deprecated_flag text wrong: ${JSON.stringify(depEv.map((e) => e.actual))}`);
    // ...and the keyless warn row reaches actuals — the pipeline, not just the
    // parser (the 2026-08-16 spec_accept miss is why this gate checks both).
    {
      const supervisor = require('../src/main/supervisor');
      const rt = { runId: 999996, actuals: {}, vramActualByDevice: {}, state: 'loading' };
      for (const e of [...depEv, lmEv]) supervisor.handleLogEvent(rt, e);
      assert(rt.actuals.deprecated_flag && rt.actuals.deprecated_flag.warn === true && /--mlock/.test(rt.actuals.deprecated_flag.actual),
        `deprecated_flag did not reach actuals (last wins): ${JSON.stringify(rt.actuals)}`);
      assert(rt.actuals.load_mode && rt.actuals.load_mode.key === '--load-mode' && rt.actuals.load_mode.actual === 'none',
        `load_mode did not reach actuals: ${JSON.stringify(rt.actuals)}`);
    }
    ok('load mode: actual row + deprecated warn rows, parsed and stored');

    // --- DRY sampling row (2026-09-01) ---------------------------------------
    // The per-request sampler line is the only place the EFFECTIVE DRY values
    // appear (server flags are defaults a client may override per request).
    const dryOff = byId('dry')[0];
    assert(dryOff && dryOff.key === '--dry-multiplier' && dryOff.dryMultiplier === 0 && dryOff.actual === 'off (multiplier 0)',
      `dry (off) wrong: ${JSON.stringify(dryOff)}`);
    assert(dryOff.dryBase === 1.75 && dryOff.dryAllowedLength === 2 && dryOff.dryPenaltyLastN === 64,
      `dry (off) companions wrong: ${JSON.stringify(dryOff)}`);
    const dryOn = [];
    createLogParser({ onEvent: (e) => dryOn.push(e) })
      .push('\tdry_multiplier = 0.800, dry_base = 1.750, dry_allowed_length = 2, dry_penalty_last_n = 131072\n', 'stderr');
    assert(dryOn[0] && dryOn[0].id === 'dry' && dryOn[0].dryMultiplier === 0.8 && /^×0\.800 /.test(dryOn[0].actual) && /last 131072$/.test(dryOn[0].actual),
      `dry (on) wrong: ${JSON.stringify(dryOn[0])}`);
    ok('DRY row: per-request sampler line -> off / on with the four values');

    // --- observed cache geometry (schema v7, 2026-08-20) ---------------------
    // Verbatim from run 2077. The estimator learns the model's SHAPE from these
    // lines instead of inferring it from GGUF metadata + per-architecture
    // tables; embdPerLayer is the ctx-independent fact that makes one
    // observation re-price every context tier a sweep tries.
    const NEWLINE = String.fromCharCode(10);
    const geo = [];
    const gp = createLogParser({ onEvent: (e) => geo.push(e) });
    gp.push([
      '0.05.496.265 I llama_kv_cache: size = 1099.69 MiB (200192 cells,   5 layers,  4/1 seqs), K (q4_0):  549.84 MiB, V (q4_0):  549.84 MiB',
      '0.05.499.706 I llama_kv_cache: size =  253.12 MiB (  4608 cells,  25 layers,  4/1 seqs), K (q4_0):  126.56 MiB, V (q4_0):  126.56 MiB',
      '0.07.695.298 I llama_memory_recurrent: size = 1005.00 MiB (     4 cells,  40 layers,  4 seqs  3 rs_seq), R (f32):   45.00 MiB, S (f32):  960.00 MiB',
      '',
    ].join(NEWLINE));
    const groups = geo.filter((e) => e.id === 'kv_types' && e.embdPerLayer);
    assert(groups.length === 2, `expected 2 cache groups, got ${groups.length}`);
    assert(groups[0].cells === 200192 && groups[0].layers === 5 && groups[0].embdPerLayer === 1024,
      `full-context group wrong: ${JSON.stringify(groups[0])}`);
    assert(groups[1].cells === 4608 && groups[1].layers === 25 && groups[1].embdPerLayer === 2048,
      `windowed group wrong: ${JSON.stringify(groups[1])}`);
    const rec = geo.find((e) => e.id === 'recurrent_size');
    assert(rec && rec.recurrentMb === 1005 && rec.layers === 40, `recurrent_size wrong: ${JSON.stringify(rec)}`);
    ok('cache geometry + recurrent state parsed (embdPerLayer 1024/2048, exact)');

    // A cache per slot (3.5.5, B17): with --parallel 4 llama.cpp builds four and
    // prints the cells of ONE beside the MiB of all four ("4/4 seqs": slots /
    // caches). Read as they stand, a layer is four times as wide as it is. Probe
    // of b13359, 2026-12-16: the same model, one shared cache and one per slot.
    const perSlot = [];
    createLogParser({ onEvent: (e) => perSlot.push(e) }).push([
      '0.01.538.013 I llama_kv_cache_iswa: creating non-SWA KV cache, size = 32768 cells',
      '0.01.588.703 I llama_kv_cache: size =  612.00 MiB ( 32768 cells,   9 layers,  4/1 seqs), K (q8_0):  306.00 MiB, V (q8_0):  306.00 MiB',
      '0.01.669.911 I llama_kv_cache_iswa: creating non-SWA KV cache, size = 8192 cells',
      '0.01.719.753 I llama_kv_cache: size =  612.00 MiB (  8192 cells,   9 layers,  4/4 seqs), K (q8_0):  306.00 MiB, V (q8_0):  306.00 MiB',
      '0.01.720.133 I llama_kv_cache_iswa: creating     SWA KV cache, size = 1024 cells',
      '0.01.739.038 I llama_kv_cache: size =  229.50 MiB (  1024 cells,  27 layers,  4/4 seqs), K (q8_0):  114.75 MiB, V (q8_0):  114.75 MiB',
      '',
    ].join(NEWLINE));
    const shapes = perSlot.filter((e) => e.id === 'kv_types').map((e) => [e.cells, e.layers, e.embdPerLayer].join('/'));
    assert(shapes.join(' ') === '32768/9/1024 32768/9/1024 4096/27/1024', `one cache or one per slot, the same layers: ${shapes.join(' ')}`);
    const kinds = perSlot.filter((e) => e.id === 'kv_kind').map((e) => e.windowed);
    assert(JSON.stringify(kinds) === '[false,false,true]', `llama.cpp names the windowed cache itself: ${JSON.stringify(kinds)}`);
    ok('a cache per slot (--parallel N) reads as the same layers, and the windowed cache is named by llama.cpp');

    // The geometry must be ADDITIVE: a cache line with no cells clause still
    // has to produce its panel row, or a llama.cpp format drift costs a row
    // rather than just an observation.
    const bare = [];
    createLogParser({ onEvent: (e) => bare.push(e) })
      .push('llama_kv_cache: K (f16): 100.00 MiB, V (f16): 100.00 MiB' + NEWLINE);
    const bareKv = bare.find((e) => e.id === 'kv_types');
    assert(bareKv && bareKv.kType === 'f16' && bareKv.embdPerLayer === undefined,
      `cells-less cache line must still make its panel row: ${JSON.stringify(bareKv)}`);
    ok('geometry is additive — a cells-less line keeps its panel row');

    const bufs = byId('model_buf');
    assert(bufs.some((b) => b.device === 'CUDA0' && b.mb === 4680.82), `CUDA0 model buffer missing: ${JSON.stringify(bufs)}`);
    assert(byId('compute_buf')[0] && byId('compute_buf')[0].mb === 312, 'compute buffer missing');
    assert(byId('listening')[0] && /127\.0\.0\.1:54321/.test(byId('listening')[0].actual), 'listening missing');
    ok('vram buffer rows + listening');

    const tps = byId('gen_tps')[0];
    assert(tps && tps.tokS === 23.91, `gen tok/s wrong: ${JSON.stringify(tps)}`);
    const ptps = byId('prompt_tps')[0];
    assert(ptps && ptps.promptTokS === 2042.93, `prompt tok/s wrong: ${JSON.stringify(ptps)}`);
    ok('tok/s parsing (prompt vs generation disambiguated)');

    // --- prefix/timestamp normalization ---
    assert(normalizeLine('I load_tensors: x') === 'load_tensors: x', 'level prefix not stripped');
    assert(normalizeLine('14:22:31.123 srv x') === 'srv x', 'timestamp not stripped');
    ok('normalizeLine');

    // --- ring buffer ---
    const rb = createLogParser({ ringSize: 5 });
    for (let i = 0; i < 20; i++) rb.push(Buffer.from(`line ${i}\n`), 'stderr');
    const last = rb.lastLines(5);
    assert(last.length === 5 && last[4] === 'line 19', `ring buffer wrong: ${JSON.stringify(last)}`);
    ok('ring buffer');

    // --- partial chunk handling (lines split across data events) ---
    const pc = [];
    const pp = createLogParser({ onEvent: (e) => pc.push(e) });
    const line = 'I load_tensors: offloaded 30/41 layers to GPU\n';
    pp.push(Buffer.from(line.slice(0, 20)), 'stderr');
    pp.push(Buffer.from(line.slice(20)), 'stderr');
    assert(pc.length === 1 && pc[0].offloaded === 30, 'split-chunk line not reassembled');
    ok('partial chunks reassemble');

    // Vision encoder backend (2026-07-19, --no-mmproj-offload):
    // CLIP on CPU made image encodes look like a hang. Verbatim captured lines.
    const vis = [];
    const vp = createLogParser({ onEvent: (e) => vis.push(e) });
    vp.push(Buffer.from(
      '0.02.722.504 I clip_ctx: CLIP using CPU backend\n' +
      '0.00.199.530 I srv    load_model: [mtmd] estimated worst-case memory usage of mmproj is 1132.71 MiB (took 14.98 ms)\n'), 'stderr');
    const cb = vis.find((e) => e.id === 'clip_backend');
    assert(cb && cb.clipDevice === 'CPU' && cb.warn === true && /MINUTES/.test(cb.actual),
      `clip_backend CPU not flagged: ${JSON.stringify(cb)}`);
    const mm = vis.find((e) => e.id === 'mmproj_mem');
    assert(mm && mm.mmprojMb === 1132.71, `mmproj_mem wrong: ${JSON.stringify(mm)}`);
    // ...and it reaches actuals: keyless, and before 2026-09-07 not in the
    // supervisor's allowlist — listed by the panel, stored never (0 of the
    // 1,548 vision runs in the corpus).
    {
      const supervisor = require('../src/main/supervisor');
      const rt = { runId: 999995, actuals: {}, vramActualByDevice: {}, state: 'loading' };
      for (const e of vis) supervisor.handleLogEvent(rt, e);
      assert(rt.actuals.mmproj_mem && rt.actuals.mmproj_mem.actual === 'mmproj worst-case 1132.71 MiB',
        `mmproj_mem did not reach actuals: ${JSON.stringify(rt.actuals)}`);
      assert(rt.actuals.clip_backend && rt.actuals.clip_backend.warn === true, 'clip_backend row missing from actuals');
    }
    const vis2 = [];
    const vp2 = createLogParser({ onEvent: (e) => vis2.push(e) });
    vp2.push(Buffer.from('I clip_ctx: CLIP using CUDA0 backend\n'), 'stderr');
    assert(vis2[0] && vis2[0].warn === false && vis2[0].clipDevice === 'CUDA0',
      `CUDA clip backend should not warn: ${JSON.stringify(vis2[0])}`);
    // The same two lines under their names of November 2026 (clip_* became
    // mtmd_*): until 3.5.5 the row and its warning were dead on every build
    // since, and the projector was in no "actual" figure. Captured on b13359,
    // 2026-12-17, a 2B model with and without --no-mmproj-offload.
    {
      const now = [];
      createLogParser({ onEvent: (e) => now.push(e) }).push(Buffer.from(
        '0.03.552.768 I mtmd_backends: using CPU backend\n' +
        '0.02.069.482 I mtmd_backends: using CUDA0 backend\n' +
        '0.02.081.406 I mtmd_context:      CUDA0 compute buffer size =   372.08 MiB\n'), 'stderr');
      assert(now.length === 3 && now[0].id === 'clip_backend' && now[0].warn === true && now[0].clipDevice === 'CPU' && /MINUTES/.test(now[0].actual)
        && now[1].id === 'clip_backend' && now[1].warn === false && now[1].clipDevice === 'CUDA0', `the vision backend by its newer name: ${JSON.stringify(now)}`);
      assert(now[2].id === 'clip_compute', `and its compute buffer is the projector's, not the model's: ${JSON.stringify(now[2])}`);
    }
    ok('vision encoder backend surfaced (CPU flagged, CUDA clean), by its older and its newer name');

    // --- what a run holds on the card (3.5.5, B23) --------------------------
    // Run 6587 (b13359): a 12B with two caches, a drafter and a projector. Its
    // buffer lines, verbatim. By hand: 6,887.67 weights + 281.25 and 526.50 the
    // two caches + 760.02 compute; 226.90 and 760.02 the drafter's; 334.48 the
    // projector. 9,776.84 MiB. Sindri stored 9,161: the smaller cache and the
    // projector were in no sum.
    {
      const supervisor = require('../src/main/supervisor');
      const TARGET = [
        '0.02.591.060 I load_tensors:        CUDA0 model buffer size =  6887.67 MiB',
        '0.04.941.463 I llama_context: n_ctx                 = 64000',
        '0.04.942.230 I llama_kv_cache_iswa: creating non-SWA KV cache, size = 64000 cells',
        '0.04.946.302 I llama_kv_cache:      CUDA0 KV buffer size =   281.25 MiB',
        '0.04.946.310 I llama_kv_cache: size =  281.25 MiB ( 64000 cells,   8 layers,  4/1 seqs), K (q4_0):  140.62 MiB, V (q4_0):  140.62 MiB',
        '0.04.947.979 I llama_kv_cache_iswa: creating     SWA KV cache, size = 6144 cells',
        '0.04.949.370 I llama_kv_cache:        CPU KV buffer size =    13.50 MiB',
        '0.04.955.346 I llama_kv_cache:      CUDA0 KV buffer size =   526.50 MiB',
        '0.04.955.352 I llama_kv_cache: size =  540.00 MiB (  6144 cells,  40 layers,  4/1 seqs), K (q4_0):  270.00 MiB, V (q4_0):  270.00 MiB',
        '0.04.993.924 I sched_reserve:      CUDA0 compute buffer size =   760.02 MiB',
        '0.04.993.930 I sched_reserve:  CUDA_Host compute buffer size =   394.11 MiB',
      ];
      const REST = [
        '0.00.334.979 I srv    load_model: [mtmd] estimated worst-case memory usage of mmproj is 334.48 MiB (took 15.59 ms)',
        "0.05.097.921 I common_speculative_init_result: loading draft model 'M:\\models\\x\\Gemma-4-12B-MTP-QAT-Q4_0.gguf'",
        '0.05.506.247 I load_tensors:        CUDA0 model buffer size =   226.90 MiB',
        '0.05.581.230 I llama_context: n_ctx                 = 64000',
        '0.05.583.755 I sched_reserve:      CUDA0 compute buffer size =   760.02 MiB',
        '0.05.860.393 I mtmd_backends: using CUDA0 backend',
        '0.05.869.619 I mtmd_context:      CUDA0 compute buffer size =    58.59 MiB',
        '0.05.889.918 I sched_reserve:      CUDA0 compute buffer size =   760.02 MiB',
        '0.05.915.751 I srv    load_model: speculative decoding context initialized',
        '0.05.921.838 I srv  server_on_li: listening on http://127.0.0.1:62264',
        '0.06.123.813 I sched_reserve:      CUDA0 compute buffer size =   760.02 MiB',
      ];
      const heldBy = (...loads) => {
        const rt = { runId: 999993, actuals: {}, vramActualByDevice: {}, vramBuffers: {}, state: 'loading' };
        const p = createLogParser({ onEvent: (e) => supervisor.handleLogEvent(rt, e) });
        for (const lines of loads) p.push(Buffer.from(lines.join('\n') + '\n'), 'stderr');
        return { mb: supervisor.sumVramActual(rt), rt };
      };
      const text = heldBy(TARGET);
      assert(text.mb === 8455, `both caches of one context are on the card: ${text.mb} MiB, by hand 8,455.44`);
      const all = heldBy(TARGET, REST);
      assert(all.mb === 9777, `with the drafter and the projector, each once, whatever is printed again: ${all.mb} MiB, by hand 9,776.84`);
      const computeOf = (held) => JSON.parse(supervisor.kvObservedJson(held.rt)).compute;
      const compute = computeOf(all);
      assert(compute.mainMib === 760.02 && compute.draftMib === 760.02 && !compute.draftShared, `and the compute buffers taught are the two contexts' own: ${JSON.stringify(compute)}`);
      // The line run 6587 really has there, left out above until 3.5.6. Since a
      // build between b13171 and b13359 the drafter's context works in the
      // model's own buffer and prints its size again, so it was counted twice.
      // nvidia-smi on that run, less the baseline: 9,370 MiB; on run 6594, with a
      // 6,354 MiB buffer, 7,471 where the sum said 13,577.
      const SHARES = '0.05.583.019 I sched_new: sharing the compute buffers of the parent context';
      const at = REST.findIndex((l) => l.startsWith('0.05.583.755'));
      const SHARED = [...REST.slice(0, at), SHARES, ...REST.slice(at)];
      const one = heldBy(TARGET, SHARED);
      assert(one.mb === 9017, `a buffer two contexts share is on the card once: ${one.mb} MiB, by hand 9,016.82`);
      assert(computeOf(one).mainMib === 760.02 && computeOf(one).draftMib === 0 && computeOf(one).draftShared === true, `and that is what the run teaches: ${JSON.stringify(computeOf(one))}`);
      assert(heldBy(TARGET, SHARED, TARGET, SHARED).mb === 9017, 'loaded again in the same process: still once');
      // A server that loads its model again in the same process (after a sleep)
      // prints everything again: the same buffers, not twice as many.
      assert(heldBy(TARGET, REST, TARGET, REST).mb === 9777, `a second load in one process: ${heldBy(TARGET, REST, TARGET, REST).mb} MiB`);
      // A small model beside a large vision encoder: its buffer is not the model's.
      const small = heldBy(['0.00.1 I llama_context: n_ctx                 = 2048', '0.00.2 I sched_reserve:      CUDA0 compute buffer size =    80.00 MiB',
        '0.00.3 I mtmd_backends: using CUDA0 backend', '0.00.4 I mtmd_context:      CUDA0 compute buffer size =   372.08 MiB']);
      assert(small.mb === 80, `the vision compute buffer is in the projector's figure, not the model's: ${small.mb}`);
      ok('what a run holds on the card: both caches, the drafter and the projector, each once (run 6587)');

      // The Servers page says it too (3.5.7; it had shown the settings only). It
      // comes with the run's status, and again when it moves after the run is
      // ready: 46 of 6,332 stored runs do, by up to 32 MiB.
      const { vramLine } = require('../src/main/shared/vram-line.js');
      const { setWindowGetter } = require('../src/main/ipc-send');
      Object.assign(one.rt, { profile: { id: 1, name: 'twelve-b' }, vramEstimateMb: 9200, loadTimeMs: 6100, state: 'running', startedT0: Date.now() });
      const status = supervisor.statusPayload(one.rt);
      assert(status.vramEstimateMb === 9200 && status.vramActualMb === 9017, `both figures are in a run's status: ${JSON.stringify(status)}`);
      assert(vramLine(status).text === '9,200 MB estimated → 9,017 MB actual', `and on the page: ${vramLine(status).text}`);
      const pushed = [];
      setWindowGetter(() => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (ch, p) => { if (ch === 'proc:server:status') pushed.push(p.vramActualMb); } } }));
      const late = createLogParser({ onEvent: (e) => supervisor.handleLogEvent(one.rt, e) });
      const after = async (logLine) => { late.push(Buffer.from(logLine + '\n'), 'stderr'); await new Promise((r) => setTimeout(r, 2300)); return pushed.splice(0); };
      const moved = await after('0.09.000.001 I sched_reserve:      CUDA0 compute buffer size =   785.16 MiB');
      assert(moved.length === 1 && moved[0] === 9042, `a buffer that grew after the run was ready is sent, once: ${JSON.stringify(moved)}`);
      const again = await after('0.09.000.002 I sched_reserve:      CUDA0 compute buffer size =   785.16 MiB');
      assert(again.length === 0, `the same figure is not sent again: ${JSON.stringify(again)}`);
      setWindowGetter(() => null);

      const says = (vramEstimateMb, vramActualMb, state = 'running', loadTimeMs = 5000) => {
        const l = vramLine({ vramEstimateMb, vramActualMb, state, loadTimeMs });
        return l && l.text;
      };
      for (const [got, want, what] of [
        [says(13619, 13127), '13,619 MB estimated → 13,127 MB actual', 'running'],
        [says(13619, 13127, 'stopped'), '13,619 MB estimated → 13,127 MB actual', 'stopped'],
        [says(13619, 6888, 'loading', null), '13,619 MB estimated → measured once it is loaded', 'half loaded: what is up so far is not the figure'],
        [says(13619, null, 'spawning', null), '13,619 MB estimated → measured once it is loaded', 'starting'],
        [says(13619, 6888, 'failed', null), '13,619 MB estimated', 'it died while loading'],
        [says(0, null), 'none: this model runs on the CPU', 'an embedder with --device none'],
        [says(0, null, 'loading', null), 'none: this model runs on the CPU', 'the same while it loads'],
        [says(565, null), '565 MB estimated → its log does not say', 'a log level that prints no buffers'],
        [says(null, 8000), '8,000 MB actual', 'no estimate (a header Sindri cannot read)'],
        [says(null, null), null, 'nothing known'],
      ]) assert(got === want, `${what}: "${got}", not "${want}"`);
      ok('the Servers page gets both memory figures, and the line fits each state a run can be in');
    }

    // --- chat-template rows (H0, 2026-08-02; listed 2026-09-07) -------------
    // Verbatim: run 3559 (b10673) the outdated-template warn, run 3943 (b10673)
    // the resolved thinking state, run 399 (b10092) the rendered system turn
    // opening a think channel. Stored since August (2,849 runs carry
    // tmpl_thinking); the panel never listed them, and tmpl_think_open —
    // keyless — never reached storage either.
    {
      const tev = [];
      createLogParser({ onEvent: (e) => tev.push(e) }).push(Buffer.from(
        '0.04.550.219 W common_chat_try_specialized_template: detected an outdated gemma4 chat template, applying compatibility workarounds. Consider updating to the official template.\n' +
        '0.05.796.543 I srv          init: init: chat template, thinking = 1\n' +
        '<|think|>You are a helpful assistant<turn|>\n'), 'stderr');
      const supervisor = require('../src/main/supervisor');
      const rt = { runId: 999994, actuals: {}, vramActualByDevice: {}, state: 'loading' };
      for (const e of tev) supervisor.handleLogEvent(rt, e);
      assert(rt.actuals.tmpl_outdated && rt.actuals.tmpl_outdated.warn === true && /OUTDATED gemma4/.test(rt.actuals.tmpl_outdated.actual),
        `tmpl_outdated row: ${JSON.stringify(rt.actuals.tmpl_outdated)}`);
      assert(rt.actuals.tmpl_thinking && rt.actuals.tmpl_thinking.actual === 'thinking ON' && rt.actuals.tmpl_thinking.key === '--reasoning',
        `tmpl_thinking row: ${JSON.stringify(rt.actuals.tmpl_thinking)}`);
      assert(rt.actuals.tmpl_think_open && rt.actuals.tmpl_think_open.warn === true,
        `tmpl_think_open row (keyless) must reach actuals: ${JSON.stringify(rt.actuals)}`);
      const { PANEL_ROWS } = require('../src/main/shared/panel-rows.js');
      for (const id of ['tmpl_outdated', 'tmpl_thinking', 'tmpl_think_open', 'mmproj_mem', 'n_ctx_seq']) {
        assert(PANEL_ROWS.some((r) => r.id === id), `panel list lacks ${id}`);
      }
      assert(!PANEL_ROWS.some((r) => r.id === 'kv_size'), 'panel list still carries the retired kv_size row');
    }
    ok('chat-template rows parsed, stored and listed (outdated / thinking / rendered prompt)');

    // --- pattern liveness (2026-09-07) --------------------------------------
    // Every entry of the parser's table must fire on a captured line — through
    // the real parser (first-match-wins, draft-section suppression), never the
    // regex in isolation — and every panel row must be produced by the parser
    // AND reach actuals through the supervisor. Six rows were dead in one of
    // those three ways for weeks to months, because every gate before this
    // asserted on the rows it was written for (lesson #49 (5)). A new pattern
    // or a new panel row needs a captured line here, cited by run and build,
    // or this leg fails and names it.
    {
      const CORPUS = [
        ...REAL_LINES, // runs 3943 / 3935 (b10673), 3364 (b10549), the 2026-07 captures
        '0.04.227.996 I llama_kv_cache:        CPU KV buffer size =  1728.00 MiB', // run 3943 (b10673)
        '0.04.947.979 I llama_kv_cache_iswa: creating     SWA KV cache, size = 6144 cells', // run 6587 (b13359)
        '0.04.601.781 I llama_memory_recurrent:        CPU RS buffer size =   897.75 MiB', // run 3943
        '0.04.621.973 I llama_memory_recurrent: size = 2394.00 MiB (     4 cells,  64 layers,  4 seqs  3 rs_seq), R (f32):   90.00 MiB, S (f32): 2304.00 MiB, P (f32):    0.00 MiB', // run 3943
        '0.07.222.419 I reserve_compute_meta:      CUDA0 compute buffer size =   248.10 MiB', // run 3500 (b10766)
        '0.02.081.406 I mtmd_context:      CUDA0 compute buffer size =   372.08 MiB', // the same line's newer name (b13359, 2026-12-17)
        '0.03.552.768 I mtmd_backends: using CPU backend', // and clip_ctx's (b13359)
        '0.01.258.119 I llama_prepare_model_devices: using device CUDA0 (NVIDIA GeForce RTX 5080) (0000:01:00.0) - 14985 MiB free', // run 3943
        '0.05.796.624 I srv  llama_server: model loaded', // run 3943
        '0.02.722.504 I clip_ctx: CLIP using CPU backend', // the 2026-07-19 capture above
        '0.00.199.530 I srv    load_model: [mtmd] estimated worst-case memory usage of mmproj is 1132.71 MiB (took 14.98 ms)', // same
        '0.04.550.219 W common_chat_try_specialized_template: detected an outdated gemma4 chat template, applying compatibility workarounds. Consider updating to the official template.', // run 3559 (b10673)
        '0.05.796.543 I srv          init: init: chat template, thinking = 1', // run 3943
        '<|think|>You are a helpful assistant<turn|>', // run 399 (b10092)
        '1.05.192.609 I slot print_timing: id  3 | task 153 | draft acceptance = 0.53793 (   78 accepted /   145 generated), mean len =  2.59', // run 3943
        // The draft section last: both START markers (a separate drafter, run
        // 1296 on b10298; the in-model head, the b10152 capture above), then the
        // END marker that is also the third spec_mode pattern (b10152, 2026-07-28).
        "0.03.088.403 I common_speculative_init_result: loading draft model 'M:\\models\\somemaker\\gemma-4-12B-it-qat-assistant-MTP-Q8_0-GGUF\\gemma-4-12B-it-qat-assistant-MTP-Q8_0.gguf'",
        "0.07.689.691 I common_speculative_init_result: creating MTP draft context against the target model 'M:/models/somemaker/Qwen3.5-9B-MTP-Q4_K_M.gguf'",
        '0.05.583.019 I sched_new: sharing the compute buffers of the parent context', // run 6587 (b13359)
        '0.04.557.068 E srv    load_model: failed to initialize speculative decoding context: draft model is not eagle3 (expected 3 extract layers, got 0)',
      ];
      const ev = [];
      createLogParser({ onEvent: (e) => ev.push(e) }).push(Buffer.from(CORPUS.join('\n') + '\n'), 'stderr');
      const fired = new Set(ev.map((e) => e.patternIndex));
      const dead = PATTERNS.map((p, i) => (fired.has(i) ? null : `#${i} ${p.id} ${p.re}`)).filter(Boolean);
      assert(dead.length === 0, `parser patterns no captured line reaches (shadowed, drifted, or uncaptured): ${dead.join('; ')}`);
      const emitted = new Set(ev.map((e) => e.id));
      const { PANEL_ROWS } = require('../src/main/shared/panel-rows.js');
      const unproduced = PANEL_ROWS.filter((r) => !emitted.has(r.id)).map((r) => r.id);
      assert(unproduced.length === 0, `panel rows no parser pattern produced: ${unproduced.join(', ')}`);
      const supervisor = require('../src/main/supervisor');
      const rt = { runId: 999993, actuals: {}, vramActualByDevice: {}, state: 'loading' };
      for (const e of ev) supervisor.handleLogEvent(rt, e);
      const unstored = PANEL_ROWS.filter((r) => !rt.actuals[r.id]).map((r) => r.id);
      assert(unstored.length === 0, `panel rows the supervisor did not store: ${unstored.join(', ')}`);
      const stray = Object.keys(rt.actuals).filter((id) => !PANEL_ROWS.some((r) => r.id === id));
      assert(stray.length === 0, `stored rows the panel does not list: ${stray.join(', ')}`);
      ok(`pattern liveness: all ${PATTERNS.length} patterns fire, all ${PANEL_ROWS.length} panel rows produced and stored, on ${CORPUS.length} captured lines`);
    }

    // --- crash classification (M9's input, table-tested here) ---
    let card = classifyCrash({ exitCode: 1, lastLines: ['error: invalid argument: --reasoning'] });
    assert(card.mode === 'unknown-flag' && card.detail.flag === '--reasoning', `unknown-flag card wrong: ${JSON.stringify(card)}`);
    card = classifyCrash({ exitCode: 1, lastLines: ['unknown argument: -hf'] });
    assert(card.mode === 'unknown-flag', 'old-style unknown argument missed');
    card = classifyCrash({ exitCode: 1, lastLines: ["gguf_init_from_file: failed to open GGUF file 'C:\\models\\nope.gguf'"] });
    assert(card.mode === 'file-not-found' && /nope\.gguf/.test(card.detail.path), 'file-not-found card wrong');
    // A split model's missing part 2 (3.3.2) — the lines b13042 printed on
    // 2026-12-07 for a Qwen4 part 1 with no part 2 beside it.
    card = classifyCrash({ exitCode: 1, lastLines: [
      "gguf_init_from_file: failed to open GGUF file 'M:\\m\\T-00002-of-00002.gguf' (No such file or directory)",
      'llama_model_load: error loading model: llama_model_loader: failed to load GGUF split from M:\\m\\T-00002-of-00002.gguf',
    ] });
    assert(card.mode === 'file-not-found' && card.title === 'A part of the model is missing' && card.message.includes('T-00002-of-00002.gguf')
      && card.suggestions.some((s) => /Pair an n-gram table on the Models page/.test(s)), `missing split part card: ${JSON.stringify(card)}`);
    card = classifyCrash({
      exitCode: 1,
      lastLines: [
        'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 114296.55 MiB on device 0: cudaMalloc failed: out of memory',
      ],
      vramEstimateMb: 15000,
    });
    assert(card.mode === 'cuda-oom', 'cuda-oom card wrong');
    assert(/15000/.test(card.message), 'oom card does not show the estimate');
    assert(card.suggestions.some((s) => /-c/.test(s)) && card.suggestions.some((s) => /--n-cpu-moe/.test(s)),
      'oom suggestions missing the two highest-leverage reductions');
    card = classifyCrash({ exitCode: 1, lastLines: ["start: couldn't bind HTTP server socket, hostname: 0.0.0.0, port: 8080"] });
    assert(card.mode === 'port-bind' && card.detail.port === 8080, 'port-bind card wrong');
    card = classifyCrash({ exitCode: 3221225781, lastLines: ['something exploded'] });
    assert(card.exitCodeHex === '0xC0000135' && /DLL/.test(card.message), `NTSTATUS hint wrong: ${JSON.stringify(card)}`);
    ok('crash classification (all §4.10 modes + NTSTATUS hints)');

    // Bad --webui-config JSON (2026-07-19, live-captured from b10068): exits at
    // init and ALSO prints "exiting due to model loading error", so the specific
    // pattern must win over the load-failure modes. Verbatim lines:
    card = classifyCrash({
      exitCode: 1,
      lastLines: [
        "0.01.478.825 E srv          init: init: failed to parse UI config: [json.exception.parse_error.101] parse error at line 1, column 2: syntax error while parsing object key - invalid literal; last read: '{s'; expected string literal",
        '0.01.478.832 I srv    operator(): operator(): cleaning up before exit...',
        '0.01.480.486 E srv  llama_server: exiting due to model loading error',
      ],
    });
    assert(card.mode === 'bad-ui-config', `bad-ui-config not classified: ${JSON.stringify(card)}`);
    assert(/--webui-config/.test(card.message) && /JSON/.test(card.message), 'bad-ui-config card message unhelpful');
    ok('bad --webui-config JSON classified (not misread as a load failure)');

    // Regression (2026-07-19): a malformed/incompatible GGUF prints
    // the same "failed to load model" phrasing as a missing file. Verbatim lines
    // from the real failed run:
    card = classifyCrash({
      exitCode: 1,
      lastLines: [
        "0.00.281.319 E gguf_init_from_reader: tensor 'output_norm.weight' has offset 337715200, expected 357580800",
        '0.00.281.323 E gguf_init_from_reader: failed to read tensor data',
        "0.00.287.500 E llama_model_load: error loading model: llama_model_loader: failed to load model from M:\\nope\\model.gguf",
      ],
    });
    assert(card.mode === 'model-load-error', `offset mismatch not model-load-error: ${card.mode}`);
    assert(/output_norm\.weight/.test(card.message), 'tensor name missing from card');
    assert(card.suggestions.some((s) => /native llama\.cpp/.test(s)), 'repack suggestion missing');
    ok('malformed GGUF -> model-load-error (not file-not-found)');

    // The existing-path reclassification: "file not found" naming a file that
    // exists is a parse failure in disguise. Use this smoke file as the
    // definitely-existing path.
    card = classifyCrash({
      exitCode: 1,
      lastLines: [`common_init_: failed to load model '${__filename}'`],
    });
    assert(card.mode === 'model-load-error', `existing-path not reclassified: ${card.mode}`);
    card = classifyCrash({
      exitCode: 1,
      lastLines: ["common_init_: failed to load model 'C:\\definitely\\missing\\model.gguf'"],
    });
    assert(card.mode === 'file-not-found', `truly-missing path misreclassified: ${card.mode}`);
    ok('file-not-found reclassifies only when the path exists');

    // llama.cpp puts a path between apostrophes, and a path can hold one:
    // C:\Users\O'Brien (found on a made-up PC, 2026-12-17). Read up to the first
    // one, a model that is there was "not found", under a name cut short.
    {
      const brien = "C:\\Users\\O'Brien\\models\\it's a model-Q4_K_M.gguf";
      const lines = [
        [`gguf_init_from_file: failed to open GGUF file '${brien}' (No such file or directory)`, 'file-not-found'],
        [`common_init_: failed to load model '${brien}'`, 'file-not-found'],
        [`llama_model_load_from_file_impl: failed to load model from '${brien}'`, 'file-not-found'],
        [`srv    load_model: failed to load draft model, '${brien}'`, 'draft-load-error'],
      ];
      for (const [said, mode] of lines) {
        const c = classifyCrash({ exitCode: 1, lastLines: [said] });
        assert(c.mode === mode && c.detail.path === brien, `a path with an apostrophe in it: ${c.mode}, ${c.detail && c.detail.path} from ${said}`);
      }
      const evs = [];
      createLogParser({ onEvent: (e) => evs.push(e) }).push(`0.07.568.137 I common_speculative_init_result: loading draft model '${brien}'\n`);
      const row = evs.find((e) => e.id === 'spec_mode');
      assert(row && row.actual === "draft model: it's a model-Q4_K_M.gguf", `and the drafter's row: ${JSON.stringify(row)}`);
      ok('a path with an apostrophe in it is read whole, on the cards and in the drafter\'s row');
    }

    // --- the drafter that was not a model (2026-08-22, sweep 318) ------------
    // Verbatim shape from run-2781: the TARGET loaded, then the draft model —
    // an imatrix calibration file — failed with an EMPTY architecture string.
    // Before: `unknown model architecture: '([\w.-]+)'` needed a character, so
    // the empty one fell through to the bare "error loading model:" pattern →
    // "File not found" with no path, and nothing said the DRAFTER was at fault.
    const { makeTestGguf: mkGguf } = require('./_smoke-helpers');
    const { app: eApp } = require('electron');
    const npath = require('node:path');
    const fxDir = npath.join(eApp.getPath('userData'), 'm8-fixtures');
    const draftLines = (draftPath) => [
      "0.02.858.031 E llama_model_load: error loading model: unknown model architecture: ''",
      '0.02.858.035 E llama_model_load_from_file_impl: failed to load model',
      `0.02.858.037 E common_speculative_init_result: failed to load draft model, '${draftPath}'`,
      `0.02.858.039 E srv    load_model: failed to load draft model, '${draftPath}'`,
      '0.02.858.054 I srv    operator(): operator(): cleaning up before exit...',
      '0.02.859.291 E srv  llama_server: exiting due to model loading error',
    ];
    // (a) the real case: an imatrix file as the drafter
    const imatrixFx = mkGguf(npath.join(fxDir, 'finetune.imatrix.gguf'), { arch: null, generalType: 'imatrix' });
    card = classifyCrash({ exitCode: 1, lastLines: draftLines(imatrixFx) });
    assert(card.mode === 'draft-load-error', `imatrix drafter: mode ${card.mode}, expected draft-load-error`);
    assert(card.detail.path === imatrixFx && card.detail.arch === '' && card.detail.probe && card.detail.probe.kind === 'imatrix',
      `imatrix drafter: detail wrong: ${JSON.stringify(card.detail)}`);
    assert(card.title === 'Draft model is not a model file', `imatrix drafter: title "${card.title}"`);
    assert(/finetune\.imatrix\.gguf/.test(card.message) && /importance-matrix/.test(card.message) && /general\.type = imatrix/.test(card.message),
      `imatrix drafter: message does not say what the file is: ${card.message}`);
    assert(card.suggestions.some((s) => /assistant/.test(s)), 'imatrix drafter: no pointer at what a real drafter looks like');
    ok('imatrix file as --model-draft -> "Draft model is not a model file" (names the file and what it is)');
    // (b) a missing drafter
    card = classifyCrash({ exitCode: 1, lastLines: draftLines('C:\\definitely\\missing\\draft.gguf') });
    assert(card.mode === 'draft-load-error' && card.detail.fileExists === false && card.title === 'Draft model file not found',
      `missing drafter: ${JSON.stringify({ mode: card.mode, title: card.title, detail: card.detail })}`);
    // (c) a real model GGUF the build still could not load
    const okDraftFx = mkGguf(npath.join(fxDir, 'drafter-ok.gguf'), { layers: 4, embedding: 1024 });
    card = classifyCrash({ exitCode: 1, lastLines: draftLines(okDraftFx) });
    assert(card.mode === 'draft-load-error' && card.title === 'Draft model failed to load' && card.detail.probe && card.detail.probe.isModel,
      `model drafter: ${JSON.stringify({ mode: card.mode, title: card.title })}`);
    ok('draft-load-error: missing file / real-but-unloadable model get their own titles');
    // (d) an empty architecture on the TARGET (no draft line) is a model-load-error, not file-not-found
    card = classifyCrash({ exitCode: 1, lastLines: ["0.00.827.665 E llama_model_load: error loading model: unknown model architecture: ''"] });
    assert(card.mode === 'model-load-error' && card.detail.arch === '', `empty arch: ${card.mode} ${JSON.stringify(card.detail)}`);
    // (e) an OOM while loading the drafter is still an OOM (the wall, a function of k)
    card = classifyCrash({ exitCode: 1, lastLines: [
      'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 900.00 MiB on device 0: cudaMalloc failed: out of memory',
      ...draftLines(okDraftFx),
    ] });
    assert(card.mode === 'cuda-oom', `oom during draft load must stay cuda-oom, got ${card.mode}`);
    ok("empty architecture -> model-load-error; OOM during draft load stays cuda-oom");
    // (g) the field case (2026-08-26, sweeps 362/363): a REAL drafter that
    // loaded at a lighter offload dies at a deeper one with `invalid vector
    // subscript` inside its load_tensors — llama.cpp's shape for "no room left
    // for the drafter". The card must read as the VRAM wall, quote the reason,
    // and point at the offload levers before it suspects the file.
    card = classifyCrash({ exitCode: 1, lastLines: [
      '0.06.833.346 I load_tensors: loading model tensors, this can take a while... (load_mode = mmap)',
      '0.06.918.442 E llama_model_load: error loading model: invalid vector subscript',
      '0.06.918.453 E llama_model_load_from_file_impl: failed to load model',
      `0.06.918.455 E common_speculative_init_result: failed to load draft model, '${okDraftFx}'`,
      `0.06.918.457 E srv    load_model: failed to load draft model, '${okDraftFx}'`,
      '0.06.920.913 E srv  llama_server: exiting due to model loading error',
    ] });
    assert(card.mode === 'draft-load-error' && card.detail.reason === 'invalid vector subscript',
      `drafter capacity: ${JSON.stringify({ mode: card.mode, detail: card.detail })}`);
    assert(card.title === 'Draft model did not fit in VRAM' && /invalid vector subscript/.test(card.message) && /VRAM wall/.test(card.message),
      `drafter capacity: card blames the file: ${card.title} / ${card.message}`);
    assert(card.suggestions[0] && /--n-cpu-moe/.test(card.suggestions[0]),
      `drafter capacity: first suggestion is not the offload lever: ${card.suggestions[0]}`);
    // A reason that is not allocation-shaped keeps the file-problem card, with
    // the reason carried for whoever reads it.
    card = classifyCrash({ exitCode: 1, lastLines: draftLines(okDraftFx) });
    assert(card.title === 'Draft model failed to load' && card.detail.reason === "unknown model architecture: ''",
      `drafter generic: ${card.title} / ${card.detail.reason}`);
    ok('drafter capacity: "invalid vector subscript" reads as the VRAM wall, offload levers first; the reason rides the card');
    // (f) the deterministic set the supervisor (no restart) and the sweep (stop
    // at the first candidate) both consult — one list, owned here.
    const { DETERMINISTIC_FAILURE_MODES } = require('../src/main/log-parser');
    for (const m of ['unknown-flag', 'flag-removed', 'bad-flag-value', 'file-not-found', 'model-load-error', 'draft-load-error', 'spec-batch', 'bad-ui-config', 'cuda-oom', 'host-oom']) {
      assert(DETERMINISTIC_FAILURE_MODES.includes(m), `DETERMINISTIC_FAILURE_MODES missing ${m}`);
    }
    for (const m of ['generic', 'health-timeout', 'port-bind', 'spawn-error']) {
      assert(!DETERMINISTIC_FAILURE_MODES.includes(m), `DETERMINISTIC_FAILURE_MODES must not contain ${m}`);
    }
    ok('deterministic failure-mode set covers the config-error modes and nothing transient');

    // --- a real flag with a value this build refuses (2026-09-01) ------------
    // Verbatim b10549: `--dry-penalty-last-n -1` was legal up to b10262.
    card = classifyCrash({ exitCode: 1, lastLines: [
      'error while handling argument "--dry-penalty-last-n": error: invalid dry-penalty-last-n = -1',
      '',
      'usage: llama-server [options]',
    ] });
    assert(card.mode === 'bad-flag-value' && card.detail.flag === '--dry-penalty-last-n' && card.detail.reason === 'invalid dry-penalty-last-n = -1',
      `bad-flag-value: ${JSON.stringify({ mode: card.mode, detail: card.detail })}`);
    assert(/rejected/i.test(card.title) && /invalid dry-penalty-last-n = -1/.test(card.message), `bad-flag-value card: ${card.title} / ${card.message}`);
    // and the removed-stub shape still wins over it (same prefix)
    card = classifyCrash({ exitCode: 1, lastLines: ['error while handling argument "--draft-max": the argument has been removed. use --spec-draft-n-max instead'] });
    assert(card.mode === 'flag-removed', `flag-removed must outrank bad-flag-value, got ${card.mode}`);
    ok('bad-flag-value: arg-parse rejection of a real flag classified, flag-removed still wins');

    // Regression (2026-07-19, --mmproj pointed at a folder): a directory where a
    // file belongs gets its own plain-English card. __dirname is a real folder.
    card = classifyCrash({
      exitCode: 1,
      lastLines: [`gguf_init_from_file: failed to open GGUF file '${__dirname}' (Permission denied)`],
    });
    assert(card.mode === 'model-load-error' && /FOLDER/.test(card.message),
      `folder-as-file not called out: ${card.mode} / ${card.message}`);
    ok('folder-instead-of-file card');

    // --- optional live launch (the full-fat gate) ---
    const realExe = envFile('SINDRI_SMOKE_LLAMA_REAL');
    const realModel = envFile('SINDRI_SMOKE_MODEL');
    const hugeCtx = process.env.SINDRI_SMOKE_HUGE_CTX === '1';
    // --- speculation: which mode actually engaged (2026-07-27) ----------------
    // Verbatim lines captured from b10152 runs, not invented shapes (lessons #1).
    // Two ways in: the model's own MTP head, or a separate draft model — and the
    // panel has to say WHICH, because `-md` alone engages without --spec-type.
    const specEvents = [];
    const specParser = createLogParser({ onEvent: (ev) => specEvents.push(ev) });
    specParser.push(
      "0.07.689.691 I common_speculative_init_result: creating MTP draft context against the target model 'M:/models/somemaker/Qwen3.5-9B-MTP-Q4_K_M.gguf'\n");
    let ev = specEvents.find((x) => x.id === 'spec_mode');
    assert(ev && ev.specMode === 'draft-mtp', `MTP engage line not parsed: ${JSON.stringify(specEvents)}`);
    assert(ev.key === '--spec-type', 'spec_mode row must answer the --spec-type knob');
    assert(/in-model/i.test(ev.actual), `MTP actual should say it needs no draft model: ${ev.actual}`);

    specEvents.length = 0;
    specParser.push(
      "0.07.568.137 I common_speculative_init_result: loading draft model 'M:/models/foo/draft-1b-Q4_K_M.gguf'\n");
    ev = specEvents.find((x) => x.id === 'spec_mode');
    assert(ev && ev.specMode === 'draft', `draft-model line not parsed: ${JSON.stringify(specEvents)}`);
    assert(ev.actual === 'draft model: draft-1b-Q4_K_M.gguf', `draft actual wrong: ${ev.actual}`);
    ok('speculation mode surfaces (MTP head vs separate draft model)');

    // The dangerous one: llama.cpp reports the draft unusable, DISABLES
    // speculation, and then serves requests perfectly normally. The only symptom
    // is that it is no faster — a silent no-op, so the panel has to say it.
    // Verbatim from a b10152 run with an assistant drafter under draft-eagle3.
    specEvents.length = 0;
    specParser.push(
      "0.04.557.068 E srv    load_model: failed to initialize speculative decoding context: draft model is not eagle3 (expected 3 extract layers, got 0)\n");
    ev = specEvents.find((x) => x.id === 'spec_mode');
    assert(ev && ev.specMode === 'failed', `silent spec-disable not parsed: ${JSON.stringify(specEvents)}`);
    assert(ev.warn === true, 'a silently disabled speculation row must be warn-styled');
    assert(/SPECULATION OFF/.test(ev.actual) && /not eagle3/.test(ev.actual),
      `row must state it is off AND why: ${ev.actual}`);

    // And the proof it IS working when it works: acceptance rate.
    specEvents.length = 0;
    specParser.push(
      '0.09.765.071 I slot print_timing: id  0 | task 0 | draft acceptance = 0.57143 (   24 accepted /    42 generated), mean len =  2.71\n');
    ev = specEvents.find((x) => x.id === 'spec_accept');
    assert(ev && ev.accepted === 24 && ev.drafted === 42 && ev.meanLen === 2.71,
      `acceptance not parsed: ${JSON.stringify(specEvents)}`);
    assert(/57% accepted/.test(ev.actual), `acceptance row wording: ${ev.actual}`);
    ok('speculation silently-off warns; acceptance rate proves it when it works');

    // Draft pairing that loads, initializes, then dies on the FIRST request.
    const specCrash = classifyCrash({
      exitCode: 1,
      lastLines: [
        '0.07.407.744 I srv    load_model: speculative decoding context initialized',
        '0.07.988.151 E decode: failed to initialize batch',
        '0.07.988.157 E spec      process: failed to decode draft batch, ret = -1',
        '0.07.988.235 E srv  update_slots: decode() failed: failed to process speculative batch',
      ],
    });
    assert(specCrash.mode === 'spec-batch', `first-request draft failure misclassified as ${specCrash.mode}`);
    assert(/draft-mtp/.test(specCrash.suggestions.join(' ')), 'card does not point at the companion-head fix');
    ok('draft pairing that fails at first request → its own card');

    // An image over the micro-batch on Gemma 4 (lines verbatim from run 4715,
    // b10970, 2026-09-16): 63 of the 66 crashes with no named mode that month.
    // The card names both numbers and both levers; it is not a config-class
    // failure (the server serves text and small images fine), so a restart
    // policy still applies and a sweep never stops on it.
    const imgLines = [
      '0.10.430.976 I slot process_mtmd: id  3 | task 0 | encoding mtmd batch from idx = 205, n_chunks = 1',
      '0.14.891.329 I decoding image batch 1/1, n_tokens_batch = 1102',
      'D:/a/llama.cpp/llama.cpp/src/llama-context.cpp:1726: GGML_ASSERT((cparams.causal_attn || cparams.n_ubatch >= n_tokens_all) && "non-causal attention requires n_ubatch >= n_tokens") failed',
    ];
    const imgCrash = classifyCrash({ exitCode: 3221226505, lastLines: imgLines, ubatch: 512 });
    assert(imgCrash.mode === 'image-ubatch', `image-over-ubatch abort misclassified as ${imgCrash.mode}`);
    assert(imgCrash.detail.imageTokens === 1102 && imgCrash.detail.ubatch === 512, `card detail: ${JSON.stringify(imgCrash.detail)}`);
    assert(imgCrash.message.includes('1102 tokens') && imgCrash.message.includes('(-ub) is 512'), `card does not name both numbers: ${imgCrash.message}`);
    assert(imgCrash.suggestions[0].includes('--ubatch-size to 2048') && imgCrash.suggestions[1].includes('--image-max-tokens 512'),
      `card does not name both levers: ${JSON.stringify(imgCrash.suggestions)}`);
    const imgBare = classifyCrash({ exitCode: 3221226505, lastLines: imgLines.slice(2) });
    assert(imgBare.mode === 'image-ubatch' && imgBare.detail.imageTokens === undefined && imgBare.suggestions[0].includes('2048'),
      'the assert line alone must still classify, without inventing numbers');
    assert(!DETERMINISTIC_FAILURE_MODES.includes('image-ubatch'), 'image-ubatch is a per-request abort, not a config-class failure');
    assert(/aborted itself/.test(classifyCrash({ exitCode: 3221226505, lastLines: ['nothing useful'] }).message),
      'exit 0xC0000409 with no pattern must say the process aborted on an assertion');
    ok('image larger than -ub → its own card: both numbers, both levers; 0xC0000409 named');

    // A CUDA OOM after the load (lines verbatim from run 4036, sweep 524): the
    // wall, not an unnamed crash — the sweep prunes on cuda-oom.
    const lateOom = classifyCrash({
      exitCode: 3221226505,
      lastLines: [
        '2.28.218.218 I cmn  common_init_: warming up the model with an empty run - please wait ... (--no-warmup to disable)',
        '2.57.222.444 D:\\a\\llama.cpp\\llama.cpp\\ggml\\src\\ggml-cuda\\ggml-cuda.cu:108: CUDA error',
        'E CUDA error: out of memory',
        '2.57.255.574 E   current device: 0, in function ggml_backend_cuda_buffer_set_tensor at D:\\a\\llama.cpp\\llama.cpp\\ggml\\src\\ggml-cuda\\ggml-cuda.cu:792',
      ],
    });
    assert(lateOom.mode === 'cuda-oom' && /after the model had loaded/.test(lateOom.message), `late CUDA OOM: ${lateOom.mode} / ${lateOom.message}`);
    assert(/terminated from outside Sindri/.test(classifyCrash({ exitCode: 1073807364, lastLines: ['nothing useful'] }).message),
      'exit 0x40010004 must read as an outside termination');
    ok('CUDA OOM after the load is cuda-oom (the wall); 0x40010004 reads as an outside termination');

    // System memory refused (3.5.5, review B18): the PC's RAM, not the card.
    // Lines verbatim from b13171, 2026-12-16 (--device none -c 200000000, the
    // path shortened). It read "CUDA out of memory" and advised keeping MORE
    // of the model in RAM.
    const ramOom = classifyCrash({
      exitCode: 1,
      vramEstimateMb: 5000,
      lastLines: [
        '0.05.772.865 E ggml_backend_cpu_buffer_type_alloc_buffer: failed to allocate buffer of size 2457600000000',
        '0.05.772.873 E ggml_backend_buft_alloc_buffer_n_default: failed to allocate CPU buffer of size 2457600000000',
        '0.06.539.197 E llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache',
        "0.06.539.207 E cmn  common_init_: failed to create context with model 'M:/LFM2-1.2B-RAG.Q8_0.gguf'",
        '0.06.541.384 E srv  server_run_i: exiting due to model loading error',
      ],
    });
    assert(ramOom.mode === 'host-oom' && /system memory/i.test(ramOom.title) && /2343750 MB/.test(ramOom.message) && !/CUDA|GPU ran out/.test(ramOom.title + ramOom.message),
      `a system-memory refusal: ${ramOom.mode} / ${ramOom.title} / ${ramOom.message}`);
    assert(!ramOom.suggestions.some((s) => /Raise --n-cpu-moe/.test(s)), `it advises putting more in RAM: ${ramOom.suggestions.join(' | ')}`);
    // The card's own refusal, as run 5150 printed it, stays the card's.
    const cardOom = classifyCrash({
      exitCode: 1,
      lastLines: [
        '0.09.1 E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 2343.00 MiB on device 0: cudaMalloc failed: out of memory',
        '0.09.2 E ggml_backend_buft_alloc_buffer_n_default: failed to allocate CUDA0 buffer of size 2456813568',
        '0.09.3 E llama_init_from_model: failed to initialize the context: failed to allocate buffer for rs cache',
      ],
    });
    assert(cardOom.mode === 'cuda-oom', `the card's refusal: ${cardOom.mode}`);
    // ... and with its first line gone from the tail: the buffer's name decides.
    const cardTail = classifyCrash({ exitCode: 1, lastLines: ['0.09.2 E ggml_backend_buft_alloc_buffer_n_default: failed to allocate CUDA0 buffer of size 2456813568'] });
    assert(cardTail.mode === 'cuda-oom', `the card's refusal without its cudaMalloc line: ${cardTail.mode}`);
    ok(`a system-memory refusal has its own card — ${ramOom.title}: ${ramOom.message}`);

    // Retired-flag exit: llama.cpp names the replacement in its own message.
    let crash = classifyCrash({
      exitCode: 1,
      lastLines: ['error while handling argument "--draft-max": the argument has been removed. use --spec-draft-n-max or --spec-ngram-mod-n-max'],
    });
    assert(crash.mode === 'flag-removed', `retired-flag exit misclassified as ${crash.mode}`);
    assert(crash.detail.flag === '--draft-max', `flag not extracted: ${JSON.stringify(crash.detail)}`);
    assert(crash.message.includes('--spec-draft-n-max'), 'card does not pass on the replacement');
    ok('retired-flag exit → readable card naming the replacement');

    // MTP on a headless model. Prints "exiting due to model loading error" too,
    // so this must outrank every load-failure pattern — that ordering is the test.
    crash = classifyCrash({
      exitCode: 1,
      lastLines: [
        "0.02.675.936 I common_speculative_init_result: creating MTP draft context against the target model 'M:/x.gguf'",
        '0.02.675.944 W llama_init_from_model: context type MTP requested but model doesn\'t contain MTP layers',
        '0.02.675.945 E common_speculative_init_result: failed to create MTP context',
        '0.02.677.115 E srv  llama_server: exiting due to model loading error',
      ],
    });
    assert(crash.mode === 'mtp-no-head', `MTP-no-head misclassified as ${crash.mode} (load-failure pattern outranked it)`);
    assert(/draft-simple|MTP head/i.test(crash.suggestions.join(' ')), 'card offers no way forward');
    ok('MTP-without-head exit → its own card, not "model incompatible"');

    if (realExe && realModel) {
      require('../src/main/db').getDb();
      const { getDb } = require('../src/main/db');
      const builds = require('../src/main/builds');
      const profiles = require('../src/main/profiles');
      const supervisor = require('../src/main/supervisor');
      const { ensureRegistry, loadRegistry } = require('../src/main/flag-registry');
      const { getModelMeta } = require('../src/main/gguf-meta');
      const { vramTotalMB } = require('../src/main/hardware');
      const b = (await builds.registerBuild(realExe)).build;
      await ensureRegistry(b.id);
      const meta = getModelMeta(realModel);
      assert(meta && meta.numLayers > 0, `real model has no block_count: ${realModel}`);

      // (1) The M8 criterion, checked (it was printed and never asserted until
      // 2026-09-07): "-ngl 99 on a 41-layer model reports 41/41, not 99".
      // llama.cpp counts the output layer, so the resolved total is
      // block_count + 1 (observed: LFM2-1.2B, 16 blocks, "offloaded 17/17
      // layers to GPU"). Where the build has --load-mode the profile passes
      // it, so the panel's Load mode row is proved on a real launch too — the
      // value list is the build's own (AD-1), never assumed.
      const lm = loadRegistry(b.id).find((f) => f.name === '--load-mode');
      const withLoadMode = !!(lm && Array.isArray(lm.enumValues) && lm.enumValues.includes('mmap'));
      const { id: pid } = await profiles.saveProfile({
        name: 'm8-live', buildId: b.id,
        args: { '--model': realModel, '--n-gpu-layers': '99', ...(withLoadMode ? { '--load-mode': 'mmap' } : {}) },
      });
      const started = await supervisor.startProfile(pid);
      assert(started.ok, `live start failed: ${JSON.stringify(started)}`);
      const live = await supervisor.waitForRun(started.runId, { timeoutMs: 300_000 });
      assert(live && live.state === 'running', `live run state: ${live && live.state}`);
      // The supervisor keeps each panel row as { key, actual, raw } (the
      // parser's numeric fields do not reach storage), so the assertions read
      // the row TEXT the user sees — the first cut compared two undefineds and
      // passed (2026-09-07).
      const acts = supervisor.getActuals(started.runId);
      console.log(`  live actuals: ${JSON.stringify(acts)}`);
      const offRow = acts.gpu_offload;
      const m = offRow && /^(\d+)\/(\d+) layers$/.exec(offRow.actual || '');
      assert(m, `gpu_offload row missing or unreadable: ${JSON.stringify(offRow)}`);
      const offloaded = Number(m[1]);
      const total = Number(m[2]);
      assert(offloaded === total, `-ngl 99 did not offload everything: ${offRow.actual}`);
      assert(total === meta.numLayers + 1,
        `resolved layer count ${total} is not block_count + 1 (${meta.numLayers + 1}) — the panel must show what llama.cpp resolved, not 99`);
      if (withLoadMode) {
        assert(acts.load_mode && acts.load_mode.actual === 'mmap', `Load mode row missing or wrong: ${JSON.stringify(acts.load_mode)}`);
        assert(!acts.deprecated_flag, `a --load-mode launch must not print W DEPRECATED: ${JSON.stringify(acts.deprecated_flag)}`);
      }
      await supervisor.stopRun(started.runId, 'smoke-done');
      ok(`live -ngl 99 launch reports ${offRow.actual} (block_count ${meta.numLayers} + output)${withLoadMode ? '; Load mode row = mmap, no deprecation row' : ' (build predates --load-mode)'}`);

      // (2) The §4.10 CUDA-OOM card, live — the leg m9 carried env-gated since
      // July and could never see: m9 shortens the health gate to 4 s for its
      // stand-in server (a module constant, read once), and a real model with
      // an absurd context is still allocating at 4 s. What the first honest
      // run showed (2026-09-07, LFM2-1.2B on b10068, -c 2000000, a 16 GB card
      // in a 63 GB host): llama.cpp's fit step warned "projected to use 26635
      // MiB vs 14983 free … n_gpu_layers already set by user, abort" and went
      // on; `llama_kv_cache: CUDA0 KV buffer size = 23439.00 MiB` was
      // ALLOCATED — the Windows driver spilled it into shared system RAM and
      // no `out of memory` line was ever printed. That spill is the sweep's
      // cliff (CLAUDE.md §5), seen at cudaMalloc. So this leg asserts what the
      // machine actually does with a context the card cannot hold and names
      // which of the two endings it got: the OOM card (the driver refused —
      // VRAM + shared exceeded, or sysmem fallback off), or a running server
      // whose KV cache is larger than the card (the spill). Either way the
      // supervisor finishes the run in one place and the panel tells the truth.
      // Behind its own variable since B20: what the card lacks of 26 GB goes
      // into system RAM, and a PC with 16 GB of it can freeze.
      if (hugeCtx) {
        const { id: oomPid } = await profiles.saveProfile({
          name: 'm8-live-oom', buildId: b.id,
          args: { '--model': realModel, '--n-gpu-layers': '99', '--ctx-size': '2000000' },
        });
        const oomStart = await supervisor.startProfile(oomPid, { stopActive: true });
        assert(oomStart.ok, `absurd-context start failed: ${JSON.stringify(oomStart)}`);
        let ending;
        try {
          const st = await supervisor.waitForRun(oomStart.runId, { timeoutMs: 180_000 });
          ending = { state: st.state };
        } catch (e) {
          if (e.timedOut) {
            await supervisor.stopRun(oomStart.runId, 'smoke-timeout');
            throw new Error('absurd-context launch neither ended nor came up within 180 s', { cause: e });
          }
          ending = { state: 'ended', error: e };
        }
        const vramMb = await vramTotalMB();
        // The run's own device footprint — llama.cpp's announced buffers summed
        // by the supervisor into runs.vram_actual_mb, the figure the sweep's
        // wall gates on (§9.2) — is the number that says "bigger than the card".
        // (The KV row's text leads with the cache total since 2026-09-07 —
        // the keyless kv_size row it replaced never fired: its size line also
        // carries the K/V breakdown and kv_types claimed it first.)
        const finishedRow = async (runId) => {
          for (let i = 0; i < 40; i++) {
            const row = getDb().prepare('SELECT status, failure_mode, exit_code, vram_actual_mb, ended_at FROM runs WHERE id = ?').get(runId);
            if (row && row.ended_at) return row;
            await new Promise((r) => setTimeout(r, 250));
          }
          throw new Error(`run ${runId} never finished in the DB`);
        };
        if (ending.state === 'running') {
          const a = supervisor.getActuals(oomStart.runId);
          await supervisor.stopRun(oomStart.runId, 'smoke-done');
          const row = await finishedRow(oomStart.runId);
          assert(row.vram_actual_mb != null && vramMb && row.vram_actual_mb > vramMb,
            `2M-context server came up but its announced device footprint (${row.vram_actual_mb} MiB) is not larger than the card (${vramMb} MiB) — not the spill this leg expects; KV row: ${JSON.stringify(a.kv_types)}`);
          ok(`absurd context: no CUDA OOM on this machine — llama.cpp announced ${row.vram_actual_mb} MiB of device buffers on a ${vramMb} MiB card (${a.kv_types ? a.kv_types.actual : 'no KV row'}) and the server came up: the driver spilled into shared RAM (the sweep's cliff, seen at cudaMalloc); the OOM card stays proved on the captured lines above`);
        } else {
          const row = getDb().prepare('SELECT failure_mode, exit_code, status FROM runs WHERE id = ?').get(oomStart.runId);
          assert(row && row.failure_mode === 'cuda-oom',
            `absurd context ended without the OOM card: ${JSON.stringify(row)} (${ending.error && ending.error.message})`);
          ok(`absurd context: real CUDA OOM -> '${row.failure_mode}' card (exit ${row.exit_code})`);
        }
      }
    } else {
      skip('-ngl 99 on a real server reports the layers llama.cpp resolved', 'set SINDRI_SMOKE_LLAMA_REAL and SINDRI_SMOKE_MODEL');
    }
    if (!(hugeCtx && realExe && realModel)) skip('a context far larger than the card: the CUDA-OOM card or the spill', 'set SINDRI_SMOKE_HUGE_CTX=1 as well; it can fill system RAM');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
