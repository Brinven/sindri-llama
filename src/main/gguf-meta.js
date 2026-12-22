'use strict';
// GGUF metadata reader (M5, AD-5):
//  - absolute paths (Sindri scans its own folders; no LM Studio root resolution)
//  - additional keys: context_length, head-count/embedding keys for the KV-cache
//    estimator, general.file_type (quant), general.parameter_count
//  - sharded GGUF detection/grouping with summed on-disk size
// Reads only the header — never loads the model.

const fs = require('node:fs');
const path = require('node:path');

const _metaCache = new Map(); // absPath -> meta | null

// Raise this when a header fact is READ differently (not when one is added:
// models.js tests for a new field by name). See `headerRev` in getModelMeta.
const HEADER_REV = 1;

// llama.cpp's LLAMA_FTYPE enum (llama.h) -> quant display name. An id this
// table does not know yields no name, and the filename tag is read instead
// (quantFromFilename, below).
// Corrected in 3.5.1: from 27 up this table held ggml's TENSOR type numbers,
// a different enum, so an IQ4_XS file read "BF16" and a real BF16 read
// "TQ2_0". Checked against headers, 2026-12-14: public IQ3_M / IQ2_M / IQ4_XS
// files carry 27 / 29 / 30, and BF16 files carry 32. 28, 31 and 36-38 are from
// llama.h and not yet seen in a file here.
const FTYPE_NAMES = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1',
  10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M',
  16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S',
  22: 'IQ3_XS', 23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M',
  28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16',
  36: 'TQ1_0', 37: 'TQ2_0', 38: 'MXFP4_MOE',
};

// Fall back to the filename tag.
function quantFromFilename(p) {
  const m = path.basename(p).match(/\b(IQ\d[\w_]*|Q\d[\w_]*|F16|BF16|F32|MXFP4)\b/i);
  return m ? m[1].toUpperCase() : null;
}

const { SHARD_RE } = require('./shared/model-names.js'); // one regex for main and renderer

// For "model-00003-of-00007.gguf" returns the path of shard 1; non-shards return
// the input path.
function firstShardPath(p) {
  const m = p.match(SHARD_RE);
  if (!m) return p;
  return p.replace(SHARD_RE, `-${'1'.padStart(5, '0')}-of-${m[2]}$3`);
}

// All sibling shard paths that exist on disk (for size summation).
function shardSiblings(p) {
  const m = p.match(SHARD_RE);
  if (!m) return [p];
  const total = parseInt(m[2], 10);
  const out = [];
  for (let i = 1; i <= total; i++) {
    const sp = p.replace(SHARD_RE, `-${String(i).padStart(5, '0')}-of-${m[2]}$3`);
    if (fs.existsSync(sp)) out.push(sp);
  }
  return out.length ? out : [p];
}

// Public API. Returns null only when the file is unreadable or has no block_count.
// {
//   numLayers, expertCount, expertUsedCount,
//   trainedCtx, embeddingLength, headCount, headCountKv, keyLength,
//   keyLengthSwa, valueLengthSwa,                // windowed-layer head dims
//   fullAttentionInterval,                       // hybrid SSM: 1 attn layer per N
//   sharedKvLayers,                              // gemma-E: layers reusing another's KV
//   ssmStateSize, ssmInnerSize,                  // hybrid SSM recurrent state
//   headCountKvPerLayer[], swaPerLayer[],        // per-layer arrays, unaveraged
//   slidingWindow, slidingWindowPattern, swaLayerFraction,
//   quantName, paramCount, architecture,
//   nextnPredictLayers, hasMtp,                  // in-model MTP head
//   sizeBytes (all shards summed), shardCount, isMoE
// }
// The cache holds part 1's HEADER facts only. Which parts are on disk, their
// sizes and their n-gram bytes are overlaid on every read (refreshParts, a few
// stats): a pair, a download that links a table, or a hand rename never
// touches part 1, and validation reads this — a cached "part 2 is missing"
// kept a completed model blocked until a restart (review finding, 2026-12-07).
// Each read returns a fresh object, so a caller cannot edit the cache.
function getModelMeta(absPath) {
  if (!absPath) return null;
  const key = firstShardPath(absPath);
  let base;
  if (_metaCache.has(key)) {
    base = _metaCache.get(key);
  } else {
    base = null;
    try {
      if (fs.existsSync(key)) {
        base = parseGgufMeta(key);
        if (base) {
          // Part 1's own n-gram table bytes (a single-file Qwen4 or Gemma 4 E
          // carries the table inside it) are a header fact of part 1 (3.3.2).
          const own = readPartFacts(key);
          base.ngramBytesOwn = own ? own.ngramBytes : 0;
          // The per-layer table width: present means a part 2 of this model
          // would be its n-gram table (the Models page says so).
          base.pleWidth = own ? own.pleWidth : null;
          if (!base.quantName) base.quantName = quantFromFilename(key);
          // Which reading of the header this is. The Models page shows the
          // STORED row (models.js), so a correction to a header fact reaches
          // it only when the scan sees an older stamp and reads the file
          // again. 1 = the corrected quant names (3.5.1).
          base.headerRev = HEADER_REV;
          base.isMoE = base.expertCount != null && base.expertCount > 1;
          base.hasMtp = base.nextnPredictLayers != null && base.nextnPredictLayers > 0;
        }
      }
    } catch (e) {
      console.error(`[gguf-meta] ${key} cannot be read:`, e.message);
      base = null;
    }
    _metaCache.set(key, base);
  }
  if (!base) return null;
  try { return refreshParts(key, base); } catch { return { ...base }; }
}

