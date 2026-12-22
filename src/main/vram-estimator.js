'use strict';
// VRAM estimator (M5). AN ESTIMATE — labelled as such everywhere it appears
// (hard rule 5). Its job is catching "you are obviously about to OOM", not
// megabyte accuracy. After launch the requested-vs-actual panel replaces it with
// real figures, and the delta persists into `runs` so accuracy can improve
// empirically (PRD §4.6).
//
//   weights (on-GPU share) + KV cache + compute buffer ~= total
//
// Every term is what lands ON THE CARD. Which layers those are is llama.cpp's
// rule, in one place (placementOf); each term asks it.

const { draftModelPathOf } = require('./shared/draft-flag.js');
const { isCpuOnlyArgs, isEmbeddingModel } = require('./shared/serving.js');

// Bytes per element for KV cache types (block formats amortized per element).
// Also the log parser's table for reading cache geometry back off a log line.
const KV_BYTES = {
  f32: 4, f16: 2, bf16: 2,
  q8_0: 34 / 32,        // 1.0625
  q5_1: 24 / 32, q5_0: 22 / 32,
  q4_1: 20 / 32, q4_0: 18 / 32,
  iq4_nl: 18 / 32,
};

// A model-shaped file's resident cost from its size alone, where nothing
// better is known (the vision projector, a drafter's weights): llama-server's
// own worst-case line reported 1132.71 MiB for an 885 MB F16 projector
// (2026-07-19), so file × 1.3 is the rough term.
const FILE_TO_VRAM_ROUGH = 1.3;

// Full-context-layer period for interleaved-SWA architectures that do NOT ship
// a per-layer `sliding_window_pattern` array. llama.cpp hardcodes the layout per
// architecture, so there is nothing in the file to read — these are measured off
// the run logs (tools/kv-validate.js), not guessed:
//   gemma3   34 layers ->  5 full  (medgemma-1.5-4b, run 596)
//   gpt-oss  every 2nd layer full  (GPT-OSS-20B, run 1699 — window 128)
//   laguna   40 layers -> 10 full  (Laguna-XS-2.1, run 291)
// Anything unlisted falls back to 2, which over-estimates rather than under-.
// Add a row only with a log line to back it; a wrong period is a silent 3x.
const SWA_PERIOD_BY_ARCH = { gemma3: 6, gemma2: 6, 'gpt-oss': 2, gptoss: 2, laguna: 4 };
const SWA_PERIOD_DEFAULT = 2;

// A few architectures expand each declared block into more than one real layer
// (`print_info: n_layer` disagrees with `block_count` and nothing in the file
// explains it — llama.cpp does it in the loader). Same rule as the table above:
// one row per architecture, each backed by a log line.
//   nanbeige  block_count 22 -> n_layer 44  (nanbeige4.2-3b, run 2274)
const LAYERS_PER_BLOCK_BY_ARCH = { nanbeige: 2 };

// Recurrent (SSM) state for hybrid models — llama_memory_recurrent. Sized by the
// ssm.* keys and the slot count, and completely INDEPENDENT of context, so it is
// a per-model constant the KV term can never capture. Missing it under-counted
// hybrid models by 1-3 GB.
//
// S (the state tensor) = n_layer x inner_size x state_size x 12 x (rs_seq + 1),
// which reproduces all three observed models exactly:
//   qwen35    64 layers, inner 6144, rs_seq 4 -> 2880.00 MiB  (run 2291)
//   qwen35moe 40 layers, inner 4096, rs_seq 3 ->  960.00 MiB  (run 2068)
//   qwen35moe 40 layers, inner 4096, rs_seq 4 -> 1200.00 MiB  (run 2253)
// R (the conv tensor) adds a further ~4%, not modelled exactly.
//
// This DERIVED figure is NOT added to the total, deliberately. The corpus (671
// hybrid runs) says the (rs_seq + 1) multiplier is a RUNTIME decision that
// swings 1x-5x between runs of the SAME model with the same profile — llama.cpp
// picks it from the slot layout it settles on. The 1x floor is exact on some
// models (-0.7%, +0.1%) and 5x low on others; the 5x ceiling over-predicts the
// majority by ~400%. Either bound is wrong most of the time, and an
// over-predicting term prunes good sweep candidates (the failure mode this
// whole change exists to avoid). So the value below is the FLOOR, surfaced as a
// note only — and only until the model has run once: since 2026-08-21 the max
// recurrent state OBSERVED in this model's own run logs (kv-observations,
// schema v7) IS counted, scaled by offload (recurrentTerm below). That is PRD
// §4.6's "improve the estimator empirically" loop, closed for this term.
function recurrentStateMb({ meta, nLayer, nSeq }) {
  const state = num(meta.ssmStateSize, 0);
  const inner = num(meta.ssmInnerSize, 0);
  if (!state || !inner || !nLayer) return 0;
  const bytes = nLayer * inner * state * 12;
  return (bytes / (1024 * 1024)) * 1.04;
}

// llama-server's default parallel-slot count. Verified live in the run logs on
// b10068/b10502: "n_parallel is set to auto, using n_parallel = 4 and
// kv_unified = true". kv_unified is why the FULL-context cache is n_ctx cells
// total rather than n_ctx per slot — only the windowed cache scales with slots.
const DEFAULT_N_SEQ = 4;

// llama.cpp pads cache sizes up to a 256-cell boundary (observed: -c 200000 ->
// 200192 cells, -c 100000 -> 100096; already-aligned values are untouched).
function padCells(n) { return Math.ceil(n / 256) * 256; }

// Does this config engage the TARGET's in-model MTP head? `--spec-type draft-mtp`
// with no draft model means the head comes from the target itself; with
// --model-draft the head lives in the drafter file instead and is accounted
// there. Names are checked against both canonical spellings, as elsewhere here.
function usesInModelMtp(args) {
  const spec = String(args['--spec-type'] ?? '');
  if (!/mtp/i.test(spec)) return false;
  return !draftModelPathOf(args);
}

function seqCount(args) {
  const raw = num(args['--parallel'], NaN);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_N_SEQ;
}

// How the caches are laid out, from the flags: the slots, whether each has a
// cache of its own, and whether the windowed cache is kept at full size.
// llama-server shares one cache when it picks the slot count itself, whatever
// --no-kv-unified says, and gives each slot its own when --parallel names a
// number, unless --kv-unified (probes of b13359, 2026-12-16).
function slotsOf(args) {
  const asked = num(args['--parallel'], NaN);
  return { nSeq: seqCount(args), perSlot: asked > 0 && args['--kv-unified'] !== true, swaFull: args['--swa-full'] === true };
}

// How many cells each kind of cache holds, over all slots. A windowed cache
// holds `sliding_window` tokens per slot plus one ubatch of headroom (observed:
// 1024*4 + 512 = 4608; ub 1024 -> 5120) — the headroom once per slot too, when
// each has its own cache — and never more than the full one. `swaCells` is null
// for a model that declares no window: the two KV paths each have their own
// answer to that. Both were written out twice until 3.5.5, without the slots.
function cacheCells({ meta, ctx, ub, nSeq, perSlot = false, swaFull = false }) {
  const window = num(meta && meta.slidingWindow, 0);
  const caches = perSlot ? nSeq : 1;
  const each = padCells(ctx / caches);
  const ctxCells = each * caches;
  if (swaFull) return { ctxCells, swaCells: ctxCells };
  if (!(window > 0)) return { ctxCells, swaCells: null };
  return { ctxCells, swaCells: Math.min(each, padCells(window * (nSeq / caches) + ub)) * caches };
}

