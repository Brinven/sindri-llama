'use strict';
// stderr/stdout parser (M8/M9): structured events for the requested-vs-actual
// panel, ring buffer for crash cards, and crash classification.
//
// Drift-resilience rules (llama.cpp renamed log module prefixes at least three
// times in two years — llm_load_tensors:/load_tensors:, main:/start:):
//   - NEVER anchor a pattern on the module prefix; match the payload text.
//   - Unmatched lines flow through untouched: format drift degrades to fewer
//     panel rows, never to lost logs.

// Cache-group geometry off a `llama_kv_cache: size = ...` line. Returns {} when
// the line carries no cells clause, so callers can spread it unconditionally.
// `embdPerLayer` (= n_embd_k_gqa) is the ctx-INDEPENDENT shape fact worth
// keeping: one observation re-prices the model at any context the sweep tries.
//
// "4/4 seqs" is slots / caches. With --parallel N llama.cpp builds a cache per
// slot and prints the cells of ONE beside the MiB of all of them; `cells` here is
// all of them, or a layer reads N times as wide as it is (probes, 2026-12-16).
const { KV_BYTES } = require('./vram-estimator'); // the one bytes-per-element table
const { SHARD_RE } = require('./shared/model-names.js');
function cacheGeometry(line) {
  if (!line) return {};
  const g = String(line).match(/size\s*=\s*([\d.]+) MiB\s*\(\s*(\d+) cells,\s*(\d+) layers(?:,\s*\d+\/(\d+) seqs)?/);
  if (!g) return {};
  const mib = +g[1], cells = +g[2] * (+g[4] || 1), layers = +g[3];
  const kv = String(line).match(/K \((\w+)\):[^,]*, V \((\w+)\)/);
  const kB = kv ? KV_BYTES[kv[1].toLowerCase()] : null;
  const vB = kv ? KV_BYTES[kv[2].toLowerCase()] : null;
  const out = { cacheMib: mib, cells, layers };
  if (kB && vB && cells > 0 && layers > 0) {
    const e = (mib * 1024 * 1024) / (cells * layers * (kB + vB));
    // Real values are powers-of-two-ish; round to a whole element to absorb the
    // log's 2-decimal MiB rounding. Sanity-bound it — a wild number means the
    // line drifted into a shape this arithmetic does not describe.
    const r = Math.round(e);
    if (r >= 8 && r <= 65536) out.embdPerLayer = r;
  }
  return out;
}

// Strip optional level prefix ("I ", "W ", "E ", "D ") and timestamp prefixes.
function normalizeLine(raw) {
  let s = raw;
  s = s.replace(/^[IWED]\s/, '');
  s = s.replace(/^\d{2}:\d{2}:\d{2}(\.\d+)?\s+/, '');
  s = s.replace(/^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, '');
  return s;
}

// Device names as llama.cpp prints them in its buffer lines: the GPU backends
// (what sumVramActual counts as our own footprint) and the two host devices.
// One source fragment, so a new backend reaches every buffer pattern and the
// supervisor's GPU test at once instead of five regexes and a sixth by hand.
const GPU_BACKENDS = ['CUDA', 'Vulkan', 'ROCm'];
const DEVICE_SRC = `(${GPU_BACKENDS.map((b) => `${b}\\d+`).join('|')}|CPU|CUDA_Host)`;
const GPU_DEVICE_RE = new RegExp(`^(${GPU_BACKENDS.join('|')})\\d+$`);
// `<device> <kind> buffer size = N MiB`, optionally behind a module prefix.
const bufferRe = (kind, prefix = '') => new RegExp(`${prefix}${DEVICE_SRC} ${kind} buffer size\\s*=\\s*([\\d.]+) MiB`);

// The cache total on the same line (`llama_kv_cache: size = 4608.00 MiB (…`),
// as the log's own text so the row reads exactly what llama.cpp printed; null
// when the line has no size clause.
function cacheTotalMib(line) {
  const g = String(line || '').match(/\bsize\s*=\s*([\d.]+) MiB/);
  return g ? g[1] : null;
}

// Requested-vs-actual pattern table. `key` is the canonical flag the row answers
// (null = informational row). Exported for m8's liveness leg, which holds every
// entry to a captured log line (the comment claimed the export for two months
// before it existed — 2026-09-07).
const PATTERNS = [
  { id: 'gpu_offload',  key: '--n-gpu-layers', re: /offloaded (\d+)\/(\d+) layers to GPU/,
    event: (m) => ({ actual: `${m[1]}/${m[2]} layers`, offloaded: +m[1], total: +m[2] }) },
  { id: 'moe_repeat',   key: '--n-cpu-moe',    re: /offloading (\d+) repeating layers to GPU/,
    event: (m) => ({ actual: `${m[1]} repeating layers on GPU`, repeating: +m[1] }) },
  { id: 'n_ctx',        key: '--ctx-size',     re: /\bn_ctx\s*=\s*(\d+)/,
    // The panel wants the last of these, the slots' own ("new slot, n_ctx ="),
    // which is where a cap shows. The caches go by the context's.
    event: (m, line) => ({ actual: `context ${m[1]}`, nCtx: +m[1], ofContext: /llama_context:/.test(line) }) },
  // llama.cpp prints `n_ctx_seq` (every build the corpus has run, b10068 on);
  // the older `n_ctx_per_seq` spelling stays accepted. The row was dead for
  // 3,943 runs on the old spelling alone (2026-09-07). `n_ctx`'s own regex
  // cannot claim this line: it needs `=` right after `n_ctx`.
  { id: 'n_ctx_seq',    key: '--ctx-size',     re: /\bn_ctx(?:_per)?_seq\s*[=(]\s*(\d+)/,
    event: (m) => ({ actual: `${m[1]} per sequence`, nCtxPerSeq: +m[1] }) },
  // Which of the two caches of a sliding-window model the next size line is
  // (3.5.5). llama.cpp says it outright, on every build from b10068 to b13359.
  { id: 'kv_kind',      key: null,             re: /creating\s+(non-)?SWA KV cache/,
    event: (m) => ({ windowed: !m[1] }) },
  // The primary regex must stay as-is: it matches every llama.cpp cache shape,
  // including the ones with no cells clause. The group geometry — and the
  // cache TOTAL that leads the row's text — are pulled from the full LINE in a
  // second pass, so a drift in the size clause costs the total, never the row.
  // (The total used to be its own keyless row, `kv_size`; that pattern sat
  // below this one and the size line always carries K/V, so first-match-wins
  // meant it never fired — 0 of 3,943 stored runs. Retired 2026-09-07.)
  { id: 'kv_types',     key: '--cache-type-k', re: /K \((\w+)\):\s*([\d.]+) MiB, V \((\w+)\):\s*([\d.]+) MiB/,
    event: (m, line) => {
      const total = cacheTotalMib(line);
      const halves = `K ${m[1]} (${m[2]} MiB), V ${m[3]} (${m[4]} MiB)`;
      return {
        actual: total != null ? `${total} MiB · ${halves}` : halves,
        kType: m[1], kMb: +m[2], vType: m[3], vMb: +m[4],
        ...cacheGeometry(line),
      };
    } },
  // Hybrid attention/SSM models allocate a context-INDEPENDENT recurrent state
  // that no KV pattern sees (R/S tensors, not K/V). 200 MB - 3 GB, and it was
  // missing from the estimate entirely until it could be observed here.
  { id: 'recurrent_size', key: null,           re: /llama_memory_recurrent:\s*size\s*=\s*([\d.]+) MiB(?:\s*\(\s*(\d+) cells,\s*(\d+) layers)?/,
    event: (m) => ({ actual: `recurrent state ${m[1]} MiB`, recurrentMb: +m[1],
                     cells: m[2] ? +m[2] : null, layers: m[3] ? +m[3] : null }) },
  { id: 'flash_attn',   key: '--flash-attn',   re: /flash_attn\s*=\s*(\w+)/,
    event: (m) => ({ actual: m[1] }) },
  { id: 'n_batch',      key: '--batch-size',   re: /\bn_batch\s*=\s*(\d+)/,
    event: (m) => ({ actual: m[1], nBatch: +m[1] }) },
  { id: 'n_ubatch',     key: '--ubatch-size',  re: /\bn_ubatch\s*=\s*(\d+)/,
    event: (m) => ({ actual: m[1], nUbatch: +m[1] }) },
  { id: 'slots',        key: '--parallel',     re: /\bn_slots\s*=\s*(\d+)/,
    event: (m) => ({ actual: `${m[1]} slots`, nSlots: +m[1] }) },
  // Load mode (2026-09-06). Since b10107 llama.cpp resolves --load-mode — or
  // the deprecated --mmap / --no-mmap / --mlock / --direct-io, of which the
  // LAST on the command line wins — and prints the result once, on the
  // target's load_tensors line:
  //   load_tensors: loading model tensors, this can take a while... (load_mode = mmap)
  // The drafter's own line lands inside the draft section and is suppressed
  // like every other keyed row. Keyed to --load-mode so Requested shows what
  // the profile asked for (or — when it used the old flags).
  { id: 'load_mode',    key: '--load-mode',    re: /\(load_mode = ([\w+]+)\)/,
    event: (m) => ({ actual: m[1], loadMode: m[1] }) },
  // The deprecation itself, printed before anything loads:
  //   W DEPRECATED: --mmap and --no-mmap are deprecated. use --load-mode mmap instead
  // Keyless warn row; with several deprecated flags the last line wins, as
  // every row does — the validation warn lists them all before launch.
  { id: 'deprecated_flag', key: null,          re: /DEPRECATED: (.+?) (?:is|are) deprecated\.?(?:\s*use (.+?) instead)?/,
    event: (m) => ({ actual: `${m[1]} — deprecated${m[2] ? `, use ${m[2]}` : ''}`, warn: true }) },
  // DRY sampling (2026-09-01). llama-server prints the EFFECTIVE sampler params
  // per request (common/sampling.cpp, verified b10549):
  //   \tdry_multiplier = 0.000, dry_base = 1.750, dry_allowed_length = 2, dry_penalty_last_n = 64
  // Server flags are only defaults — a client that sends dry_multiplier wins for
  // that request — so this line, not the argv, is where the truth about DRY
  // lives. Last request wins in the panel; the supervisor compares it to the
  // profile's ask and flags a client override.
  { id: 'dry',          key: '--dry-multiplier',
    re: /dry_multiplier\s*=\s*([\d.]+),\s*dry_base\s*=\s*([\d.]+),\s*dry_allowed_length\s*=\s*(\d+),\s*dry_penalty_last_n\s*=\s*(-?\d+)/,
    event: (m) => ({
      actual: +m[1] === 0 ? 'off (multiplier 0)' : `×${m[1]} · base ${m[2]} · allowed ${m[3]} · last ${m[4]}`,
      dryMultiplier: +m[1], dryBase: +m[2], dryAllowedLength: +m[3], dryPenaltyLastN: +m[4],
    }) },
  { id: 'model_buf',    key: null,             re: bufferRe('model'),
    event: (m) => ({ actual: `${m[1]} weights ${m[2]} MiB`, device: m[1], mb: +m[2], kind: 'model' }) },
  // Device-scoped cache buffers. `kv_types` above carries the cache TOTAL in
  // the panel's row; these are the per-device allocations the VRAM accounting
  // needs, and they are the buffers `sumVramActual` used to miss entirely
  // (2026-08-21 calibration: model+compute alone under-reports our own footprint
  // by a median 2.2 GB, and by 4.6 GB on a hybrid-SSM model at long context).
  { id: 'kv_buf',       key: null,             re: bufferRe('KV'),
    event: (m) => ({ actual: `${m[1]} KV ${m[2]} MiB`, device: m[1], mb: +m[2], kind: 'kv' }) },
  { id: 'rs_buf',       key: null,             re: bufferRe('RS'),
    event: (m) => ({ actual: `${m[1]} recurrent ${m[2]} MiB`, device: m[1], mb: +m[2], kind: 'recurrent' }) },
  // The projector's compute buffer. It must be claimed BEFORE compute_buf, and
  // is deliberately NOT added to the device total: `mmproj_mem`'s worst-case
  // figure already covers the whole projector, weights included. Named after
  // `reserve_compute_meta` until November 2026, after `mtmd_context` since.
  { id: 'clip_compute', key: null,             re: bufferRe('compute', '(?:reserve_compute_meta|mtmd_context):\\s+'),
    event: (m) => ({ actual: `${m[1]} vision compute ${m[2]} MiB`, device: m[1], mb: +m[2], kind: 'clip-compute' }) },
  // The drafter's context works in the model's own compute buffer (a build
  // between b13171 and b13359) and prints its size again as if it had one.
  { id: 'compute_shared', key: null,           re: /sharing the compute buffers of the parent context/, event: () => ({}) },
  { id: 'compute_buf',  key: null,             re: bufferRe('compute'),
    event: (m) => ({ actual: `${m[1]} compute ${m[2]} MiB`, device: m[1], mb: +m[2], kind: 'compute' }) },
  { id: 'device',       key: null,             re: /using device (\S+) \(([^)]+)\)(?:\s*-\s*(\d+) MiB free)?/,
    event: (m) => ({ actual: `${m[1]} (${m[2]})${m[3] ? `, ${m[3]} MiB free` : ''}`, device: m[1], freeMb: m[3] ? +m[3] : null }) },
  // Vision encoder backend (2026-07-19): --no-mmproj-offload put
  // CLIP on CPU and a ~3600-token image encode "hung" for minutes with zero
  // feedback. The requested-vs-actual panel exists for this class of silence.
  // "clip_ctx: CLIP using" until November 2026, "mtmd_backends: using" since:
  // the row was dead from b12428 on, and the projector uncounted, until 3.5.5.
  { id: 'clip_backend', key: '--mmproj',       re: /(?:CLIP|mtmd_backends:) using (\S+) backend/,
    event: (m) => ({ actual: m[1] === 'CPU' ? 'vision encoder on CPU — image encodes can take MINUTES' : `vision encoder on ${m[1]}`, clipDevice: m[1], warn: m[1] === 'CPU' }) },
  { id: 'mmproj_mem',   key: null,             re: /worst-case memory usage of mmproj is ([\d.]+) MiB/,
    event: (m) => ({ actual: `mmproj worst-case ${m[1]} MiB`, mmprojMb: +m[1] }) },
  // Which speculation mode actually engaged (b10152, verified live 2026-07-27).
  // Two shapes, one row: the in-model MTP head drafts against the target model
  // itself, a separate draft model is named. `-md` alone still engages without
  // --spec-type, so Requested reading '—' here is truthful, not a gap.
  { id: 'spec_mode',    key: '--spec-type',    re: /creating MTP draft context against the target model/,
    event: () => ({ actual: 'MTP head (in-model, no draft model)', specMode: 'draft-mtp' }) },
  { id: 'spec_mode',    key: '--spec-type',    re: /loading draft model '(.+)'/,
    event: (m) => ({ actual: `draft model: ${m[1].replace(/^.*[\\/]/, '')}`, specMode: 'draft', draftPath: m[1] }) },
  // Speculation asked for and NOT running. llama.cpp logs this, disables
  // speculative decoding, and then serves requests perfectly normally — so the
  // only symptom is that it is no faster. Observed
  // 2026-07-28 with an assistant drafter under draft-eagle3. Ordered before the
  // engage patterns cannot matter (different text), but it MUST outrank nothing
  // and must win over the earlier "loading draft model" line for the same run:
  // the panel keeps the LAST event per row id, and this one arrives later.
  { id: 'spec_mode',    key: '--spec-type',    re: /failed to initialize speculative decoding context:?\s*(.*)/,
    event: (m) => ({ actual: `SPECULATION OFF — ${(m[1] || 'draft context failed').trim()}`, specMode: 'failed', warn: true }) },
  // Draft acceptance: the only honest proof speculation is doing work.
  { id: 'spec_accept',  key: null,             re: /draft acceptance = ([\d.]+)\s*\(\s*(\d+) accepted\s*\/\s*(\d+) generated.*?mean len =\s*([\d.]+)/,
    event: (m) => ({ actual: `${(parseFloat(m[1]) * 100).toFixed(0)}% accepted (${m[2]}/${m[3]}), mean ${m[4]} tokens`,
                     acceptRate: parseFloat(m[1]), accepted: +m[2], drafted: +m[3], meanLen: parseFloat(m[4]) }) },
  // --- chat template (H0, 2026-08-02) -----------------------------------------
  // llama.cpp WARNED about the broken template on every launch, up to 28× per
  // run, for two weeks, and the panel had nowhere to put it. These three rows
  // are the standing answer: if the engine warns about the config it just
  // resolved, the panel shows it. See tasks/lessons.md #18.
  { id: 'tmpl_outdated', key: '--chat-template-file',
    re: /detected an outdated (\w+) chat template/,
    event: (m) => ({ actual: `OUTDATED ${m[1]} template — llama.cpp is applying compatibility workarounds; the model's own template may ignore --reasoning`, family: m[1], warn: true }) },
  // The resolved thinking state. Compare it against the rendered prompt below:
  // when they disagree, the template is overriding the server.
  { id: 'tmpl_thinking', key: '--reasoning',
    re: /chat template, thinking\s*=\s*(\d+)/,
    event: (m) => ({ actual: m[1] === '0' ? 'thinking OFF' : 'thinking ON', thinking: +m[1] }) },
  // Emitted inside llama.cpp's example_format dump: the rendered system turn
  // literally opening a think channel. Matching the rendered line (not the
  // multi-line block) keeps this line-based like every other pattern.
  { id: 'tmpl_think_open', key: null,
    re: /^<\|think\|>/,
    event: () => ({ actual: 'the rendered prompt OPENS a thinking channel — if "thinking OFF" is shown above, the template is overriding --reasoning', warn: true }) },
  // b8508 prints "server is listening on", b10068 prints "listening on" — match
  // the stable tail, not the drifting prefix.
  { id: 'listening',    key: null,             re: /listening on (https?:\/\/\S+)/,
    event: (m) => ({ actual: m[1] }) },
  { id: 'model_loaded', key: null,             re: /\bmodel loaded\b/,
    event: () => ({ actual: 'model loaded' }) },
  // Order matters: the prompt-eval line must match before the generation-eval
  // line, because "eval time" is a substring of "prompt eval time".
  { id: 'prompt_tps',   key: null,             re: /prompt eval time\s*=.*?([\d.]+) tokens per second/,
    event: (m) => ({ actual: `${m[1]} t/s prompt`, promptTokS: +m[1] }) },
  // The token count is captured so consumers can spot degenerate generations
  // (a first-token EOG stop logs "0.00 ms / 1 tokens" = exactly 1e6 t/s). The
  // count group is optional: if that part of the line drifts, the t/s still
  // parses and only the degeneracy check degrades.
  { id: 'gen_tps',      key: null,             re: /eval time\s*=(?:.*?\/\s*(\d+) tokens)?.*?([\d.]+) tokens per second/,
    event: (m) => ({ actual: `${m[2]} t/s`, tokS: +m[2], genTokens: m[1] != null ? +m[1] : null }) },
];

// Above this, a t/s reading is a timing artifact, not throughput — a model that
// stops on its very first token reports 1 token / 0.00 ms, which llama-server
// prints as exactly 1,000,000.00 t/s (observed live 2026-08-08; it poisoned two
// sweeps). No local rig is within an order of magnitude of this.
const MAX_SANE_TOK_S = 20_000;

// `[\w.-]*`, not `+`: a GGUF with no general.architecture at all (an imatrix
// file) prints `unknown model architecture: ''`, and requiring a character let
// that fall through to "File not found" (2026-08-22). Used by the pattern
// table AND the draft-load enrichment below.
const UNKNOWN_ARCH_RE = /unknown model architecture:?\s*'?([\w.-]*)'?/;

// Crash classification patterns, priority order (first hit wins).
const FAILURE_PATTERNS = [
  { mode: 'unknown-flag',  re: /error: invalid argument: (\S+)/,           detail: (m) => ({ flag: m[1] }) },
  { mode: 'unknown-flag',  re: /unknown argument: (\S+)/,                  detail: (m) => ({ flag: m[1] }) },
  // Retired-but-still-listed flag, rejected at arg parse (b10152, 2026-07-27).
  // Distinct from unknown-flag: the flag is real, the build just dropped it, and
  // the replacement is named right there in llama.cpp's own message.
  { mode: 'flag-removed',  re: /error while handling argument "([^"]+)":\s*the argument has been removed\.?\s*(.*)/,
    detail: (m) => ({ flag: m[1], hint: (m[2] || '').trim() }) },
  // A real flag given a value THIS build refuses at arg parse — semantics drift
  // across builds (--dry-penalty-last-n took -1 for "whole context" up to
  // b10262 and rejects it from b10286; verified live 2026-09-01). Same prefix
  // as flag-removed, which names its replacement and must win, so it sits below.
  { mode: 'bad-flag-value', re: /error while handling argument "([^"]+)":\s*(?:error:\s*)?(.+)/,
    detail: (m) => ({ flag: m[1], reason: (m[2] || '').trim() }) },
  // MTP asked for on a model without an MTP head. Prints "exiting due to model
  // loading error" too, so it must outrank every load-failure pattern below.
  { mode: 'mtp-no-head',   re: /context type MTP requested but model doesn't contain MTP layers/, detail: () => ({}) },
  // Draft/target pairing that loads and initializes, then dies on the FIRST
  // request (observed 2026-07-28: Gemma4's assistant drafter under
  // draft-simple). Not a load failure — the server was already serving.
  { mode: 'spec-batch',    re: /failed to process speculative batch/,      detail: () => ({}) },
  { mode: 'spec-batch',    re: /failed to decode draft batch/,             detail: () => ({}) },
  // An image bigger than the micro-batch on a model that decodes images
  // non-causally (Gemma 4): a GGML_ASSERT abort mid-request, exit 0xC0000409.
  // 63 of the 66 crashes the classifier could not name between 2026-09-07 and
  // 2026-10-07 were this one line; in 152 stored vision runs every gemma4
  // image over -ub aborted (63/63) and every one under it decoded (26/26).
  { mode: 'image-ubatch',  re: /non-causal attention requires n_ubatch >= n_tokens/, detail: () => ({}) },
  // Bad --webui-config JSON exits at init, before model load, and the log ALSO
  // says "exiting due to model loading error" — so this must outrank load modes.
  { mode: 'bad-ui-config', re: /failed to parse UI config:?\s*(.*)/,       detail: (m) => ({ reason: (m[1] || '').trim() }) },
  { mode: 'port-bind',     re: /couldn't bind HTTP server socket(?:.*port:\s*(\d+))?/, detail: (m) => ({ port: m[1] ? +m[1] : null }) },
  { mode: 'cuda-oom',      re: /cudaMalloc failed: out of memory/,         detail: () => ({}) },
  { mode: 'cuda-oom',      re: /allocating ([\d.]+) MiB on device (\d+)/,  detail: (m) => ({ allocMb: +m[1], device: +m[2] }), needs: /out of memory|failed to allocate/i },
  // The PC's own memory, not the card's (3.5.5; captured on b13171,
  // 2026-12-16). llama.cpp names the buffer it could not get, then ends on the
  // same "failed to allocate buffer for kv cache" either way, so this sits
  // above the line below, which takes any buffer for the card's.
  { mode: 'host-oom',      re: /failed to allocate CPU\w* buffer of size (\d+)/, detail: (m) => ({ allocMb: +m[1] / (1024 * 1024) }) },
  { mode: 'cuda-oom',      re: /failed to allocate.*buffer/i,              detail: () => ({}) },
  // The same wall met AFTER the load: ggml's CUDA backend aborts on a failed
  // call during warmup or a decode and prints only this (run 4036, sweep 524,
  // 2026-09-09 — it read as 'generic', so the sweep saw a broken candidate
  // where it should have seen the wall).
  { mode: 'cuda-oom',      re: /CUDA error: out of memory/,                detail: () => ({ runtime: true }) },
  // The DRAFT model failed to load (2026-08-22, sweep 318): llama-server names
  // it in its own line, and the target loaded fine — so this must outrank the
  // generic load-failure modes below, which would blame the wrong file. Below
  // cuda-oom on purpose: a drafter that OOMs at load is still an OOM.
  { mode: 'draft-load-error', re: /failed to load draft model,?\s*'(.+)'/, detail: (m) => ({ path: m[1] }) },
  // Malformed/incompatible GGUF must outrank file-not-found: llama.cpp prints the
  // same "failed to load model" phrasing for EVERY load failure (learned from a
  // ternary quant whose packing mainline llama.cpp cannot read, 2026-07-19).
  { mode: 'model-load-error', re: /tensor '([^']+)' has offset \d+, expected \d+/, detail: (m) => ({ tensor: m[1] }) },
  { mode: 'model-load-error', re: /failed to read tensor data/,             detail: () => ({}) },
  { mode: 'model-load-error', re: UNKNOWN_ARCH_RE, detail: (m) => ({ arch: m[1] }) },
  // A path runs to the LAST apostrophe of its line: it can hold one itself, and
  // up to the first, a model under C:\Users\O'Brien was "not found" though it was
  // there (2026-12-17). The drafter's two patterns are the same.
  { mode: 'file-not-found', re: /failed to open GGUF file '(.+)'/,         detail: (m) => ({ path: m[1] }) },
  { mode: 'file-not-found', re: /failed to load model(?: from)? '(.+)'/, detail: (m) => ({ path: m[1] }) },
  { mode: 'file-not-found', re: /error loading model:/,                    detail: () => ({}) },
];

