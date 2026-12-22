'use strict';
// A stand-in llama-server for a gate that needs a backend to misbehave on cue
// (p5, the proxy under load). It loads nothing and generates nothing. The
// supervisor spawns it as it would llama-server.exe: the registered build's
// path is pointed at the gate's own Electron binary running as Node, and this
// file is the profile's first unrecognized token, so the command line is
//
//   electron.exe _standin-server.js [--ready-after MS|never] [--die-after MS]
//                --log-verbosity 4 --host 127.0.0.1 --port N
//
// (m9's stand-ins are the same trick with three-line scripts.)
//
// How it loads is on the command line, because a load has no request yet:
//   --ready-after MS   /health answers 503 "Loading model" for MS, then 200
//   --ready-after never  ... for ever: a load that does not end
//   --die-after MS     exit 1 after MS: a load that fails (give it a
//                      --ready-after beyond MS)
//   --health-delay MS  every /health answer is held back MS: a server that is
//                      up on a PC too busy to say so in time
//
// How it answers a POST is in the request, under the body's `standin` key
// (the proxy forwards a body it does not understand untouched):
//   { hold_ms: N }     answer after N ms: a generation that takes a while
//   { big_mb: N }      N MB of bytes, as fast as whoever reads will take them
//     , pause_ms: M    ... but silent for M ms after the first block: a model
//                      that thinks in the middle of its answer
//   { cut_after: N }   headers that promise 1000 bytes, N of them, then the
//                      socket is destroyed: a server that died mid-answer
//   (none)             a small JSON answer at once
//
// GET /slots answers as llama-server's does (read live on b13171, 2026-12-15):
// four slots, `is_processing` true for each request under way, and false again
// once its client has gone. (The real one first finishes the batch it is in:
// still true 1.5 s after a hang-up, reading a long prompt on the CPU.) --no-slots makes it the 501 that flag gives.
//
// GET /standin/stats says what reached it — the gate reads this on the
// stand-in's own port, not through the proxy:
//   posts   POSTs received
//   sent    bytes of a big answer the socket has taken so far
//   sha256  of the whole big answer, once it has all been written
const http = require('node:http');
const crypto = require('node:crypto');

const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? null : process.argv[i + 1]; };
const port = Number(arg('--port'));
const readyAfterArg = arg('--ready-after');
const readyAfter = readyAfterArg === 'never' ? Infinity : Number(readyAfterArg || 0);
const dieAfter = arg('--die-after') == null ? null : Number(arg('--die-after'));
const healthDelay = Number(arg('--health-delay') || 0);
const t0 = Date.now();
const stats = { posts: 0, sent: 0, sha256: null };
const SLOTS = 4;
let busy = 0;

const BLOCK = 64 * 1024;

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// Every block carries its own number, so a byte lost, doubled or out of order
// changes the hash the reader computes. A block is never reused: write() keeps
// the buffer it was given until the socket has taken it.
function big(res, mb, pauseMs = 0) {
  const blocks = mb * 1024 * 1024 / BLOCK;
  const hash = crypto.createHash('sha256');
  let k = 0;
  res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  const pump = () => {
    while (k < blocks) {
      const block = Buffer.alloc(BLOCK, 0x61);
      block.writeUInt32LE(k, 0);
      k++;
      hash.update(block);
      // Honour backpressure: this server must not be the one that buffers.
      const room = res.write(block, () => { stats.sent += BLOCK; });
      if (pauseMs && k === 1) { setTimeout(pump, pauseMs); return; }
      if (!room) { res.once('drain', pump); return; }
    }
    stats.sha256 = hash.digest('hex');
    res.end();
  };
  pump();
}

function cut(res, n) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 1000 });
  res.write(`{"standin":"${'x'.repeat(Math.max(0, n - 12))}`, () => setTimeout(() => res.socket.destroy(), 50));
}

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const ready = Date.now() - t0 >= readyAfter;
    setTimeout(() => {
      if (ready) json(res, 200, { status: 'ok' });
      else json(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } });
    }, healthDelay);
    return;
  }
  if (req.method === 'GET' && req.url === '/standin/stats') return json(res, 200, stats);
  if (req.method === 'GET' && req.url === '/slots') {
    if (process.argv.includes('--no-slots')) return json(res, 501, { error: { code: 501, message: 'This server does not support slots endpoint. Start it with `--slots`', type: 'not_supported_error' } });
    return json(res, 200, Array.from({ length: SLOTS }, (_, id) => ({ id, n_ctx: 4096, speculative: false, is_processing: id < busy })));
  }
  if (req.method !== 'POST') return json(res, 404, { error: { message: 'standin: no such path' } });
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    stats.posts++;
    busy++;
    res.once('close', () => { busy--; });
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) || {}; } catch { /* not JSON: the plain answer */ }
    const how = body.standin || {};
    if (how.big_mb) return big(res, how.big_mb, how.pause_ms);
    if (how.cut_after != null) return cut(res, how.cut_after);
    const answer = () => json(res, 200, { standin: true, n: stats.posts, model: body.model || null });
    if (how.hold_ms) setTimeout(answer, how.hold_ms); else answer();
  });
}).listen(port, '127.0.0.1');

if (dieAfter != null) {
  setTimeout(() => {
    console.error('standin: this load fails on purpose');
    process.exit(1);
  }, dieAfter);
}