function clearCache() { _metaCache.clear(); _partCache.clear(); _tensors = { key: null, list: null }; }

// --- byte reader --------------------------------------------------------------
// One reader for both walks below (2026-09-05; each used to carry its own copy
// of these primitives). Reads the file in 1 MiB chunks through a sliding
// buffer, so a 12 GB file costs only what the walk actually touches. GGUF
// value types: 0 u8, 1 i8, 2 u16, 3 i16, 4 u32, 5 i32, 6 f32, 7 bool, 8 string,
// 9 array, 10 u64, 11 i64, 12 f64.
const SCALAR_BYTES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const GGUF_CHUNK = 1 << 20;

// What a header may ask of the reader (3.5.3). A GGUF's lengths and counts are
// whatever the file says, and the scan opens every file in the model folders:
// a string length used to read the rest of a multi-GB file into memory, and a
// tensor count to build one object per 24 bytes of it. Each is now bounded
// before it is acted on. Sized on the library of 2026-12-15 (164 files): the
// longest string is a 247 KiB chat template, the most keys 79, the most
// tensors 2,832, the most array elements walked one at a time 777,088 (Gemma
// 4's tokens and merges), the largest header 15.1 MiB. llama.cpp's own reader
// allows 1 GiB strings and 2^30 elements (gguf.cpp), so a file past these
// limits could still load there: here it reads as unreadable, and says which
// limit.
const MAX_VALUE_BYTES = 16 << 20; // one string held in memory
const MAX_KV = 1 << 16;
const MAX_TENSORS = 1 << 18;
const MAX_DIMS = 8; // llama.cpp's GGML_MAX_DIMS is 4
const MAX_BLOCKS = 4096; // llama.cpp's LLAMA_MAX_LAYERS is 512 (an assert, b13359). The estimate makes one entry for each (3.5.5)
const MAX_WALKED = 1 << 23; // array elements visited one at a time, per walk
const READ_BUDGET = 128 << 20; // bytes taken from the disk, per walk
const EMPTY = Buffer.alloc(0);