// Scalar KV head count and full-context head dim, with the estimator's
// fallbacks (8 heads, dim 128): the observed and the derived KV paths both
// price the MTP head and the full-context layers from these.
function attnDims(meta) {
  return {
    heads: num(meta.headCountKv, null) || num(meta.headCount, 8),
    dimFull: num(meta.keyLength, null) ||
      (meta.embeddingLength && meta.headCount ? meta.embeddingLength / meta.headCount : 128),
  };
}

// Re-price a model from what llama.cpp was OBSERVED to build (schema v7). The
// stored shape is context-independent, so this generalises across every tier a
// sweep tries: full-context groups scale to the requested ctx, windowed groups
// keep their window-derived size. The cache TYPES come from the current args,
// not the observation — the shape is a fact about the model, the quant is a knob.
//
// The MTP head is deliberately NOT part of this: its cache line follows
// "creating MTP draft context against the target model", which is a
// DRAFT_SECTION_START marker, so the parser never records it as a target group.
// It stays an additive term in both paths.
//
// `shareOf(group)` is the part of a group that is on the card (1 = all of it);
// `mb` is always the whole cache, `cardMb` the card's part.
function kvFromObserved({ observed, cells: { ctxCells, swaCells }, kType, vType, shareOf = () => 1 }) {
  const notes = [];
  const kB = KV_BYTES[kType] != null ? KV_BYTES[kType] : 2;
  const vB = KV_BYTES[vType] != null ? KV_BYTES[vType] : 2;

  // Cell counts are DERIVED, not replayed. Reusing the observation's own cell
  // counts drifts whenever the batching differs from the observed run, and
  // measurably so: on models where the GGUF derivation is already exact it
  // turned 0.0% into 6-15% error across the log corpus. The observation's value
  // is the SHAPE, which is what GGUF metadata gets wrong.
  let bytes = 0;
  let cardBytes = 0;
  let windowed = 0;
  for (const g of observed.groups) {
    let cells;
    if (!g.windowed) {
      cells = ctxCells;
    } else {
      windowed++;
      // Windowed and the model declares its window: derive. Otherwise scale the
      // observed count by the context ratio, which is the best available guess.
      cells = swaCells != null ? swaCells
        : Math.min(ctxCells, Math.max(1, Math.round(g.cells * (ctxCells / (observed.nCtx || ctxCells)))));
    }
    const groupBytes = cells * g.layers * g.embdPerLayer * (kB + vB);
    bytes += groupBytes;
    cardBytes += groupBytes * shareOf(g);
  }
  const full = observed.groups.length - windowed;
  notes.push(`KV shape measured from this model's own load log: ${observed.groups.length} cache group${observed.groups.length === 1 ? '' : 's'} (${full} full-context, ${windowed} windowed), re-priced at ${ctxCells.toLocaleString()} tokens.`);
  return { mb: bytes / (1024 * 1024), cardMb: cardBytes / (1024 * 1024), notes };
}

// How many layers actually hold an attention KV cache. Four corrections, all
// log-verified 2026-08-20 — each a hand-kept per-architecture fact until the
// model has run once and the observed shape takes over:
//   1. An in-model MTP head is counted in block_count but is not a transformer
//      block (qwen35: block_count 65 -> `print_info: n_layer = 64`). A file
//      that is ALL head (a companion drafter, nextn == block_count) is left
//      alone — there is nothing to subtract.
//   2. Hybrid attention/SSM models give 1 layer in every
//      `full_attention_interval` a KV cache; the rest are recurrent
//      (qwen35: 64/4 = 16 layers, matching the log exactly).
//   3. The MTP head then gets its OWN single-layer full-context f16 cache,
//      in its own llama_context block ("creating MTP draft context") —
//      mtpHeadTerm, added by both KV paths.
//   4. Gemma "E"/MatFormer variants mark `shared_kv_layers` layers as reusing
//      an earlier layer's buffers — they allocate nothing (E2B: 35 blocks - 20
//      shared = 15 cached, matching its two cache lines exactly).
function kvLayers(meta) {
  const blocks = num(meta.numLayers, 0);
  const nextn = num(meta.nextnPredictLayers, 0);
  const hasHead = nextn > 0 && nextn < blocks;
  const perBlock = LAYERS_PER_BLOCK_BY_ARCH[String(meta.architecture || '').toLowerCase()] || 1;
  const nLayer = (hasHead ? blocks - nextn : blocks) * perBlock;
  const interval = num(meta.fullAttentionInterval, 0);
  const hybrid = interval > 1;
  const shared = Math.max(0, Math.min(num(meta.sharedKvLayers, 0), nLayer - 1)); // a header can say less than none
  const layers = hybrid ? Math.floor(nLayer / interval) : nLayer - shared;
  return { blocks, nLayer, nLayerAll: blocks * perBlock, perBlock, hasHead, hybrid, interval, shared, layers };
}

// Which layers are on the card (3.5.5). llama.cpp's own rule (llama-model.cpp,
// `i_gpu_start = n_layer_all + 1 - n_gpu_layers`): one unit of -ngl is the
// output layer, the rest are the LAST blocks, and an in-model MTP head counts
// as a block. A layer's KV cache and its recurrent state live where the layer
// does, unless --no-kv-offload keeps all of them in system RAM. Checked
// 2026-12-16 on probes of b13359 and on the stored partial runs: the layer count
// on all 1,583, the caches on the 1,540 whose header could still be read in full.
// `npm run kv:validate` replays the ones whose profile is still there.
//   units  what -ngl counts to        first     the first block on the card
//   ngl    the units on the card      share     ngl / units, for what is not
//                                               counted layer by layer
function placementOf({ L, nglRaw, kvOffload }) {
  const units = L.nLayerAll + 1;
  let ngl = units;
  if (nglRaw !== undefined && !/^(auto|all)$/i.test(String(nglRaw))) {
    const n = num(nglRaw, units);
    if (n >= 0) ngl = Math.min(n, units); // llama.cpp reads a negative as "every layer"
  }
  return { units, ngl, first: units - ngl, share: ngl / units, kvOffload };
}

// The placement of the target model's layers for one args object.
function targetPlacement({ L, args }) {
  return placementOf({ L, nglRaw: args['--n-gpu-layers'], kvOffload: args['--kv-offload'] !== false });
}

// An in-model MTP head gets its own single-layer cache at FULL context, always
// f16 regardless of --cache-type-* (observed: qwen3.8-27b +250 MiB @64k,
// a 35B +512 MiB @262k — both exactly one full-context layer at f16).
// ...but ONLY when speculative decoding actually engages it. llama-server
// builds the head's context lazily ("creating MTP draft context against the
// target model"); with drafting off the head sits in the weights and costs no
// cache at all. Pricing it unconditionally over-charged every MTP model by
// 22-44% on its non-drafting runs. The caller decides `mtpActive`; the derived
// path prices it at the LAST layer's head count, the observed path at the
// scalar one.
function mtpHeadTerm({ ctxCells, heads, dim, notes }) {
  const mtpBytes = ctxCells * heads * dim * 4;
  notes.push(`In-model MTP head adds a full-context f16 layer (~${Math.round(mtpBytes / (1024 * 1024))} MB) — it ignores --cache-type-k/v.`);
  return mtpBytes;
}