// Failure modes that are a property of the CONFIG, not of the moment: the same
// launch fails the same way every time. The supervisor never restarts on one
// (hard rule 4), and the sweep stops at the first candidate that hits one
// instead of walking every k into it (2026-08-22). cuda-oom and host-oom are
// here for the restart policy only — both ARE a function of k (the card's wall,
// and what is kept in RAM), and the sweep special-cases them before consulting
// this list.
const DETERMINISTIC_FAILURE_MODES = [
  'unknown-flag', 'flag-removed', 'bad-flag-value', 'file-not-found', 'model-load-error',
  'draft-load-error', 'mtp-no-head', 'spec-batch', 'bad-ui-config', 'cuda-oom',
  'host-oom',
];

// Draft-model load section (2026-08-08): with --model-draft / --spec-type,
// llama-server loads a SECOND model whose load/context lines are textually
// identical to the target's — and since panels keep the last event per row id,
// the drafter's numbers overwrite the target's (observed live: "offloaded 5/5
// layers" from a 5-layer MTP assistant shown as the target's offload). While
// inside the section, only the spec/lifecycle rows below pass through. Several
// end markers on purpose: if one drifts, another still closes the section —
// a few suppressed rows beat a permanently muted panel.
const DRAFT_SECTION_START = [
  /loading draft model/,
  /creating MTP draft context against the target model/,
];
const DRAFT_SECTION_END = [
  /speculative decoding context initialized/,
  /failed to initialize speculative decoding context/,
  /listening on/,
  /\bmodel loaded\b/,
];
// The buffer ids are keyless: they raise no requested-vs-actual row, so letting
// them through the draft section cannot reproduce the 2026-08-08 overwrite that
// the suppression exists to prevent. They MUST come through — the drafter's KV
// and compute buffers are our VRAM, and excluding them was part of why
// `vram_actual_mb` under-reported (2026-08-21).
const VRAM_BUF_IDS = ['model_buf', 'compute_buf', 'kv_buf', 'rs_buf', 'clip_compute'];
// The vision encoder loads AFTER the MTP draft context is created and before any
// section-end marker fires, so it falls inside the draft window even though it
// is unambiguously the target's — a drafter has no vision encoder. Without these
// two the projector goes uncounted, which is a ~1.2 GB hole on a vision model
// (2026-08-21: the accounting harness measures exactly that gap).
const CLIP_IDS = ['clip_backend', 'mmproj_mem'];
const DRAFT_SECTION_ALLOW = new Set(['spec_mode', 'spec_accept', 'listening', 'model_loaded', 'compute_shared', ...VRAM_BUF_IDS, ...CLIP_IDS]);

