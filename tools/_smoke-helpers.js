'use strict';
// Shared smoke-test harness. Each mN-smoke-electron.js
// IS the Electron main entry (`electron tools/mN-smoke-electron.js`) — headless,
// no BrowserWindow, driving src/main modules directly.
//
// Smokes run against a THROWAWAY userData dir (Sindri-smoke), wiped at start,
// never the real %APPDATA%\Sindri: one that changes a shared database makes the
// other gates lie.

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { envFile, findLlamaBuilds, findSmokeModel, NO_BUILD, NO_MODEL } = require('./_smoke-env');

let milestone = 'M?';

// Headless tools never render; Electron's GPU-process teardown intermittently
// exits 0xC0000005 on Windows after a clean PASS, which would read as a gate
// failure. No GPU, no race. Its own function because the calibration
// harnesses called it before they moved to plain node (session 8,
// 2026-09-06); setupSmokeEnv is its one caller now.
function disableGpu() {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

function setupSmokeEnv(name) {
  milestone = name;
  disableGpu();
  app.setName('Sindri-smoke');
  const dir = path.join(app.getPath('appData'), 'Sindri-smoke');
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* locked = fine */ }
  fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', dir);
  return dir;
}

// Exit after a short settle: an app.exit() fired milliseconds after ready races
// Electron's helper-process startup on Windows and intermittently dies 0xC0000005
// AFTER the sentinel prints — which would read as a gate failure.
function settleExit(code) {
  setTimeout(() => (app || process).exit(code), 500); // plain node: the runner's stand-in gates
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

let over = false; // blocked() has said why the gate ends; its throw is not a failure

function fail(msg) {
  if (over) return;
  console.error(`${milestone}_SMOKE_FAIL: ${msg}`);
  settleExit(1);
}

// A gate that cannot run on this PC: no llama-server, or no small model. Not a
// FAIL, and never a PASS: run-smokes.js goes on and names what to set.
function blocked(why) {
  over = true;
  console.error(`${milestone}_SMOKE_BLOCKED: ${why}`);
  settleExit(1);
  throw new Error('smoke-blocked: ' + why);
}

// { current, old, newest }: paths to llama-server.exe, `old` null with one build.
function requireBuild() {
  const builds = findLlamaBuilds();
  if (!builds.current) blocked(NO_BUILD);
  return builds;
}

function requireModel() {
  return findSmokeModel() || blocked(NO_MODEL);
}

// A leg left out: what it would have proved, and what to set for it. The
// runner lists exactly these lines, so a leg that is not run says so here and
// nowhere else. `skipGate` is the same for a gate that is one such leg.
function skip(leg, how) {
  console.log(`  SKIPPED: ${leg} — ${how}`);
}

function skipGate(what, how) {
  console.log(`${milestone}_SMOKE_SKIP: ${what} — ${how}`);
  settleExit(0);
}

function pass() {
  console.log(`${milestone}_SMOKE_PASS`);
  settleExit(0);
}

function ok(label) {
  console.log(`  ${label} OK`);
}

function assert(cond, msg) {
  if (!cond) { fail(msg); throw new Error('smoke-assert: ' + msg); }
}

// Every live llama-server.exe by PID — the CIM scan orphans.js runs. A gate's
// "is this candidate PID dead" check cannot be process.kill(pid, 0): Windows
// recycles PIDs within seconds, and f1 read a browser's helper process that had
// taken a dead candidate's PID as an ORPHAN (2026-09-06, full run 23/35; s1 saw
// the same shape on 2026-08-22). Dead means no llama-server has that PID; a
// PID that exists under another name is reported as recycled, not failed.
// Lazy require: ui-shot shares this file and must not pull orphans.js at load.
async function liveLlamaServers() {
  const { enumerateLlamaServers } = require('../src/main/orphans');
  const map = new Map();
  for (const p of await enumerateLlamaServers()) map.set(Number(p.ProcessId), p);
  return map;
}

// The orphan assertion s1 and f1 share: none of the candidate PIDs is a live
// llama-server; PIDs that now belong to something else are named in the ok.
async function assertNoOrphans(pids, what) {
  const live = await liveLlamaServers();
  const recycled = [];
  for (const pid of pids) {
    assert(!live.has(pid), `PID ${pid} is still a live llama-server after the ${what} — ORPHAN: ${(live.get(pid) || {}).CommandLine || ''}`);
    let exists = true;
    try { process.kill(pid, 0); } catch { exists = false; }
    if (exists) recycled.push(pid);
  }
  ok(`no orphans across ${pids.length} candidate spawns` +
    (recycled.length ? ` (${recycled.length} PID${recycled.length === 1 ? '' : 's'} since recycled by another process: ${recycled.join(' ')})` : ''));
}

// Synthesize a minimal valid GGUF v3 header so metadata tests are deterministic
// and machine-independent. Only the header is written — Sindri never reads
// tensor data.
function makeTestGguf(filePath, {
  arch = 'llama', layers = 32, headCount = 32, headCountKv = 8,
  embedding = 4096, ctx = 8192, fileType = 15 /* Q4_K_M */,
  expertCount = null, expertUsedCount = null, slidingWindow = null,
  slidingWindowPattern = null, nextnPredictLayers = null, padBytes = 4096,
  // H0: the chat template lives AFTER the tokenizer tables in a real GGUF
  // (kv 45 of 57 on the gemma4 merges), which is exactly why parseGgufMeta's
  // early exit cannot see it. When set, a decoy token ARRAY is written first so
  // the reader has to skip a real array value to reach it.
  chatTemplate = null, decoyTokens = 64,
  // A GGUF that is NOT a model (2026-08-22): `generalType: 'imatrix'` with
  // `arch: null` reproduces mradermacher's importance-matrix calibration file —
  // `general.type` + imatrix.* keys, no architecture, no block_count. That is
  // the shape llama.cpp rejects with `unknown model architecture: ''`.
  generalType = null,
  // An embedding model declares `<arch>.pooling_type` (1 = mean on
  // embeddinggemma-2); a generative model has no such key.
  poolingType = null,
  // Split GGUFs (3.3.2). `split` writes the three keys llama.cpp's gguf-split
  // writes, as it writes them: split.no and split.count u16, split.tensors.count
  // i32. `tensors` writes real tensor infos and a data section aligned to 32,
  // each tensor occupying `bytes` (padBytes is then not appended — the last
  // tensor's size is read from the file's end). `pleWidth` is Qwen4's
  // `<arch>.embedding_length_per_layer_input`, the n-gram table's width.
  split = null, tensors = null, pleWidth = null,
} = {}) {
  const chunks = [];
  const str = (s) => {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([len, b]);
  };
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const kvU32 = (key, v) => Buffer.concat([str(key), u32(4), u32(v)]);
  const kvStr = (key, v) => Buffer.concat([str(key), u32(8), str(v)]);

  const kvs = [];
  if (generalType != null) kvs.push(kvStr('general.type', generalType));
  if (arch != null) {
    kvs.push(
      kvStr('general.architecture', arch),
      kvU32('general.file_type', fileType),
      kvU32(`${arch}.block_count`, layers),
      kvU32(`${arch}.context_length`, ctx),
      kvU32(`${arch}.embedding_length`, embedding),
      kvU32(`${arch}.attention.head_count`, headCount),
      kvU32(`${arch}.attention.head_count_kv`, headCountKv),
    );
  } else if (generalType === 'imatrix') {
    // The real file's other three keys (captured from run-2781's dump).
    kvs.push(kvU32('imatrix.chunk_count', 320), kvU32('imatrix.chunk_size', 512));
  }
  if (expertCount != null) kvs.push(kvU32(`${arch}.expert_count`, expertCount));
  if (expertUsedCount != null) kvs.push(kvU32(`${arch}.expert_used_count`, expertUsedCount));
  if (slidingWindow != null) kvs.push(kvU32(`${arch}.attention.sliding_window`, slidingWindow));
  if (slidingWindowPattern != null) kvs.push(kvU32(`${arch}.attention.sliding_window_pattern`, slidingWindowPattern));
  // In-model MTP head (real key observed as `qwen35.nextn_predict_layers`).
  if (nextnPredictLayers != null) kvs.push(kvU32(`${arch}.nextn_predict_layers`, nextnPredictLayers));
  if (poolingType != null) kvs.push(kvU32(`${arch}.pooling_type`, poolingType));
  if (chatTemplate != null) {
    // string array (type 9, element type 8) standing in for tokenizer.ggml.tokens
    const toks = [];
    for (let i = 0; i < decoyTokens; i++) toks.push(str(`tok${i}`));
    kvs.push(Buffer.concat([str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(decoyTokens), ...toks]));
    kvs.push(kvStr('tokenizer.chat_template', chatTemplate));
  }

  if (pleWidth != null) kvs.push(kvU32(`${arch}.embedding_length_per_layer_input`, pleWidth));
  if (split) {
    const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
    const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32LE(v); return b; };
    kvs.push(
      Buffer.concat([str('split.no'), u32(2), u16(split.no)]),
      Buffer.concat([str('split.count'), u32(2), u16(split.count)]),
      Buffer.concat([str('split.tensors.count'), u32(5), i32(split.tensorsCount)]),
    );
  }

  const ALIGN = 32;
  const alignUp = (n) => Math.ceil(n / ALIGN) * ALIGN;
  const infos = [];
  let dataBytes = 0;
  for (const t of tensors || []) {
    const off = alignUp(dataBytes);
    infos.push(Buffer.concat([str(t.name), u32(t.dims.length), ...t.dims.map(u64), u32(t.type), u64(off)]));
    dataBytes = off + t.bytes;
  }

  chunks.push(Buffer.from('GGUF', 'latin1'));
  chunks.push(u32(3));       // version
  chunks.push(u64(infos.length)); // tensor_count
  chunks.push(u64(kvs.length));
  chunks.push(...kvs);
  if (tensors) {
    chunks.push(...infos);
    const headerLen = chunks.reduce((n, c) => n + c.length, 0);
    chunks.push(Buffer.alloc(alignUp(headerLen) - headerLen)); // data section starts aligned
    chunks.push(Buffer.alloc(dataBytes));
  } else if (padBytes > 0) chunks.push(Buffer.alloc(padBytes)); // fake weight bulk

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat(chunks));
  return filePath;
}