// The measured shape (schema v7) re-priced at this context, plus the two
// things an observation cannot carry: the MTP head (its cache line sits in a
// draft section the log parser never records) and the recurrent-state note.
//
// A learned group says how many layers it has, not which. The header says
// which, and the two are matched by kind and count; a group the header cannot
// explain is shared out over the blocks, and the note says so.
function kvObserved({ meta, L, cells, kType, vType, mtpActive, observed, place, notes }) {
  const owners = place.first > 0 ? cacheLayers({ meta, L, ctxCells: cells.ctxCells, notes: [] }) : [];
  let unexplained = false;
  const shareOf = (g) => {
    if (place.first <= 0) return 1;
    const mine = owners.filter((l) => l.heads > 0 && l.windowed === !!g.windowed);
    if (mine.length === g.layers) return mine.filter((l) => l.block >= place.first).length / g.layers;
    unexplained = true;
    return Math.max(0, L.nLayer - place.first) / L.nLayer;
  };
  const o = kvFromObserved({ observed, cells, kType, vType, shareOf });
  let bytes = o.mb * 1024 * 1024;
  let cardBytes = o.cardMb * 1024 * 1024;
  for (const n of o.notes) notes.push(n);
  if (unexplained) notes.push('The model file does not say which layers hold part of this cache: that part is split evenly over the layers.');
  const { heads, dimFull } = attnDims(meta);
  if (L.hasHead && mtpActive) {
    const head = mtpHeadTerm({ ctxCells: cells.ctxCells, heads, dim: dimFull, notes });
    bytes += head;
    if (mtpHeadOnCard(L, place)) cardBytes += head;
  }
  if (observed.recurrentMib > 0) {
    // The recurrent state is reported by estimate(), which knows whether the
    // MAX across this model's runs is available and therefore countable.
    notes.push(`Hybrid SSM model: llama.cpp allocated ~${Math.round(observed.recurrentMib)} MB of recurrent state on the observed run. It does NOT shrink with context.`);
  }
  return { bytes, cardBytes };
}

// The head is the last block.
function mtpHeadOnCard(L, place) { return L.nLayerAll - 1 >= place.first; }

// Which cache-holding layers are windowed, and each one's KV head count. The
// GGUF's per-layer arrays are indexed by BLOCK, so they only line up when
// every block allocates its own cache (`aligned`); hybrid and KV-sharing
// models fall back to the scalar head count plus the array's windowed
// FRACTION, which reproduces both of E2B's and E4B's cache lines exactly.
function perLayerArrays({ meta, layers, aligned, ctxCells, window, notes }) {
  const headsArr = aligned && Array.isArray(meta.headCountKvPerLayer) && meta.headCountKvPerLayer.length === layers
    ? meta.headCountKvPerLayer : null;
  let swaArr = aligned && Array.isArray(meta.swaPerLayer) && meta.swaPerLayer.length === layers
    ? meta.swaPerLayer : null;

  // No per-layer pattern but the model declares a window: fall back to the
  // fraction / 1-in-N pattern, marking the LAST layer of each group full-context
  // (gemma's own layout). Deliberately approximate — only reached on models that
  // don't ship the array.
  if (!swaArr && window > 0 && window < ctxCells) {
    const frac = typeof meta.swaLayerFraction === 'number' && meta.swaLayerFraction > 0
      ? meta.swaLayerFraction : null;
    const pattern = num(meta.slidingWindowPattern, 0);
    let period = null;
    let exact = true;
    if (frac != null && frac < 1) period = Math.max(2, Math.round(1 / (1 - frac)));
    else if (pattern >= 2) period = pattern;
    else {
      // No pattern in the file — llama.cpp knows the layout from the
      // architecture. Look it up; fall back to the conservative 1-in-2.
      const arch = String(meta.architecture || '').toLowerCase();
      period = SWA_PERIOD_BY_ARCH[arch] || SWA_PERIOD_DEFAULT;
      exact = false;
    }
    swaArr = Array.from({ length: layers }, (_, i) => ((i + 1) % period) !== 0);
    notes.push(exact
      ? `Sliding-window attention (window ${window}): 1-in-${period} layers hold full context, from the GGUF's own pattern.`
      : `Sliding-window attention (window ${window}): this model declares no layer pattern — assuming 1-in-${period} layers hold full context${meta.architecture ? ` (the measured layout for ${meta.architecture})` : ''}. An estimate on top of an estimate.`);
  }

  // Pattern array present but not index-aligned (KV sharing): apply its windowed
  // fraction to the layers that actually allocate.
  if (!swaArr && !aligned && typeof meta.swaLayerFraction === 'number' && meta.swaLayerFraction > 0) {
    const nSwa = Math.round(layers * meta.swaLayerFraction);
    swaArr = Array.from({ length: layers }, (_, i) => i >= layers - nSwa);
  }
  return { headsArr, swaArr };
}

// The layers that hold a cache, in order: which block each is, whether its
// cache is windowed, and its KV head count (0 on a layer that holds none, as
// LFM2's per-layer array says it).
function cacheLayers({ meta, L, ctxCells, notes }) {
  const { hybrid, interval, shared, layers } = L;
  const { headsArr, swaArr } = perLayerArrays({
    meta, layers, aligned: !hybrid && !shared, ctxCells, window: num(meta.slidingWindow, 0), notes,
  });
  const { heads } = attnDims(meta);
  return Array.from({ length: layers }, (_, i) => ({
    block: hybrid ? (i + 1) * interval - 1 : i,
    windowed: swaArr ? !!swaArr[i] : false,
    heads: headsArr ? num(headsArr[i], heads) : heads,
    perLayerHeads: !!headsArr,
  }));
}

