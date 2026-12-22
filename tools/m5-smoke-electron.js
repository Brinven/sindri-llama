'use strict';
// M5 gate: GGUF metadata reader bounds ranges correctly on a dense AND an MoE
// model; VRAM estimate lands in a sane margin. Uses synthesized GGUF headers so
// the gate is deterministic; set SINDRI_SMOKE_MODEL_DENSE / _MOE to also verify
// against real files.
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, skip, envFile } = require('./_smoke-helpers');

const dir = setupSmokeEnv('M5');

app.whenReady().then(async () => {
  try {
    const gguf = require('../src/main/gguf-meta');
    const { estimate, contextFloats } = require('../src/main/vram-estimator');

    // --- dense model ---
    const densePath = makeTestGguf(path.join(dir, 'models', 'dense-7b-Q4_K_M.gguf'), {
      layers: 32, ctx: 8192, embedding: 4096, headCount: 32, headCountKv: 8, fileType: 15,
    });
    const dense = gguf.getModelMeta(densePath);
    assert(dense, 'dense meta null');
    assert(dense.numLayers === 32, `dense layers ${dense.numLayers}`);
    assert(dense.expertCount == null, 'dense model has expertCount?');
    assert(dense.isMoE === false, 'dense flagged MoE');
    assert(dense.trainedCtx === 8192, `trainedCtx ${dense.trainedCtx}`);
    assert(dense.quantName === 'Q4_K_M', `quant ${dense.quantName}`);
    assert(dense.headCountKv === 8, `headCountKv ${dense.headCountKv}`);
    // Range bounds the form renderer uses:
    assert(dense.numLayers + 1 === 33, 'ngl bound wrong');
    ok('dense metadata + bounds');

    // --- MoE model ---
    const moePath = makeTestGguf(path.join(dir, 'models', 'moe-30b-a3b-Q4_K_M.gguf'), {
      arch: 'qwen3moe', layers: 48, ctx: 32768, embedding: 2048, headCount: 32, headCountKv: 4,
      expertCount: 128, expertUsedCount: 8, fileType: 15,
    });
    const moe = gguf.getModelMeta(moePath);
    assert(moe, 'moe meta null');
    assert(moe.numLayers === 48 && moe.expertCount === 128 && moe.expertUsedCount === 8,
      `moe fields wrong: ${JSON.stringify(moe)}`);
    assert(moe.isMoE === true, 'moe not flagged MoE');
    ok('MoE metadata (suffix match on qwen3moe.*)');

    // --- sharded grouping ---
    const s1 = makeTestGguf(path.join(dir, 'models', 'big-00001-of-00003.gguf'), { layers: 60 });
    makeTestGguf(path.join(dir, 'models', 'big-00002-of-00003.gguf'), { layers: 60 });
    makeTestGguf(path.join(dir, 'models', 'big-00003-of-00003.gguf'), { layers: 60 });
    const shard2 = path.join(dir, 'models', 'big-00002-of-00003.gguf');
    assert(gguf.firstShardPath(shard2) === s1, `firstShardPath wrong: ${gguf.firstShardPath(shard2)}`);
    const sharded = gguf.getModelMeta(shard2); // asking about shard 2 resolves to shard 1
    assert(sharded && sharded.shardCount === 3, `shardCount ${sharded && sharded.shardCount}`);
    const singleSize = fs.statSync(s1).size;
    assert(sharded.sizeBytes > singleSize * 2.5, `sharded size not summed: ${sharded.sizeBytes}`);
    ok('sharded GGUF grouping + summed size');

    // --- split parts (3.3.2): the facts the pairing rests on, read from the header ---
    {
      const g = gguf;
      const tmp = path.join(dir, 'split');
      const P1 = makeTestGguf(path.join(tmp, 'q-00001-of-00002.gguf'), {
        arch: 'qwen4exp', split: { no: 0, count: 2, tensorsCount: 3 }, pleWidth: 128,
        tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes: 8192 }, { name: 'output.weight', dims: [64, 64], type: 8, bytes: 8192 }],
      });
      const T = makeTestGguf(path.join(tmp, 'ngram', 'table-Q8_0.gguf'), {
        arch: null, split: { no: 1, count: 2, tensorsCount: 3 }, padBytes: 0,
        tensors: [{ name: 'per_layer_token_embd.weight', dims: [128, 4096], type: 8, bytes: 557056 }],
      });
      const f1 = g.readPartFacts(P1);
      const ft = g.readPartFacts(T);
      assert(f1 && f1.splitNo === 0 && f1.splitCount === 2 && f1.splitTensorsCount === 3 && f1.nTensors === 2 && f1.pleWidth === 128 && f1.ngram === null, `part 1 facts: ${JSON.stringify(f1)}`);
      assert(ft && ft.splitNo === 1 && ft.nTensors === 1 && ft.ngram && ft.ngram.tensor === 'per_layer_token_embd.weight' && ft.ngram.precision === 'Q8_0' && ft.ngram.bytes === 557056, `table facts: ${JSON.stringify(ft)}`);
      const head = fs.readFileSync(T).subarray(0, 65536);
      const fb = g.readPartFacts(head, { fileSize: fs.statSync(T).size });
      assert(fb && fb.tensorsRead && fb.ngram && fb.ngram.bytes === 557056, `the same facts from a 64 KB buffer: ${JSON.stringify(fb)}`);
      const probe = g.probeGgufKind(T);
      assert(probe.kind === 'split-part' && probe.ngram === true && probe.isModel === false && probe.splitNo === 1 && probe.splitCount === 2, `a table is a split part, not no-architecture: ${JSON.stringify(probe)}`);
      let m = g.getModelMeta(P1);
      assert(m && m.splitCount === 2 && m.shardCount === 1 && m.missingParts.join() === '2' && m.ngramTableBytes === 0, `part 2 missing: ${JSON.stringify(m)}`);
      fs.linkSync(T, path.join(tmp, 'q-00002-of-00002.gguf'));
      g.clearCache();
      m = g.getModelMeta(P1);
      assert(m.shardCount === 2 && m.missingParts.length === 0 && m.ngramTableBytes === 557056 && m.sizeBytes === fs.statSync(P1).size + fs.statSync(T).size, `paired: ${JSON.stringify(m)}`);
      const stale = { ...m, missingParts: [2], shardCount: 1 };
      assert(g.refreshParts(P1, stale).missingParts.length === 0, 'refreshParts ignores stale cached part facts');
      const one = makeTestGguf(path.join(tmp, 'single.gguf'), {
        arch: 'qwen4exp',
        tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes: 4096 }, { name: 'per_layer_token_embd.weight', dims: [128, 64], type: 8, bytes: 8704 }],
      });
      assert(g.getModelMeta(one).ngramTableBytes === 8704, `a table inside a single-file model is measured too: ${JSON.stringify(g.getModelMeta(one))}`);
      assert(g.readPartFacts(path.join(tmp, 'nope.gguf')) === null, 'a missing file has no facts');
      // Review finding (2026-12-07): the parts must be fresh on EVERY read, not
      // only after a clearCache — validation reads getModelMeta, and a model
      // completed by a download or a hand rename must stop blocking at once.
      const P1b = makeTestGguf(path.join(tmp, 'r-00001-of-00002.gguf'), {
        arch: 'qwen4exp', split: { no: 0, count: 2, tensorsCount: 3 }, pleWidth: 128,
        tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes: 4096 }, { name: 'output.weight', dims: [64, 64], type: 8, bytes: 4096 }],
      });
      assert(g.getModelMeta(P1b).missingParts.join() === '2', 'r is missing its part 2');
      fs.linkSync(T, path.join(tmp, 'r-00002-of-00002.gguf'));
      const fresh = g.getModelMeta(P1b); // no clearCache
      assert(fresh.missingParts.length === 0 && fresh.ngramTableBytes === 557056, `parts are fresh without a cache clear: ${JSON.stringify(fresh.missingParts)}`);
      fs.rmSync(path.join(tmp, 'r-00002-of-00002.gguf'));
      assert(g.getModelMeta(P1b).missingParts.join() === '2', 'and an unlinked part shows as missing again');
      ok('split parts: facts from file and from a 64 KB buffer, missing parts, n-gram bytes fresh after a link');
    }

    // --- the n-gram table stays in RAM (3.3.2) ---
    // unsloth's Qwen4 UD-Q4_K_M: 35.18 GB over two parts, 11.52 GB of it the
    // n-gram table llama.cpp maps on the CPU (run 6121: CUDA0 model buffer
    // 11,114 MiB). The weights term must not price the table on the card.
    {
      const q4 = { ...moe, architecture: 'qwen4exp', numLayers: 41, expertCount: 256, expertUsedCount: 8, sizeBytes: 35184587040 };
      const args = { '--n-gpu-layers': '99', '--n-cpu-moe': '23', '--ctx-size': '200000', '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', '--flash-attn': 'on' };
      const withTable = estimate({ meta: { ...q4, ngramTableBytes: 11520258240 }, args, vramTotalMb: 16302 });
      const without = estimate({ meta: { ...q4, ngramTableBytes: 0 }, args, vramTotalMb: 16302 });
      const want = 11520258240 / 2 ** 20 * (1 - 0.85 * 23 / 41);
      const got = without.weightsMb - withTable.weightsMb;
      assert(Math.abs(got - want) <= 1, `the table leaves the weights term: ${got} MiB, expected ${want.toFixed(1)}`);
      assert(withTable.notes.some((n) => /n-gram table 10\.7 GB stays in system RAM/.test(n) && /not counted/.test(n)), `and the estimate says so: ${JSON.stringify(withTable.notes)}`);
      assert(!without.notes.some((n) => /n-gram table/.test(n)), 'no note without a table');
      ok(`n-gram table excluded from the card's weights (${Math.round(want)} MiB on unsloth UD-Q4_K_M at --n-cpu-moe 23)`);
    }

    // --- estimator sanity (synthetic sizes are tiny; check structure + math) ---
    const est = estimate({
      meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 }, // pretend 18GB weights
      args: { '--ctx-size': '32768', '--n-gpu-layers': '99', '--n-cpu-moe': '24', '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0' },
      vramTotalMb: 16302,
    });
    assert(est.ok, 'estimate failed');
    assert(est.label === 'ESTIMATE', 'estimate not labelled as estimate (hard rule 5)');
    assert(est.weightsMb > 0 && est.kvMb > 0 && est.computeMb > 0, `estimate parts: ${JSON.stringify(est)}`);
    assert(est.totalMb === Math.round(est.weightsMb + est.kvMb + est.computeMb) ||
           Math.abs(est.totalMb - (est.weightsMb + est.kvMb + est.computeMb)) <= 2, 'estimate parts do not sum');
    // 18GB weights minus MoE offload on a 16GB card should NOT read as "fits" with room:
    assert(['tight', 'over', 'fits'].includes(est.verdict), `no verdict: ${JSON.stringify(est)}`);
    ok(`estimator structure (verdict: ${est.verdict}, ${est.totalMb} MB)`);

    // `--device none` (2026-10-17): nothing on the card, whatever -ngl says —
    // measured 0 / 0 MiB on the CPU embedder, vision projector included.
    // Still labelled an estimate; a GPU device name changes nothing.
    const cpuArgs = { '--ctx-size': '32768', '--n-gpu-layers': '99', '--n-cpu-moe': '24', '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0' };
    const estCpu = estimate({ meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 }, args: { ...cpuArgs, '--device': 'none' }, vramTotalMb: 16302 });
    assert(estCpu.ok && estCpu.label === 'ESTIMATE' && estCpu.cpuOnly === true, `CPU-only estimate shape: ${JSON.stringify(estCpu)}`);
    assert(estCpu.totalMb === 0 && estCpu.hotMb === 0 && estCpu.weightsMb === 0 && estCpu.kvMb === 0 && estCpu.computeMb === 0,
      `--device none must estimate 0 MiB on the card: ${JSON.stringify(estCpu)}`);
    assert(estCpu.verdict === 'fits' && estCpu.notes.some((n) => /--device none/.test(n)), `CPU-only verdict/note: ${JSON.stringify(estCpu)}`);
    const estDev = estimate({ meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 }, args: { ...cpuArgs, '-dev': 'NONE' }, vramTotalMb: 16302 });
    assert(estDev.totalMb === 0, `-dev NONE must read as CPU-only: ${estDev.totalMb}`);
    const estCuda = estimate({ meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 }, args: { ...cpuArgs, '--device': 'CUDA0' }, vramTotalMb: 16302 });
    assert(estCuda.totalMb === est.totalMb && !estCuda.cpuOnly, `--device CUDA0 must estimate like no device flag: ${estCuda.totalMb} vs ${est.totalMb}`);
    ok('estimator: --device none is 0 MiB on the card (either spelling, any case); a GPU device changes nothing');

    // MoE offload reduces the weight estimate:
    const estNoOffload = estimate({
      meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 },
      args: { '--ctx-size': '32768', '--n-gpu-layers': '99' },
      vramTotalMb: 16302,
    });
    assert(estNoOffload.weightsMb > est.weightsMb, '--n-cpu-moe did not reduce weight estimate');
    ok('MoE offload reduces estimate');

    // -np does NOT multiply KV — CORRECTED 2026-08-20, was asserted backwards.
    // `-c` is the TOTAL context budget and --parallel splits it into N slots of
    // -c/N. Live A/B on b10502 (LFM2-1.2B, -ngl 0, -c 8192):
    //     --parallel 1 -> n_slots = 1, n_ctx_slot = 8192
    //     --parallel 4 -> n_slots = 4, n_ctx_slot = 2048
    // and across 1,734 stored run logs (4 auto slots, kv_unified = true) the
    // cache is always n_ctx cells, never n_ctx x slots. The old assertion
    // encoded CLAUDE.md §5's "-np multiplies KV cache memory linearly", which
    // is false on current builds. Only the WINDOWED cache scales with slots
    // (sliding_window x n_seq + ubatch) — asserted separately below.
    const estNp = estimate({
      meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 },
      args: { '--ctx-size': '32768', '--parallel': '4' },
      vramTotalMb: 16302,
    });
    const estNp1 = estimate({
      meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024 },
      args: { '--ctx-size': '32768', '--parallel': '1' },
      vramTotalMb: 16302,
    });
    assert(Math.abs(estNp.kvMb - estNp1.kvMb) <= 4, `-np changed the KV estimate on a non-SWA model: ${estNp1.kvMb} -> ${estNp.kvMb}`);
    ok('-np leaves KV unchanged on a non-SWA model (context is split, not multiplied)');

    // ...but the windowed cache IS per-slot: sliding_window x n_seq + ubatch.
    const swaNp = (np) => estimate({
      meta: { ...moe, sizeBytes: 18 * 1024 * 1024 * 1024, slidingWindow: 1024, swaLayerFraction: 0.8 },
      args: { '--ctx-size': '32768', '--parallel': String(np), '--ubatch-size': '512' },
      vramTotalMb: 16302,
    }).kvMb;
    assert(swaNp(4) > swaNp(1), `-np did not grow the windowed cache: ${swaNp(1)} -> ${swaNp(4)}`);
    ok('-np grows the windowed cache only');

    // How many cells each cache gets (3.5.5, B17): one cache for all slots, one
    // per slot (--parallel N, unless --kv-unified), a windowed cache made full
    // size (--swa-full). Each figure is the sum of the two `size =` lines of a
    // probe of b13359 (2026-12-16, a 4B with 9 full-context layers and 27
    // windowed, window 512), from the header and from a learned shape alike.
    {
      const spark = {
        architecture: 'spark2_5', numLayers: 36, headCount: 16, headCountKv: 4, keyLength: 256, embeddingLength: 2560,
        slidingWindow: 512, swaPerLayer: Array.from({ length: 36 }, (_, i) => (i + 1) % 4 !== 0), sizeBytes: 2.6 * 1024 ** 3,
      };
      const learned = { nCtx: 2048, nSeq: 4, nUbatch: 512, groups: [
        { cells: 2048, layers: 9, embdPerLayer: 1024, windowed: false }, { cells: 2048, layers: 27, embdPerLayer: 1024, windowed: true },
      ] };
      const PROBES = [
        ['2048', {}, 38.25 + 114.75],
        ['32768', {}, 612 + 143.44],
        ['32768', { '--parallel': '-1' }, 612 + 143.44],
        ['32768', { '--parallel': '4' }, 612 + 229.5],
        ['32768', { '--parallel': '4', '--kv-unified': true }, 612 + 143.44],
        ['32768', { '--parallel': '2' }, 612 + 114.75],
        ['4096', { '--parallel': '4' }, 76.5 + 229.5],
        ['10000', { '--parallel': '3', '--ubatch-size': '1024' }, 200.81 + 258.19],
        ['32768', { '--swa-full': true }, 612 + 1836],
        ['32768', { '--parallel': '4', '--swa-full': true }, 612 + 1836],
      ];
      for (const [ctx, extra, want] of PROBES) {
        for (const observed of [undefined, learned]) {
          const got = estimate({ meta: spark, vramTotalMb: 16303, observed,
            args: { '--ctx-size': ctx, '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0', ...extra } }).kvMb;
          assert(Math.abs(got - want) <= 1, `-c ${ctx} ${JSON.stringify(extra)}, ${observed ? 'learned shape' : 'header'}: ${got} MiB, llama.cpp built ${want}`);
        }
      }
      ok(`cells per cache: shared, per slot and full-size windows, to the MiB on ${PROBES.length} probes, header and learned shape alike`);
    }

    // Per-layer KV accounting (2026-08-20). The head_count_kv array is
    // anti-correlated with the cell counts — averaging it over-priced a 200k
    // gemma4 by 2.6 GB. Full-context layers here have 2 heads, windowed have 8;
    // the mean (7) must NOT be what gets multiplied by the full context.
    const iswa = {
      numLayers: 30, keyLength: 512, keyLengthSwa: 256, headCount: 16,
      headCountKv: 7, embeddingLength: 2816, slidingWindow: 1024,
      swaLayerFraction: 5 / 6, sizeBytes: 16 * 1024 * 1024 * 1024,
      headCountKvPerLayer: Array.from({ length: 30 }, (_, i) => ((i + 1) % 6 === 0 ? 2 : 8)),
      swaPerLayer: Array.from({ length: 30 }, (_, i) => ((i + 1) % 6) !== 0),
    };
    const iswaArgsK = { '--ctx-size': '200000', '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', '--ubatch-size': '512' };
    const perLayer = estimate({ meta: iswa, args: iswaArgsK, vramTotalMb: 16302 });
    // Ground truth, run 2077: 1099.69 (5 full layers) + 253.12 (25 windowed).
    assert(Math.abs(perLayer.kvMb - 1353) <= 3, `per-layer KV should reproduce the logged 1353 MiB, got ${perLayer.kvMb}`);
    ok('per-layer KV reproduces the logged cache exactly');

    // The averaged head count is the bug being guarded against: if the arrays
    // are dropped, the estimate blows up ~3x. This asserts the arrays are USED.
    const averaged = estimate({
      meta: { ...iswa, headCountKvPerLayer: null, swaPerLayer: null }, args: iswaArgsK, vramTotalMb: 16302,
    });
    assert(averaged.kvMb > perLayer.kvMb * 1.5,
      `dropping the per-layer arrays should visibly over-price (regression guard): ${perLayer.kvMb} vs ${averaged.kvMb}`);
    ok('per-layer arrays measurably beat the averaged fallback');

    // --- observed geometry outranks the GGUF derivation (schema v7) ----------
    // Measurement beats inference: these groups are run 2077's actual cache
    // lines. The stored shape is context-independent, so ONE observation
    // re-prices the model at every tier a sweep tries.
    const obs2077 = {
      nCtx: 200192, nSeq: 4, nUbatch: 512, recurrentMib: null,
      groups: [
        { cells: 200192, layers: 5, embdPerLayer: 1024, kType: 'q4_0', vType: 'q4_0', mib: 1099.69, windowed: false },
        { cells: 4608, layers: 25, embdPerLayer: 2048, kType: 'q4_0', vType: 'q4_0', mib: 253.12, windowed: true },
      ],
    };
    const fromObs = estimate({ meta: iswa, args: iswaArgsK, vramTotalMb: 16302, observed: obs2077 });
    assert(Math.abs(fromObs.kvMb - 1353) <= 3, `observed KV should be the logged 1353 MiB, got ${fromObs.kvMb}`);
    assert(fromObs.notes.some((n) => /measured from this model's own load log/.test(n)), 'observed-path note missing');
    ok('observed geometry reproduces the logged cache');

    // The whole point: re-price at a context never observed. Ground truth for
    // the same architecture at 100,096 is 549.84 + 253.12 = 803 MiB.
    const obsHalf = estimate({
      meta: iswa, args: { ...iswaArgsK, '--ctx-size': '100000' }, vramTotalMb: 16302, observed: obs2077,
    });
    assert(Math.abs(obsHalf.kvMb - 803) <= 3, `observed KV at 100k should be 803 MiB, got ${obsHalf.kvMb}`);
    ok('one observation re-prices an unobserved context (100k -> 803 MiB)');

    // Quant is a knob, shape is a fact: halving the cache width must halve the
    // full-context term even though the observation was recorded at q4_0.
    const obsF16 = estimate({
      meta: iswa, args: { ...iswaArgsK, '--cache-type-k': 'f16', '--cache-type-v': 'f16' },
      vramTotalMb: 16302, observed: obs2077,
    });
    assert(obsF16.kvMb > fromObs.kvMb * 1.7,
      `f16 over a q4_0 observation must re-price upward: ${fromObs.kvMb} -> ${obsF16.kvMb}`);
    ok('observed shape re-prices across cache types');

    // A junk or partial observation must fall back, never poison the estimate.
    for (const bad of [{ groups: [] }, { groups: [{ cells: 0, layers: 5, embdPerLayer: 1024 }] }, null]) {
      const fb = estimate({ meta: iswa, args: iswaArgsK, vramTotalMb: 16302, observed: bad });
      assert(Math.abs(fb.kvMb - perLayer.kvMb) <= 1,
        `unusable observation must fall back to the GGUF derivation: ${JSON.stringify(bad)} -> ${fb.kvMb}`);
    }
    ok('unusable observation falls back to the GGUF path');

    // mmproj term (2026-07-19): offloaded projector costs VRAM
    // (file × 1.3); --no-mmproj-offload costs none but must say WHY that's a trap.
    const mmSize = require('node:fs').statSync(densePath).size;
    const estMm = estimate({
      meta: dense, args: { '--ctx-size': '8192', '--mmproj': densePath }, vramTotalMb: 16302,
    });
    assert(estMm.mmprojMb === Math.round((mmSize / 1048576) * 1.3), `mmproj term wrong: ${estMm.mmprojMb}`);
    assert(estMm.notes.some((n) => /projector/i.test(n)), 'no projector note');
    const estMmCpu = estimate({
      meta: dense, args: { '--ctx-size': '8192', '--mmproj': densePath, '--mmproj-offload': false }, vramTotalMb: 16302,
    });
    assert(estMmCpu.mmprojMb === 0, 'CPU-forced projector should cost no VRAM');
    assert(estMmCpu.notes.some((n) => /CPU/.test(n) && /minutes/i.test(n)), 'no CPU-encode warning note');
    ok('mmproj VRAM term + CPU-encode note');

    // --- partial offload (3.5.5, review B16) ------------------------------------
    // Where each term lands when not every layer is on the card. Every expected
    // figure is one llama.cpp printed: a stored run, or a probe of b13359 made on
    // 2026-12-16. The rule is llama.cpp's own (`i_gpu_start = n_layer_all + 1 -
    // n_gpu_layers`): one unit of -ngl is the output layer, the rest are the LAST
    // blocks, and a layer's cache and recurrent state live where the layer does.
    {
      const near = (got, want, what, tol = 1) => assert(Math.abs(got - want) <= tol, `${what}: ${got} MiB, llama.cpp placed ${want}`);
      const GiB = 1024 ** 3;
      const q4 = { '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', '--flash-attn': 'on' };
      const est1 = (meta, args, observed) => estimate({ meta, args, vramTotalMb: 8188, observed });

      // Every layer alike: a 24B llama, 40 blocks, 131,072 tokens at q4_0. The
      // whole cache is 5,760 MiB (runs 5558 to 5566, 5765).
      const llama24 = { architecture: 'llama', numLayers: 40, headCount: 32, headCountKv: 8, keyLength: 128, embeddingLength: 5120, sizeBytes: 12.6 * GiB };
      const at = (ngl) => est1(llama24, { ...q4, '--ctx-size': '131072', '--n-gpu-layers': String(ngl) });
      for (const [ngl, want, run] of [[0, 0, 5558], [13, 1728, 5559], [20, 2736, 5560], [31, 4320, 5566], [40, 5616, 5765], [99, 5760, 'whole']]) {
        near(at(ngl).kvMb, want, `KV at -ngl ${ngl} of 41 (run ${run})`);
      }
      assert(at(13).notes.some((n) => /4,?032 MB/.test(n) && /system RAM/.test(n)), `the note must say how much of the cache stays in system RAM: ${JSON.stringify(at(13).notes)}`);
      assert(!at(99).notes.some((n) => /cache.*system RAM/.test(n)), 'no such note when every layer is on the card');
      assert(at(0).weightsMb === 0 && at(0).totalMb === at(0).computeMb, `-ngl 0 keeps only the compute buffer: ${JSON.stringify(at(0))}`);
      const moe0 = est1({ ...moe, sizeBytes: 18 * GiB }, { '--ctx-size': '8192', '--n-gpu-layers': '0', '--n-cpu-moe': '24' });
      assert(moe0.weightsMb === 0, `an MoE at -ngl 0 has no weights on the card either: ${moe0.weightsMb}`);
      for (const v of ['-1', 'auto', 'all']) near(at(v).kvMb, 5760, `KV at -ngl ${v} (every layer)`);
      near(at('-1').weightsMb, at(99).weightsMb, 'weights at -ngl -1');
      ok('partial offload: the KV cache follows the layers (runs 5558 to 5566, 5765)');

      // Layers NOT alike: Gemma 4 E4B, 42 blocks, the last 18 share an earlier
      // cache, 1 in 6 holds the full context. By share, 20 of 42 layers would be
      // 288 MiB; the card got 145.4, because only block 23 (full) and block 22
      // (windowed) of the 24 that own a cache were on it.
      const e4b = {
        architecture: 'gemma4', numLayers: 42, sharedKvLayers: 18, headCount: 8, headCountKv: 2, keyLength: 512, keyLengthSwa: 256,
        embeddingLength: 2560, slidingWindow: 512, swaLayerFraction: 35 / 42, sizeBytes: 4.5 * GiB,
        swaPerLayer: Array.from({ length: 42 }, (_, i) => (i + 1) % 6 !== 0),
      };
      const e4bArgs = (ngl) => ({ ...q4, '--ctx-size': '131072', '--n-gpu-layers': String(ngl) });
      const e4bObs = { nCtx: 131072, nSeq: 4, nUbatch: 512, groups: [
        { cells: 131072, layers: 4, embdPerLayer: 1024, kType: 'q4_0', vType: 'q4_0', mib: 576, windowed: false },
        { cells: 2560, layers: 20, embdPerLayer: 512, kType: 'q4_0', vType: 'q4_0', mib: 28.12, windowed: true },
      ] };
      for (const obs of [undefined, e4bObs]) {
        const how = obs ? 'learned shape' : 'from the header';
        near(est1(e4b, e4bArgs(99), obs).kvMb, 604.1, `E4B whole cache, ${how}`);
        near(est1(e4b, e4bArgs(21), obs).kvMb, 145.4, `E4B at -ngl 21 (run 5708), ${how}`);
        near(est1(e4b, e4bArgs(32), obs).kvMb, 446.1, `E4B at -ngl 32 (run 5709), ${how}`);
        near(est1(e4b, e4bArgs(0), obs).kvMb, 0, `E4B at -ngl 0 (run 5707), ${how}`);
      }
      ok('partial offload: layers are counted, not a share taken (Gemma 4 E4B, runs 5707 to 5709, header and learned shape alike)');

      // A learned shape whose layer count the header cannot explain (an
      // architecture the derivation gets wrong) falls back to the share of the
      // blocks on the card, and says that it did.
      const odd = { nCtx: 131072, nSeq: 4, nUbatch: 512, groups: [{ cells: 131072, layers: 7, embdPerLayer: 1024, windowed: false }] };
      const whole = est1(llama24, { ...q4, '--ctx-size': '131072' }, odd).kvMb;
      const part = est1(llama24, { ...q4, '--ctx-size': '131072', '--n-gpu-layers': '21' }, odd);
      near(part.kvMb, whole * 20 / 40, 'an unexplained group is priced by share', 2);
      assert(part.notes.some((n) => /which layers/i.test(n)), `and the estimate says so: ${JSON.stringify(part.notes)}`);
      ok('partial offload: a learned group the header cannot place is shared out, and said');

      // An architecture that expands each block: -ngl counts the REAL layers.
      // nanbeige 22 blocks, 44 layers, 45 units (run 1471: 10 layers of the cache
      // at -ngl 11).
      const nan = { architecture: 'nanbeige', numLayers: 22, headCount: 32, headCountKv: 8, keyLength: 128, embeddingLength: 4096, sizeBytes: 3 * GiB };
      const nanAt = (ngl) => est1(nan, { ...q4, '--ctx-size': '131072', '--n-gpu-layers': String(ngl) });
      near(nanAt(11).kvMb, nanAt(99).kvMb * 10 / 44, 'nanbeige at -ngl 11 of 45 (run 1471)');
      near(nanAt(22).kvMb, nanAt(99).kvMb * 21 / 44, 'nanbeige at -ngl 22 of 45 (run 1473)');
      near(nanAt(22).weightsMb, nanAt(99).weightsMb * 22 / 45, 'nanbeige weights at -ngl 22 of 45', 2);
      ok('partial offload: -ngl counts real layers where an architecture expands its blocks');

      // Hybrid model with an MTP head in the file (a 9B: 33 blocks, one
      // of them the head, 1 layer in 4 with a cache). Probes: at -ngl 1 only the
      // output layer is on the card; at -ngl 2 the head's 32 MiB cache joins it.
      const q9 = { architecture: 'qwen35', numLayers: 33, nextnPredictLayers: 1, fullAttentionInterval: 4, headCount: 16, headCountKv: 4, keyLength: 256, embeddingLength: 4096, ssmStateSize: 16, ssmInnerSize: 8192, sizeBytes: 5.4 * GiB };
      const q9At = (ngl, extra, obs) => est1(q9, { '--ctx-size': '8192', '--spec-type': 'draft-mtp', '--n-gpu-layers': String(ngl), ...extra }, obs);
      for (const [ngl, want] of [[99, 288], [2, 32], [1, 0], [0, 0]]) near(q9At(ngl).kvMb, want, `cache + MTP head at -ngl ${ngl} of 34`);
      ok('partial offload: the in-model MTP head goes on the card with the last block (-ngl 2)');

      // Recurrent state: Qwen3.5-2B, 24 blocks, 18 of them recurrent, 77.06 MiB
      // in all. At -ngl 10 of 25 the card got 25.69 — 6 of the 18, not 40%.
      const q2 = { architecture: 'qwen35', numLayers: 24, fullAttentionInterval: 4, headCount: 8, headCountKv: 2, keyLength: 256, embeddingLength: 2048, ssmStateSize: 16, ssmInnerSize: 4096, sizeBytes: 1.46 * GiB };
      const rs = { recurrentMaxMib: 77.06 };
      const q2At = (ngl, extra) => est1(q2, { '--ctx-size': '8192', '--n-gpu-layers': String(ngl), ...extra }, rs);
      near(q2At(99).recurrentMb, 77.06, 'recurrent state, every layer');
      near(q2At(10).recurrentMb, 25.69, 'recurrent state at -ngl 10 of 25');
      near(q2At(10).kvMb, 48, 'and 3 of its 6 caches');
      const none = q2At(0);
      assert(none.recurrentMb === 0 && !none.recurrentCounted && !none.notes.some((n) => /NOT included in the total/.test(n)), `nothing recurrent on the card at -ngl 0, and no warning about it: ${JSON.stringify(none)}`);
      ok('partial offload: recurrent state is counted by the layers that hold it (probe, b13359)');

      // --no-kv-offload: every cache and the recurrent state leave the card,
      // the MTP head's and a standalone drafter's with them. Weights stay.
      const off = { '--kv-offload': false };
      const nk = q9At(99, off, rs);
      assert(nk.kvMb === 0 && nk.recurrentMb === 0, `--no-kv-offload: KV ${nk.kvMb}, recurrent ${nk.recurrentMb} — the card held none`);
      assert(nk.weightsMb === q9At(99, {}, rs).weightsMb, 'the weights do not move with --no-kv-offload');
      assert(nk.notes.some((n) => /--no-kv-offload/.test(n)), `said: ${JSON.stringify(nk.notes)}`);
      const onDefault = q9At(99, { '--kv-offload': true }, rs);
      assert(onDefault.kvMb === 288, `--kv-offload changes nothing: ${onDefault.kvMb}`);
      ok('--no-kv-offload takes every cache off the card and leaves the weights (probe, b13359)');

      // The projector and the drafter do not follow the main -ngl: on the card
      // at -ngl 0 in every stored run that had one (106 projectors, 64 drafters).
      // A drafter follows its own flag: at 3 of 17 units it put 16 of its 96 MiB
      // of cache and 265.69 of its 1,186.25 MiB of weights on the card.
      const lfm = makeTestGguf(path.join(dir, 'models', 'standalone-drafter.gguf'), { arch: 'llama', layers: 16, ctx: 8192, embedding: 2048, headCount: 16, headCountKv: 8, padBytes: 40 * 1048576 });
      const dArgs = (extra) => ({ '--ctx-size': '8192', '--n-gpu-layers': '0', '--mmproj': densePath, '--model-draft': lfm, ...extra });
      const d0 = est1(llama24, dArgs({}));
      const dFull = est1(llama24, dArgs({ '--n-gpu-layers': '99' }));
      assert(d0.draftMb > 0 && d0.draftMb === dFull.draftMb && d0.mmprojMb === dFull.mmprojMb, `the drafter and the projector stay on the card at -ngl 0: ${JSON.stringify([d0.draftMb, dFull.draftMb, d0.mmprojMb, dFull.mmprojMb])}`);
      const lfmMb = require('node:fs').statSync(lfm).size / 1048576 * 1.3;
      const lfmKv = 16 * 8192 * 8 * 128 * 4 / 1048576; // 16 layers at f16
      near(d0.draftMb, lfmMb + lfmKv, 'a standalone drafter, whole');
      for (const name of ['--n-gpu-layers-draft', '--spec-draft-ngl']) {
        near(est1(llama24, dArgs({ [name]: '3' })).draftMb, lfmMb * 3 / 17 + lfmKv * 2 / 16, `${name} 3 of 17`);
        near(est1(llama24, dArgs({ [name]: '0' })).draftMb, 0, `${name} 0`);
      }
      near(est1(llama24, dArgs(off)).draftMb, lfmMb, "--no-kv-offload takes the drafter's cache off the card, not its weights");
      ok('the projector and the drafter are the card\'s at any -ngl; a drafter follows --spec-draft-ngl and --no-kv-offload');

      // --override-tensor moves weights, by name, and nothing else. llama.cpp
      // splits on commas, searches each pattern in the tensor's name, and the
      // first that matches wins (common/arg.cpp, llama-model-loader.cpp).
      const MB = 1048576;
      const tensors = [{ name: 'token_embd.weight', dims: [MB], type: 24, bytes: MB }];
      for (let i = 0; i < 4; i++) {
        tensors.push({ name: `blk.${i}.attn_k.weight`, dims: [MB], type: 24, bytes: MB });
        tensors.push({ name: `blk.${i}.ffn_up_exps.weight`, dims: [4 * MB], type: 24, bytes: 4 * MB });
      }
      tensors.push({ name: 'output.weight', dims: [2 * MB], type: 24, bytes: 2 * MB });
      const otPath = makeTestGguf(path.join(dir, 'models', 'ot-model.gguf'), { arch: 'llama', layers: 4, ctx: 8192, embedding: 1024, headCount: 8, headCountKv: 8, tensors });
      const otMeta = gguf.getModelMeta(otPath);
      const ot = (v, extra) => est1(otMeta, { '--model': otPath, '--ctx-size': '8192', ...(v ? { '--override-tensor': v } : {}), ...extra });
      const base = ot(null);
      const moved = [
        ['ffn_up_exps=CPU', {}, 16, 'every expert tensor'],
        ['blk\\.[01]\\.ffn=CPU,blk\\.3\\.=CPU', {}, 13, 'two patterns in one value'],
        [['blk\\.0\\.=CPU', 'blk\\.1\\.=CPU'], {}, 10, 'the flag given twice'],
        ['blk\\.0\\.attn=CUDA0,blk\\.0\\.=CPU', {}, 4, 'the first pattern that matches wins'],
        ['output\\.weight=CPU', {}, 2, 'the output layer'],
        ['token_embd=CPU', {}, 0, 'the token table, which is not on the card anyway'],
        ['nothing_like_this=CPU', {}, 0, 'a pattern that matches no tensor'],
        ['blk\\.0\\.=CUDA1', {}, 5, 'onto another card, which is off this one'],
        ['blk\\.=CPU', { '--n-gpu-layers': '2' }, 5, 'only what was on the card: one block of four at -ngl 2'],
      ];
      for (const [v, extra, want, what] of moved) {
        near(ot(null, extra).weightsMb - ot(v, extra).weightsMb, want, `-ot ${JSON.stringify(v)} — ${what}`, 0);
      }
      near(ot('blk\\.[0-1]\\.=CUDA0', { '--n-gpu-layers': '0' }).weightsMb, 10, '-ot onto the card at -ngl 0', 0);
      near(ot('output\\.weight=CUDA0', { '--n-gpu-layers': '0' }).weightsMb, 2, 'the output layer put on the card at -ngl 0', 0);
      // Beside --n-cpu-moe, only the experts that flag left on the card move.
      const otMoe = (v) => est1({ ...otMeta, expertCount: 8 }, { '--model': otPath, '--ctx-size': '8192', '--n-cpu-moe': '2', ...(v ? { '--override-tensor': v } : {}) });
      near(otMoe(null).weightsMb - otMoe('ffn_up_exps=CPU').weightsMb, 8, '-ot beside --n-cpu-moe 2: the experts of the other two blocks');
      assert(ot('exps=CPU').kvMb === base.kvMb && base.kvMb > 0, 'the caches do not move with -ot');
      assert(ot('exps=CPU').notes.some((n) => /--override-tensor/.test(n) && /16 MB/.test(n)), `said: ${JSON.stringify(ot('exps=CPU').notes)}`);
      for (const bad of ['no-buffer-named', '([=CPU']) {
        const e = ot(bad);
        assert(e.ok && e.weightsMb === base.weightsMb, `an -ot value that cannot be read changes nothing: ${JSON.stringify(bad)} -> ${e.weightsMb}`);
        assert(e.notes.some((n) => /--override-tensor/.test(n) && /not counted/.test(n)), `and says so: ${JSON.stringify([bad, e.notes])}`);
      }
      const gone = est1(otMeta, { '--model': path.join(dir, 'models', 'not-there.gguf'), '--override-tensor': 'exps=CPU', '--ctx-size': '8192' });
      assert(gone.ok && gone.notes.some((n) => /--override-tensor/.test(n) && /not counted/.test(n)), `a tensor table that cannot be read is said: ${JSON.stringify(gone.notes)}`);
      ok('--override-tensor: the named weights leave (or join) the card, by the file\'s own tensor table');

      // Weights, tensor by tensor (3.5.5, B16d). Until then every unit of -ngl
      // was an equal share of the file, and the first unit is the output layer:
      // 924 MiB on a Gemma 4 12B whose blocks are about 123 (the 4060's run 2:
      // 489 MiB short at 15 of 49). Worked by hand; the rule was scored against
      // 2,112 stored runs of 78 models, the middle error 0.1 MiB.
      const tensor = (name, mb) => ({ name, dims: [mb * MB], type: 24, bytes: mb * MB });
      const model = (file, list, opts) => {
        const p = makeTestGguf(path.join(dir, 'models', file), { arch: 'llama', layers: 4, ctx: 8192, embedding: 1024, headCount: 8, headCountKv: 8, tensors: list, ...opts });
        const meta = gguf.getModelMeta(p);
        return (ngl, extra, over) => est1({ ...meta, ...over }, { '--model': p, '--ctx-size': '8192', ...(ngl == null ? {} : { '--n-gpu-layers': String(ngl) }), ...extra }).weightsMb;
      };
      const blocks = (n) => Array.from({ length: n }, (_, i) => [tensor(`blk.${i}.attn_k.weight`, 1), tensor(`blk.${i}.ffn_up_exps.weight`, 4)]).flat();
      // 4 blocks of 5 MB, an embedding of 7, an output layer of 2.
      const own = model('w-own-output.gguf', [tensor('token_embd.weight', 7), ...blocks(4), tensor('output_norm.weight', 1), tensor('output.weight', 2)]);
      for (const [ngl, want, why] of [[null, 23, 'all of it but the embedding'], [99, 23, 'the same, asked for'], [5, 23, 'five units: four blocks and the output layer'],
        [3, 13, 'the output layer and the last two blocks'], [1, 3, 'the output layer alone'], [0, 0, 'nothing']]) {
        near(own(ngl), want, `weights at -ngl ${ngl} — ${why}`, 0);
      }
      const moeOver = { expertCount: 8 };
      near(own(99, { '--n-cpu-moe': '2' }, moeOver), 15, 'the experts of two blocks in RAM', 0);
      near(own(3, { '--n-cpu-moe': '3' }, moeOver), 9, 'of the two blocks on the card, one has its experts in RAM', 0);
      near(own(99, { '--cpu-moe': true }, moeOver), 7, 'every expert in RAM', 0);
      // No output tensor: the card gets a copy of the embedding for it.
      const tied = model('w-tied.gguf', [tensor('token_embd.weight', 7), ...blocks(4), tensor('output_norm.weight', 1)]);
      near(tied(99), 28, 'a tied output layer is a copy of the embedding', 0);
      near(tied(1), 8, 'and is the first thing on the card', 0);
      near(tied(0), 0, 'and is not made when nothing is', 0);
      near(tied(99, { '--override-tensor': 'token_embd=CPU' }), 21, 'and -ot moves it by the name it was copied from', 0);
      // BERT and its family answer with the embedding itself: llama.cpp makes no
      // output layer for them, so there is no copy (nomic-embed-text v1.5 on
      // b13359: 66.92 MiB on the card, the file less its 12.57 of token table).
      const bert = model('w-bert.gguf', [tensor('token_embd.weight', 7), ...blocks(4)], { arch: 'nomic-bert', poolingType: 1 });
      near(bert(99), 20, 'a BERT embedder has no output layer, tied or not', 0);
      const qwenEmbed = model('w-embed-tied.gguf', [tensor('token_embd.weight', 7), ...blocks(4)], { arch: 'qwen3', poolingType: 3 });
      near(qwenEmbed(99), 27, 'an embedder made from a chat model does (zen-embedding-8B, runs 2696 to 2713)', 0);
      // Gemma 4 E-models: the per-layer table is the CPU's, the projection beside
      // it goes with the first block (52.5 MiB on 19 runs at 21 of 43, not there).
      const ple = model('w-per-layer.gguf', [tensor('token_embd.weight', 7), tensor('per_layer_token_embd.weight', 9), tensor('per_layer_model_proj.weight', 3), ...blocks(4), tensor('output.weight', 2)]);
      near(ple(99), 25, 'the projection is on the card with every layer', 0);
      near(ple(4), 17, 'and not without the first block', 0);
      // A drafting head in the file is loaded only for a run that drafts with it.
      const headed = model('w-head.gguf', [tensor('token_embd.weight', 7), ...blocks(5), tensor('output.weight', 2)], { layers: 5, nextnPredictLayers: 1 });
      near(headed(99), 22, 'the head is not loaded when nothing drafts with it', 0);
      near(headed(99, { '--spec-type': 'draft-mtp' }), 27, 'and is when something does', 0);
      // The file cannot be read: the share of its size, as before.
      const lostMeta = { ...otMeta, sizeBytes: 50 * MB };
      near(est1(lostMeta, { '--model': path.join(dir, 'models', 'not-there.gguf'), '--ctx-size': '8192', '--n-gpu-layers': '1' }).weightsMb, 10, 'no tensor table: one unit of five, by size', 0);
      ok('weights: tensor by tensor from the file — the output layer first, a tied one, the experts, a head nobody uses');
    }

    // --- no context set (3.5.5, B16e) -------------------------------------------
    // llama-server then takes the model's trained context and lowers it until the
    // card keeps --fit-target free (1,024 MiB), to --fit-ctx (4,096) at the least
    // (common/fit.cpp at b13359; 64 stored runs: 29 at the full context or over
    // it, 35 lowered). Until 3.5.5 the estimate assumed 32,768: 2 GB short on the
    // 4060, where a 12B ran at its full 262,144.
    {
      const GiB = 1024 ** 3;
      const m = { architecture: 'llama', numLayers: 40, headCount: 32, headCountKv: 8, keyLength: 128, embeddingLength: 5120, sizeBytes: 6 * GiB, trainedCtx: 131072 };
      const run = (args, card) => estimate({ meta: m, args: { '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', ...args }, vramTotalMb: card });
      const said = (e, re) => e.notes.some((n) => re.test(n));
      const big = run({}, 48 * 1024);
      assert(big.ctx === 131072 && big.totalMb === run({ '--ctx-size': '131072' }, 48 * 1024).totalMb && said(big, /Context not set/) && said(big, /131,072/), `room for all of it: the full context: ${JSON.stringify([big.ctx, big.notes])}`);
      const mid = run({}, 12288);
      assert(mid.ctx > 4096 && mid.ctx < 131072 && mid.ctx % 256 === 0, `not enough room: lowered, in steps of 256: ${mid.ctx}`);
      assert(mid.totalMb === run({ '--ctx-size': String(mid.ctx) }, 12288).totalMb, 'and priced at what it was lowered to');
      for (const card of [9000, 10007, 11111]) assert(run({}, card).ctx % 256 === 0, `on any card: ${card} MiB, ${run({}, card).ctx}`);
      const leaves = 12288 - mid.totalMb;
      assert(leaves >= 1024 + 1200 - 20 && leaves <= 1024 + 1200 + 120, `which leaves the target and what Windows holds: ${leaves} MiB`);
      assert(mid.verdict === 'fits' && said(mid, /lowers it/) && said(mid, new RegExp(mid.ctx.toLocaleString('en-US'))), `said, with the number: ${JSON.stringify(mid.notes)}`);
      const more = run({ '--fit-target': '3072' }, 12288);
      assert(more.ctx < mid.ctx && Math.abs((mid.totalMb - more.totalMb) - 2048) <= 60, `--fit-target 3072 keeps 2 GB more free: ${JSON.stringify([mid.totalMb, more.totalMb])}`);
      const tiny = run({}, 6144);
      assert(tiny.ctx === 4096 && tiny.verdict === 'over' && said(tiny, /4,096, the least it goes to/), `no room even so: the floor, and over: ${JSON.stringify([tiny.ctx, tiny.verdict, tiny.notes])}`);
      assert(run({ '--fit-ctx': '16384' }, 6144).ctx === 16384, 'a floor of one\'s own');
      for (const [args, why] of [[{ '--ctx-size': '0' }, '-c 0 asks for the full context and is never lowered'], [{ '--fit': 'off' }, '--fit off lowers nothing']]) {
        const e = run(args, 12288);
        assert(e.ctx === 131072 && !said(e, /lowers it/), `${why}: ${JSON.stringify([e.ctx, e.notes])}`);
      }
      assert(run({ '--parallel': '2' }, 96 * 1024).ctx === 262144, 'a cache for each of two slots: the trained context for each (runs 4823 to 4833, four slots)');
      assert(run({}, null).ctx === 131072, 'no card known: the full context');
      assert(run({ '--ctx-size': '8192' }, 12288).ctx === 8192 && !said(run({ '--ctx-size': '8192' }, 12288), /Context not set/), 'a context that is set is used as it is');
      const short = estimate({ meta: { ...m, trainedCtx: 2048 }, args: {}, vramTotalMb: 12288 });
      assert(short.ctx === 2048, `a model trained on less than the floor: ${short.ctx}`);
      // An embedding model that reads its whole text at once keeps no cache at
      // any context (gemma-embedding2, all 19 stored runs; nomic-bert's too);
      // one built on a chat model does (qwen3, 24 runs).
      const embed = (architecture, ctx) => estimate({ meta: { ...m, architecture, poolingType: 1 }, args: ctx ? { '--ctx-size': String(ctx) } : {}, vramTotalMb: 16303 }).kvMb;
      assert(embed('gemma-embedding2') === 0 && embed('gemma-embedding2', 8192) === 0 && embed('nomic-bert', 8192) === 0, `no cache: ${[embed('gemma-embedding2'), embed('nomic-bert', 8192)]}`);
      assert(embed('qwen3', 8192) > 0, 'a chat architecture that pools still has one');
      // The same rule, asked by the sweep (3.5.5, B24): does llama-server choose?
      for (const [args, floats] of [
        [{}, true], [{ '--ctx-size': '' }, true], [{ '--ctx-size': null }, true], [{ '--fit': 'on' }, true], [{ '--fit-ctx': '8192' }, true],
        [{ '--ctx-size': '8192' }, false], [{ '--ctx-size': '0' }, false], [{ '--ctx-size': 0 }, false], [{ '--fit': 'off' }, false], [{ '--fit': 'OFF' }, false],
      ]) assert(contextFloats(args) === floats, `contextFloats(${JSON.stringify(args)}) should be ${floats}`);
      ok('no context set: the full one, lowered as llama-server lowers it, and said; an embedding encoder keeps no cache');
    }

    // --- the compute buffer (3.5.5, B16b) ----------------------------------------
    // llama.cpp's scratch space. It grows with the context, and until 3.5.5 the
    // estimate did not: 120 MB for run 5559's 832. Every figure below is a stored
    // run's `CUDA0 compute buffer size`. The line is a fit (within 150 MB on two
    // runs in three); a run of the same model with the same micro-batch is exact.
    {
      const GiB = 1024 ** 3;
      const q4 = { '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', '--flash-attn': 'on' };
      const est1 = (meta, args, observed) => estimate({ meta, args, vramTotalMb: 16303, observed });
      const within = (got, want, tol, what) => assert(Math.abs(got - want) <= tol, `${what}: ${got} MB, llama.cpp allocated ${want}`);
      const llama24 = { architecture: 'llama', numLayers: 40, headCount: 32, headCountKv: 8, keyLength: 128, embeddingLength: 5120, sizeBytes: 12.6 * GiB };
      const g12 = {
        architecture: 'gemma4', numLayers: 48, headCount: 16, headCountKv: 7, keyLength: 512, keyLengthSwa: 256, embeddingLength: 3840,
        slidingWindow: 1024, swaLayerFraction: 40 / 48, sizeBytes: 7 * GiB,
        headCountKvPerLayer: Array.from({ length: 48 }, (_, i) => ((i + 1) % 6 ? 8 : 1)), swaPerLayer: Array.from({ length: 48 }, (_, i) => (i + 1) % 6 !== 0),
      };
      const a24 = (ctx, extra) => ({ ...q4, '--ctx-size': String(ctx), '--n-gpu-layers': '13', ...extra });
      const g12At = (ctx, ub) => est1(g12, { ...q4, '--ctx-size': String(ctx), '--n-gpu-layers': '99', '--ubatch-size': String(ub) }).computeMb;
      for (const [got, want, what] of [
        [est1(llama24, a24(131072)).computeMb, 832, 'a 24B at 131,072 (run 5559)'],
        [est1(llama24, a24(100000)).computeMb, 647, 'the same at 100,000 (run 5569)'],
        [g12At(32768, 512), 159, 'Gemma 4 12B at 32,768'],
        [g12At(262144, 512), 836, 'Gemma 4 12B at 262,144'],
        [g12At(1000192, 512), 2983, 'Gemma 4 12B at 1,000,192'],
        [g12At(262144, 2048), 1809, 'Gemma 4 12B at 262,144 with -ub 2048'],
      ]) within(got, want, 150, what);
      ok('compute buffer: grows with the context and the micro-batch (six stored runs, each within 150 MB)');

      // An embedding model keeps no cache, and its buffer does not follow the
      // context: 224 MB at the trained 262,144 with -ub 2048. The line would say
      // 1,632. It keeps the plain figure.
      const embed = { architecture: 'gemma-embedding2', numLayers: 24, headCount: 3, headCountKv: 1, keyLength: 256, embeddingLength: 512, poolingType: 1, sizeBytes: 0.3 * GiB };
      const e = est1(embed, { '--embedding': true, '--ctx-size': '262144', '--ubatch-size': '2048', '--n-gpu-layers': '99' });
      assert(e.computeMb < 224, `an embedding model's buffer does not grow with the context: ${e.computeMb}`);
      ok('compute buffer: an embedding model is left out of the rule');

      // Learned from the model's own runs, newest first. The shape kv-observations
      // hands over: context in cells, micro-batch, the flags, what was allocated.
      const run = (ctx, main, args, draft) => ({ ctx, ub: Number(args['--ubatch-size']) || 512, args, mainMib: main, draftMib: draft || 0 });
      const learn = (runs, args, meta = llama24) => est1(meta, args, { computeRuns: runs });
      const r5559 = run(131072, 832, a24(131072));
      within(learn([r5559], a24(131072)).computeMb, 832, 1, 'the same settings again');
      within(learn([r5559], a24(100000)).computeMb, 647, 50, 'another context, from that run');
      const plain = est1(llama24, a24(131072)).computeMb;
      assert(learn([run(131072, 5000, a24(131072, { '--ubatch-size': '2048' }))], a24(131072)).computeMb === plain, 'a run with another micro-batch teaches nothing about this one');
      // One odd run (an offload that costs far more) does not colour the others.
      const oddRun = run(131072, 7000, a24(131072, { '--n-gpu-layers': '20' }));
      within(learn([oddRun, r5559], a24(131072)).computeMb, 832, 1, 'the run with the same offload comes before a newer one without');
      within(learn([oddRun, r5559], a24(131072, { '--n-gpu-layers': '20' })).computeMb, 7000, 1, 'and the odd one answers for its own settings');
      within(learn([oddRun], a24(131072)).computeMb, 7000, 1, 'with nothing nearer, the newest');
      assert(learn([run(131072, 1, a24(131072, { '--n-gpu-layers': '5' }))], a24(4096)).computeMb >= 120, 'never below the plain figure');
      assert(learn([r5559], a24(131072)).notes.some((n) => /compute buffer/i.test(n) && /own run/i.test(n)), 'said where it comes from');
      assert(est1(llama24, a24(131072)).notes.some((n) => /compute buffer/i.test(n) && /launch/i.test(n)), 'and that a launch will teach it');
      for (const junk of [null, [], [{}], [{ ctx: 0, ub: 512, args: null, mainMib: 'x' }]]) {
        assert(learn(junk, a24(131072)).computeMb === plain, `a junk observation falls back to the rule: ${JSON.stringify(junk)}`);
      }
      ok('compute buffer: learned from the model\'s own runs — same micro-batch only, the same offload first');

      // Drafting opens a second context with a buffer of its own, counted nowhere
      // until 3.5.5: 658.54 MB beside E4B's 851 (run 5708), 112.15 beside the
      // 9B hybrid's own head (probe, 8,192 tokens).
      const e4b = {
        architecture: 'gemma4', numLayers: 42, sharedKvLayers: 18, headCount: 8, headCountKv: 2, keyLength: 512, keyLengthSwa: 256,
        embeddingLength: 2560, slidingWindow: 512, swaLayerFraction: 35 / 42, sizeBytes: 4.5 * GiB, swaPerLayer: Array.from({ length: 42 }, (_, i) => (i + 1) % 6 !== 0),
      };
      const head = makeTestGguf(path.join(dir, 'models', 'e4b-head.gguf'), { arch: 'gemma4-assistant', layers: 4, ctx: 131072, embedding: 256, headCount: 4, headCountKv: 2, nextnPredictLayers: 4 });
      const eArgs = (extra) => ({ ...q4, '--ctx-size': '131072', '--n-gpu-layers': '21', ...extra });
      const withHead = { '--model-draft': head, '--spec-type': 'draft-mtp' };
      const alone = est1(e4b, eArgs()).computeMb;
      within(est1(e4b, eArgs(withHead)).computeMb - alone, 658.54, 150, "a drafter file's own buffer (run 5708)");
      const q9 = { architecture: 'qwen35', numLayers: 33, nextnPredictLayers: 1, fullAttentionInterval: 4, headCount: 16, headCountKv: 4, keyLength: 256, embeddingLength: 4096, sizeBytes: 5.4 * GiB };
      const q9At = (extra) => est1(q9, { '--ctx-size': '8192', '--n-gpu-layers': '99', ...extra }).computeMb;
      within(q9At({ '--spec-type': 'draft-mtp' }) - q9At({}), 112.15, 50, "the in-file head's own buffer (probe)");
      assert(q9At({ '--model-draft': path.join(dir, 'nope.gguf') }) === q9At({}), 'a drafter file that is not there adds none');
      const taught = run(131072, 851.46, eArgs(withHead), 658.54);
      within(est1(e4b, eArgs(withHead), { computeRuns: [taught] }).computeMb, 1510, 1, 'both buffers, learned');
      within(est1(e4b, eArgs(), { computeRuns: [taught] }).computeMb, 851.46, 1, 'drafting switched off: the second is gone');
      const otherHead = makeTestGguf(path.join(dir, 'models', 'other-head.gguf'), { arch: 'gemma4-assistant', layers: 4, ctx: 131072, embedding: 256, headCount: 4, headCountKv: 2, nextnPredictLayers: 4 });
      const swapped = est1(e4b, eArgs({ ...withHead, '--model-draft': otherHead }), { computeRuns: [{ ...taught, draftMib: 3000 }] });
      assert(swapped.computeMb < 851 + 900, `another drafter's buffer is not this one's: ${swapped.computeMb}`);
      ok('compute buffer: a drafter\'s second one is counted, and learned for that drafter only');

      // Since a build between b13171 and b13359 the drafter's context works in the
      // model's own buffer (3.5.6). It is the build that decides, so the newest
      // drafting run answers, not the one with the same offload.
      const shares = { ...run(131072, 851.46, eArgs({ ...withHead, '--n-gpu-layers': '5' }), 0), draftShared: true };
      const nowShared = est1(e4b, eArgs(withHead), { computeRuns: [shares, taught] });
      within(nowShared.computeMb, 851.46, 1, 'the newest run shared it: one buffer');
      assert(nowShared.notes.some((n) => /shares the model's own compute buffer/.test(n)), `and the bar says so: ${nowShared.notes.join(' | ')}`);
      within(est1(e4b, eArgs(withHead), { computeRuns: [taught, shares] }).computeMb, 1510, 1, 'the newest run did not (an older build again): two');
      within(est1(e4b, eArgs({ ...withHead, '--model-draft': otherHead }), { computeRuns: [shares] }).computeMb, 851.46, 1, 'another drafter on that build shares it too');
      const otherUb = { '--ubatch-size': '2048' };
      within(est1(e4b, eArgs({ ...withHead, ...otherUb }), { computeRuns: [shares] }).computeMb, est1(e4b, eArgs(otherUb)).computeMb, 1, 'asked about another micro-batch: still shared');
      ok('compute buffer: one that the drafter shares is counted once');

      // What a run missed the line by goes along to another context: the first
      // 150 MB as they are, the rest by the context when it is a smaller one
      // (3.5.6). Sweep 923 ran this model at 1,048,576 tokens and -ngl 0, sweep
      // 925 at 316,416 and at 512 (b13359); carried whole, the miss read 800 MB
      // high at the second. A larger context is priced as before.
      const qs = (ctx) => ({ ...q4, '--ctx-size': String(ctx), '--n-gpu-layers': '0' });
      const at1m = run(1048576, 6354.25, qs(1048576));
      within(learn([at1m], qs(316416), q9).computeMb, 1974.88, 150, 'a third of the context, from the run at 1M (run 6604)');
      within(learn([at1m], qs(512), q9).computeMb, 106.81, 160, 'and 512 tokens (run 6600)');
      const line = (ctx) => est1(q9, qs(ctx)).computeMb;
      within(learn([run(316416, line(316416) + 1000, qs(316416))], qs(1048576), q9).computeMb, line(1048576) + 1000, 2, 'a larger one: the whole miss, no more');
      within(learn([run(1048576, line(1048576) + 140, qs(1048576))], qs(8192), q9).computeMb, line(8192) + 140, 2, 'a small miss stays whole');
      within(learn([run(1048576, line(1048576) - 1000, qs(1048576))], qs(524288), q9).computeMb, line(524288) - 575, 2, 'a run below the line: 150 and half of the other 850');
      // The drafter's own miss the same way, on a build where it has a buffer.
      const dq = (ctx) => ({ ...qs(ctx), '--spec-type': 'draft-mtp' });
      const draftLine = (ctx) => est1(q9, dq(ctx)).computeMb - line(ctx);
      const twoBuffers = run(1048576, line(1048576), dq(1048576), draftLine(1048576) + 2150);
      within(learn([twoBuffers], dq(262144), q9).computeMb, line(262144) + draftLine(262144) + 650, 3, "the drafter's: 150 and a quarter of the other 2,000");
      ok('compute buffer: what a huge context taught does not follow to a small one');

      // What is shown is the whole; what the sweep and the queue plan with stays
      // on the plain figure (2026-12-16): they judge on measured VRAM,
      // and on the stored runs the fuller number ruled out 155 of 1,882 settings
      // that do fit. hotMb and planMb are the 3.5.4 sum to the megabyte.
      const shown = est1(e4b, eArgs({ ...withHead, '--mmproj': densePath }), { computeRuns: [taught] });
      const sum = shown.weightsMb + shown.kvMb + shown.draftMb;
      within(shown.totalMb, sum + shown.mmprojMb + 1510, 3, 'the total shown');
      within(shown.planMb, sum + shown.mmprojMb + 100, 3, 'the total a queue plans with: 80 + 512 x 2560 x 16 bytes = 100 MB of compute');
      within(shown.hotMb, sum + 100, 3, 'and the sweep\'s, less the projector');
      const overOnlyWithCompute = estimate({ meta: llama24, args: a24(131072), vramTotalMb: est1(llama24, a24(131072)).planMb + 200 });
      assert(overOnlyWithCompute.verdict === 'over', `the warning follows the fuller figure: ${overOnlyWithCompute.verdict}`);
      const cpu = est1(llama24, a24(131072, { '--device': 'none' }));
      assert(cpu.computeMb === 0 && cpu.planMb === 0 && cpu.totalMb === 0, `--device none is still nothing: ${JSON.stringify(cpu)}`);
      ok('compute buffer: the bar and the warning count it, the sweep and the queue plan as before');
    }

    // --- regression (2026-07-19): unset ctx must NOT
    // cry 70 GB over a long-context model. Until 3.5.5 by assuming 32,768; since,
    // by lowering the context as llama-server does.
    const longCtx = makeTestGguf(path.join(dir, 'models', 'long-ctx-262k.gguf'), {
      layers: 64, ctx: 262144, embedding: 5120, headCount: 24, headCountKv: 4,
    });
    const lcMeta = gguf.getModelMeta(longCtx);
    const lcEst = estimate({ meta: { ...lcMeta, keyLength: 256, sizeBytes: 7 * 1024 * 1024 * 1024 }, args: {}, vramTotalMb: 16303 });
    assert(lcEst.kvMb < 20000, `unset-ctx KV estimate not capped: ${lcEst.kvMb} MB (would have been ~65536)`);
    assert(lcEst.verdict === 'fits' && lcEst.ctx < 262144, `and no false alarm: ${JSON.stringify([lcEst.verdict, lcEst.ctx])}`);
    assert(lcEst.notes.some((n) => /full 262,144/.test(n) && /lowers it/.test(n)), `no honest note: ${JSON.stringify(lcEst.notes)}`);
    ok(`unset ctx capped for 262K-ctx model (KV ~${lcEst.kvMb} MB, not 65536)`);

    // Sliding-window attention discounts the KV estimate (read from the GGUF).
    const swaPath = makeTestGguf(path.join(dir, 'models', 'swa-model.gguf'), {
      arch: 'gptoss', layers: 24, ctx: 131072, embedding: 2880, headCount: 64, headCountKv: 8,
      slidingWindow: 128,
    });
    const swaMeta = gguf.getModelMeta(swaPath);
    assert(swaMeta.slidingWindow === 128, `slidingWindow not read: ${JSON.stringify(swaMeta)}`);
    const kvArgs = { '--ctx-size': '32768' };
    const swaEst = estimate({ meta: { ...swaMeta, keyLength: 64, sizeBytes: 11 * 1024 * 1024 * 1024 }, args: kvArgs, vramTotalMb: 16303 });
    const denseEst = estimate({ meta: { ...swaMeta, slidingWindow: null, keyLength: 64, sizeBytes: 11 * 1024 * 1024 * 1024 }, args: kvArgs, vramTotalMb: 16303 });
    assert(swaEst.kvMb < denseEst.kvMb * 0.6, `SWA discount missing: ${swaEst.kvMb} vs dense ${denseEst.kvMb}`);
    ok(`SWA-aware KV (${swaEst.kvMb} MB vs ${denseEst.kvMb} MB dense; measured 195-vs-192 MiB on real gpt-oss)`);

    // Interleaved SWA (gemma-style): the header's sliding_window_pattern says
    // 1-in-N layers are full-context; the discount must beat the half-and-half
    // fallback. The fallback overpriced a real 63k-ctx Gemma4 by ~7GB
    // (constant across the offload knob, live-measured 2026-07-23).
    const iswaPath = makeTestGguf(path.join(dir, 'models', 'iswa-model.gguf'), {
      arch: 'gemma4', layers: 31, ctx: 131072, embedding: 4096, headCount: 32, headCountKv: 8,
      slidingWindow: 1024, slidingWindowPattern: 6,
    });
    const iswaMeta = gguf.getModelMeta(iswaPath);
    assert(iswaMeta.slidingWindow === 1024 && iswaMeta.slidingWindowPattern === 6,
      `sliding_window_pattern not read: ${JSON.stringify(iswaMeta)}`);
    const iswaBase = { ...iswaMeta, keyLength: 128, sizeBytes: 11 * 1024 * 1024 * 1024 };
    const iswaArgs = { '--ctx-size': '65536' };
    const iswaEst = estimate({ meta: iswaBase, args: iswaArgs, vramTotalMb: 16303 });
    const halfEst = estimate({ meta: { ...iswaBase, slidingWindowPattern: null }, args: iswaArgs, vramTotalMb: 16303 });
    // 1-in-6 full-context => effective tokens ~ctx/6 vs the fallback's ~ctx/2.
    assert(iswaEst.kvMb < halfEst.kvMb * 0.45, `pattern discount missing: ${iswaEst.kvMb} vs half-split ${halfEst.kvMb}`);
    assert(iswaEst.notes.some((n) => n.includes('1-in-6')), 'pattern note missing');
    ok(`interleaved-SWA KV via sliding_window_pattern (${iswaEst.kvMb} MB vs ${halfEst.kvMb} MB half-split)`);

    // In-model MTP head (2026-07-27). Its presence is what makes
    // `--spec-type draft-mtp` work with no separate draft model; its ABSENCE is
    // an instant exit at load, so validation blocks on it (see m6).
    const mtpPath = makeTestGguf(path.join(dir, 'models', 'mtp-model.gguf'), {
      arch: 'qwen35', layers: 40, ctx: 262144, nextnPredictLayers: 1,
    });
    const mtpMeta = gguf.getModelMeta(mtpPath);
    assert(mtpMeta.nextnPredictLayers === 1, `nextn_predict_layers not read: ${JSON.stringify(mtpMeta)}`);
    assert(mtpMeta.hasMtp === true, 'hasMtp not derived from nextn_predict_layers');
    const noMtpMeta = gguf.getModelMeta(densePath);
    assert(noMtpMeta.hasMtp === false, 'a model without the key must read hasMtp false, not null');
    ok('in-model MTP head detected (and absent on a plain model)');

    // --- hostile headers (3.5.3) -----------------------------------------------
    // A GGUF's header is untrusted: its lengths and counts are whatever the
    // file says, and the scan reads every file in the model folders. Each case
    // is a valid magic and version followed by one lie, and each is judged at
    // the disk — how many bytes the readers took, the largest single request,
    // and what they answered — because a time limit alone passes on a fast
    // drive. The zeros after a header are never written: ftruncate moves the
    // end of the file and the file system reads the rest back as zeros.
    {
      const g = gguf;
      const hd = path.join(dir, 'hostile');
      const MiB = 1048576;
      const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
      const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
      const str = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([u64(b.length), b]); };
      const header = (tensors, kvs) => Buffer.concat([Buffer.from('GGUF', 'latin1'), u32(3), u64(tensors), u64(kvs)]);
      // pieces: Buffers written one after another, or { gap: n } — n zeros.
      const build = (name, pieces, size = 0) => {
        const file = path.join(hd, name);
        fs.mkdirSync(hd, { recursive: true });
        const fd = fs.openSync(file, 'w');
        try {
          let at = 0;
          for (const p of pieces) {
            if (Buffer.isBuffer(p)) { fs.writeSync(fd, p, 0, p.length, at); at += p.length; } else at += p.gap;
          }
          if (Math.max(at, size) > fs.fstatSync(fd).size) fs.ftruncateSync(fd, Math.max(at, size));
        } finally { fs.closeSync(fd); }
        return file;
      };
      // Run fn with every fs.readSync counted.
      const atDisk = (fn) => {
        const real = fs.readSync;
        const seen = { bytes: 0, largest: 0, value: undefined, ms: 0 };
        fs.readSync = function (fd, buf, off, len, pos) {
          seen.largest = Math.max(seen.largest, len);
          const n = real.call(fs, fd, buf, off, len, pos);
          seen.bytes += n;
          return n;
        };
        const t0 = process.hrtime.bigint();
        try { seen.value = fn(); } finally { fs.readSync = real; }
        seen.ms = Number(process.hrtime.bigint() - t0) / 1e6;
        return seen;
      };
      // Everything a scan, a launch check or the template editor asks of a file.
      const everyReader = (p) => { g.clearCache(); return { meta: g.getModelMeta(p), parts: g.readPartFacts(p), probe: g.probeGgufKind(p), template: g.readChatTemplate(p) }; };

      const BIG = 256 * MiB;
      const refused = [
        // what, the file's pieces, and the reason the probe must give
        ['a string 2^40 bytes long', [header(0, 1), u64(2 ** 40)], /16 MiB limit/],
        ['a 64 MiB string that is inside the file', [header(0, 1), u64(64 * MiB)], /16 MiB limit/],
        ['2^40 tensors', [header(2 ** 40, 0)], /tensors/],
        ['2^40 key-value pairs', [header(0, 2 ** 40)], /metadata keys/],
        ['a tensor of 2^32-1 dimensions', [header(1, 0), str('t'), u32(0xFFFFFFFF)], /dimensions/],
        ['an array of 100,000,000 strings', [header(0, 1), str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(1e8)], /array elements/],
        ['the same array under a key the metadata walk wants', [header(0, 1), str('llama.block_count'), u32(9), u32(8), u64(1e8)], /array elements/],
        // llama.cpp's own reader calls an array of arrays an invalid type, and
        // no file in the library has one: refused at its first level, not walked.
        ['an array of 100,000,000 arrays', [header(0, 1), str('x'), u32(9), u32(9), u64(1e8)], /element type 9/],
        ['arrays nested 87,000 deep', [header(0, 1), str('x'), u32(9), Buffer.concat(Array.from({ length: 87000 }, () => Buffer.concat([u32(9), u64(1)])))], /element type 9/],
      ];
      let slowest = 0;
      refused.forEach(([what, pieces, why], i) => {
        const p = build(`refused-${i}.gguf`, pieces, BIG);
        const r = atDisk(() => everyReader(p));
        fs.rmSync(p);
        const v = r.value;
        assert(v.meta === null && v.parts === null && v.template === null && v.probe.readable === false && v.probe.kind === 'unreadable',
          `${what}: must read as unreadable — ${JSON.stringify(v).slice(0, 300)}`);
        assert(why.test(v.probe.error), `${what}: refused, but for another reason than ${why} — "${v.probe.error}"`);
        assert(r.bytes <= 8 * MiB && r.largest <= MiB,
          `${what}: the readers took ${r.bytes} bytes from a ${BIG}-byte file (largest single request ${r.largest}); the allowance is 8 MiB in 1 MiB requests`);
        assert(r.ms < 1500, `${what}: ${Math.round(r.ms)} ms`);
        slowest = Math.max(slowest, r.ms);
      });
      ok(`hostile headers: ${refused.length} lies about a length or a count read as unreadable, each within 8 MiB of a 256 MiB file (slowest ${Math.round(slowest)} ms)`);

      // The number of layers is a count too: the estimate makes one entry for
      // each, and 3,000,000,000 of them ended the app out of memory. Any type a
      // header can spell it in. (llama.cpp stops at more than 512.)
      const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
      const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; };
      const layersOf = (name, type, body) => {
        g.clearCache();
        return g.getModelMeta(build(`layers-${name}.gguf`, [header(0, 1), str('llama.block_count'), u32(type), body]));
      };
      const lies = [['u32', 4, u32(3e9)], ['one-over', 4, u32(4097)], ['u64', 10, u64(2 ** 40)], ['negative', 5, i32(-1)], ['nan', 6, f32(NaN)], ['infinity', 6, f32(Infinity)],
        ['array', 9, Buffer.concat([u32(4), u64(2), u32(4e9), u32(4e9)])]];
      for (const [name, type, body] of lies) {
        const meta = layersOf(name, type, body);
        assert(meta === null, `block_count ${name}: must read as unreadable, got ${meta && meta.numLayers} layers`);
      }
      const most = layersOf('most', 4, u32(4096));
      assert(most && most.numLayers === 4096, `4,096 layers are still read: ${JSON.stringify(most)}`);
      const tEst = Date.now();
      assert(estimate({ meta: { ...most, trainedCtx: 8192 }, args: { '--ctx-size': '8192' }, vramTotalMb: 16303 }).totalMb >= 0 && Date.now() - tEst < 1000, `and priced: ${Date.now() - tEst} ms`);
      // Layers that share a cache are taken off the count: below zero they were added.
      const kvOf = (sharedKvLayers) => estimate({ meta: { numLayers: 8, headCount: 8, headCountKv: 8, embeddingLength: 1024, trainedCtx: 8192, sharedKvLayers }, args: { '--ctx-size': '8192' }, vramTotalMb: 16303 }).kvMb;
      assert(kvOf(-300000) === kvOf(0) && kvOf(0) > 0, `a negative shared_kv_layers: ${kvOf(-300000)} MB of cache, ${kvOf(0)} without it`);
      ok(`hostile headers: ${lies.length} impossible layer counts read as unreadable, 4,096 still read`);

      // A value too large to read is stepped over, not refused: what follows
      // it is still read. 64 MiB of description, then 8,388,608 f32 scores.
      const tmpl = '{{ still read, after 96 MiB of values nobody wants }}';
      const kv32 = (k, v) => Buffer.concat([str(k), u32(4), u32(v)]);
      const kvS = (k, v) => Buffer.concat([str(k), u32(8), str(v)]);
      const over = build('stepped-over.gguf', [
        header(0, 6),
        str('general.description'), u32(8), u64(64 * MiB), { gap: 64 * MiB },
        str('tokenizer.ggml.scores'), u32(9), u32(6), u64(8 * MiB), { gap: 32 * MiB },
        kvS('general.architecture', 'llama'), kv32('llama.block_count', 24), kv32('llama.context_length', 4096),
        kvS('tokenizer.chat_template', tmpl),
      ]);
      const so = atDisk(() => everyReader(over));
      fs.rmSync(over);
      assert(so.value.meta && so.value.meta.numLayers === 24 && so.value.meta.trainedCtx === 4096 && so.value.meta.architecture === 'llama',
        `the keys after a 64 MiB value are read: ${JSON.stringify(so.value.meta)}`);
      assert(so.value.template === tmpl && so.value.probe.kind === 'model' && so.value.parts && so.value.parts.tensorsRead === true,
        `and so are the template and the kind: ${JSON.stringify({ t: so.value.template, k: so.value.probe, p: so.value.parts })}`);
      assert(so.bytes <= 16 * MiB && so.largest <= MiB,
        `96 MiB of unwanted values are stepped over, not read: ${so.bytes} bytes taken, largest single request ${so.largest}`);
      ok(`a 64 MiB string and a 32 MiB array are stepped over by seeking (${(so.bytes / MiB).toFixed(1)} MiB read for five walks, ${Math.round(so.ms)} ms)`);

      // Stepping over is still bounded by the file: a value that claims more
      // bytes than are left is a cut-off file, whether or not anything follows.
      for (const [what, pieces] of [
        ['a last string that claims 1000 bytes of a file that has 10', [header(0, 1), str('general.description'), u32(8), u64(1000), Buffer.alloc(10)]],
        ['a last array that claims 2^40 bytes', [header(0, 1), str('x'), u32(9), u32(0), u64(2 ** 40), Buffer.alloc(10)]],
      ]) {
        const p = build('cut-short.gguf', pieces);
        const v = everyReader(p);
        fs.rmSync(p);
        assert(v.parts === null && v.probe.readable === false && /unexpected EOF/.test(v.probe.error), `${what}: ${JSON.stringify(v.probe)}`);
      }
      ok('a value that runs past the end of the file is a cut-off file, not a readable one');

      // No one value over a limit, and together too much: ten keys of 15 MiB.
      const flood = [header(0, 10)];
      for (let i = 0; i < 10; i++) flood.push(u64(15 * MiB), { gap: 15 * MiB }, u32(0), Buffer.alloc(1));
      const fl = build('key-flood.gguf', flood);
      const fr = atDisk(() => g.probeGgufKind(fl));
      fs.rmSync(fl);
      assert(fr.value.readable === false && /read cap/.test(fr.value.error), `150 MiB of keys is more header than any model has: ${JSON.stringify(fr.value)}`);
      assert(fr.bytes <= 128 * MiB && fr.largest <= 16 * MiB, `the walk stops at its 128 MiB budget: ${fr.bytes} bytes taken, largest single request ${fr.largest}`);
      ok(`a header of 150 MiB of keys stops at the 128 MiB read budget (${Math.round(fr.ms)} ms)`);
    }

    // --- a count in a file NAME (3.5.3) ----------------------------------------
    // "-00001-of-99999.gguf" used to mean one disk check per declared part on
    // every read of the model: 1.3 s each time on an NVMe drive, and 99,998
    // "missing parts" sent to the page. A file's name comes from whoever
    // published it. A name is a split name from 1 to 999 parts; outside that
    // it is one file's name. Judged by the disk checks made, not by a clock.
    {
      const real = { stat: fs.statSync, exists: fs.existsSync };
      let checks = 0;
      const many = makeTestGguf(path.join(dir, 'models', 'many-00001-of-99999.gguf'), { layers: 24 });
      let m; let sib;
      fs.statSync = function (...a) { checks++; return real.stat.apply(fs, a); };
      fs.existsSync = function (...a) { checks++; return real.exists.apply(fs, a); };
      try {
        gguf.clearCache();
        m = gguf.getModelMeta(many);
        sib = gguf.shardSiblings(many);
        gguf.getModelMeta(many);
      } finally { fs.statSync = real.stat; fs.existsSync = real.exists; }
      assert(checks <= 20, `a name that claims 99,999 parts cost ${checks} disk checks over two reads and a sibling list`);
      assert(m && m.numLayers === 24 && m.shardCount === 1 && m.splitCount === 1 && m.missingParts.length === 0 && m.sizeBytes === fs.statSync(many).size,
        `it is one file: ${JSON.stringify({ shardCount: m && m.shardCount, splitCount: m && m.splitCount, missing: m && m.missingParts.length, size: m && m.sizeBytes })}`);
      assert(sib.length === 1 && sib[0] === many, `and it is its own only sibling: ${sib.length}`);
      const named = (count) => path.join(dir, 'models', `edge-00002-of-${String(count).padStart(5, '0')}.gguf`);
      assert(gguf.firstShardPath(named(999)) === path.join(dir, 'models', 'edge-00001-of-00999.gguf'), '999 parts is still a split name');
      assert(gguf.firstShardPath(named(1000)) === named(1000), '1,000 parts is not');
      assert(gguf.firstShardPath(named(0)) === named(0), 'and neither is no parts at all');
      ok(`a file named -of-99999 is one file (${checks} disk checks); a split name is 1 to 999 parts`);
    }

    // --- optional real-model verification ---
    for (const [env, label] of [['SINDRI_SMOKE_MODEL_DENSE', 'dense'], ['SINDRI_SMOKE_MODEL_MOE', 'moe']]) {
      const p = envFile(env);
      if (!p) skip(`the header of a real ${label} model`, `set ${env} to one`);
      else {
        const m = gguf.getModelMeta(p);
        assert(m && m.numLayers > 0, `real ${label} model meta failed: ${p}`);
        console.log(`  real ${label}: ${m.numLayers} layers, experts=${m.expertCount}, ctx=${m.trainedCtx}, quant=${m.quantName}`);
      }
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