// The ring buffer behind crash cards and the live tail, and how many of its
// lines a card shows. The supervisor reads both from here (2026-09-05).
const RING_SIZE = 400;
const CARD_LINES = 40;

// Streaming parser. onEvent({id, key, ...}), onLine({stream, line}) both optional.
function createLogParser({ onEvent, onLine, ringSize = RING_SIZE } = {}) {
  const ring = [];
  let partial = { stdout: '', stderr: '' };
  let inDraftLoad = false;

  function pushLine(stream, rawLine) {
    if (ring.length >= ringSize) ring.shift();
    ring.push(rawLine);
    if (onLine) onLine({ stream, line: rawLine });
    const line = normalizeLine(rawLine);
    if (inDraftLoad && DRAFT_SECTION_END.some((re) => re.test(line))) inDraftLoad = false;
    else if (!inDraftLoad && DRAFT_SECTION_START.some((re) => re.test(line))) inDraftLoad = true;
    // First match wins, one event per line. `patternIndex` names WHICH entry
    // fired, for m8's liveness leg: a pattern shadowed by an earlier one, or
    // whose spelling drifted, is a row that dies quietly (six had, 2026-09-07).
    for (let i = 0; i < PATTERNS.length; i++) {
      const p = PATTERNS[i];
      const m = line.match(p.re);
      if (m) {
        if (onEvent && (!inDraftLoad || DRAFT_SECTION_ALLOW.has(p.id))) {
          // `line` is the normalized text — patterns that want more than their
          // own capture groups (cache geometry) read it without widening the
          // primary regex. Existing event fns ignore the second argument.
          onEvent({ id: p.id, key: p.key, raw: rawLine, section: inDraftLoad ? 'draft' : 'main', patternIndex: i, ...p.event(m, line) });
        }
        break;
      }
    }
  }

  return {
    push(chunk, stream = 'stderr') {
      const text = partial[stream] + chunk.toString('utf8');
      const lines = text.split(/\r?\n/);
      partial[stream] = lines.pop(); // last element is an incomplete line (or '')
      for (const l of lines) if (l.length) pushLine(stream, l);
    },
    flush() {
      for (const stream of ['stdout', 'stderr']) {
        if (partial[stream]) { pushLine(stream, partial[stream]); partial[stream] = ''; }
      }
    },
    lastLines(n = CARD_LINES) { return ring.slice(-n); },
  };
}

