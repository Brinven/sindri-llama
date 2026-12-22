'use strict';
// Readiness gate (hard rule 2): never report "running" before /health says so.
// llama-server /health semantics (verified against the server README, 2026-07):
//   - connection refused: HTTP listener not up yet         -> still loading
//   - 503 {"error":{"code":503,"message":"Loading model"}} -> still loading
//   - 200 {"status":"ok"}                                  -> ready
// Model load time is measured across this gate and persisted (PRD §4.8).
const fs = require('node:fs');
const path = require('node:path');
const { firstShardPath, shardSiblings } = require('./gguf-meta');

const ASK_MS = 2000;       // how long one /health may take while the load goes on
const LAST_ASK_MS = 30_000; // and the one before giving up (below)

async function probe(port, waitMs = ASK_MS) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(waitMs),
    });
    if (res.status === 200) return 'ready';
    if (res.status === 503) return 'loading';
    return 'loading'; // unexpected status while starting: keep waiting
  } catch {
    return 'down'; // refused / reset / timeout
  }
}

// --- how long a load may take (3.5.4, review B15) --------------------------------
// It was 300 s for every model, and a big one on a slow disk was stopped while
// it was still reading. "As long as the log moves" cannot replace it:
// llama-server prints nothing while it reads the tensors (130 s of a 162 s
// load in one silence, run 4908). What is known is how much there is to read,
// so a load gets the base plus its bytes at the speed of a slow disk. The
// slowest of 657 stored loads read at 120 MB/s (2026-12-15): nothing that
// loads today comes near its limit, and a load that hangs is stopped later
// the bigger the model is — Stop is there for it.
const SLOW_DISK_BYTES_PER_S = 30_000_000;

// The bytes of the model files a command line names: the model, its projector,
// a drafter, a LoRA — every part of a split one, each file once. Only a token
// that ends in .gguf is looked up: a prompt or a template can begin with two
// slashes, and Windows looks a host up for that. A file that is not there
// counts nothing; llama-server says so itself.
function modelBytes(argv) {
  const sizes = new Map();
  for (const token of argv) {
    if (typeof token !== 'string' || !/\.gguf$/i.test(token)) continue;
    for (const p of shardSiblings(firstShardPath(token))) {
      try { sizes.set(path.resolve(p).toLowerCase(), fs.statSync(p).size); } catch { /* not there: nothing to read */ }
    }
  }
  return [...sizes.values()].reduce((a, b) => a + b, 0);
}

const span = (ms) => (ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${Number((ms / 60_000).toFixed(1))} min`);

// The limit in words, for the run's row and its card: "4s", or
// "27.2 min (5 min, plus 22.2 min to read 40.0 GB of model files at 30 MB/s)".
function limitText({ baseMs, bytes }) {
  const readMs = bytes / SLOW_DISK_BYTES_PER_S * 1000;
  if (readMs < 1000) return span(baseMs + readMs);
  const size = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
  return `${span(baseMs + readMs)} (${span(baseMs)}, plus ${span(readMs)} to read ${size} of model files at ${SLOW_DISK_BYTES_PER_S / 1e6} MB/s)`;
}

// { ms, text } for the server started with `argv`.
function loadLimit(argv, baseMs) {
  const bytes = modelBytes(argv);
  return { ms: baseMs + bytes / SLOW_DISK_BYTES_PER_S * 1000, text: limitText({ baseMs, bytes }) };
}

// Resolves { ok: true, loadTimeMs } or { ok: false, reason: 'timeout'|'aborted' }.
// `signal` (optional AbortSignal) cancels the wait (user stop, child exit).
//
// Before it gives up it asks once more and waits longer for the answer. The
// limit is measured on this process's clock, not the server's: with the PC
// starved (a 27 GB model locked in RAM), run 4039 was "listening" at 2:54 and
// was stopped as never ready, because no answer had come back within 2 s. A
// server that is still loading, or not there, answers this ask at once.
async function waitUntilReady(port, { timeoutMs = 300_000, intervalMs = 500, signal } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (signal && signal.aborted) return { ok: false, reason: 'aborted' };
    const state = await probe(port);
    if (state === 'ready') return { ok: true, loadTimeMs: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (signal && signal.aborted) return { ok: false, reason: 'aborted' };
  if (await probe(port, LAST_ASK_MS) === 'ready') return { ok: true, loadTimeMs: Date.now() - t0 };
  return { ok: false, reason: 'timeout' };
}

module.exports = { probe, waitUntilReady, loadLimit, limitText, span };