// The GGUF-derived KV term, in bytes. Exact per-layer accounting, matching
// llama.cpp's llama_kv_cache_iswa: a model with interleaved sliding-window
// attention builds TWO caches, and the per-layer head_count_kv array is
// ANTI-CORRELATED with which layers land in which (gemma4: the 2-head layers
// are the full-context ones, the 8-head layers are windowed). Averaging the
// array before multiplying by a single token count — what this did until
// 2026-08-20 — over-priced a 200k-ctx gemma4 by 2.6 GB. Windowed layers also
// use their own head dim (key_length_swa, 256 vs 512).
//
// Validated against the stored run logs: reproduces both cache lines of run
// 2077 exactly (1,099.69 + 253.12 MiB). See tools/kv-validate.js.
function kvDerived({ meta, L, cells, kType, vType, mtpActive, place, notes }) {
  const { nLayer, hybrid, interval, shared, layers } = L;
  const kBytes = KV_BYTES[kType] != null ? KV_BYTES[kType] : 2;
  const vBytes = KV_BYTES[vType] != null ? KV_BYTES[vType] : 2;
  const perCellBytes = kBytes + vBytes;

  const ctxCells = cells.ctxCells;
  const swaCells = cells.swaCells != null ? cells.swaCells : ctxCells;

  const { dimFull } = attnDims(meta);
  const dimSwa = num(meta.keyLengthSwa, null) || dimFull;
  const owners = cacheLayers({ meta, L, ctxCells, notes });

  let bytes = 0;
  let cardBytes = 0;
  let swaLayers = 0;
  for (const { block, windowed, heads } of owners) {
    if (windowed) swaLayers++;
    const dim = windowed ? dimSwa : dimFull;
    const layerBytes = (windowed ? swaCells : ctxCells) * heads * dim * perCellBytes;
    bytes += layerBytes;
    if (block >= place.first) cardBytes += layerBytes;
  }

  if (swaLayers > 0) {
    notes.push(`Interleaved sliding-window attention: ${layers - swaLayers} of ${layers} layers hold the full ${ctxCells.toLocaleString()}-token context, ${swaLayers} hold ${swaCells.toLocaleString()}${owners[0].perLayerHeads ? ' (per-layer head counts read from the GGUF)' : ''}.`);
  }
  if (hybrid) {
    notes.push(`Hybrid attention/SSM model: only ${layers} of ${nLayer} layers hold a KV cache (1 in every ${interval}); the rest are recurrent.`);
  } else if (shared) {
    notes.push(`${shared} of ${nLayer} layers share an earlier layer's KV buffers and allocate none of their own.`);
  }
  if (L.hasHead && mtpActive) {
    const head = mtpHeadTerm({ ctxCells, heads: owners[owners.length - 1].heads, dim: dimFull, notes });
    bytes += head;
    if (mtpHeadOnCard(L, place)) cardBytes += head;
  }
  return { bytes, cardBytes };
}

// An encoder reads its whole text in one pass and has no cache to keep: no
// stored run of gemma-embedding2 (19) or nomic-bert printed one (3.5.5). An
// embedding model built on a chat architecture does have one (qwen3, 24 runs).
const keepsNoCache = (meta) => /bert|embedding/i.test(String(meta.architecture || ''));