function hexExit(code) {
  if (code == null || code >= 0 && code < 256) return null;
  // Windows NTSTATUS exit codes arrive as large unsigned or negative numbers.
  const u = code < 0 ? code >>> 0 : code;
  return '0x' + u.toString(16).toUpperCase().padStart(8, '0');
}

const NTSTATUS_HINTS = {
  '0xC0000135': 'a required DLL was not found — usually the CUDA runtime is missing or the wrong build variant for this machine',
  '0xC0000005': 'access violation (the process crashed)',
  '0x40010004': 'the process was terminated from outside Sindri (Windows shutting down or signing out, or another tool ending it) — not a llama.cpp fault',
  '0xC0000409': 'the process aborted itself — a failed internal assertion in llama.cpp; the last log lines name it',
  '0xC000001D': 'illegal instruction — this build was compiled for a CPU feature this machine lacks (e.g. AVX-512)',
};

// --- crash classification (PRD §4.10) -------------------------------------------
// classifyCrash = match the failure → enrich the hit from the filesystem →
// build the card for its mode (2026-09-05: three steps that used to sit in one
// 180-line body, the third as a 110-line if/else ladder). A new failure mode is
// one pattern row and one CARD_BUILDERS entry.

// First pattern to hit any of the last lines wins, in FAILURE_PATTERNS order.
function matchFailure(joined) {
  for (const fp of FAILURE_PATTERNS) {
    for (const line of joined) {
      const m = line.match(fp.re);
      if (!m) continue;
      if (fp.needs && !joined.some((l) => fp.needs.test(l))) continue;
      return { mode: fp.mode, detail: fp.detail(m) };
    }
  }
  return null;
}