// The first argument is a file descriptor, or a Buffer read in place (3.3.2:
// the first 64 KB of a remote file, peeked before a download). Past a
// Buffer's end every read throws 'GGUF: unexpected EOF'.
function makeGgufReader(fdOrBuffer) {
  const inMemory = Buffer.isBuffer(fdOrBuffer);
  const fd = inMemory ? null : fdOrBuffer;
  const fileSize = inMemory ? fdOrBuffer.length : fs.fstatSync(fd).size;
  let buf = inMemory ? fdOrBuffer : EMPTY;
  let pos = 0;
  let filePos = inMemory ? fdOrBuffer.length : 0;
  let taken = 0; // bytes read from the disk by this walk
  let walked = 0; // array elements visited by this walk

  const ensure = (n) => {
    if (buf.length - pos >= n) return;
    if (!(n <= MAX_VALUE_BYTES)) throw new Error(`GGUF: a ${n}-byte value is over the reader's ${MAX_VALUE_BYTES >> 20} MiB limit`);
    while (buf.length - pos < n) {
      if (filePos >= fileSize) throw new Error('GGUF: unexpected EOF');
      const want = Math.min(Math.max(GGUF_CHUNK, n), fileSize - filePos);
      if (taken + want > READ_BUDGET) throw new Error(`GGUF: metadata exceeded read cap (${READ_BUDGET >> 20} MiB)`);
      const chunk = Buffer.alloc(want);
      const read = fs.readSync(fd, chunk, 0, want, filePos);
      if (read === 0) throw new Error('GGUF: short read');
      filePos += read;
      taken += read;
      buf = Buffer.concat([buf.subarray(pos), chunk.subarray(0, read)]);
      pos = 0;
    }
  };
  const u8 = () => { ensure(1); return buf.readUInt8(pos++); };
  const u32 = () => { ensure(4); const v = buf.readUInt32LE(pos); pos += 4; return v; };
  const i32 = () => { ensure(4); const v = buf.readInt32LE(pos); pos += 4; return v; };
  const u64 = () => { ensure(8); const v = Number(buf.readBigUInt64LE(pos)); pos += 8; return v; };
  const i64 = () => { ensure(8); const v = Number(buf.readBigInt64LE(pos)); pos += 8; return v; };
  const f32 = () => { ensure(4); const v = buf.readFloatLE(pos); pos += 4; return v; };
  const f64 = () => { ensure(8); const v = buf.readDoubleLE(pos); pos += 8; return v; };
  // Step over n bytes without reading them: inside the buffer by moving the
  // cursor, past it by moving the file position (the next read starts there).
  // A step past the end of the file is a cut-off file.
  const skip = (n) => {
    if (n <= buf.length - pos) { pos += n; return; }
    const target = tell() + n;
    if (!(target <= fileSize)) throw new Error('GGUF: unexpected EOF');
    buf = EMPTY;
    pos = 0;
    filePos = target;
  };
  const readStr = () => { const n = u64(); ensure(n); const s = buf.toString('utf8', pos, pos + n); pos += n; return s; };

  const readScalar = (t) => {
    switch (t) {
      case 0: return u8();
      case 1: { ensure(1); const v = buf.readInt8(pos); pos += 1; return v; }
      case 2: { ensure(2); const v = buf.readUInt16LE(pos); pos += 2; return v; }
      case 3: { ensure(2); const v = buf.readInt16LE(pos); pos += 2; return v; }
      case 4: return u32();
      case 5: return i32();
      case 6: return f32();
      case 7: return u8() !== 0;
      case 10: return u64();
      case 11: return i64();
      case 12: return f64();
      default: throw new Error('GGUF: not a scalar type ' + t);
    }
  };

  // Skip the body of an array of n elements of type et (both already read).
  // Scalars are one step. Strings carry their own lengths and are visited one
  // at a time, against the walk's allowance. An array of arrays (et 9) is not
  // an element type here: llama.cpp's reader calls it an invalid type
  // (gguf.cpp, read 2026-12-15), no file in the library has one, and walking
  // one meant a recursion as deep as the file cared to make it.
  const skipArray = (et, n) => {
    if (et !== 8) {
      if (SCALAR_BYTES[et] == null) throw new Error('GGUF: unknown array element type ' + et);
      skip(SCALAR_BYTES[et] * n);
      return;
    }
    walked += n;
    if (!(walked <= MAX_WALKED)) throw new Error(`GGUF: more than ${MAX_WALKED} array elements to step through`);
    for (let i = 0; i < n; i++) skip(u64());
  };

  // Skip one value of type t byte-accurately, strings and nested arrays included.
  const skipValue = (t) => {
    if (t === 8) { skip(u64()); return; }
    if (t === 9) { const et = u32(); skipArray(et, u64()); return; }
    if (SCALAR_BYTES[t] == null) throw new Error('GGUF: unknown value type ' + t);
    skip(SCALAR_BYTES[t]);
  };

  // Magic, version and the two counts. Throws on a non-GGUF file, and on a
  // count no real file comes near.
  const readHeaderFull = () => {
    ensure(4);
    const magic = buf.toString('latin1', pos, pos + 4);
    pos += 4;
    if (magic !== 'GGUF') throw new Error('Not a GGUF file');
    const version = u32();
    const tensorCount = u64();
    const kvCount = u64();
    if (!(tensorCount <= MAX_TENSORS)) throw new Error(`GGUF: the header declares ${tensorCount} tensors (the reader's limit is ${MAX_TENSORS})`);
    if (!(kvCount <= MAX_KV)) throw new Error(`GGUF: the header declares ${kvCount} metadata keys (the reader's limit is ${MAX_KV})`);
    return { version, tensorCount, kvCount };
  };
  // The same, for a walk that wants only the KV count.
  const readHeader = () => readHeaderFull().kvCount;
  // Absolute byte position in the file (or Buffer) of the next read.
  const tell = () => filePos - (buf.length - pos);

  return { u8, u32, i32, u64, i64, f32, f64, ensure, skip, readStr, readScalar, skipValue, skipArray, readHeader, readHeaderFull, tell };
}

