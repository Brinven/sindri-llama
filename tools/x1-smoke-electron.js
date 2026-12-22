'use strict';
// X1 gate (PRD §9.6): passthrough to an external target is byte-faithful
// (streaming AND non-streaming) against a stub backend; a dead target returns
// a readable 502 naming the route and target — never a bare socket error; the
// probe cache follows what requests actually observed.
const { app } = require('electron');
const http = require('node:http');
const path = require('node:path');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, sleep, requireBuild } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('X1');

// Deterministic stub: /health, non-stream echo, 3-event SSE stream. No
// timestamps anywhere — byte-identical replies are the point.
function startStub(port) {
  const sockets = new Set();
  const stub = http.createServer(async (req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c; });
    await new Promise((r) => req.on('end', r));
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"status":"ok"}');
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let parsed = {};
      try { parsed = JSON.parse(buf); } catch { /* keep {} */ }
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const events = [
          'data: {"choices":[{"delta":{"content":"one "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"two "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"three"}}]}\n\n',
          'data: [DONE]\n\n',
        ];
        for (const ev of events) {
          res.write(ev);
          await sleep(60); // real gaps: incrementality is observable
        }
        return res.end();
      }
      const body = JSON.stringify({ object: 'chat.completion', echo: parsed, stub: true });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"error":"stub: no such path"}');
  });
  stub.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => stub.listen(port, '127.0.0.1', () => resolve({
    stub,
    kill: async () => { await new Promise((r) => stub.close(r)); for (const s of sockets) s.destroy(); },
  })));
}

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const proxy = require('../src/main/proxy');

    // A profile route must exist alongside the external one so the merge is
    // exercised, not just the external-only case.
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);
    const fakeModel = makeTestGguf(path.join(app.getPath('userData'), 'models', 'x1.gguf'), {});
    await profiles.saveProfile({
      name: 'Alpha Serve', buildId: build.id,
      args: { '--model': fakeModel, '--ctx-size': '512' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: 'alpha',
    });

    const stubPort = await freePort(59921);
    const { kill } = await startStub(stubPort);
    assert(proxy.saveExternal({ route: 'stub', baseUrl: `http://127.0.0.1:${stubPort}` }).ok, 'save failed');

    const port = await freePort(4690);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    // --- probe: reachable target reads loaded, not fabricated ---
    const probe = await proxy.probeExternal('stub');
    assert(probe.ok === true && probe.status === 200 && !probe.loading, `probe wrong: ${JSON.stringify(probe)}`);
    const v0 = await httpJson(port, '/api/v0/models');
    const row = v0.json.data.find((m) => m.id === 'stub');
    assert(row && row.state === 'loaded', `shim state after probe wrong: ${JSON.stringify(row)}`);
    ok('probe hits the target health path; shim state follows it');

    // --- non-streaming passthrough: byte-identical vs direct ---
    const reqBody = { model: 'stub', messages: [{ role: 'user', content: 'hi' }], max_tokens: 8 };
    const direct = await httpJson(stubPort, '/v1/chat/completions', { method: 'POST', body: reqBody });
    const viaProxy = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: reqBody });
    assert(direct.status === 200 && viaProxy.status === 200, `status wrong: ${direct.status}/${viaProxy.status}`);
    assert(direct.text === viaProxy.text, `non-stream bytes differ:\n direct: ${direct.text}\n  proxy: ${viaProxy.text}`);
    assert(viaProxy.json.echo.model === 'stub', 'request body did not reach the target intact');
    ok('non-streaming passthrough byte-identical (PD-5)');

    // --- an error from the target arrives as the target wrote it (3.5.1) ---
    // The heartbeat path's "translate a late error into an SSE event" used to
    // catch EVERY non-200 answer: the target's status and Content-Length went
    // out with an SSE-shaped body cut to that length.
    const eDirect = await httpJson(stubPort, '/v1/embeddings', { method: 'POST', body: { model: 'stub', input: 'x' } });
    const eProxy = await httpJson(port, '/v1/embeddings', { method: 'POST', body: { model: 'stub', input: 'x' } });
    assert(eDirect.status === 404 && eProxy.status === 404, `error status wrong: ${eDirect.status}/${eProxy.status}`);
    assert(eDirect.text === eProxy.text && eProxy.json && eProxy.json.error === 'stub: no such path',
      `a target's error body did not pass through:\n direct: ${eDirect.text}\n  proxy: ${eProxy.text}`);
    ok('a 404 from the target passes through byte-identical');

    // --- streaming passthrough: byte-identical AND incremental ---
    const sBody = { ...reqBody, stream: true };
    const sDirect = await httpStream(stubPort, '/v1/chat/completions', sBody);
    const sProxy = await httpStream(port, '/v1/chat/completions', sBody);
    assert(sDirect.text === sProxy.text, `stream bytes differ:\n direct: ${JSON.stringify(sDirect.text)}\n  proxy: ${JSON.stringify(sProxy.text)}`);
    assert(sProxy.chunks.length >= 3, `stream not incremental through the proxy: ${sProxy.chunks.length} chunks`);
    assert(/data: \[DONE\]/.test(sProxy.text), 'stream missing [DONE]');
    ok(`streaming passthrough byte-identical, incremental (${sProxy.chunks.length} chunks)`);

    // --- dead target: readable 502 naming route + target, probe cache flips ---
    await kill();
    const dead = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: reqBody, timeoutMs: 10_000 });
    assert(dead.status === 502, `dead target should 502, got ${dead.status}: ${dead.text}`);
    assert(/external route "stub"/.test(dead.json.error.message) && /not answering/.test(dead.json.error.message)
      && dead.json.error.message.includes(`${stubPort}`),
      `502 not readable: ${dead.json.error.message}`);
    const extRow = proxy.listExternal().find((e) => e.route === 'stub');
    assert(extRow.probe && extRow.probe.ok === false, `probe cache did not record the failure: ${JSON.stringify(extRow.probe)}`);
    const v0dead = await httpJson(port, '/api/v0/models');
    assert(v0dead.json.data.find((m) => m.id === 'stub').state === 'not-loaded', 'shim still claims loaded after failure');
    ok('dead target: readable 502 (route + target named), probe + shim follow');

    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