// A "file not found" whose path actually exists is a lie — llama.cpp reuses the
// phrasing for parse failures. Reclassify so the card tells the truth, and call
// out the folder-instead-of-file mistake by name (observed with --mmproj).
function enrichFileNotFound(hit) {
  if (!(hit && hit.mode === 'file-not-found' && hit.detail.path)) return hit;
  try {
    const fs = require('node:fs');
    if (fs.existsSync(hit.detail.path)) {
      const isDirectory = fs.statSync(hit.detail.path).isDirectory();
      return { mode: 'model-load-error', detail: { path: hit.detail.path, fileExists: true, isDirectory } };
    }
  } catch { /* fs check is best-effort */ }
  return hit;
}

// The drafter failed to load: say WHAT the file is before accusing llama.cpp.
// The field case was an imatrix calibration file picked as --model-draft —
// a valid GGUF that is not a model, which llama.cpp reports only as
// `unknown model architecture: ''` (2026-08-22). The arch line, when present,
// is carried along for the "it is a model, just not one this build reads" case.
function enrichDraftLoad(hit, joined) {
  if (!(hit && hit.mode === 'draft-load-error' && hit.detail.path)) return hit;
  try {
    const fs = require('node:fs');
    const archLine = joined.map((l) => l.match(UNKNOWN_ARCH_RE)).find(Boolean);
    if (archLine) hit.detail.arch = archLine[1];
    // llama.cpp's own one-line reason for the drafter's load failure — the
    // LAST `error loading model:` line, which is the drafter's (the target
    // loaded, or the draft line would not exist). `invalid vector subscript`
    // is the field case (2026-08-26): not a complaint about the file at all.
    const reasonLine = joined.map((l) => l.match(/error loading model:\s*(.+?)\s*$/)).filter(Boolean).pop();
    if (reasonLine) hit.detail.reason = reasonLine[1];
    if (fs.existsSync(hit.detail.path)) {
      hit.detail.fileExists = true;
      hit.detail.isDirectory = fs.statSync(hit.detail.path).isDirectory();
      if (!hit.detail.isDirectory) hit.detail.probe = require('./gguf-meta').probeGgufKind(hit.detail.path);
    } else {
      hit.detail.fileExists = false;
    }
  } catch { /* fs/header probe is best-effort */ }
  return hit;
}

