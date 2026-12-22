'use strict';
// CUT gate — a stop that cuts an answer off (3.5.4). Freeing the GPU may cut a
// long answer, but not without a word about it. Two halves:
//   - Sindri knows what is being answered: the requests that came through the
//     proxy, with their callers, AND what reaches a server directly — its own
//     chat page above all, which Sindri used not to see at all. So the swap,
//     the 30 s of an unload and of a hold, and the idle unload wait for those
//     answers too.
//   - Somebody is told: a person at the click is asked first, and when it is
//     another program that wants the card, Windows shows a notice.
// Stand-in servers (tools/_standin-server.js), but for leg 7, which asks a real
// llama-server on the CPU what it says while it works. The pages' own popups
// are in tools/ui-proof-cut.js.
const { app } = require('electron');
const path = require('node:path');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, skip, requireBuild, findSmokeModel } = require('./_smoke-helpers');
const { freePort, httpJson, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('CUT');

const STANDIN = path.join(__dirname, '_standin-server.js');
const FRESH = { agent: false }; // each request its own connection (p5 says why)

app.whenReady().then(async () => {
  try {
    const { getDb, setSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');
    const tray = require('../src/main/tray');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);
    const standinsOn = () => {
      getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(process.execPath, build.id);
      process.env.ELECTRON_RUN_AS_NODE = '1';
    };
    const standinsOff = () => {
      getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(current, build.id);
      delete process.env.ELECTRON_RUN_AS_NODE;
    };
    standinsOn();

    // The notices, kept instead of shown.
    const notices = [];
    tray.notify = (n) => { notices.push(n); return true; };
    const said = () => JSON.stringify(notices);

    setSetting('proxy_sweep_ms', '300');
    const port = await freePort(4692);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    const mk = async (route, { companion = false, how = [] } = {}) => ({
      route,
      ...await profiles.saveProfile({
        name: `cut-${route}`, buildId: build.id, args: {}, order: null, boolAliases: {},
        unrecognized: [{ tokens: [STANDIN, ...how], reason: 'smoke' }],
        restartOnCrash: false, proxyEnabled: true, proxyRoute: route, companion,
      }),
    });
    const ask = (p, route, hold) => {
      const t = Date.now();
      const body = { model: route, messages: [{ role: 'user', content: 'hi' }], ...(hold ? { standin: { hold_ms: hold } } : {}) };
      return httpJson(p, '/v1/chat/completions', { method: 'POST', body, ...FRESH })
        .then((r) => ({ status: r.status, whole: !!(r.json && r.json.standin), ms: Date.now() - t, at: Date.now() }),
          (e) => ({ error: e.message, ms: Date.now() - t, at: Date.now() }));
    };
    const viaProxy = (p, hold = 0) => ask(port, p.route, hold);
    // What the server's own chat page does: a request to its own port.
    const direct = (p, hold) => ask(runOf(p).port, p.route, hold);
    const post = (url, body = {}) => httpJson(port, url, { method: 'POST', body, ...FRESH }).then((r) => ({ ...r, at: Date.now() }));
    const runOf = (p) => supervisor.listActive().find((r) => r.profileId === p.id && !supervisor.TERMINAL_STATES.includes(r.state)) || null;
    const running = async (p) => {
      if (runOf(p) && runOf(p).state === 'running') return runOf(p);
      const r = await supervisor.startProfile(p.id, { stopActive: true });
      assert(r.ok, `${p.route} did not start: ${JSON.stringify(r)}`);
      await supervisor.waitForRun(r.runId, { timeoutMs: 8000 });
      return runOf(p);
    };
    const underWay = (p, n = 1) => waitFor(async () => (await httpJson(runOf(p).port, '/slots', FRESH)).json.filter((s) => s.is_processing).length === n,
      { timeoutMs: 4000, everyMs: 25, what: `${p.route} to be answering` });

    const chat = await mk('chat');
    const other = await mk('other');

    // --- 1. an answer on the server's own chat page is an answer ----------------
    // Sindri counted only what came through its proxy. A swap, an unload and a
    // hold each stopped a server in the middle of a direct answer at once.
    {
      await running(chat);
      const d = direct(chat, 1500);
      await underWay(chat);
      const swap = await viaProxy(other);
      const a = await d;
      assert(a.whole, `1a: a swap cut a direct answer off after ${a.ms} ms (${a.error || a.status})`);
      assert(swap.whole && swap.at >= a.at, `1a: the swap: ${JSON.stringify(swap)}`);
      ok(`1a. a swap waits for an answer on the server's own chat page (${a.ms} ms)`);

      await running(chat);
      const d2 = direct(chat, 1500);
      await underWay(chat);
      const u = await post('/api/v0/unload');
      const a2 = await d2;
      assert(a2.whole && u.status === 200 && u.at >= a2.at, `1b: an unload cut a direct answer off after ${a2.ms} ms (${a2.error || a2.status})`);
      assert(u.json.unloaded.length === 1 && u.json.unloaded[0].drained !== false, `1b: the unload's answer: ${u.text}`);
      ok('1b. so does an unload');

      await running(chat);
      const d3 = direct(chat, 1500);
      await underWay(chat);
      const h = await post('/api/v0/hold', { reason: 'Voice app' });
      const a3 = await d3;
      assert(a3.whole && h.status === 200 && h.at >= a3.at, `1c: a hold cut a direct answer off after ${a3.ms} ms (${a3.error || a3.status})`);
      assert((await post('/api/v0/release')).json.released, '1c: release');
      ok('1c. and a hold');

      // Idle unload (off by default): idle since the last request the PROXY
      // served, which a chat on the server's own page never was.
      await supervisor.stopAll('cut-next');
      await viaProxy(chat); // loaded by the proxy: only those are idle-unloaded
      setSetting('proxy_idle_unload_min', '0.04'); // 2.4 s
      const d4 = direct(chat, 4500);
      await underWay(chat);
      const a4 = await d4;
      assert(a4.whole, `1d: the idle unload cut a direct answer off after ${a4.ms} ms (${a4.error || a4.status})`);
      await sleep(1200); // four ticks of the idle sweeper, and half the limit
      assert(runOf(chat) && runOf(chat).state === 'running', '1d: the model was unloaded right after its answer: the time it spent answering was counted as idleness');
      await waitFor(() => !runOf(chat), { timeoutMs: 6000, everyMs: 50, what: '1d: the idle unload, once the model is idle' });
      setSetting('proxy_idle_unload_min', '0');
      ok('1d. a model answering on its own chat page is not idle, and is unloaded once it is');
    }

    // --- 2. who is being answered -------------------------------------------------
    {
      const rt = await running(chat);
      assert((await proxy.answersOn([rt.runId])).length === 0, '2a: an idle server has no answers');
      const p1 = viaProxy(chat, 1200);
      const d1 = direct(chat, 1200);
      await underWay(chat, 2);
      const a = await proxy.answersOn([rt.runId]);
      assert(a.length === 1 && a[0].runId === rt.runId && a[0].profileName === 'cut-chat' && a[0].count === 2 && a[0].direct === 1 && a[0].callers.length === 1 && a[0].callers[0],
        `2a: one answer through the proxy and one direct: ${JSON.stringify(a)}`);
      const all = await proxy.answersOn(null);
      assert(JSON.stringify(all) === JSON.stringify(a), `2a: asked about every server: ${JSON.stringify(all)}`);
      await Promise.all([p1, d1]);
      assert((await proxy.answersOn([rt.runId])).length === 0, '2a: still answering, it says, after both ended');
      ok(`2a. what a server is answering: one for "${a[0].callers[0]}" through the proxy, one direct`);

      // A server that cannot say (--no-slots): what came through the proxy is
      // still known, and nothing waits on the rest.
      const mute = await mk('mute', { how: ['--no-slots'] });
      const mrt = await running(mute);
      const p2 = viaProxy(mute, 800);
      await waitFor(async () => (await proxy.answersOn([mrt.runId])).length === 1, { timeoutMs: 3000, everyMs: 25, what: '2b: the proxied answer to count' });
      assert((await proxy.answersOn([mrt.runId]))[0].direct === 0, '2b: a direct answer on a server that cannot say');
      await p2;
      const t = Date.now();
      const u = await post('/api/v0/unload');
      assert(u.status === 200 && Date.now() - t < 3000, `2b: the unload of a server that cannot say took ${Date.now() - t} ms`);
      ok('2b. a server started with --no-slots: its proxied answers count, and nothing waits on what it cannot say');

      // One that is still loading has no answers, and is not asked.
      const slow = await mk('slow', { how: ['--ready-after', '60000'] });
      const s = await supervisor.startProfile(slow.id, { stopActive: true });
      const t2 = Date.now();
      const none = await proxy.answersOn([s.runId]);
      assert(!none.length && Date.now() - t2 < 300, `2c: a loading server: ${JSON.stringify(none)} after ${Date.now() - t2} ms`);
      await supervisor.stopRun(s.runId, 'cut-next');
      ok('2c. a server that is loading is not answering anything');
    }

    // --- 3. another program wants the card: Windows says so ------------------------
    {
      await running(chat);
      notices.length = 0;
      await post('/api/v0/unload');
      assert(!notices.length, `3a: nothing was being answered, and it said ${said()}`);

      // Ends in time: said once, at the start.
      await running(chat);
      const d = viaProxy(chat, 1200);
      await underWay(chat);
      await post('/api/v0/unload');
      assert((await d).whole, '3a: the answer was cut');
      assert(notices.length === 1 && /needs the GPU/.test(notices[0].title) && notices[0].content.includes('"cut-chat"') && notices[0].content.includes('30 s'),
        `3a: ${said()}`);
      ok(`3a. an unload during an answer is announced: ${notices[0].title} — ${notices[0].content}`);

      // Does not end in time: the second notice says what was lost.
      setSetting('proxy_unload_drain_s', '1');
      await running(chat);
      notices.length = 0;
      const d2 = direct(chat, 6000);
      await underWay(chat);
      const h = await post('/api/v0/hold', { reason: 'Voice app' });
      const a2 = await d2;
      assert(!a2.whole && h.json.unloaded[0].drained === false, `3b: the answer was not cut: ${JSON.stringify(a2)} ${h.text}`);
      assert(notices.length === 2 && notices[0].title === 'Voice app needs the GPU' && /chat page/.test(notices[0].content)
        && /cut off/.test(notices[1].title) && /Voice app/.test(notices[1].content) && notices[1].content.includes('"cut-chat"'), `3b: ${said()}`);
      await post('/api/v0/release');
      ok(`3b. a hold that cuts an answer says so afterwards: ${notices[1].title} — ${notices[1].content}`);

      // Two servers, one of them done in time: only the other was cut.
      const comp = await mk('comp', { companion: true });
      await running(chat);
      await running(comp);
      notices.length = 0;
      const quick = direct(chat, 500);
      const long = direct(comp, 8000);
      await underWay(comp);
      await post('/api/v0/unload');
      assert((await quick).whole && !(await long).whole, '3c: which of the two was cut');
      assert(notices.length === 2 && notices[0].content.includes('"cut-chat"') && notices[0].content.includes('"cut-comp"')
        && !notices[1].content.includes('"cut-chat"') && notices[1].content.includes('"cut-comp"'), `3c: ${said()}`);
      setSetting('proxy_unload_drain_s', '30');
      ok('3c. two servers: both are announced, and only the one that was cut is reported');

      // A notice that fails must never be in the way of the card.
      await running(chat);
      const keep = tray.notify;
      tray.notify = () => { throw new Error('cut: no notification area'); };
      const d4 = viaProxy(chat, 600);
      await underWay(chat);
      const u4 = await post('/api/v0/unload');
      tray.notify = keep;
      assert(u4.status === 200 && u4.json.unloaded.length === 1 && (await d4).whole, `3d: ${u4.status} ${u4.text}`);
      ok('3d. a notice that cannot be shown does not stop the unload');
    }

    // --- 4. a person at the click is asked first --------------------------------------
    const cut = require('../src/main/cut-warning');
    {
      const asked = [];
      const box = (answer) => async (o) => { asked.push(o); return answer; };
      const rt = await running(chat);
      assert(await cut.okToCut([rt.runId], 'Unload anyway', box(false)) === true && !asked.length, `4a: nothing was being answered, and it asked ${JSON.stringify(asked)}`);
      const d = viaProxy(chat, 1500);
      await underWay(chat);
      const no = await cut.okToCut([rt.runId], 'Unload anyway', box(false));
      const yes = await cut.okToCut([rt.runId], 'Unload anyway', box(true));
      assert(no === false && yes === true && asked.length === 2 && asked[0].okLabel === 'Unload anyway' && asked[0].message.includes('"cut-chat"') && /cut/.test(asked[0].message),
        `4a: ${no} ${yes} ${JSON.stringify(asked)}`);
      await d;
      ok(`4a. asked only during an answer: "${asked[0].message.replace(/\n+/g, ' ')}"`);

      // A question that cannot be asked must never be in the way of a stop.
      const keep = proxy.answersOn;
      proxy.answersOn = async () => { throw new Error('cut: broken'); };
      const through = await cut.okToCut([rt.runId], 'x', box(false));
      proxy.answersOn = keep;
      assert(through === true, '4b: an error while asking blocked the stop');
      ok('4b. a question that cannot be asked does not block a stop');

      // The tray's two unload clicks.
      const d2 = viaProxy(chat, 2000);
      await underWay(chat);
      await tray.unloadRuns([rt.runId], box(false));
      assert(runOf(chat) && runOf(chat).state === 'running', '4c: declined, and the model was unloaded');
      await tray.unloadRuns([rt.runId], box(true));
      assert(!runOf(chat) && !(await d2).whole, '4c: agreed, and the model is still there');
      ok('4c. the tray: declined keeps the model, agreed unloads it at once');

      // The tray's Load already asks before it displaces a model: the same box says it.
      await running(chat);
      const d3 = viaProxy(chat, 1500);
      await underWay(chat);
      const seen = [];
      const r = await tray.loadProfile(other.id, 'cut-other', {
        startProfile: supervisor.startProfile, waitForRun: supervisor.waitForRun,
        confirm: async (m) => { seen.push(m); return false; }, error: async () => {},
      });
      assert(r.reason === 'declined' && seen.length === 1 && /Stop "cut-chat" and load "cut-other"\?/.test(seen[0]) && /in the middle of/.test(seen[0]), `4d: ${JSON.stringify(seen)}`);
      assert((await d3).whole, '4d: declined, and the answer was cut');
      ok('4d. the tray\'s Load says it in the box it already shows');
    }

    // --- 5. quitting ------------------------------------------------------------------
    {
      const rt = await running(chat);
      const events = [];
      const mkGate = (answer) => cut.quitGate({
        box: async (o) => { events.push(['ask', o.okLabel]); return answer; },
        quit: () => events.push(['quit']), stay: () => events.push(['stay']),
      });
      let g = mkGate(false);
      assert(g() === 'wait', '5a: the first quit has to wait for the question');
      await waitFor(() => events.length === 1, { timeoutMs: 3000, everyMs: 10, what: '5a: the quit with nothing being answered' });
      assert(events[0][0] === 'quit' && g() === 'go', `5a: ${JSON.stringify(events)}`);

      events.length = 0;
      const d = viaProxy(chat, 1500);
      await underWay(chat);
      g = mkGate(false);
      assert(g() === 'wait' && g() === 'wait', '5b');
      await waitFor(() => events.some((e) => e[0] === 'stay'), { timeoutMs: 3000, everyMs: 10, what: '5b: the declined quit' });
      assert(JSON.stringify(events) === JSON.stringify([['ask', 'Quit anyway'], ['stay']]), `5b: ${JSON.stringify(events)}`);
      assert(g() === 'wait', '5b: a quit after a declined one asks again');
      await d;
      ok('5. quitting asks during an answer, once; declined stays, and nothing being answered just quits');
      await supervisor.stopRun(rt.runId, 'cut-next');
      const g3 = mkGate(false);
      assert(g3() === 'go', '5c: with no server running there is nothing to ask');
    }

    // --- 6. a measurement is not an answer ---------------------------------------------
    {
      const rt = await running(chat);
      const d = direct(chat, 1200);
      await underWay(chat);
      const seen = await proxy.answersOn([rt.runId], { measuring: true });
      assert(!seen.length, `6: a sweep's own generation reads as somebody's answer: ${JSON.stringify(seen)}`);
      await d;
      ok('6. while a sweep or a queue has the card, its own generations are nobody\'s answer');
    }
    await supervisor.stopAll('cut-next');

    // --- 7. the real server ------------------------------------------------------------
    // /slots says is_processing from the first token of the prompt to the last
    // of the answer, and wants the key of a server that has one.
    const model = findSmokeModel();
    if (!model) {
      skip('a real llama-server says when it is answering, with and without an API key', 'set SINDRI_SMOKE_MODEL to a small model');
    } else {
      standinsOff();
      for (const key of [null, 'k-one,k-two']) {
        const p = await profiles.saveProfile({
          name: `cut-real${key ? '-key' : ''}`, buildId: build.id,
          args: { '--model': model, '--device': 'none', '--ctx-size': '4096', '--threads': '4', ...(key ? { '--api-key': key } : {}) },
          order: null, boolAliases: {}, unrecognized: [], restartOnCrash: false,
        });
        const s = await supervisor.startProfile(p.id, { stopActive: true });
        assert(s.ok, `7: ${JSON.stringify(s)}`);
        const rt = await supervisor.waitForRun(s.runId, { timeoutMs: 120_000 });
        assert(await supervisor.busySlots(s.runId) === 0, `7: idle, it says ${await supervisor.busySlots(s.runId)}`);
        const gen = fetch(`http://127.0.0.1:${rt.port}/completion`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer k-one' } : {}) },
          body: JSON.stringify({ prompt: 'Once upon a time', n_predict: 60, ignore_eos: true }),
        }).then((r) => r.status);
        await sleep(400);
        const n = await supervisor.busySlots(s.runId);
        const status = await gen;
        assert(n === 1 && status === 200, `7: during an answer (${status}) the server${key ? ' with a key' : ''} said ${n}`);
        await supervisor.stopRun(s.runId, 'cut-next');
      }
      ok('7. the real llama-server says when it is answering, with and without an API key');
    }

    proxy.setConfig({ enabled: false });
    await supervisor.stopAll('cut-done');
    pass();
  } catch (e) {
    fail(e && e.stack ? e.stack : String(e));
  }
});
