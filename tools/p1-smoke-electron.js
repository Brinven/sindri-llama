'use strict';
// P1 gate: passthrough to an already-running backend. Same prompt via proxy and
// direct produces the same output (temp 0 = greedy), and streamed chunks arrive
// incrementally — SSE buffering bugs read as "the app hangs" in the app that asked.
const http = require('node:http');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, skip, requireBuild, requireModel } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('P1');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');

    const model = requireModel(); // a real server: a stand-in proves nothing here
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const prof = await profiles.saveProfile({
      name: 'p1-backend', buildId: build.id,
      args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: 'p1',
    });

    // Backend up FIRST — P1 is pure passthrough, no swap machinery.
    const start = await supervisor.startProfile(prof.id);
    assert(start.ok, `backend start failed: ${JSON.stringify(start)}`);
    const rt = await waitFor(
      () => supervisor.listActive().find((r) => r.runId === start.runId && r.state === 'running'),
      { timeoutMs: 120_000, what: 'backend running' });
    ok(`backend running on :${rt.port}`);

    const port = await freePort(4683);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    const chatBody = {
      model: 'p1',
      messages: [{ role: 'user', content: 'Reply with exactly: forge-spark' }],
      temperature: 0, max_tokens: 16,
    };

    // --- non-streaming equivalence: direct vs proxy, greedy sampling ---
    const direct = await httpJson(rt.port, '/v1/chat/completions', { method: 'POST', body: chatBody });
    assert(direct.status === 200 && direct.json.choices, `direct chat failed: ${direct.text.slice(0, 300)}`);
    const viaProxy = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chatBody });
    assert(viaProxy.status === 200 && viaProxy.json.choices, `proxy chat failed: ${viaProxy.text.slice(0, 300)}`);
    const dTxt = direct.json.choices[0].message.content;
    const pTxt = viaProxy.json.choices[0].message.content;
    assert(dTxt === pTxt, `outputs differ at temp 0:\n  direct: ${dTxt}\n  proxy:  ${pTxt}`);
    ok('non-streaming passthrough equivalent to direct');

    // --- streaming: incremental, [DONE]-terminated, not buffered ---
    const stream = await httpStream(port, '/v1/chat/completions', {
      model: 'p1',
      messages: [{ role: 'user', content: 'Count from one to twenty in words.' }],
      temperature: 0, max_tokens: 96, stream: true,
    });
    assert(stream.status === 200, `stream status ${stream.status}`);
    const dataChunks = stream.chunks.filter((c) => c.text.includes('data:'));
    assert(dataChunks.length >= 3, `stream arrived in ${dataChunks.length} chunk(s) — looks buffered`);
    const spreadMs = stream.chunks[stream.chunks.length - 1].t - stream.chunks[0].t;
    assert(spreadMs > 100, `all chunks within ${spreadMs}ms — looks buffered, not incremental`);
    assert(/data: \[DONE\]/.test(stream.text), 'stream not [DONE]-terminated');
    assert(!/sindri_proxy_error/.test(stream.text), `proxy error in stream: ${stream.text.slice(-400)}`);
    ok(`streaming incremental (${dataChunks.length} chunks over ${spreadMs}ms) + [DONE]`);

    // --- a client that hangs up mid-stream stops the generation (2026-10-18) ---
    // The proxy listened for the hang-up on the request, whose 'close' Node has
    // already emitted once the body is read — so the backend kept generating
    // for nobody and the next request queued behind it. Proof on the backend
    // itself: its slot is processing at the hang-up and idle a moment later,
    // long before a 4,096-token generation could have finished on the CPU.
    const slotsBusy = async () => {
      const s = await httpJson(rt.port, '/slots');
      assert(s.status === 200 && Array.isArray(s.json), `backend /slots unreadable: ${s.status} ${s.text.slice(0, 200)}`);
      return s.json.some((x) => x.is_processing);
    };
    await new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({
        model: 'p1', stream: true, temperature: 0, max_tokens: 4096, ignore_eos: true,
        messages: [{ role: 'user', content: 'Write a very long story about a forge.' }],
      }));
      const creq = http.request({
        host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      }, (cres) => {
        let n = 0;
        cres.on('data', (c) => {
          if (!c.toString('utf8').includes('data:')) return;
          if (++n === 3) creq.destroy(); // hang up mid-generation
        });
        cres.on('error', () => {});
        cres.on('close', resolve);
      });
      creq.on('error', () => {}); // our own destroy
      creq.write(payload);
      creq.end();
      setTimeout(() => reject(new Error('the abort leg never received 3 chunks')), 60_000);
    });
    // Not asserted busy: with the fix the slot may be idle before this read lands.
    const busyAtHangUp = await slotsBusy();
    await waitFor(async () => !(await slotsBusy()), { timeoutMs: 5000, everyMs: 200, what: 'the backend slot to go idle after the client hung up — it is still generating for nobody' });
    const logged = await waitFor(() => getDb().prepare(
      "SELECT status FROM proxy_requests WHERE route = 'p1' ORDER BY id DESC LIMIT 1").get(),
    { timeoutMs: 3000, what: 'the aborted request row' });
    assert(logged.status === 499, `the hung-up request should be logged 499, got ${logged.status}`);
    // The backend is still healthy and serves the next request at once.
    const after = await httpJson(port, '/v1/chat/completions', { method: 'POST', body: chatBody });
    assert(after.status === 200 && after.json.choices[0].message.content === pTxt, `request after the hang-up failed: ${after.text.slice(0, 200)}`);
    ok(`client hang-up stops the backend (slot idle ${busyAtHangUp ? 'after being busy at the hang-up' : '— already idle when checked'}), logged 499, next request served`);

    // --- unknown route is a readable 404, not a hang ---
    const nope = await httpJson(port, '/v1/chat/completions', {
      method: 'POST', body: { model: 'not-a-route', messages: [{ role: 'user', content: 'x' }] },
    });
    assert(nope.status === 404 && /available/.test(nope.json.error.message), `unknown route: ${nope.text}`);
    ok('unknown route -> readable 404 listing available routes');

    // --- the profile's system prompt reaches API callers that send none (3.3.1) ---
    // Pure shape first, then live. The live proof is the model's own count of
    // what it was given: at temp 0, a proxied request WITHOUT a system message
    // must equal a direct request WITH the profile's (same prompt tokens, same
    // text), and a request with its own must arrive untouched.
    const { findUiConfigDef, withDefaultSystemMessage } = require('../src/main/shared/webui-config.js');
    const SYS = 'You are a terse assistant. Answer in one short sentence.';
    const userOnly = { messages: [{ role: 'user', content: 'hi' }] };
    assert(withDefaultSystemMessage('/v1/chat/completions', userOnly, SYS).messages[0].content === SYS, 'chat: injected first');
    assert(withDefaultSystemMessage('/v1/chat/completions?x=1', userOnly, SYS) !== null, 'a query string does not hide the route');
    assert(withDefaultSystemMessage('/v1/chat/completions', { messages: [{ role: 'developer', content: 'd' }, ...userOnly.messages] }, SYS) === null, 'a developer message counts as the request\'s own');
    assert(withDefaultSystemMessage('/v1/messages', userOnly, SYS).system === SYS, 'messages: the system field');
    assert(withDefaultSystemMessage('/v1/messages', { ...userOnly, system: [{ type: 'text', text: 'own' }] }, SYS) === null, 'messages: a block-array system is the request\'s own');
    assert(withDefaultSystemMessage('/v1/embeddings', { input: 'x' }, SYS) === null && withDefaultSystemMessage('/v1/completions', { prompt: 'x' }, SYS) === null, 'other endpoints untouched');
    assert(withDefaultSystemMessage('/v1/chat/completions', userOnly, '') === null, 'no prompt, no change');

    const uiDef = findUiConfigDef((await reg.ensureRegistry(build.id)).flags);
    if (!uiDef) {
      skip('the profile\'s system prompt reaches a live model', 'needs a build that has --ui-config or --webui-config');
    } else {
      await supervisor.stopRun(rt.runId, 'smoke-sysprompt');
      await waitFor(() => !supervisor.listResident().some((r) => r.profileId === prof.id), { timeoutMs: 30_000, what: 'the p1 backend to stop' });
      await profiles.saveProfile({
        id: prof.id, name: 'p1-backend', buildId: build.id,
        args: { '--model': model, '--ctx-size': '512', '--n-gpu-layers': '0', [uiDef.name]: JSON.stringify({ systemMessage: SYS }) },
        order: null, boolAliases: {}, unrecognized: [],
        restartOnCrash: false, proxyEnabled: true, proxyRoute: 'p1',
      });
      const start2 = await supervisor.startProfile(prof.id);
      assert(start2.ok, `relaunch with a system prompt failed: ${JSON.stringify(start2)}`);
      const rt2 = await waitFor(
        () => supervisor.listActive().find((r) => r.runId === start2.runId && r.state === 'running'),
        { timeoutMs: 120_000, what: 'backend running with a system prompt' });

      const ask = { model: 'p1', temperature: 0, max_tokens: 16 };
      const userMsg = { role: 'user', content: 'Reply with exactly: forge-spark' };
      const chatOf = (r) => ({ text: r.json && r.json.choices && r.json.choices[0].message.content, prompt: r.json && r.json.usage && r.json.usage.prompt_tokens });
      const bare = chatOf(await httpJson(rt2.port, '/v1/chat/completions', { method: 'POST', body: { ...ask, messages: [userMsg] } }));
      const withSys = chatOf(await httpJson(rt2.port, '/v1/chat/completions', { method: 'POST', body: { ...ask, messages: [{ role: 'system', content: SYS }, userMsg] } }));
      const proxied = chatOf(await httpJson(port, '/v1/chat/completions', { method: 'POST', body: { ...ask, messages: [userMsg] } }));
      assert(Number.isInteger(bare.prompt) && withSys.prompt > bare.prompt, `the system message should cost prompt tokens: bare ${bare.prompt}, with ${withSys.prompt}`);
      assert(proxied.prompt === withSys.prompt && proxied.text === withSys.text,
        `proxy without a system message = direct with the profile's: proxy ${proxied.prompt} "${proxied.text}", direct ${withSys.prompt} "${withSys.text}"`);
      const OWN = { role: 'system', content: 'You speak only French.' };
      const ownDirect = chatOf(await httpJson(rt2.port, '/v1/chat/completions', { method: 'POST', body: { ...ask, messages: [OWN, userMsg] } }));
      const ownProxied = chatOf(await httpJson(port, '/v1/chat/completions', { method: 'POST', body: { ...ask, messages: [OWN, userMsg] } }));
      assert(ownProxied.prompt === ownDirect.prompt && ownProxied.text === ownDirect.text, `a request's own system message is kept, not doubled: proxy ${ownProxied.prompt}, direct ${ownDirect.prompt}`);
      // Anthropic's input_tokens leaves out what the prompt cache served
      // (cache_read_input_tokens), and llama-server keeps that split: the second
      // of two identical prompts reads 4 + 5 where the first read 9. The prompt
      // the model saw is the sum.
      const msgOf = (r) => {
        const u = (r.json && r.json.usage) || {};
        const input = Number.isInteger(u.input_tokens) ? u.input_tokens + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) : null;
        return { status: r.status, input, usage: u, text: r.json && Array.isArray(r.json.content) ? r.json.content.map((c) => c.text || '').join('') : null };
      };
      const mBody = { model: 'p1', max_tokens: 8, temperature: 0, messages: [{ role: 'user', content: 'hi' }] };
      const mDirect = msgOf(await httpJson(rt2.port, '/v1/messages', { method: 'POST', body: { ...mBody, system: SYS } }));
      const mProxied = msgOf(await httpJson(port, '/v1/messages', { method: 'POST', body: mBody }));
      assert(mDirect.status === 200 && Number.isInteger(mDirect.input), `direct /v1/messages: ${JSON.stringify(mDirect)}`);
      assert(mProxied.input === mDirect.input, `/v1/messages without a system field gets the profile's: proxy ${JSON.stringify(mProxied)}, direct ${mDirect.input}`);
      ok(`system prompt: chat and messages requests without one get the profile's (${bare.prompt} -> ${proxied.prompt} prompt tokens), a request's own is kept`);
    }

    await supervisor.stopAll('smoke-done');
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