// The image that did not fit: llama-server prints its token count on the line
// before the assert; the micro-batch comes from the supervisor's panel row
// (the context line is hundreds of lines back, outside the card's window).
function enrichImageUbatch(hit, joined, ubatch) {
  if (!(hit && hit.mode === 'image-ubatch')) return hit;
  const img = joined.map((l) => l.match(/decoding image batch \d+\/\d+, n_tokens_batch = (\d+)/)).filter(Boolean).pop();
  if (img) hit.detail.imageTokens = +img[1];
  if (Number.isFinite(ubatch) && ubatch > 0) hit.detail.ubatch = ubatch;
  return hit;
}

const VALIDATION_BUG = 'Validation should have caught this before launch — treat it as a Sindri validation bug worth reporting.';
const DRAFTER_HINT = 'A companion drafter is a small model GGUF of the same family — for Gemma4 the *-assistant file (architecture gemma4-assistant, ~4 layers); for Qwen MTP builds the head is inside the target and no draft model is needed';
// Reasons llama.cpp gives for a drafter that found no room, none of them
// spelled "out of memory" (lesson #31).
const DRAFT_NO_ROOM_RE = /invalid vector subscript|bad_alloc|out of memory|failed to allocate|not enough memory|cudaMalloc/i;

// Card text per failure mode: (hit, x) → { title, message, suggestions? }.
// x carries the exit code, its hex + NTSTATUS hint, and the pre-launch estimate.
const CARD_BUILDERS = {
  'unknown-flag': (hit) => ({
    title: 'Unknown flag',
    message: `llama-server exited immediately: it does not recognize ${hit.detail.flag || 'a flag'} in this build. ${VALIDATION_BUG}`,
    suggestions: ['Remove or correct the flag', 'Check the registry diff if you recently updated llama.cpp'],
  }),
  'bad-flag-value': (hit) => ({
    title: 'Flag value rejected by this build',
    message: `llama-server exited while parsing arguments: ${hit.detail.flag} was given a value this build refuses${hit.detail.reason ? ` — llama.cpp says: ${hit.detail.reason}` : ''}. Accepted ranges change across builds (e.g. --dry-penalty-last-n took -1 for "whole context" up to b10262 and rejects it from b10286).`,
    suggestions: [
      `Check ${hit.detail.flag}'s tooltip and this build's --help for the accepted range`,
      'If the profile was authored on an older build, compare the registry diff',
    ],
  }),
  'flag-removed': (hit) => ({
    title: 'Flag removed from this build',
    message: `llama-server exited while parsing arguments: ${hit.detail.flag} still appears in this build's --help, but only as a stub — it has been removed.${hit.detail.hint ? ` llama.cpp says: ${hit.detail.hint}` : ''} ${VALIDATION_BUG}`,
    suggestions: [
      hit.detail.hint ? `Switch to the replacement flag (${hit.detail.hint})` : 'Remove the flag',
      'Check the registry diff after a llama.cpp update — retired flags do not show up as missing',
    ],
  }),
  'mtp-no-head': () => ({
    title: 'Model has no MTP head',
    message: 'You asked for --spec-type draft-mtp, which drafts using a multi-token-prediction head built into the model — this GGUF does not have one, so llama-server exited at load.',
    suggestions: [
      'Use a Qwen3.5/3.6 MTP build of this model (its GGUF carries nextn_predict_layers)',
      'Or switch to --spec-type draft-simple and set a separate small draft model',
      'Or clear --spec-type to run without speculative decoding',
    ],
  }),
  'spec-batch': () => ({
    title: 'Draft model rejected at first request',
    message: 'The model and draft model loaded and speculative decoding reported itself initialized, but the very first generation failed inside the draft batch. This is a mismatched draft PAIRING rather than a bad file — the two models load fine individually.',
    suggestions: [
      'If the draft is a companion head (a tiny *-assistant model, a few layers, its own MTP head), it must run as --spec-type draft-mtp — not draft-simple',
      'If the draft is an ordinary small sibling model, draft-simple is right; check both models share a tokenizer',
      'Clear --spec-type to confirm the target model itself is healthy',
    ],
  }),
  'image-ubatch': (hit) => {
    const d = hit.detail;
    const sizes = d.imageTokens
      ? ` The image was ${d.imageTokens} tokens${d.ubatch ? ` and the micro-batch (-ub) is ${d.ubatch}` : ''}.`
      : '';
    const need = d.imageTokens ? Math.max(2048, 2 ** Math.ceil(Math.log2(d.imageTokens))) : 2048;
    return {
      title: 'Image larger than the micro-batch (-ub)',
      message: `llama-server aborted while decoding an image. This model decodes each image in ONE non-causal batch, which has to fit inside the micro-batch.${sizes} Nothing is wrong with the model file or with VRAM, and the same request aborts the server again on every retry until the setting changes.`,
      suggestions: [
        `Set --ubatch-size to ${need} (and --batch-size to at least the same) — it raises the compute buffer, so re-check the VRAM estimate on a profile tuned to the wall`,
        `Or cap the image instead: --image-max-tokens ${d.ubatch || 512} keeps every image inside the current micro-batch, at the cost of image detail`,
        'Restart-on-crash brings the server back for the next request; it does not help the request that caused this',
      ],
    };
  },
  'draft-load-error': (hit) => {
    const d = hit.detail;
    const fileName = d.path ? String(d.path).split(/[\\/]/).pop() : null;
    if (d.fileExists === false) {
      return {
        title: 'Draft model file not found',
        message: `llama-server loaded the target model and then could not open the draft model: ${d.path}. ${VALIDATION_BUG}`,
        suggestions: ['Fix the --model-draft path (use the browse button)', 'Or clear --spec-type / --model-draft to run without speculative decoding'],
      };
    }
    if (d.isDirectory) {
      return {
        title: 'Draft model path is a folder, not a file',
        message: `${d.path} is a FOLDER. --model-draft needs the .gguf file itself.`,
        suggestions: ['Point --model-draft at the drafter .gguf inside that folder'],
      };
    }
    if (d.probe && d.probe.readable && !d.probe.isModel) {
      return {
        title: 'Draft model is not a model file',
        message: `${require('./gguf-meta').describeNonModel(d.probe, fileName)} Speculative decoding needs a real draft MODEL, and validation should have caught this before launch — treat it as a Sindri validation bug worth reporting.`,
        suggestions: [DRAFTER_HINT, 'Or clear --spec-type / --model-draft to run without speculative decoding'],
      };
    }
    if (d.reason && DRAFT_NO_ROOM_RE.test(d.reason)) {
      // Field case (sweeps 362/363, 2026-08-26): the same assistant drafter
      // loaded at --n-cpu-moe 30/18/12 and died at 7 with exactly this reason,
      // once the target held ~14.8 GB of the 16 GB card. The drafter needs its
      // own weights and compute buffer on top of the target's, and llama.cpp
      // reports the shortfall as an internal error rather than as an OOM. The
      // old card blamed the file; the user swapped drafters and hit it again.
      return {
        title: 'Draft model did not fit in VRAM',
        message: `The target model loaded, then llama-server died inside the draft model's load with "${d.reason}". That is not a complaint about ${fileName || 'the file'}: it is what happens when the drafter's weights and compute buffer find no room left after the target — in the field the same drafter loaded at a lighter offload and failed only at a deeper one. Treat it as the VRAM wall first.`,
        suggestions: [
          'Raise --n-cpu-moe (or lower -ngl) a step or two to leave room for the drafter',
          'Lower -c if the context is near the ceiling — the KV cache at this context is part of what filled the card',
          `Only if it still fails at a light offload, suspect the file: ${DRAFTER_HINT}`,
        ],
      };
    }
    const what = d.arch != null ? ` (llama.cpp reported architecture '${d.arch}')` : '';
    return {
      title: 'Draft model failed to load',
      message: `The target model loaded, but llama-server could not load the draft model ${fileName || d.path}${what}. Either the file is corrupt, or this llama.cpp build cannot read it — or it is not a draft model at all.`,
      suggestions: [DRAFTER_HINT, 'Try the newest registered llama.cpp build', 'Clear --spec-type / --model-draft to confirm the target itself is healthy'],
    };
  },
  'model-load-error': (hit) => {
    if (hit.detail.isDirectory) {
      return {
        title: 'Path is a folder, not a file',
        message: `${hit.detail.path} is a FOLDER. llama-server needs the .gguf file itself — point the flag at the file inside that folder.`,
        suggestions: ['Use the browse button (…) next to path fields', 'For --mmproj, pick the mmproj-*.gguf file, not the model folder'],
      };
    }
    const what = hit.detail.tensor ? ` (tensor layout mismatch at '${hit.detail.tensor}')`
      : hit.detail.arch ? ` (unknown architecture '${hit.detail.arch}')` : '';
    return {
      title: 'Model file incompatible or corrupt',
      message: `The model file exists and opens, but this llama.cpp build cannot parse its contents${what}. Either the download is corrupt, or the GGUF was packed in a format this build does not support — common with brand-new 1-bit/ternary quants and fork-produced files.`,
      suggestions: [
        'Compare the local file size against the repo — a mismatch means a broken download',
        'Check the model card for which llama.cpp build/fork the GGUF targets; look for a "native llama.cpp" repack',
        'Try the newest registered llama.cpp build',
      ],
    };
  },
  'bad-ui-config': (hit) => ({
    title: 'Web UI config is invalid JSON',
    message: `llama-server exited at startup: the --webui-config value did not parse as JSON${hit.detail.reason ? ` (${hit.detail.reason})` : ''}. ${VALIDATION_BUG}`,
    suggestions: ['Fix the JSON in the --webui-config field (the System prompt box edits it safely)', 'Remove the flag to fall back to the web UI defaults'],
  }),
  'file-not-found': (hit) => {
    // A later part of a split model (3.3.2): llama.cpp opens part 1, then each
    // `-0000K-of-0000N` beside it, and stops at the first one missing
    // ("failed to load GGUF split from …", b13042). Qwen4's part 2 is its
    // n-gram table, shipped once in ngram/ by some repos.
    const part = hit.detail.path && hit.detail.path.match(SHARD_RE);
    if (part && parseInt(part[1], 10) > 1) {
      return {
        title: 'A part of the model is missing',
        message: `This model is split into ${parseInt(part[2], 10)} parts, and llama-server could not open part ${parseInt(part[1], 10)}: ${hit.detail.path}`,
        suggestions: [
          'Pair an n-gram table on the Models page (Qwen4\'s part 2 is its n-gram table)',
          'Download the missing part from the model\'s repo',
          'Re-scan the model folder',
        ],
      };
    }
    return {
      title: 'File not found',
      message: hit.detail.path
        ? `llama-server could not open: ${hit.detail.path}`
        : 'llama-server could not load the model file.',
      suggestions: ['Verify the model path exists', 'Re-scan the model folder'],
    };
  },
  'cuda-oom': (hit, x) => {
    const attempted = hit.detail.allocMb ? ` It attempted to allocate ${Math.round(hit.detail.allocMb)} MB${hit.detail.device != null ? ` on device ${hit.detail.device}` : ''}.` : '';
    const est = x.vramEstimateMb ? ` Sindri's pre-launch estimate was ${x.vramEstimateMb} MB (an estimate, clearly too optimistic here).` : '';
    return {
      title: 'CUDA out of memory',
      message: `The GPU ran out of memory ${hit.detail.runtime ? 'after the model had loaded — during warmup or a request, when the compute buffers are first used' : 'while loading'}.${attempted}${est}`,
      suggestions: ['Reduce context size (-c) — the highest-leverage lever', 'Raise --n-cpu-moe to keep more expert weights on CPU', 'Quantize the KV cache (--cache-type-k/v q8_0)'],
    };
  },
  'host-oom': (hit) => ({
    title: 'Out of system memory (RAM)',
    message: `llama-server asked Windows for ${Math.round(hit.detail.allocMb)} MB of system memory in one piece and was refused. This is the PC's own memory and its page file, not the graphics card.`,
    suggestions: ['Reduce context size (-c): the part of the cache that is not on the card lives in RAM', 'Keep less of the model in RAM: raise --n-gpu-layers, or lower --n-cpu-moe, as far as the card has room', 'Close other programs, or let Windows manage the page file size'],
  }),
  'port-bind': (hit) => ({
    title: 'Port bind failure',
    message: `llama-server could not bind its HTTP port${hit.detail.port ? ` (${hit.detail.port})` : ''}. Sindri normally retries this automatically with a fresh port.`,
  }),
};