// --- split parts and the n-gram table (3.3.2) ----------------------------------
// Qwen4 (`qwen4exp`) ships as two parts: part 1 is the model, part 2 holds ONE
// tensor, `per_layer_token_embd.weight` — the per-layer n-gram embedding table
// (11.5 GB at IQ4_NL, 21.8 at Q8_0). Some repos ship that table once, in
// `ngram/`, for the user to place as `<quant>-00002-of-00002.gguf` beside the
// part 1 they chose (headers read 2026-12-07). llama.cpp keeps the table off
// the card (`CPU_Mapped`, "lazy read enabled", run 6121). These facts decide
// whether a file is a part, whether it fits a part 1, and how many of a
// model's bytes are that table.

// ggml type ids -> names, for a table's precision label.
const GGML_TYPE_NAMES = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 6: 'Q5_0', 7: 'Q5_1', 8: 'Q8_0', 9: 'Q8_1',
  10: 'Q2_K', 11: 'Q3_K', 12: 'Q4_K', 13: 'Q5_K', 14: 'Q6_K', 15: 'Q8_K',
  16: 'IQ2_XXS', 17: 'IQ2_XS', 18: 'IQ3_XXS', 19: 'IQ1_S', 20: 'IQ4_NL', 21: 'IQ3_S',
  22: 'IQ2_S', 23: 'IQ4_XS', 24: 'I8', 25: 'I16', 26: 'I32', 27: 'I64', 28: 'F64',
  29: 'IQ1_M', 30: 'BF16', 34: 'TQ1_0', 35: 'TQ2_0', 39: 'MXFP4',
};
const NGRAM_TENSOR_RE = /^per_layer_token_embd(\.|$)/;

