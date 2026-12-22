'use strict';
// The run log on disk, bounded (2026-10-15). A llama-server can print far more
// than anyone will read: the embedding companion's prompt-cache dump wrote
// run-5246.log to 22.5 GB in an evening, on C:. The shape that keeps what the
// readers need:
//   run-N.log         the HEAD, up to HEAD_MAX — the load narration the
//                     calibration harnesses (kv:validate, vram:validate) and
//                     the corpus studies read, plus the first requests
//   run-N.tail.1.log  then two TAIL segments used in turn, each up to
//   run-N.tail.2.log  TAIL_MAX, the next one truncated on reuse — so the last
//                     TAIL_MAX..2×TAIL_MAX of output is always on disk
// At most HEAD_MAX + 2×TAIL_MAX per run.
//
// Writes never queue without limit: a write stream buffers in memory whatever
// the disk has not taken yet, so past MAX_BUFFERED lines are DROPPED and
// counted, and the count is written as a line once the disk catches up. The
// pipe from llama-server is read at full speed either way.

const fs = require('node:fs');

const HEAD_MAX = 32 * 1024 * 1024;
const TAIL_MAX = 16 * 1024 * 1024;
const MAX_BUFFERED = 8 * 1024 * 1024;

function tailPath(headPath, i) { return headPath.replace(/\.log$/, `.tail.${i}.log`); }

// onError(e) is called once, on the first write failure; the log stops there
// (the supervisor says so in the live log and keeps supervising).
function createRunLog(headPath, { onError, headMax = HEAD_MAX, tailMax = TAIL_MAX, maxBuffered = MAX_BUFFERED } = {}) {
  let stream = null;
  let written = 0;      // bytes in the current file
  let segment = 0;      // 0 = head, 1 / 2 = tail segments
  let dropped = 0;
  let failed = false;
  let ending = false;
  // While a segment is closing, lines wait here (bounded like the stream's own
  // buffer): the next segment opens only once the last has CLOSED, or a reused
  // path could be truncated under a stream still flushing into it.
  let pending = null;
  let pendingBytes = 0;

  const open = (p, flags) => {
    const s = fs.createWriteStream(p, { flags });
    s.on('error', (e) => {
      if (failed) return;
      failed = true;
      stream = null;
      if (onError) onError(e);
    });
    return s;
  };
  const dropNote = () => `[sindri] ${dropped} log lines dropped: the disk fell behind\n`;

  stream = open(headPath, 'a');
  try { written = fs.statSync(headPath).size; } catch { written = 0; }

  function rotate() {
    const next = segment === 1 ? 2 : 1;
    const note = segment === 0
      ? `[sindri] run log head full at ${Math.round(headMax / 1048576)} MB; the rest rolls through ${tailPath(headPath, 1)} and .tail.2.log`
      : `[sindri] continued in ${tailPath(headPath, next)}`;
    const old = stream;
    stream = null;
    pending = [];
    pendingBytes = 0;
    segment = next;
    written = 0;
    old.on('close', () => {
      if (failed) return;
      stream = open(tailPath(headPath, segment), 'w');
      const queued = pending;
      pending = null;
      for (const t of queued) enqueue(t);
      if (ending && !pending) finish();
    });
    old.end(note + '\n');
  }

  function enqueue(text) {
    const bytes = Buffer.byteLength(text);
    if (!pending && written + bytes > (segment === 0 ? headMax : tailMax) && written > 0) rotate();
    if (pending) { pending.push(text); pendingBytes += bytes; return; }
    stream.write(text);
    written += bytes;
  }

  function write(line) {
    if (failed || ending) return;
    const backlog = pending ? pendingBytes : (stream ? stream.writableLength : 0);
    if (backlog > maxBuffered) { dropped++; return; }
    let text = line + '\n';
    if (dropped) { text = dropNote() + text; dropped = 0; }
    enqueue(text);
  }

  function finish() {
    if (stream) stream.end(dropped ? dropNote() : undefined);
    stream = null;
  }

  function end() {
    ending = true;
    if (!pending) finish();
  }

  return { write, end };
}

// The last n lines of a finished run's log, read from the end of the newest
// segment (and the ones before it when that is short) — never the whole file.
// The head is always the oldest. Of the two tail segments, the one rotated
// away ends with its "continued in" note; mtime cannot order them, because the
// segment being closed can flush after its successor's first write.
const CONTINUED = '[sindri] continued in ';
function readTail(headPath, n, { chunk = 512 * 1024 } = {}) {
  const tails = [tailPath(headPath, 1), tailPath(headPath, 2)]
    .filter((p) => fs.existsSync(p))
    .map((p) => {
      const lines = lastLinesOf(p, chunk);
      const last = lines[lines.length - 1] || '';
      return { lines, older: last.startsWith(CONTINUED) };
    })
    .sort((a, b) => Number(a.older) - Number(b.older));
  let lines = [];
  for (const t of tails) {
    lines = t.lines.concat(lines);
    if (lines.length >= n) return lines.slice(-n);
  }
  return lastLinesOf(headPath, chunk).concat(lines).slice(-n);
}

function lastLinesOf(p, chunk) {
  let fd;
  try {
    fd = fs.openSync(p, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, chunk);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (len < size) lines.shift(); // the first line is cut mid-way
    return lines.filter(Boolean);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { createRunLog, readTail, tailPath, HEAD_MAX, TAIL_MAX };
