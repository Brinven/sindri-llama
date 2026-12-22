'use strict';
// X2 gate (PRD §9.6), env-gated live leg: a REAL external engine (FreeToken in
// WSL) behind the proxy — route resolves, health probes, a real completion
// streams through with zero client changes. Run with:
//   SINDRI_SMOKE_FT=1 npm run test:smoke:x2
// (optionally SINDRI_SMOKE_FT_URL=http://127.0.0.1:1919 — the default — and the
// engine must already be serving; Sindri does not manage it, which is the point.)
//
// The foreign-VRAM sweep refusal is deliberately NOT re-proven here: the gate
// reads the same nvidia-smi figure an external engine inflates, and S4 already
// owns that assertion. Re-testing it against a live engine would spend GPU time
// proving a number got bigger.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, skipGate } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('X2');

app.whenReady().then(async () => {
  try {
    if (!process.env.SINDRI_SMOKE_FT) {
      return skipGate('the whole gate, a live FreeToken behind the proxy', 'set SINDRI_SMOKE_FT=1 with one serving (http://127.0.0.1:1919, or SINDRI_SMOKE_FT_URL)');
    }
    const target = process.env.SINDRI_SMOKE_FT_URL || 'http://127.0.0.1:1919';
    const { getDb } = require('../src/main/db');
    getDb();
    const proxy = require('../src/main/proxy');

    const r = proxy.saveExternal({ route: 'x2-live', baseUrl: target, note: 'x2 live leg' });
    assert(r.ok, `save failed: ${JSON.stringify(r)}`);

    const port = await freePort(4695);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    const probe = await proxy.probeExternal('x2-live');
    assert(probe.ok, `engine at ${target} not answering /health: ${JSON.stringify(probe)} — is it serving?`);
    ok(`probe ok (HTTP ${probe.status}${probe.loading ? ', loading' : ''})`);

    const models = await httpJson(port, '/v1/models');
    assert(models.json.data.some((m) => m.id === 'x2-live' && m.owned_by === 'external'), `route missing: ${models.text}`);

    const res = await httpStream(port, '/v1/chat/completions', {
      model: 'x2-live', stream: true, max_tokens: 24,
      messages: [{ role: 'user', content: 'Say hello in one short sentence.' }],
    }, { timeoutMs: 120_000 });
    assert(res.status === 200, `completion failed: ${res.status} ${res.text.slice(0, 300)}`);
    // Thinking models stream into reasoning_content (field lesson 2026-08-24):
    // either channel counts as evidence tokens actually flowed. \s* because
    // real engines disagree on JSON whitespace — FreeToken emits `"content": "x"`
    // and the first run of this gate failed on exactly that.
    const gotContent = /"(content|reasoning_content)":\s*"[^"]/.test(res.text);
    assert(gotContent, `stream carried no content in either channel: ${res.text.slice(0, 300)}`);
    assert(/data: \[DONE\]/.test(res.text), `stream did not finish with [DONE]: ${res.text.slice(-200)}`);
    ok(`real completion streamed through the proxy (${res.chunks.length} chunks)`);

    proxy.removeExternal(r.id);
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