// Throws on an unreadable source; readPartFacts is the null-on-failure face.
// A Buffer that ends inside the tensor infos (or the KV) still answers, with
// tensorsRead false. Tensor bytes come from offsets, not a type table: sorted
// by offset, a tensor runs to the next one, the last to the end of the file.
// `tensors: true` keeps the whole table as facts.tensors, [{ name, bytes }].
function parsePartFacts(source, { fileSize, tensors = false } = {}) {
  const inMemory = Buffer.isBuffer(source);
  const fd = inMemory ? null : fs.openSync(source, 'r');
  try {
    const r = makeGgufReader(inMemory ? source : fd);
    const size = inMemory ? (Number.isFinite(fileSize) ? fileSize : null) : fs.fstatSync(fd).size;
    const { tensorCount, kvCount } = r.readHeaderFull();
    const facts = {
      splitNo: null, splitCount: null, splitTensorsCount: null, nTensors: tensorCount,
      architecture: null, generalType: null, pleWidth: null, ngram: null, ngramBytes: 0, tensorsRead: false,
    };
    let alignment = 32;
    const SCALAR = (t) => t !== 8 && t !== 9;
    try {
      for (let i = 0; i < kvCount; i++) {
        const key = r.readStr();
        const t = r.u32();
        if (t === 8 && (key === 'general.architecture' || key === 'general.type')) {
          const v = r.readStr();
          if (key === 'general.architecture') facts.architecture = v; else facts.generalType = v;
        } else if (SCALAR(t) && key === 'split.no') facts.splitNo = Number(r.readScalar(t));
        else if (SCALAR(t) && key === 'split.count') facts.splitCount = Number(r.readScalar(t));
        else if (SCALAR(t) && key === 'split.tensors.count') facts.splitTensorsCount = Number(r.readScalar(t));
        else if (SCALAR(t) && key === 'general.alignment') alignment = Number(r.readScalar(t)) || 32;
        else if (SCALAR(t) && key.endsWith('.embedding_length_per_layer_input')) facts.pleWidth = Number(r.readScalar(t));
        else r.skipValue(t);
      }
      const infos = [];
      for (let i = 0; i < tensorCount; i++) {
        const name = r.readStr();
        const nd = r.u32();
        if (nd > MAX_DIMS) throw new Error(`GGUF: a tensor of ${nd} dimensions (the reader's limit is ${MAX_DIMS})`);
        const dims = [];
        for (let d = 0; d < nd; d++) dims.push(r.u64());
        const ggmlType = r.u32();
        infos.push({ name, dims, ggmlType, offset: r.u64() });
      }
      const dataStart = Math.ceil(r.tell() / alignment) * alignment;
      const byOffset = [...infos].sort((a, b) => a.offset - b.offset);
      byOffset.forEach((t, i) => {
        const next = byOffset[i + 1];
        t.bytes = next ? next.offset - t.offset : (size != null ? size - dataStart - t.offset : null);
      });
      for (const t of infos) {
        if (!NGRAM_TENSOR_RE.test(t.name)) continue;
        if (!facts.ngram) facts.ngram = { tensor: t.name, dims: t.dims, ggmlType: t.ggmlType, precision: GGML_TYPE_NAMES[t.ggmlType] || `type ${t.ggmlType}`, bytes: t.bytes };
        facts.ngramBytes += t.bytes || 0;
      }
      facts.tensorsRead = true;
      if (tensors) facts.tensors = infos.map(({ name, bytes }) => ({ name, bytes }));
    } catch (e) {
      if (!(inMemory && /unexpected EOF/.test(e.message))) throw e;
    }
    return facts;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

function readPartFacts(source, opts = {}) {
  try { return parsePartFacts(source, opts); } catch { return null; }
}

// Part facts of a file other than part 1, cached by path + mtime + size (a
// listing refreshes every split model's parts; their headers are small, but
// not free on a 40 GB BF16 part with a full tensor table).
const _partCache = new Map();
function cachedPartFacts(p, st) {
  const ck = `${p}:${st.mtimeMs}:${st.size}`;
  if (_partCache.has(ck)) return _partCache.get(ck);
  const f = readPartFacts(p);
  _partCache.set(ck, f);
  return f;
}

function readPartFactsCached(p) {
  let st;
  try { st = fs.statSync(p); } catch { return null; }
  return cachedPartFacts(p, st);
}

// Every tensor of a model with its size on disk, all parts together, or null
// when a part cannot be read: what --override-tensor picks from, by name
// (3.5.5). One model is kept, the one whose estimate is on screen — the table
// is asked for on every edit of the form.
let _tensors = { key: null, list: null };
function modelTensors(absPath) {
  if (!absPath) return null;
  try {
    const parts = shardSiblings(absPath);
    const key = parts.map((p) => { const st = fs.statSync(p); return `${p}:${st.mtimeMs}:${st.size}`; }).join('|');
    if (_tensors.key !== key) {
      _tensors = { key, list: null }; // a file that cannot be read is not read again until it changes
      _tensors.list = parts.flatMap((p) => parsePartFacts(p, { tensors: true }).tensors);
    }
    return _tensors.list;
  } catch { return null; }
}

// Overlay what can change without part 1 changing: which parts are on disk,
// their summed size, and how many bytes are n-gram table. Derived fresh every
// time (a pair, an unlink or a swapped table never touches part 1's mtime, so
// a cache keyed on it would go stale). Part 1's own table bytes are a header
// fact of part 1 and come in as meta.ngramBytesOwn.
function refreshParts(part1Path, meta) {
  if (!meta) return meta;
  const key = firstShardPath(part1Path);
  const m = key.match(SHARD_RE);
  const declared = m ? parseInt(m[2], 10) : 1;
  let sizeBytes = 0;
  let shardCount = 0;
  let ngramTableBytes = Number(meta.ngramBytesOwn) || 0;
  const missingParts = [];
  for (let i = 1; i <= declared; i++) {
    const p = i === 1 ? key : key.replace(SHARD_RE, `-${String(i).padStart(5, '0')}-of-${m[2]}$3`);
    let st;
    try { st = fs.statSync(p); } catch { if (i > 1) missingParts.push(i); continue; }
    sizeBytes += st.size;
    shardCount++;
    if (i > 1) {
      const f = cachedPartFacts(p, st);
      if (f) ngramTableBytes += f.ngramBytes || 0;
    }
  }
  return { ...meta, sizeBytes, shardCount, splitCount: declared, missingParts, ngramTableBytes };
}

// --- metadata walk --------------------------------------------------------------
// Minimal GGUF v2/v3 metadata parser. Reads KV
// pairs from the file start, skipping every unwanted value byte-accurately, and
// stops early once all wanted keys are seen (they precede the tokenizer arrays).
// Until 3.5.3 this walk alone had a cap, on the file position; every walk now
// shares the reader's 128 MiB budget of bytes read.
//
// Shape (2026-09-05): the loop is read-key → readWanted → skip-or-count; the
// `general.*` exacts, the suffix table, the small-array capture and the
// per-layer bookkeeping are each one function below, where they used to nest
// seven levels deep inside the loop.

// Suffix-matched (architecture-agnostic) except the general.* exacts, which
// readGeneral handles. The first suffix that matches an UNFILLED field wins.
const WANT = [
  ['.block_count', 'numLayers'],
  ['.expert_count', 'expertCount'],
  ['.expert_used_count', 'expertUsedCount'],
  ['.context_length', 'trainedCtx'],
  ['.embedding_length', 'embeddingLength'],
  ['.attention.head_count', 'headCount'],
  ['.attention.head_count_kv', 'headCountKv'],
  ['.attention.key_length', 'keyLength'],
  ['.attention.sliding_window', 'slidingWindow'],
  // Windowed-layer head dims. llama.cpp builds a SEPARATE KV cache for the
  // windowed layers and sizes it with these, not with key_length.
  ['.attention.key_length_swa', 'keyLengthSwa'],
  ['.attention.value_length_swa', 'valueLengthSwa'],
  // NOT under .attention — it sits at the architecture root
  // (`qwen35.full_attention_interval`), verified live 2026-08-20.
  ['.full_attention_interval', 'fullAttentionInterval'],
  ['.attention.shared_kv_layers', 'sharedKvLayers'],
  ['.ssm.state_size', 'ssmStateSize'],
  ['.ssm.inner_size', 'ssmInnerSize'],
  // Interleaved-SWA models (gemma-style) say how often a full-context layer
  // appears (e.g. 6 = 1 global + 5 windowed). The estimator needs it: the
  // half-and-half fallback overpriced a 63k-ctx Gemma4 by ~7GB (2026-07-23).
  ['.attention.sliding_window_pattern', 'slidingWindowPattern'],
  // Multi-token prediction head baked into the model (observed live as
  // `qwen35.nextn_predict_layers`, 2026-07-27). Its presence is what makes
  // `--spec-type draft-mtp` work with NO separate draft model; asking for
  // MTP without it exits at load ("model doesn't contain MTP layers").
  ['.nextn_predict_layers', 'nextnPredictLayers'],
  // An embedding model says how its token states are pooled into one vector
  // (`gemma-embedding2.pooling_type = 1`, `bert.pooling_type`, …); a
  // generative model carries no such key. Its presence is how Sindri knows a
  // file is an embedder without being told by a flag (2026-10-07: a profile
  // saved without --embedding was swept, and every candidate answered 500).
  ['.pooling_type', 'poolingType'],
];
const GENERAL_EXACTS = 3; // general.file_type / parameter_count / architecture

// The result, every field null until the walk fills it. Key order is the
// order callers (and the golden snapshot) see.
function emptyMeta() {
  return {
    numLayers: null, expertCount: null, expertUsedCount: null,
    trainedCtx: null, embeddingLength: null, headCount: null, headCountKv: null,
    keyLength: null, slidingWindow: null, slidingWindowPattern: null,
    swaLayerFraction: null, // fraction of layers that are windowed, from a per-layer pattern array
    // Interleaved-SWA models size their WINDOWED layers with a different head
    // dim than their full-context ones (gemma4: 512 vs 256). Without these the
    // windowed group prices 2x high (2026-08-20).
    keyLengthSwa: null, valueLengthSwa: null,
    // Hybrid attention/SSM models (qwen35, qwen35moe) give only 1 layer in
    // every `full_attention_interval` a real attention KV cache; the rest are
    // recurrent and hold no KV. Without this the KV term prices 4x high.
    fullAttentionInterval: null,
    // Gemma "E" (MatFormer) variants: this many layers REUSE an earlier
    // layer's KV buffers ("llama_kv_cache: layer N: sharing with layer M")
    // and allocate none of their own.
    sharedKvLayers: null,
    // Hybrid SSM models also allocate a ctx-INDEPENDENT recurrent state
    // (llama_memory_recurrent), which is 1-3 GB and was missing from the
    // estimate entirely until 2026-08-20.
    ssmStateSize: null, ssmInnerSize: null,
    // The per-layer arrays themselves. The mean is NOT a sufficient summary:
    // head_count_kv is anti-correlated with how many tokens each layer holds,
    // so only an index-wise pairing with swaPerLayer is exact. See lesson #18.
    headCountKvPerLayer: null, swaPerLayer: null,
    nextnPredictLayers: null, // in-model MTP head (Qwen3.5/3.6); see hasMtp below
    poolingType: null, // set only by embedding models (shared/serving.js isEmbeddingModel)
    quantName: null, paramCount: null, architecture: null,
  };
}

// Hybrid-attention models store some wanted keys as PER-LAYER arrays
// (observed live: gemma4 head_count_kv and sliding_window_pattern,
// 2026-07-23). Capture small numeric/bool arrays; anything big (tokenizer
// tables) or non-numeric is skipped and reported as null. The payload is
// consumed either way.
function readSmallArray(r) {
  const et = r.u32();
  const n = r.u64();
  if (n > 4096 || SCALAR_BYTES[et] == null) {
    r.skipArray(et, n);
    return null;
  }
  const arr = new Array(n);
  for (let i = 0; i < n; i++) {
    const v = r.readScalar(et);
    arr[i] = typeof v === 'boolean' ? (v ? 1 : 0) : Number(v);
  }
  return arr;
}

// A per-layer array landing on a suffix-matched field.
function assignArrayField(out, field, arr) {
  if (field === 'slidingWindowPattern') {
    // Truthy = windowed (SWA) layer. Keep the fraction (existing callers)
    // AND the array — the estimator pairs it index-wise with
    // headCountKvPerLayer.
    out.swaPerLayer = arr.map((x) => !!x);
    out.swaLayerFraction = arr.filter((x) => x).length / arr.length;
    out[field] = -1; // consumed marker; scalar semantic not applicable
    return;
  }
  // Per-layer values (e.g. head_count_kv). The mean is kept for display and
  // for callers that only want a rough number, but it is NOT the exact
  // aggregate for KV: windowed and full-context layers hold wildly different
  // cell counts and the array is anti-correlated with them (gemma4: the
  // 2-head layers are the 200k-cell ones). The estimator uses the array.
  // Averaging here cost a 2.6 GB over-estimate until 2026-08-20 — see
  // lesson #18.
  if (field === 'headCountKv') out.headCountKvPerLayer = arr.slice();
  out[field] = arr.reduce((a, b) => a + b, 0) / arr.length;
}

// The three `general.*` exacts. True when the key was one of them (and its
// value consumed).
function readGeneral(r, out, key, t) {
  if (key === 'general.architecture') {
    out.architecture = t === 8 ? r.readStr() : (r.skipValue(t), null);
    return true;
  }
  if (key === 'general.file_type') {
    const v = r.readScalar(t);
    out.quantName = FTYPE_NAMES[v] || null; // unknown id: the filename tag decides
    return true;
  }
  if (key === 'general.parameter_count') {
    out.paramCount = r.readScalar(t);
    return true;
  }
  return false;
}

// One KV pair's value, if it is wanted. True = consumed and counted; false =
// not ours (or a string where a number belongs: the field stays open for a
// later key with the same suffix), and the caller skips the value.
function readWanted(r, out, key, t) {
  if (readGeneral(r, out, key, t)) return true;
  const hit = WANT.find(([suffix, field]) => key.endsWith(suffix) && out[field] == null);
  if (!hit) return false;
  const field = hit[1];
  if (t === 8) return false;
  if (t === 9) {
    const arr = readSmallArray(r);
    if (arr && arr.length) assignArrayField(out, field, arr);
    return true;
  }
  const v = r.readScalar(t);
  out[field] = typeof v === 'number' ? v : Number(v);
  return true;
}

function parseGgufMeta(absPath) {
  const fd = fs.openSync(absPath, 'r');
  try {
    const r = makeGgufReader(fd);
    const nkv = r.readHeader();
    const out = emptyMeta();
    let remaining = WANT.length + GENERAL_EXACTS;
    for (let i = 0; i < nkv; i++) {
      const key = r.readStr();
      const t = r.u32();
      if (readWanted(r, out, key, t)) remaining--;
      else r.skipValue(t);
      if (remaining <= 0) break;
    }
    if (out.numLayers == null) return null;
    if (!(out.numLayers >= 0 && out.numLayers <= MAX_BLOCKS)) throw new Error(`GGUF: the header declares ${out.numLayers} layers (the reader's limit is ${MAX_BLOCKS})`);
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

// --- string KV reader (H0) -----------------------------------------------------
// parseGgufMeta above stops early: every key it wants precedes the tokenizer
// tables, and walking past them would cost real time on a 12 GB file. The chat
// template sits AFTER them (kv 45 of 57 on the gemma4 merges), so it gets its
// own walk rather than a `remaining` bump that would slow every model scan.
//
// Deliberately NOT folded into getModelMeta's cached blob: `models.metadata_json`
// is stored parser output, and lessons #11/#16 are both "a stored derivation
// outlives the fix that would heal it". This reads live from the file every time
// the mtime changes, so there is nothing to go stale.
const _strCache = new Map(); // `${path}:${mtimeMs}` -> { key: value }

function parseGgufStrings(absPath, keys) {
  const wanted = new Set(keys);
  const out = {};
  const fd = fs.openSync(absPath, 'r');
  try {
    const { u32, readStr, skipValue, readHeader } = makeGgufReader(fd); // the template sits past the tokenizer tables, inside the reader's budget
    const nkv = readHeader();
    let found = 0;
    for (let i = 0; i < nkv && found < wanted.size; i++) {
      const key = readStr();
      const t = u32();
      if (wanted.has(key) && t === 8) { out[key] = readStr(); found++; }
      else skipValue(t);
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

// The model's embedded chat template, or null. Sharded models carry metadata in
// shard 1 only, so resolve there first (same rule getModelMeta uses).
function readChatTemplate(absPath) {
  const p = firstShardPath(absPath);
  let mtime;
  try { mtime = fs.statSync(p).mtimeMs; } catch { return null; }
  const ck = `${p}:${mtime}`;
  if (_strCache.has(ck)) return _strCache.get(ck).template;
  let template;
  try { template = parseGgufStrings(p, ['tokenizer.chat_template'])['tokenizer.chat_template'] || null; }
  catch { template = null; }
  _strCache.set(ck, { template });
  return template;
}

// --- "is this GGUF a model at all?" (2026-08-22) ------------------------------
// getModelMeta answers null for anything without a block_count, which lumps
// together "unreadable" and "a perfectly good GGUF that is not a model". Two
// kinds of the latter sit next to real models on disk and are exactly what a
// file picker offers when you are hunting for a drafter:
//   - importance-matrix calibration data (`general.type = imatrix`, no
//     architecture, no weights) — mradermacher ships one beside the quants in
//     every `-i1-GGUF` repo; llama.cpp refuses it with
//     `unknown model architecture: ''` (field report 2026-08-22, sweep 318);
//   - LoRA adapters (`general.type = adapter`) — a model-shaped file for --lora,
//     never for --model / --model-draft.
// This reads just the two `general.*` strings that decide it — cheap, and
// deliberately NOT folded into the cached meta blob (lessons #11/#16).
// 3.3.2 adds a third kind: part k (k ≥ 2) of a split model — no architecture,
// because only part 1 carries it — with `ngram` set when it holds the n-gram
// table. It outranks no-architecture: the file is fine, it is just never
// loaded on its own.
// `asIs` reads the file itself instead of its part 1: the not-listed list
// probes files that have no part 1 beside them, and an orphan
// `X-00002-of-00002.gguf` table read through its (absent) part 1 came out
// "unreadable … damaged" beside a delete button (review, 2026-12-07).
function probeGgufKind(absPath, { asIs = false } = {}) {
  const p = asIs ? absPath : firstShardPath(absPath);
  let f;
  try { f = parsePartFacts(p); }
  catch (e) { return { readable: false, error: e.message, generalType: null, architecture: null, isModel: false, kind: 'unreadable' }; }
  const { generalType, architecture } = f;
  let kind;
  if (generalType === 'imatrix') kind = 'imatrix';
  else if (generalType === 'adapter') kind = 'adapter';
  else if (f.splitNo != null && f.splitNo >= 1) kind = 'split-part';
  else if (!architecture) kind = 'no-architecture';
  else kind = 'model';
  const out = { readable: true, error: null, generalType, architecture, isModel: kind === 'model', kind };
  if (kind === 'split-part') Object.assign(out, { splitNo: f.splitNo, splitCount: f.splitCount, ngram: !!f.ngram });
  return out;
}

// Human phrasing for a probe result, shared by the crash card and validation so
// the two surfaces describe the same file the same way.
function describeNonModel(probe, fileName) {
  const name = fileName ? `\`${fileName}\`` : 'This file';
  switch (probe && probe.kind) {
    case 'imatrix':
      return `${name} is the quantizer's importance-matrix calibration data (general.type = imatrix — no architecture, no weights). It ships beside the quants in -i1-GGUF repos and cannot be loaded as a model; llama-server exits with "unknown model architecture: ''".`;
    case 'adapter':
      return `${name} is a LoRA adapter (general.type = adapter). It is applied with --lora; it cannot be loaded as a model on its own.`;
    case 'split-part':
      return `${name} is part ${probe.splitNo + 1} of ${probe.splitCount} of a split model${probe.ngram ? ' (its n-gram table)' : ''}. It is loaded through that model's part 1, never on its own.`;
    case 'no-architecture':
      return `${name} is a GGUF with no general.architecture key, so llama-server cannot load it as a model (it exits with "unknown model architecture: ''").`;
    case 'unreadable':
      return `${name} could not be read as a GGUF${probe.error ? ` (${probe.error})` : ''}.`;
    default:
      return `${name} does not look like a model GGUF.`;
  }
}

module.exports = {
  getModelMeta, parseGgufMeta, clearCache, firstShardPath, shardSiblings,
  readChatTemplate, makeGgufReader,
  probeGgufKind, describeNonModel,
  readPartFacts, readPartFactsCached, refreshParts, modelTensors, GGML_TYPE_NAMES, NGRAM_TENSOR_RE,
  HEADER_REV,
};