// A --x / --no-x toggle pair from a build's registry, for legs about boolean
// negation. Discovered, never assumed: four gates hardcoded --mmap until it
// left --help at b10893 and they failed on every current build (2026-10-07).
// `prefer` keeps the historical pair where the build still lists it.
function pickToggle(flags, prefer = '--mmap') {
  const pairOf = (def) => {
    if (!def || def.valueType !== 'bool') return null;
    for (const pos of def.aliases || []) {
      const neg = `--no-${pos.replace(/^--/, '')}`;
      if (pos.startsWith('--') && (def.negativeAliases || []).includes(neg)) return { def, pos, neg };
    }
    return null;
  };
  const preferred = pairOf(flags.find((f) => (f.aliases || []).includes(prefer)));
  if (preferred) return preferred;
  for (const f of flags) {
    const pair = pairOf(f);
    if (pair) return pair;
  }
  return null;
}

// Every public fs function — sync, callback and promise form — for the length
// of a leg (3.5.3, review B7). A call that hands over a path `watch` says yes
// to is recorded and answered HERE (ENOENT; false from existsSync) and never
// reaches Windows. The legs that use it name hosts that do not exist: looking
// one up is a wait of seconds and a broadcast on the network, which a
// red run or a mutation must not make. A path is looked for where fs takes
// one: the first argument, and the second of the calls that take two.
// `restore()` puts every function back; `seen` is the record.
//
// fs takes more than text for a path: an object shaped like a URL is turned
// into one, { protocol: 'file:', hostname: 'h', pathname: '/s/x' } into
// \\h\s\x — and JSON can carry such an object. The guard reads an argument the
// way fs would (fileURLToPath is a string function; it opens nothing).
const TWO_PATHS = new Set(['rename', 'renameSync', 'link', 'linkSync', 'symlink', 'symlinkSync', 'copyFile', 'copyFileSync', 'cp', 'cpSync']);
function pathAsFsReadsIt(a) {
  if (typeof a === 'string') return a;
  if (!a || typeof a !== 'object' || Buffer.isBuffer(a)) return null;
  try { return require('node:url').fileURLToPath(a); } catch { return null; }
}
function guardFs(watch) {
  const seen = [];
  const undo = [];
  const wrap = (obj, name, promised) => {
    const real = obj[name];
    if (typeof real !== 'function' || !/^[a-z]/.test(name)) return; // classes and constants are left alone
    const guarded = function (...args) {
      const hit = args.slice(0, TWO_PATHS.has(name) ? 2 : 1).map(pathAsFsReadsIt).find((p) => p !== null && watch(p));
      if (hit === undefined) return real.apply(this, args);
      seen.push({ fn: name, path: hit });
      if (name === 'existsSync') return false;
      const err = Object.assign(new Error(`ENOENT: no such file or directory, ${name} '${hit}'`), { code: 'ENOENT', errno: -4058, syscall: name, path: hit });
      if (promised) return Promise.reject(err);
      const cb = args[args.length - 1];
      if (!name.endsWith('Sync') && typeof cb === 'function') { process.nextTick(cb, name === 'exists' ? false : err); return undefined; }
      throw err;
    };
    // What hangs off the real function stays reachable (realpathSync.native,
    // the promisify symbols).
    for (const k of Reflect.ownKeys(real)) {
      if (!['length', 'name', 'prototype', 'arguments', 'caller'].includes(k)) Object.defineProperty(guarded, k, Object.getOwnPropertyDescriptor(real, k));
    }
    obj[name] = guarded;
    undo.push(() => { obj[name] = real; });
  };
  for (const name of Object.keys(fs)) wrap(fs, name, false);
  for (const name of Object.keys(fs.promises)) wrap(fs.promises, name, true);
  return { seen, restore() { while (undo.length) undo.pop()(); } };
}

