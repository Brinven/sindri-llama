'use strict';
// Shared bits for every gate that talks HTTP to a real llama-server or the
// proxy (p0–p3, p5, h2, s1, s3, s4, f1, x0–x2 — the name predates the later
// series). The live ones need a REAL model — tiny and CPU-only so they never
// fight the user's live VRAM; requireModel (_smoke-helpers.js) has it.

const net = require('node:net');
const http = require('node:http');
const { sleep } = require('./_smoke-helpers');

// First free port at/after `start` — proxy smokes never squat the real 4610.
function freePort(start) {
  return new Promise((resolve, reject) => {
    const tryPort = (p) => {
      // Windows reserves port ranges that move from boot to boot (Hyper-V / WSL;
      // `netsh int ipv4 show excludedportrange protocol=tcp`) — on 2026-10-11
      // 59849–60448 swallowed x1's whole scan. Any port the OS hands out will do.
      if (p > start + 50) {
        const any = net.createServer();
        any.once('error', (e) => reject(new Error(`no free port found from ${start}, and the OS would not assign one: ${e.message}`)));
        any.listen(0, '127.0.0.1', () => { const { port } = any.address(); any.close(() => resolve(port)); });
        return;
      }
      const srv = net.createServer();
      srv.once('error', () => tryPort(p + 1));
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p)));
    };
    tryPort(start);
  });
}

// `headers` are added to (and win over) the JSON ones — a browser's Origin, a
// foreign Host — and `raw` sends a body as it is, the way a page's "simple"
// request does (text/plain, no preflight). The response's headers come back
// too, so a gate can assert that a refusal carries no CORS header.
// `agent: false` opens a connection for this one request and closes it after
// (see FRESH in the p5 gate for when that matters); left out, it is Node's
// global agent and its kept-alive connections, as before.
function httpJson(port, path, { method = 'GET', body = null, raw = null, headers = {}, timeoutMs = 180_000, agent } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw != null ? Buffer.from(String(raw)) : (body ? Buffer.from(JSON.stringify(body)) : null);
    const base = payload ? { 'Content-Type': raw != null ? 'text/plain' : 'application/json', 'Content-Length': payload.length } : {};
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { ...base, ...headers },
      timeout: timeoutMs,
      ...(agent === undefined ? {} : { agent }),
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { /* keep text */ }
        resolve({ status: res.statusCode, json, text: buf, headers: res.headers });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('client timeout')); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Streaming request: resolves when the response ends, with every raw chunk
// timestamped so gates can assert ordering and incrementality.
function httpStream(port, path, body, { onChunk = null, timeoutMs = 180_000, agent } = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      timeout: timeoutMs,
      ...(agent === undefined ? {} : { agent }),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => {
        const rec = { t: Date.now(), text: c.toString('utf8') };
        chunks.push(rec);
        if (onChunk) onChunk(rec);
      });
      res.on('end', () => resolve({ status: res.statusCode, chunks, endedAt: Date.now(), text: chunks.map((c) => c.text).join('') }));
    });
    req.on('timeout', () => { req.destroy(new Error('client timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function waitFor(fn, { timeoutMs = 60_000, everyMs = 250, what = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

module.exports = { freePort, httpJson, httpStream, waitFor };