// No pattern hit (or a mode with no card): the exit code is the whole story.
function genericCard(hit, x) {
  return {
    title: 'llama-server exited unexpectedly',
    message: x.hexHint
      ? `Exit code ${x.exitCode} (${x.hex}): ${x.hexHint}.`
      : `Exit code ${x.exitCode}${x.hex ? ` (${x.hex})` : ''}. The last log lines below usually name the cause.`,
  };
}

// classifyCrash: exit code + last stderr lines -> readable card (PRD §4.10).
function classifyCrash({ exitCode, lastLines, vramEstimateMb, ubatch = null }) {
  const joined = lastLines.map(normalizeLine);
  let hit = matchFailure(joined);
  hit = enrichFileNotFound(hit);
  hit = enrichDraftLoad(hit, joined);
  hit = enrichImageUbatch(hit, joined, ubatch);

  const hex = hexExit(exitCode);
  const x = { exitCode, hex, hexHint: hex && NTSTATUS_HINTS[hex], vramEstimateMb };
  const build = (hit && CARD_BUILDERS[hit.mode]) || genericCard;
  const { title, message, suggestions = [] } = build(hit, x);

  return {
    mode: hit ? hit.mode : 'generic',
    detail: hit ? hit.detail : {},
    title,
    message,
    exitCode,
    exitCodeHex: hex,
    lastStderr: lastLines.slice(-CARD_LINES),
    suggestions,
  };
}

module.exports = {
  createLogParser, classifyCrash, normalizeLine, hexExit, MAX_SANE_TOK_S, DETERMINISTIC_FAILURE_MODES,
  GPU_DEVICE_RE, RING_SIZE, CARD_LINES, // owned here, read by the supervisor
  PATTERNS, // the m8 liveness leg: every entry fires on a captured line, or the gate says which does not
};