// What Windows makes of a command line: the arguments a child process gets
// when it is started on `line`, handed over untouched (3.5.4, review B8). The
// child is this Electron run as Node, so the split is CommandLineToArgvW's —
// the rule a Windows program is read by, llama-server among them. llama-swap
// splits a `cmd` itself, with shlex.Windows of billziss-gh/golib, whose source
// states the same rule (read 2026-12-15); it was not run here. Gates m4 and
// m11 hold what Sindri writes to Windows' own answer.
function windowsArgv(line) {
  const { spawnSync } = require('node:child_process');
  const echo = path.join(__dirname, '_argv-echo.js');
  const r = spawnSync(process.execPath, [`"${echo}"`, line], {
    argv0: `"${process.execPath}"`, windowsVerbatimArguments: true, windowsHide: true, encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (r.status !== 0 || !r.stdout) throw new Error(`the argv child did not answer for ${JSON.stringify(line)}: exit ${r.status} ${r.stderr || r.error || ''}`);
  return JSON.parse(r.stdout);
}

module.exports = { setupSmokeEnv, disableGpu, settleExit, sleep, fail, pass, ok, assert, skip, skipGate, requireBuild, requireModel, envFile, findLlamaBuilds, findSmokeModel, pickToggle, makeTestGguf, liveLlamaServers, assertNoOrphans, guardFs, windowsArgv };