// The KV-cache term for one config -> { mb, cardMb, notes }: the whole cache,
// as llama.cpp's `size =` lines give it, and the part of it on the card.
//   meta         GGUF metadata (layers, heads, head dims, SWA period, MTP head)
//   ctx          the total context budget in cells (llama.cpp pads to 256)
//   nSeq         parallel slots (--parallel; default 4)
//   perSlot      a cache for each slot instead of one for all (slotsOf)
//   swaFull      the windowed caches at full size (--swa-full)
//   ub           micro-batch (-ub), which sizes the windowed caches
//   kType/vType  cache quant names (--cache-type-k / -v)
//   mtpActive    an in-model MTP head gets its own single-layer f16 cache
//   observed     the run-log shape from kv_observed_json (schema v7), if any
//   place        which layers are on the card (placementOf); all, without one
// Measurement outranks inference: with an observed shape it re-prices that
// (kvObserved -> kvFromObserved); otherwise it derives the caches per layer
// from the GGUF (kvDerived). One function per concern since session 8
// (2026-09-06); the harness output is byte-identical to the one body before.
function kvCacheMb({ meta, ctx, nSeq, perSlot, swaFull, ub, kType, vType, mtpActive, observed, place: asked }) {
  const notes = [];
  const L = kvLayers(meta);
  if (!L.blocks || keepsNoCache(meta)) return { mb: 0, cardMb: 0, notes };
  const place = asked || placementOf({ L, kvOffload: true });
  const cells = cacheCells({ meta, ctx, ub, nSeq, perSlot, swaFull });
  const answer = ({ bytes, cardBytes }, extra) => ({
    mb: bytes / (1024 * 1024), cardMb: place.kvOffload ? cardBytes / (1024 * 1024) : 0, notes, nLayer: L.nLayer, ...extra,
  });

  // Measurement outranks inference. Everything past this reasons about what
  // llama.cpp WILL build from the GGUF; if it has already told us what it DOES
  // build, use that and skip the reasoning (and the two per-architecture
  // tables it depends on).
  const useObserved = observed && Array.isArray(observed.groups) && observed.groups.length &&
    observed.groups.every((g) => g.layers > 0 && g.cells > 0 && g.embdPerLayer > 0);
  if (useObserved) {
    return answer(kvObserved({ meta, L, cells, kType, vType, mtpActive, observed, place, notes }), { observed: true });
  }
  if (!L.layers) return { mb: 0, cardMb: 0, notes };
  return answer(kvDerived({ meta, L, cells, kType, vType, mtpActive, place, notes }));
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// --- the terms ----------------------------------------------------------------
// One function per line of the sum in the header; `estimate` adds them up
// (2026-09-05 — it used to be one 200-line body). Each pushes its own notes,
// in the order the sum reads them.

// MoE offload: --n-cpu-moe keeps expert weights of the first N layers on CPU.
// Expert weights dominate MoE layer size; MOE_EXPERT_SHARE is a documented
// rough constant, not a measurement, used where the file's tensors cannot be
// read.
const MOE_EXPERT_SHARE = 0.85;

// --override-tensor (-ot): the user's own placement of the weights,
// `<pattern>=<buffer type>,...`, the flag repeatable. Read as llama.cpp reads it
// (common/arg.cpp, llama-model-loader.cpp at b13359): split on commas, cut at
// the first `=`, the pattern searched in each tensor's name, the first match
// wins. It moves weights and nothing else: a layer's cache stays where -ngl puts
// the layer (probes, 2026-12-16).
const CPU_BUFFER = /^CPU/i;
const OTHER_CARD = /[1-9]\d*$/; // CUDA1: a card, but not the one being priced
function overridesOf(value) {
  const parts = (Array.isArray(value) ? value.flat() : [value]).filter((v) => v != null && v !== '' && typeof v !== 'boolean')
    .flatMap((v) => String(v).split(','));
  return parts.map((p) => {
    const cut = p.indexOf('=');
    if (cut < 0) throw new Error('no buffer type');
    const buffer = p.slice(cut + 1);
    return { re: new RegExp(p.slice(0, cut)), toCard: !CPU_BUFFER.test(buffer) && !OTHER_CARD.test(buffer) };
  });
}

// Where llama.cpp puts a tensor by its name, before any -ot (3.5.5): the token
// tables stay in system RAM, the output layer is the first unit of -ngl, a block
// is on the card from place.first up, less the experts --n-cpu-moe keeps off it.
// Gemma E-models' per-layer projection goes with the first block; a drafting
// head is not loaded for a run that does not draft with it. Scored on 2,112
// stored runs of 78 models: 0.1 MiB off in the middle, against 392 for a share
// of the file; the worst left are a head that builds of August still loaded.
const EXPERT_TENSOR = /\.ffn_\w*exps/;
function onCardByName({ name, L, place, nCpuMoe, headUsed }) {
  const m = /^blk\.(\d+)\./.exec(name);
  if (!m) {
    if (/^(per_layer_)?token_embd\b/.test(name)) return false;
    return /^per_layer_/.test(name) ? place.first <= 0 : place.ngl > 0;
  }
  const block = Number(m[1]);
  if (L.hasHead && !headUsed && block * L.perBlock >= L.nLayer) return false;
  if (block < nCpuMoe && EXPERT_TENSOR.test(name)) return false;
  return block * L.perBlock >= place.first;
}

// The file's tensors with their sizes, or null when they cannot be read. A file
// with no output layer of its own ties it to the embedding, and the card gets a
// copy of that: the same name a second time, as llama.cpp creates it. Not for
// BERT and its family, which have no output layer to tie: none of the seven in
// b13359's src/models (bert, nomic-, modern-, neo-, euro-, jina-bert-v2, -v3)
// makes one, and a multilingual one's token table can be half its file.
const NO_OUTPUT_LAYER = /bert/i;
function tensorsToPlace({ meta, args }) {
  const list = require('./gguf-meta').modelTensors(args['--model']);
  if (!list || !list.length || list.some((t) => !(t.bytes >= 0))) return null;
  if (NO_OUTPUT_LAYER.test(meta.architecture || '') || list.some((t) => t.name === 'output.weight')) return list;
  const embedding = list.find((t) => t.name === 'token_embd.weight');
  return embedding ? [...list, { ...embedding, tiedOutput: true }] : list;
}

// Weights on the card, tensor by tensor, with --override-tensor's own placement.
function weightsFromTensors({ tensors, args, L, place, nCpuMoe, rules, notes }) {
  const headUsed = usesInModelMtp(args);
  let bytes = 0;
  let off = 0;
  let on = 0;
  for (const t of tensors) {
    const was = t.tiedOutput ? place.ngl > 0 : onCardByName({ name: t.name, L, place, nCpuMoe, headUsed });
    const rule = rules.find((r) => r.re.test(t.name));
    const is = rule ? rule.toCard : was;
    if (is) bytes += t.bytes;
    if (was && !is) off += t.bytes;
    if (is && !was) on += t.bytes;
  }
  const mb = (b) => Math.round(b / (1024 * 1024)).toLocaleString('en-US');
  if (off) notes.push(`--override-tensor keeps ~${mb(off)} MB of weights off the card.`);
  if (on) notes.push(`--override-tensor puts ~${mb(on)} MB of weights on the card.`);
  return bytes / (1024 * 1024);
}

// Weights on the card: by the file's own tensor list where it can be read, by a
// share of the file's size where it cannot.
function weightsTerm({ meta, args, L, place, notes }) {
  const layers = num(meta.numLayers, 0);

  // Qwen4's per-layer n-gram table (3.3.2) is mapped on the CPU, never the
  // card (run 6121: 10,986 MiB `CPU_Mapped`, "lazy read enabled"), whether it
  // is a part of its own or a tensor inside a single file. Priced out here.
  const tableMb = meta.ngramTableBytes ? meta.ngramTableBytes / (1024 * 1024) : 0;
  const sizeMb = meta.sizeBytes ? Math.max(0, meta.sizeBytes / (1024 * 1024) - tableMb) : 0;
  if (!meta.sizeBytes) notes.push('Model file size unknown — weight estimate is 0.');
  if (tableMb > 0) notes.push(`n-gram table ${(meta.ngramTableBytes / 1024 ** 3).toFixed(1)} GB stays in system RAM (llama.cpp maps it on the CPU) — not counted.`);

  const isMoE = meta.expertCount != null && meta.expertCount > 1;
  const nCpuMoe = args['--cpu-moe'] === true ? layers : num(args['--n-cpu-moe'], 0);
  if (nCpuMoe > 0 && !isMoE) notes.push('--n-cpu-moe set on a non-MoE model: no effect on the estimate.');

  let rules = [];
  try { rules = overridesOf(args['--override-tensor']); } catch {
    notes.push('--override-tensor: the value could not be read, so what it moves is not counted.');
  }
  const tensors = tensorsToPlace({ meta, args });
  if (tensors) return weightsFromTensors({ tensors, args, L, place, nCpuMoe: isMoE ? nCpuMoe : 0, rules, notes });
  if (rules.length) notes.push("--override-tensor: the model's tensor list could not be read, so what it moves is not counted.");

  let weightsMb = sizeMb * place.share;
  if (nCpuMoe > 0 && isMoE && layers > 0) {
    const offloaded = Math.min(nCpuMoe, layers) / layers;
    weightsMb -= sizeMb * MOE_EXPERT_SHARE * offloaded * place.share;
    weightsMb = Math.max(weightsMb, sizeMb * 0.05 * place.share);
  }
  return Math.max(0, weightsMb);
}

// The context the estimate prices at: the one that is set, or the one
// llama-server would arrive at (3.5.5, B16e; common/fit.cpp at b13359). With none
// set it takes the model's trained context — for each slot, when each has a
// cache of its own — and lowers it until the card keeps --fit-target free, no
// further than --fit-ctx. `-c 0` and `--fit off` take the full one as it is.
// Until then 32,768 was assumed: 2 GB short where a 12B ran at its full 262,144.
//
// What fits is judged by llama-server against the FREE memory of the moment,
// which is not known here: the card less what Windows holds on an idle one.
// The rule's first half on its own: is the context llama-server's to choose?
// `-c 0` is a choice (the full one), and --fit off lowers nothing. The sweep
// asks it too (3.5.5, B24): a context that moves with the offload makes every
// candidate another server.
const noContext = (args) => args['--ctx-size'] == null || args['--ctx-size'] === '';
const contextFloats = (args) => noContext(args) && !/^(off|false|0)$/i.test(String(args['--fit']));

const FIT_TARGET_MB = 1024;
const FIT_FLOOR_CTX = 4096;
const WINDOWS_HOLDS_MB = 1200; // 1,317 MiB on the 16 GB card here, 1,080 on the 8 GB one
function resolveCtx({ meta, args, slots, vramTotalMb, totalAt, notes }) {
  const asked = num(args['--ctx-size'], 0);
  if (asked > 0) return asked;
  const streams = slots.perSlot ? slots.nSeq : 1;
  const full = num(meta.trainedCtx, FIT_FLOOR_CTX) * streams;
  const tokens = (n) => n.toLocaleString('en-US');
  if (!contextFloats(args)) {
    notes.push(`Context: the model's full ${tokens(full)} tokens${noContext(args) ? '. None is set, and --fit off keeps llama-server from lowering it' : ', which is what -c 0 asks for'}.`);
    return full;
  }
  const starts = `Context not set: llama-server starts at the model's full ${tokens(full)} tokens`;
  if (!vramTotalMb) {
    notes.push(`${starts} and lowers it to fit the card. Priced at the full context.`);
    return full;
  }
  const floor = Math.min(full, num(args['--fit-ctx'], FIT_FLOOR_CTX) * streams);
  const room = vramTotalMb - WINDOWS_HOLDS_MB - num(String(args['--fit-target'] ?? '').split(',')[0] || NaN, FIT_TARGET_MB);
  const atFull = totalAt(full);
  if (atFull <= room || floor >= full) {
    notes.push(`${starts}${atFull <= room ? ', and there is room for all of it here' : ''}. Set a context to use less memory.`);
    return full;
  }
  const atFloor = totalAt(floor);
  if (atFloor >= room) {
    notes.push(`${starts} and lowers it to fit the card — here to ${tokens(floor)}, the least it goes to, and that does not leave room either.`);
    return floor;
  }
  // Its own step: a straight line between the two, rounded down.
  const step = 256 * streams;
  const fitted = floor + ((full - floor) * (room - atFloor)) / (atFull - atFloor);
  const ctx = Math.max(floor, Math.floor(fitted / step) * step);
  notes.push(`${starts} and lowers it to fit the card — here to about ${tokens(ctx)}. Set a context to choose it yourself.`);
  return ctx;
}

// The target's KV cache types, lower-cased, with a note for a width the table
// does not know (priced as f16).
function cacheTypes({ args, notes }) {
  const kType = String(args['--cache-type-k'] || 'f16').toLowerCase();
  const vType = String(args['--cache-type-v'] || 'f16').toLowerCase();
  if (KV_BYTES[kType] == null) notes.push(`Unknown K cache type "${kType}" — assuming f16 width.`);
  if (KV_BYTES[vType] == null) notes.push(`Unknown V cache type "${vType}" — assuming f16 width.`);
  return { kType, vType };
}

// Recurrent (SSM) state, hybrid models only. Surfaced, NOT counted, when it is
// derived — see recurrentStateMb's note on why the multiplier is
// unpredictable: this is the floor; the real figure can be up to 5x it.
// MEASURED recurrent state — the maximum llama.cpp has ever allocated for this
// model — is counted. A DERIVED one is not.
//
// The split is lesson #21's: a measurement replaces an inference only for the
// part it is actually evidence of. `(rs_seq + 1)` is a runtime decision that
// swings 1x-5x between runs of the same model on the same profile, so it
// cannot be computed from the GGUF at all — but a run that allocated 2,344 MB
// is proof this model CAN want 2,344 MB, and the max over its history is the
// safe figure to reserve. Cold start keeps the old behaviour: surfaced as a
// note, never silently folded in as a zero.
// The stored figure is the model's FULL recurrent state; the card gets the part
// that belongs to the recurrent layers on it.
function recurrentShare({ meta, L, place, ctx }) {
  if (!place.kvOffload) return 0;
  const holders = new Set(cacheLayers({ meta, L, ctxCells: padCells(ctx), notes: [] }).filter((l) => l.heads > 0).map((l) => l.block));
  let all = 0;
  let onCard = 0;
  for (let i = 0; i < L.nLayer; i++) {
    if (holders.has(i)) continue;
    all++;
    if (i >= place.first) onCard++;
  }
  // A header that does not tell the recurrent layers apart: the plain share.
  return all > 0 ? onCard / all : place.share;
}

function recurrentTerm({ meta, observed, L, place, ctx, nSeq, notes }) {
  const share = recurrentShare({ meta, L, place, ctx });
  const recurrentFullMb = num(observed && observed.recurrentMaxMib, 0) || 0;
  const recurrentObservedMb = recurrentFullMb * share;
  const recurrentDerivedMb = recurrentObservedMb > 0
    ? 0 : recurrentStateMb({ meta, nLayer: L.nLayer, nSeq }) * share;
  const recurrentMb = recurrentObservedMb || recurrentDerivedMb;
  const recurrentCountedMb = recurrentObservedMb;
  if (recurrentObservedMb > 0) {
    notes.push(`Hybrid SSM model: ~${Math.round(recurrentObservedMb)} MB of recurrent state on the GPU — the largest llama.cpp has allocated for this model across its recorded runs (~${Math.round(recurrentFullMb)} MB in all), ${Math.round(share * 100)}% of it on layers that are on the card. Counted in the total. It does NOT shrink with context.`);
  } else if (recurrentDerivedMb > 0) {
    notes.push(`Hybrid SSM model: llama.cpp also allocates a recurrent state of at least ~${Math.round(recurrentDerivedMb)} MB (up to ~${Math.round(recurrentDerivedMb * 5)} MB depending on the slot layout it picks). It does NOT shrink with context, and it is NOT included in the total below — treat the estimate as that much optimistic. Launch this model once and the measured figure replaces this guess.`);
  }
  return { recurrentMb, recurrentCountedMb };
}

// Multimodal projector. Offloaded by default; weights + encoder compute sit in
// VRAM. llama-server's own load line reported worst-case 1132.71 MiB for an
// 885 MB F16 file (2026-07-19), so file × 1.3 is the rough term. With
// --no-mmproj-offload the projector costs no VRAM but image encodes run on
// CPU — minutes, not seconds. It does NOT follow -ngl: at -ngl 0 it was on the
// card in all 106 stored runs that loaded one (2026-12-16).
function projectorTerm({ args, notes }) {
  const mmprojPath = args['--mmproj'];
  if (!(typeof mmprojPath === 'string' && mmprojPath)) return 0;
  if (args['--mmproj-offload'] === false) {
    notes.push('Vision encoder forced to CPU (--no-mmproj-offload): no VRAM cost, but image encoding can take minutes on large projectors.');
    return 0;
  }
  try {
    const st = require('node:fs').statSync(mmprojPath);
    const mmprojMb = (st.size / (1024 * 1024)) * FILE_TO_VRAM_ROUGH;
    notes.push(`Multimodal projector adds ~${Math.round(mmprojMb)} MB (file size × 1.3 — rough).`);
    return mmprojMb;
  } catch {
    notes.push('mmproj file unreadable — projector not counted in the estimate.');
    return 0;
  }
}

// Draft model (speculative decoding, v3.1 §9.5 SD-2). The drafter adds its
// weights, and — only sometimes — its own KV.
//
// CALIBRATED 2026-08-20 against run 2077's log. A companion MTP head SHARES
// the target's KV buffers ("llama_kv_cache: layer 3: sharing with layer 29",
// with NO `CUDA0 KV buffer size` line following it), so its KV costs nothing:
// the whole drafter came to 295.34 MiB of model buffer. A standalone
// draft-simple LM does not share and pays for its own cache. The drafter's
// own `nextn_predict_layers` is what distinguishes them — the same test
// draft-dim.js uses to pick the mode.
//
// The drafter's KV is f16 by default and takes its width from
// --spec-draft-type-k/-v, NOT from the target's --cache-type-*. There is no
// draft context flag on either registered build (b10068/b10502 --help,
// verified 2026-08-20), so the drafter's context tracks the main -c.
//
// Nor does the drafter follow the main -ngl (on the card in all 64 stored runs
// at -ngl 0): it has its own flag, `auto` by default, which is every layer.
// --no-kv-offload is for both (probes of b13359, 2026-12-16).
const DRAFT_NGL_FLAGS = ['--n-gpu-layers-draft', '--spec-draft-ngl', '--gpu-layers-draft'];
function draftTerm({ args, ctx, ub, nSeq, notes }) {
  const draftPath = draftModelPathOf(args);
  if (!draftPath) return 0;
  try {
    const st = require('node:fs').statSync(draftPath);
    const dMeta = require('./gguf-meta').getModelMeta(draftPath);
    const place = placementOf({
      L: kvLayers(dMeta || {}),
      nglRaw: DRAFT_NGL_FLAGS.map((f) => args[f]).find((v) => v !== undefined),
      kvOffload: args['--kv-offload'] !== false,
    });
    const draftWeightsMb = (st.size / (1024 * 1024)) * FILE_TO_VRAM_ROUGH * place.share;
    let draftMb = draftWeightsMb;
    if (dMeta && !dMeta.hasMtp) {
      const dKv = kvCacheMb({
        meta: dMeta, ctx, nSeq, ub, place,
        kType: String(args['--spec-draft-type-k'] || args['--cache-type-k-draft'] || 'f16').toLowerCase(),
        vType: String(args['--spec-draft-type-v'] || args['--cache-type-v-draft'] || 'f16').toLowerCase(),
      });
      draftMb += dKv.cardMb;
      notes.push(`Draft model adds ~${Math.round(draftWeightsMb)} MB of weights plus ~${Math.round(dKv.cardMb)} MB of its own KV at ${ctx.toLocaleString()} context (a standalone drafter does not share the target's cache).`);
    } else if (dMeta) {
      notes.push(`Draft model adds ~${Math.round(draftWeightsMb)} MB (weights only — its MTP head shares the target's KV buffers, so it adds no cache of its own).`);
    } else {
      notes.push(`Draft model adds ~${Math.round(draftWeightsMb)} MB (file size × 1.3 — metadata unreadable, so its KV is not counted).`);
    }
    return draftMb;
  } catch {
    notes.push('Draft model file unreadable — drafter not counted in the estimate.');
    return 0;
  }
}

// Compute buffer, llama.cpp's scratch space ("compute buffer size" in the log).
//
// The plain figure knows the micro-batch and the width, not the context, and is
// far too low: 120 MB for run 5559's 832. The sweep and the queue still plan
// with it, on purpose (2026-12-16): they judge on measured VRAM, and
// on the stored runs the fuller figure ruled out 155 of 1,882 settings that do
// fit, against 11. See planMb in estimate().
function plainComputeMb({ meta, ub }) {
  const hidden = num(meta.embeddingLength, 4096);
  return 80 + (ub * hidden * 4 * 4) / (1024 * 1024);
}

// What is shown (3.5.5, B16b): the plain figure plus a line in the context. A
// FIT to 2,142 stored runs, not read from llama.cpp's source: per cell, four
// bytes for each element of a full-context layer's K row and two for each token
// of the micro-batch. Within 150 MB on 69% of them (the plain figure: 4%), and
// further off than it on one. Every one of those runs had flash attention on.
// An embedding model keeps no cache, and its buffer does not follow the context
// (224 MB at 262,144 tokens, where the line says 1,632): the plain figure.
function computeLineMb({ meta, L, ub, ctx, kRow = fullContextKRow({ meta, L, ctx }) }) {
  if (isEmbeddingModel(meta)) return plainComputeMb({ meta, ub });
  return plainComputeMb({ meta, ub }) + (padCells(ctx) * (4 * kRow + 2 * ub)) / (1024 * 1024);
}

function fullContextKRow({ meta, L, ctx }) {
  const layers = cacheLayers({ meta, L, ctxCells: padCells(ctx), notes: [] });
  const full = layers.filter((l) => !l.windowed);
  return Math.max(0, ...(full.length ? full : layers).map((l) => l.heads)) * attnDims(meta).dimFull;
}

// Which drafter an args object drafts with: the file, the model's own head, or
// none. Drafting opens a second context, and it has a compute buffer of its own.
function drafterOf(args) {
  return draftModelPathOf(args) || (usesInModelMtp(args) ? 'in-model' : null);
}

// That second buffer, from the same line. A drafter file works on the target's
// context and cache rows (E4B's head: 658 MB, run 5708). The head inside a model
// follows no one rule — a fifth of the target's on qwen35, half of it on
// deepseek2 — so it is priced without the cache rows, on the low side.
function draftComputeLineMb({ meta, L, args, ub, ctx }) {
  const drafter = drafterOf(args);
  if (!drafter) return 0;
  if (drafter === 'in-model') return computeLineMb({ meta, L, ub, ctx, kRow: 0 });
  const dMeta = require('./gguf-meta').getModelMeta(drafter);
  return dMeta ? computeLineMb({ meta: dMeta, L: kvLayers(dMeta), ub, ctx, kRow: fullContextKRow({ meta, L, ctx }) }) : 0;
}

// What decides which layers and experts are on the card.
const OFFLOAD_FLAGS = ['--n-gpu-layers', '--n-cpu-moe', '--cpu-moe', '--override-tensor', '--kv-offload'];
const offloadOf = (args) => JSON.stringify(OFFLOAD_FLAGS.map((f) => (args[f] == null ? null : String(args[f]))));

// What a run missed the line by, at another context. The first 150 MB go along as
// they are (the line sits about 115 low whatever the context); what is above them
// belongs to the context and shrinks with it (3.5.6). Over 8,564 pairs of stored
// runs this is as good as the whole miss in the middle (29 MB against 36) and
// better at the far end: a run at 1M tokens told a small context to expect 1.7 GB
// more than it took. To a larger one the whole miss goes along: scaled up it was
// three times as far off.
const FLAT_MISS_MB = 150;
function carriedMiss(miss, fromCtx, toCtx) {
  const flat = Math.max(-FLAT_MISS_MB, Math.min(FLAT_MISS_MB, miss));
  return flat + (miss - flat) * Math.min(1, toCtx / fromCtx);
}

// The model's own runs outrank the line (`observed.computeRuns`, newest first,
// kv-observations.js). What a run teaches is how far off the line was for this
// model, and that carries to another context: a median miss of 0 over 2,029
// pairs of runs. It does not carry to another micro-batch, so only runs with the
// same one count; a run with the same offload comes first, because on a few
// architectures the buffer jumps by gigabytes with it.
//
// Whether the drafter has a buffer of its own is the build's doing (3.5.6): it
// shares the model's since one between b13171 and b13359. So the newest drafting
// run answers that, whatever its offload, micro-batch or drafter.
function computeTerm({ meta, L, args, ctx, ub, observed, notes }) {
  const line = computeLineMb({ meta, L, ub, ctx });
  const draftLine = draftComputeLineMb({ meta, L, args, ub, ctx });
  const known = (observed && Array.isArray(observed.computeRuns) ? observed.computeRuns : [])
    .filter((r) => r && r.args && r.ctx > 0 && r.mainMib > 0);
  const runs = known.filter((r) => r.ub === ub);
  const same = offloadOf(args);
  const pick = (list) => list.find((r) => offloadOf(r.args) === same) || list[0];

  const taught = pick(runs);
  const mainMb = taught
    ? Math.max(plainComputeMb({ meta, ub }), line + carriedMiss(taught.mainMib - computeLineMb({ meta, L, ub, ctx: taught.ctx }), taught.ctx, ctx))
    : line;
  const drafter = drafterOf(args);
  const drafted = known.find((r) => r.draftMib > 0 || r.draftShared);
  const shares = !!(drafter && drafted && drafted.draftShared);
  const draftTaught = drafter && draftLine && !shares ? pick(runs.filter((r) => r.draftMib > 0 && drafterOf(r.args) === drafter)) : null;
  let draftMb = shares ? 0 : draftLine;
  if (draftTaught) {
    const miss = draftTaught.draftMib - draftComputeLineMb({ meta, L, args: draftTaught.args, ub, ctx: draftTaught.ctx });
    draftMb = Math.max(0, draftLine + carriedMiss(miss, draftTaught.ctx, ctx));
  }

  const mb = (x) => Math.round(x).toLocaleString('en-US');
  notes.push(taught
    ? `Compute buffer ~${mb(mainMb)} MB, from this model's own run at ${taught.ctx.toLocaleString('en-US')} tokens.`
    : `Compute buffer ~${mb(mainMb)} MB by a rule of thumb; it is measured at this model's next launch.`);
  if (shares) notes.push("Drafting shares the model's own compute buffer, as this model's last drafting run did.");
  if (draftMb > 0) notes.push(`Drafting needs a second compute buffer, ~${mb(draftMb)} MB${draftTaught ? ', measured' : ''}.`);
  return mainMb + draftMb;
}

// The verdict against the card. Spillover collapse: Windows driver spillover
// near the ceiling is a cliff, not a slope. Warn from ~93% (≈15GB on 16GB).
// Nothing when the card is unknown.
function verdictFor(totalMb, vramTotalMb) {
  if (!vramTotalMb) return {};
  const budget = vramTotalMb * 0.93;
  if (totalMb > vramTotalMb) {
    return {
      verdict: 'over',
      warning: `Estimated ${totalMb} MB exceeds the ${vramTotalMb} MB card. Expect CUDA OOM or a catastrophic spillover slowdown. Highest-leverage reductions: lower -c, raise --n-cpu-moe.`,
    };
  }
  if (totalMb > budget) {
    return {
      verdict: 'tight',
      warning: `Estimated ${totalMb} MB is within ${vramTotalMb} MB but past the ~93% safety margin — driver spillover to system RAM collapses throughput (measured 24 → 1.2 tok/s on this hardware class).`,
    };
  }
  return { verdict: 'fits' };
}

// meta: gguf-meta result (may be null). args: canonical args object.
// vramTotalMb: detected VRAM (may be null). Returns a labelled breakdown.
function estimate({ meta, args, vramTotalMb, observed }) {
  const notes = [];
  if (!meta) {
    return { ok: false, notes: ['No model metadata — pick a model file to estimate VRAM.'] };
  }

  // `--device none` (2026-10-17): no offload device, so weights, cache and
  // compute all live in system RAM whatever -ngl says. Measured 0 MiB
  // dedicated and 0 shared on the embedder once its verbosity stopped
  // opening a CUDA context (buildArgv injects 3 for these profiles), and
  // still 0 / 0 with its 980 MB vision projector loaded (b11715).
  if (isCpuOnlyArgs(args)) {
    return {
      ok: true, label: 'ESTIMATE', cpuOnly: true,
      weightsMb: 0, kvMb: 0, recurrentMb: 0, recurrentCounted: false,
      computeMb: 0, mmprojMb: 0, draftMb: 0, totalMb: 0, planMb: 0, hotMb: 0,
      vramTotalMb: vramTotalMb != null ? vramTotalMb : null,
      notes: ['CPU only (--device none): nothing is placed on the card. The model runs from system RAM.'],
      ...verdictFor(0, vramTotalMb),
    };
  }

  const slots = slotsOf(args);
  const totalAt = (ctx) => priceAt({ meta, args, observed, slots, ctx, notes: [] }).totalMb;
  const ctx = resolveCtx({ meta, args, slots, vramTotalMb, totalAt, notes });
  const priced = priceAt({ meta, args, observed, slots, ctx, notes });
  return {
    ok: true,
    label: 'ESTIMATE',
    ctx, // what it is priced at: the context set, or the one llama-server would take
    ...priced,
    vramTotalMb: vramTotalMb != null ? vramTotalMb : null,
    notes,
    ...verdictFor(priced.totalMb, vramTotalMb),
  };
}

// Every term at one context, and their sums.
function priceAt({ meta, args, observed, slots, ctx, notes }) {
  const L = kvLayers(meta);
  const place = targetPlacement({ L, args });
  const weightsMb = weightsTerm({ meta, args, L, place, notes });
  const ub = num(args['--ubatch-size'], 512);
  const { kType, vType } = cacheTypes({ args, notes });
  const { nSeq } = slots;
  const kv = kvCacheMb({ meta, ctx, ...slots, ub, kType, vType, mtpActive: usesInModelMtp(args), observed, place });
  const kvMb = kv.cardMb;
  for (const n of kv.notes) notes.push(n);
  const kvInRam = Math.round(kv.mb - kv.cardMb);
  if (kvInRam > 0) {
    const of = `~${kvInRam.toLocaleString('en-US')} MB of the ~${Math.round(kv.mb).toLocaleString('en-US')} MB KV cache`;
    notes.push(place.kvOffload
      ? `${of} stays in system RAM, with the layers that are not on the card (-ngl ${place.ngl} of ${place.units}). Not counted.`
      : '--no-kv-offload: the KV cache and any recurrent state stay in system RAM. Not counted.');
  }
  const { recurrentMb, recurrentCountedMb } = recurrentTerm({ meta, observed, L, place, ctx, nSeq, notes });
  const mmprojMb = projectorTerm({ args, notes });
  const draftMb = draftTerm({ args, ctx, ub, nSeq, notes });
  const computeMb = computeTerm({ meta, L, args, ctx, ub, observed, notes });

  const besideCompute = weightsMb + kvMb + mmprojMb + draftMb + recurrentCountedMb;
  const totalMb = Math.round(besideCompute + computeMb);
  const planMb = Math.round(besideCompute + plainComputeMb({ meta, ub }));

  return {
    weightsMb: Math.round(weightsMb),
    kvMb: Math.round(kvMb),
    recurrentMb: Math.round(recurrentMb),
    // Measured max is in totalMb; a derived floor is not (it has a free
    // parameter that cannot be computed from the model file).
    recurrentCounted: recurrentCountedMb > 0,
    computeMb: Math.round(computeMb),
    mmprojMb: Math.round(mmprojMb),
    draftMb: Math.round(draftMb),
    totalMb,
    // What the sweep and the queue plan with: the same sum with the plain
    // compute figure (plainComputeMb says why). Everything shown to the user,
    // and the warning, uses totalMb.
    planMb,
    // planMb minus the vision projector: what the token loop actually keeps hot.
    // The projector is resident but cold, so the driver evicts it under pressure
    // at no throughput cost — the sweep's wall prices against this. See
    // sweep.js's attributable note and the 2026-08-21 accounting calibration.
    hotMb: Math.round(planMb - mmprojMb),
  };
}

// When the estimate misses the actual by more than this fraction of the
// actual, run history flags the row — the History page used to hard-code its
// own 25% (2026-09-05).
const ESTIMATE_DRIFT_WARN_FRACTION = 0.25;

module.exports = { estimate, contextFloats, targetPlacement, kvLayers, recurrentShare, kvCacheMb, kvFromObserved, cacheCells, slotsOf, recurrentStateMb, seqCount, usesInModelMtp, KV_BYTES, ESTIMATE_DRIFT_WARN_FRACTION };
