'use strict';
// P5 gate — the proxy under load (3.5.4, review B12). What p1 to p3 cannot
// stage with a real model: a load that is slow, one that fails, one that never
// ends; a client that leaves, one that stops reading; a server that dies in
// the middle of an answer. Every backend here is a stand-in
// (tools/_standin-server.js): no model is loaded and nothing is generated, so
// each leg's timing is the leg's own.
//
// The timing holds on a busy PC, not on a choked one (B20, 2026-12-17): it passes
// on four logical CPUs, and here with 18 of 24 threads kept busy. With all 24
// busy a stand-in takes longer to start than leg 2c's bound, and the leg says a
// load ran out of time, which is then true. Close what is running and try again.
const { app } = require('electron');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, requireBuild } = require('./_smoke-helpers');
const { freePort, httpJson, httpStream, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('P5');

const STANDIN = path.join(__dirname, '_standin-server.js');

// Every request of this gate opens its own connection. Node's http client
// keeps connections alive and closes an idle one after 4 s (the server says
// "Keep-Alive: timeout=5"; the agent takes a second off). The agent can hand
// a request a socket that timer destroyed a moment earlier in the same pass
// of the event loop — it drops dead sockets from the front of its free list
// and takes from the back — and the request then ends in "socket hang up"
// without ever reaching the server. Leg 3b sends its request 4 s after the
// leg before it and lost it that way two runs in three (2026-12-15: the
// destroyed socket was caught by a hook on net.Socket.destroy, the proxy's
// log had no row). A leg that waits on purpose must not share a clock with
// its own client.
const FRESH = { agent: false };

app.whenReady().then(async () => {
  try {
    const { getDb, setSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const proxy = require('../src/main/proxy');
    const residency = require('../src/main/residency');
    // The notices Windows would show, kept instead of shown (part 8).
    const tray = require('../src/main/tray');
    const notices = [];
    tray.notify = (n) => { notices.push(n); return true; };
    const said = () => JSON.stringify(notices);

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);
    // From here every launch is a stand-in: the build's path is this Electron
    // binary, which runs the script as Node for as long as the variable is set
    // (m9 sets it round each launch; here the proxy launches, at moments of
    // its own choosing, so it stays set — the gate opens no window and starts
    // no other process).
    getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(process.execPath, build.id);
    process.env.ELECTRON_RUN_AS_NODE = '1';

    // The idle sweeper's tick is read when the proxy starts; idle unload
    // itself stays off until leg 7 turns it on.
    setSetting('proxy_sweep_ms', '300');
    const port = await freePort(4686);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });

    // A route served by a stand-in. `how` is the stand-in's own command line.
    const mk = async (route, { companion = false, how = [] } = {}) => ({
      route,
      ...await profiles.saveProfile({
        name: `p5-${route}`, buildId: build.id, args: {}, order: null, boolAliases: {},
        unrecognized: [{ tokens: [STANDIN, ...how], reason: 'smoke' }],
        restartOnCrash: false, proxyEnabled: true, proxyRoute: route, companion,
      }),
    });
    // One request through the proxy; `standin` tells the stand-in how to answer.
    // -> the answer, how long it took (ms) and when it ended (at).
    const post = (route, standin = null, extra = {}) => {
      const t = Date.now();
      const body = { model: route, messages: [{ role: 'user', content: 'hi' }], ...(standin ? { standin } : {}), ...extra };
      return httpJson(port, '/v1/chat/completions', { method: 'POST', body, ...FRESH }).then((r) => ({ ...r, ms: Date.now() - t, at: Date.now() }));
    };
    // The same, from a client that asked for a stream: every chunk as it came.
    const stream = (route, standin = null) => {
      const t = Date.now();
      const body = { model: route, stream: true, messages: [{ role: 'user', content: 'hi' }], ...(standin ? { standin } : {}) };
      return httpStream(port, '/v1/chat/completions', body, FRESH).then((r) => ({ ...r, ms: Date.now() - t, at: r.endedAt }));
    };
    // A client that asks and then leaves, `ms` later. Resolves once its
    // connection is closed. `extra` goes into the request body.
    const askAndLeave = (route, ms, extra = {}) => new Promise((resolve) => {
      const payload = Buffer.from(JSON.stringify({ model: route, messages: [{ role: 'user', content: 'hi' }], ...extra }));
      const creq = http.request({
        host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      });
      creq.on('error', () => {}); // our own destroy
      creq.on('close', resolve);
      creq.end(payload);
      setTimeout(() => creq.destroy(), ms);
    });
    const lastRow = (route) => getDb().prepare('SELECT status FROM proxy_requests WHERE route = ? ORDER BY id DESC LIMIT 1').get(route) || {};
    const runOf = (p) => supervisor.listActive().find((r) => r.profileId === p.id && !supervisor.TERMINAL_STATES.includes(r.state)) || null;
    const stateOf = (p) => { const r = runOf(p); return r ? r.state : 'none'; };
    const runsOf = (p) => getDb().prepare('SELECT COUNT(*) n FROM runs WHERE profile_id = ?').get(p.id).n;
    // What reached a stand-in, asked of the stand-in itself on its own port.
    const standinStats = async (p) => (await httpJson(runOf(p).port, '/standin/stats', FRESH)).json;
    const isRunning = (p) => waitFor(() => stateOf(p) === 'running', { timeoutMs: 8000, everyMs: 25, what: `${p.route} to be running` });
    const isLoading = (p) => waitFor(() => stateOf(p) === 'loading', { timeoutMs: 5000, everyMs: 25, what: `${p.route} to be loading` });
    const clear = async () => {
      await supervisor.stopAll('p5-next');
      await waitFor(() => supervisor.listResident().length === 0, { timeoutMs: 15_000, everyMs: 100, what: 'every stand-in to stop' });
    };

    // --- 1. a server that is running does not wait behind someone else's swap ---
    // Every request used to take its turn in one queue, whether or not it
    // needed a swap: an embedding call waited out a chat model's whole load
    // (3 to 17 s, where the route's median is 47 ms).
    {
      await mk('embed', { companion: true });
      const slowChat = await mk('slowchat', { how: ['--ready-after', '3000'] });
      const warm = await post('embed');
      assert(warm.status === 200 && warm.json && warm.json.standin, `the companion's first request: ${warm.status} ${warm.text.slice(0, 200)}`);

      const chatLoad = post('slowchat'); // a chat model's load: 3 s
      await isLoading(slowChat);
      const e = await post('embed');
      assert(e.status === 200, `the companion's request during a chat load: ${e.status} ${e.text.slice(0, 200)}`);
      assert(stateOf(slowChat) === 'loading' && e.ms < 1500,
        `1a: a request for the running companion took ${e.ms} ms — it waited behind the chat model's load (the chat model is "${stateOf(slowChat)}" now, it should still be loading)`);
      const chat = await chatLoad;
      assert(chat.status === 200, `the chat request that loaded its model: ${chat.status} ${chat.text.slice(0, 200)}`);
      ok(`1a. a running companion answers during a chat model's load (${e.ms} ms; the load took ${chat.ms} ms)`);

      // The other way round: nothing a companion's load does can stop a chat model.
      const slowEmbed = await mk('slowembed', { companion: true, how: ['--ready-after', '3000'] });
      const embedLoad = post('slowembed');
      await isLoading(slowEmbed);
      const c = await post('slowchat');
      assert(c.status === 200, `the chat request during a companion's load: ${c.status} ${c.text.slice(0, 200)}`);
      assert(stateOf(slowEmbed) === 'loading' && c.ms < 1500,
        `1b: a request for the running chat model took ${c.ms} ms — it waited behind a companion's load (the companion is "${stateOf(slowEmbed)}" now, it should still be loading)`);
      const emb = await embedLoad;
      assert(emb.status === 200, `the request that loaded the companion: ${emb.status} ${emb.text.slice(0, 200)}`);
      ok(`1b. a running chat model answers during a companion's load (${c.ms} ms; the load took ${emb.ms} ms)`);
      await clear();

      // A chat model with a swap queued against it is the exception: that swap
      // is waiting for it to fall idle, and will stop it. More traffic for it
      // takes its turn behind the swap — or a busy model would never be idle
      // long enough to be swapped out, and the last request in would reach a
      // server in the instant it is stopped.
      const chatA = await mk('chat-a');
      const chatB = await mk('chat-b', { how: ['--ready-after', '1500'] });
      const up = await post('chat-a');
      assert(up.status === 200, `chat-a's first request: ${up.status} ${up.text.slice(0, 200)}`);
      const a1 = post('chat-a', { hold_ms: 2000 }); // an answer that takes 2 s
      await sleep(300);
      const b = post('chat-b');                      // a swap, waiting for that answer
      await sleep(500);
      const a2 = stream('chat-a', { hold_ms: 2000 }); // more traffic for the model the swap will stop — a streaming client
      const [ra1, rb, ra2] = await Promise.all([a1, b, a2]);
      assert(ra1.status === 200 && rb.status === 200 && ra2.status === 200 && /"standin":true/.test(ra2.text),
        `1c: every request is answered: ${ra1.status} ${rb.status} ${ra2.status} ${[ra1, rb, ra2].map((r) => r.text.slice(0, 120)).join(' | ')}`);
      assert(rb.at < ra2.at,
        `1c: the queued swap was overtaken — chat-b answered ${rb.at - ra2.at} ms AFTER the second chat-a request, which should have waited its turn behind the swap`);
      assert(runsOf(chatA) === 2 && runsOf(chatB) === 1, `1c: chat-a is loaded, swapped out and loaded again: ${runsOf(chatA)} runs of chat-a, ${runsOf(chatB)} of chat-b`);
      // It waits, so a streaming client is kept alive while it does. The test
      // for a heartbeat was "is its model running" — it was, so this request
      // waited out a swap and a load in silence.
      assert(/^: sindri-loading/.test(ra2.text) && ra2.chunks[0].t < rb.at,
        `1c: a streaming request that has to wait its turn got no loading heartbeat while it waited: ${JSON.stringify(ra2.text.slice(0, 160))}`);
      ok(`1c. a chat model with a swap queued against it does not jump that swap (chat-b answered ${ra2.at - rb.at} ms before the second chat-a request), and the streaming client that waited was heartbeated`);
      await clear();
    }

    // --- 2. the bound on a request's wait is counted from its arrival ---
    // It was counted from the start of its turn in the queue: whatever the
    // requests ahead of it had waited was added to its own.
    {
      setSetting('proxy_queue_max_s', '2');
      const never = await mk('never', { how: ['--ready-after', 'never'] });
      const first = post('never');
      await sleep(500);
      const pair = await Promise.race([Promise.all([first, post('never')]), sleep(10_000).then(() => null)]);
      assert(pair, '2a: 10 s on, two requests with a bound of 2 s are still waiting — the bound is never reached');
      const [r1, second] = pair;
      assert(r1.status === 503 && /timed out waiting for the model to load/.test(r1.text), `2a: the first request for a route that never loads: ${r1.status} ${r1.text.slice(0, 200)}`);
      assert(second.status === 503, `2a: the second request for a route that never loads: ${second.status} ${second.text.slice(0, 200)}`);
      assert(second.ms <= 2600,
        `2a: the second request waited ${second.ms} ms; its bound is 2000 ms from its own arrival — the first one's wait was added to it`);
      ok(`2a. two requests for a route that never loads: each is answered at its own bound (${r1.ms} ms, ${second.ms} ms; bound 2000)`);
      await clear();
      // Running out of time is not a failed load (part 3): with that model
      // stopped, the next request launches it again and is not told "failed".
      const third = await post('never');
      assert(third.status === 503 && !/not tried again/.test(third.text) && runsOf(never) === 2,
        `2a: a request that ran out of time was remembered as a failed load: ${third.status} after ${third.ms} ms, ${runsOf(never)} launch(es) — ${third.text.slice(0, 200)}`);
      ok('2a. a wait that ran out of time is not remembered as a failed load: the next request launches the model again');
      await clear();

      // A request whose bound has run out when its turn comes asks the
      // supervisor for nothing: no model is stopped and none is loaded for an
      // answer that is already a 503. (The bound is read when a request
      // arrives, so one can be given a shorter bound than the one ahead of it.)
      setSetting('proxy_queue_max_s', '3');
      const never2 = await mk('never2', { how: ['--ready-after', 'never'] });
      const ready2 = await mk('ready2');
      const blocker = post('never2'); // holds the queue for its 3 s
      await isLoading(never2);
      setSetting('proxy_queue_max_s', '1');
      const late = await post('ready2'); // bound 1 s; its turn comes about 3 s in
      const rb = await blocker;
      assert(rb.status === 503, `2b: the request that held the queue: ${rb.status} ${rb.text.slice(0, 200)}`);
      assert(late.status === 503 && runsOf(ready2) === 0,
        `2b: a request whose bound ran out while it queued was served anyway: ${late.status} after ${late.ms} ms, ${runsOf(ready2)} launch(es) of its model — ${late.text.slice(0, 200)}`);
      assert(/timed out waiting for its turn/.test(late.text), `2b: the 503 says what it waited for: ${late.text.slice(0, 200)}`);
      assert(stateOf(never2) === 'loading', `2b: the model that was loading was left alone, it is "${stateOf(never2)}"`);
      ok(`2b. a request out of time when its turn comes starts nothing (503 after ${late.ms} ms, no launch, the loading model untouched)`);
      await clear();

      // An answer in flight is waited out, however long (2026-12-15).
      // The swap's wait for the old model's requests to end shared the bound:
      // a swap asked for during an answer longer than the bound failed at the
      // bound, and so did every request queued behind it. The bound still
      // holds for a load — but the time the queue spends waiting for answers
      // to end is not counted against anyone in it.
      setSetting('proxy_queue_max_s', '2');
      const longA = await mk('long-a');
      await mk('next-b');
      await mk('next-c');
      const upA = await post('long-a');
      assert(upA.status === 200, `long-a's first request: ${upA.status} ${upA.text.slice(0, 200)}`);
      const answer = post('long-a', { hold_ms: 4500 }); // an answer of more than twice the bound
      await sleep(300);
      const swap = post('next-b');                      // asked for 4.2 s before that answer ends
      await sleep(300);
      const behind = post('next-c');                    // and a swap queued behind that one
      const [ra, rs, rq] = await Promise.all([answer, swap, behind]);
      assert(ra.status === 200 && ra.json && ra.json.standin, `2c: the long answer was cut short by the swap behind it: ${ra.status} ${ra.text.slice(0, 200)}`);
      assert(rs.status === 200 && rs.at >= ra.at,
        `2c: a swap asked for during an answer longer than the bound must wait the answer out: ${rs.status} after ${rs.ms} ms (bound 2000) — ${rs.text.slice(0, 200)}`);
      assert(rq.status === 200,
        `2c: a swap queued behind that one must not be charged for the wait either: ${rq.status} after ${rq.ms} ms (bound 2000) — ${rq.text.slice(0, 200)}`);
      assert(runsOf(longA) === 1, `2c: the long answer's model ran once (${runsOf(longA)} runs)`);
      ok(`2c. a swap asked for during a 4.5 s answer, bound 2 s: the answer is not cut, the swap is served after ${rs.ms} ms and the one queued behind it after ${rq.ms} ms`);
      await clear();

      // ...and the bound still holds for the load that follows the wait:
      // counted from where the wait ended, not from the request's arrival,
      // and not for ever.
      await mk('long-d');
      await mk('never-d', { how: ['--ready-after', 'never'] });
      const upD = await post('long-d');
      assert(upD.status === 200, `long-d's first request: ${upD.status} ${upD.text.slice(0, 200)}`);
      const answerD = post('long-d', { hold_ms: 3000 });
      await sleep(300);
      const one = post('never-d'); // here for 2.7 s of the answer, then a load that never ends
      await sleep(1200);
      const two = post('never-d'); // here for 1.5 s of it, queued behind the first
      const both = await Promise.race([Promise.all([one, two]), sleep(12_000).then(() => null)]);
      assert(both, '2d: 12 s on, requests whose load never ends are still waiting — nothing bounds a load that follows a wait for an answer');
      const [doomed, doomed2] = both;
      assert(doomed.status === 503 && /timed out waiting for the model to load/.test(doomed.text) && doomed2.status === 503,
        `2d: after waiting an answer out, a load that never ends: ${doomed.status} after ${doomed.ms} ms — ${doomed.text.slice(0, 200)}; ${doomed2.status} after ${doomed2.ms} ms`);
      assert(doomed.ms >= 4400 && doomed.ms <= 5700,
        `2d: the first request was answered after ${doomed.ms} ms; 2.7 s of waiting for the answer and a bound of 2 s on the load make about 4.9 s`);
      // Credited with the part of the wait it was here for, and no more: it
      // arrived 1.2 s after the first, so it is out of time as its turn comes.
      assert(doomed2.ms >= 3200 && doomed2.ms <= 4300,
        `2d: the second request was answered after ${doomed2.ms} ms; it was here for 1.5 s of the wait, and with a bound of 2 s that makes about 3.6 s`);
      const rd = await answerD;
      assert(rd.status === 200, `2d: the answer that was waited out: ${rd.status} ${rd.text.slice(0, 200)}`);
      ok(`2d. after an answer is waited out, a load that never ends fails at the bound, counted from the end of the wait (${doomed.ms} ms: 2.7 s waited + 2 s; ${doomed2.ms} ms for one that arrived 1.2 s later)`);
      await clear();

      // Somebody whose loads are slow types a number that means "as long as it
      // takes". One over 24.8 days is more than Node's timers hold, and they
      // make it 1 ms: every request that had to load a model got a 503 at once.
      setSetting('proxy_queue_max_s', '9999999');
      await mk('patient', { how: ['--ready-after', '1200'] });
      const patient = await post('patient');
      assert(patient.status === 200 && patient.ms >= 1000, `2e: with a bound of 9,999,999 s a 1.2 s load was given up on: ${patient.status} after ${patient.ms} ms — ${patient.text.slice(0, 200)}`);
      ok(`2e. a bound no timer can hold is a long wait, not none (answered after ${patient.ms} ms)`);
      setSetting('proxy_queue_max_s', '120');
      await clear();
    }

    // --- 3. a load that just failed is not tried again for each request queued behind it ---
    // Every one of them used to launch the model again, in turn: four
    // requests, four loads, four failures.
    const dies = await mk('dies', { how: ['--ready-after', 'never', '--die-after', '1200'] });
    let diedAt;
    {
      const four = await Promise.all([post('dies'), post('dies'), post('dies'), post('dies')]);
      diedAt = Date.now();
      assert(four.every((r) => r.status === 503), `3a: four requests for a model whose load fails: ${four.map((r) => r.status).join(' ')}`);
      assert(runsOf(dies) === 1, `3a: the model was launched ${runsOf(dies)} times for four requests queued behind one failing load`);
      const first = four.find((r) => !/not tried again/.test(r.text));
      const rest = four.filter((r) => r !== first);
      assert(first && /backend failed/.test(first.text), `3a: one answer carries the failure itself: ${four.map((r) => r.text.slice(0, 160)).join(' | ')}`);
      const reason = first.json.error.message;
      assert(rest.length === 3 && rest.every((r) => r.json.error.message.startsWith(reason) && /not tried again/.test(r.text)),
        `3a: the other three repeat its reason and say the load was not tried again: ${rest.map((r) => r.text.slice(0, 200)).join(' | ')}`);
      ok(`3a. four requests behind a load that fails: one launch, and all four are told why (${Math.max(...four.map((r) => r.ms))} ms for the slowest)`);

      // A load somebody stopped did not fail: the next request loads the model.
      const slow3 = await mk('slow3', { how: ['--ready-after', '1500'] });
      const waitingOn = post('slow3');
      await isLoading(slow3);
      await supervisor.stopRun(runOf(slow3).runId, 'user-stop');
      const told = await waitingOn;
      assert(told.status === 503 && /backend stopped/.test(told.text), `3c: the request whose load was stopped by hand: ${told.status} ${told.text.slice(0, 200)}`);
      const next = await post('slow3');
      assert(next.status === 200 && runsOf(slow3) === 2,
        `3c: a load that was stopped by hand was remembered as a failed one: ${next.status}, ${runsOf(slow3)} launch(es) — ${next.text.slice(0, 200)}`);
      ok('3c. a load somebody stopped is not remembered as a failed load: the next request loads the model');
      await clear();
    }

    // --- a hold that lands on a swap (notes a and b of B12) ---
    // Three ways to meet a hold — arrive during it, be queued when it lands,
    // have it stop the load one is waiting for — and one answer for all three.
    {
      const slowGpu = await mk('slowgpu', { how: ['--ready-after', '2500'] });
      const queued = await mk('queued');
      const loading = post('slowgpu'); // the load the hold will stop half-way
      await isLoading(slowGpu);
      const waiting = stream('queued'); // queued behind it, streaming
      await sleep(300);
      const h = await httpJson(port, '/api/v0/hold', { method: 'POST', body: { reason: 'p5-gate' }, ...FRESH });
      assert(h.status === 200 && h.json.held === true, `the hold: ${h.status} ${h.text.slice(0, 200)}`);
      const [stopped, streamed] = await Promise.all([loading, waiting]);
      const atOnce = await post('queued'); // what a request that arrives during the hold is told
      assert(atOnce.status === 503 && atOnce.json.error.type === 'sindri_held', `a request during a hold: ${atOnce.status} ${atOnce.text.slice(0, 200)}`);
      const words = atOnce.json.error.message; // route "queued": <the hold's words>

      assert(stopped.status === 503 && stopped.json && stopped.json.error.type === 'sindri_held' && stopped.json.error.message === words.replace('"queued"', '"slowgpu"'),
        `a: a request whose load the hold stopped must be told of the hold, as one arriving now is ("${words}"): ${stopped.status} ${stopped.text.slice(0, 300)}`);
      const event = /data: (\{.*\})/.exec(streamed.text);
      assert(event && JSON.stringify(JSON.parse(event[1])) === JSON.stringify(atOnce.json) && /data: \[DONE\]/.test(streamed.text),
        `a: a streaming request that was queued when the hold landed must get the same error in its stream: ${streamed.text.slice(0, 400)}`);
      assert(runsOf(queued) === 0, `a: nothing was launched under the hold (${runsOf(queued)} runs of the queued route)`);
      ok('a. a hold that lands on a swap: the stopped load, the queued stream and a request arriving now all read 503 sindri_held with the hold\'s words');

      const rel = await httpJson(port, '/api/v0/release', { method: 'POST', ...FRESH });
      assert(rel.status === 200 && rel.json.released === true, `the release: ${rel.status} ${rel.text.slice(0, 200)}`);
      const after = await post('queued');
      assert(after.status === 200, `b: the first request after the release must load its model — a refusal by a hold is not a failed load to remember: ${after.status} ${after.text.slice(0, 300)}`);
      ok('b. after the release the route loads at once: the hold\'s refusal was not remembered as a failed load');
      await clear();
    }

    // 3b. The memory is short: once it has run out, a request tries the load again.
    {
      await sleep(Math.max(0, 5300 - (Date.now() - diedAt)));
      const again = await post('dies');
      assert(again.status === 503 && !/not tried again/.test(again.text) && runsOf(dies) === 2,
        `3b: five seconds after a failed load a request must try it again: ${again.status}, ${runsOf(dies)} runs — ${again.text.slice(0, 200)}`);
      ok('3b. five seconds on, the next request launches the model again');
      await clear();
    }

    // --- 4. a client that has left gets nothing done for it ---
    // The proxy learns of a hang-up from the response's 'close', and listened
    // for it only once the request was being forwarded. A client that left
    // while it waited was not noticed: its request was run to the end for
    // nobody, and its swap stopped one model and loaded another for nobody.
    {
      // Left during its own model's load: the load finishes, the request is not run.
      const slow4 = await mk('slow4', { how: ['--ready-after', '2000'] });
      await askAndLeave('slow4', 600);
      const run4 = (await isRunning(slow4)) && runOf(slow4);
      await sleep(500); // room for a request to reach the stand-in, if one was sent
      const reached = await standinStats(slow4);
      assert(reached.posts === 0, `4a: the request of a client that left during the load was run for nobody (${reached.posts} reached the model)`);
      assert(lastRow('slow4').status === 499, `4a: the request is logged as a hang-up (499), got ${lastRow('slow4').status}`);
      const who = proxy.callersPayload().runs[run4.runId];
      assert(who && who.loadedFor && who.served.length === 0, `4a: the run was loaded for that client and has served nobody: ${JSON.stringify(who)}`);
      ok('4a. a client that left while its model loaded: the model is loaded, its request is not run, the log says 499');
      await clear();

      // Left while its swap waited for an answer to end: the wait ends there
      // and then, and nothing is swapped.
      const busy4 = await mk('busy4');
      const other4 = await mk('other4');
      const up4 = await post('busy4');
      assert(up4.status === 200, `busy4's first request: ${up4.status} ${up4.text.slice(0, 200)}`);
      const answer4 = post('busy4', { hold_ms: 2500 });
      await sleep(300);
      // A streaming client: its response is already open (the heartbeat), and
      // whatever is written to it after it has gone must go nowhere quietly.
      await askAndLeave('other4', 500, { stream: true }); // asks for a swap, and leaves 1.7 s before the answer ends
      await sleep(800);                 // the wait looks every 250 ms; the answer has 0.9 s still to run
      const quick = await post('busy4');
      assert(quick.status === 200 && quick.ms < 600,
        `4b: 0.8 s after the only client waiting for a swap left, a request for the running model took ${quick.ms} ms — the abandoned swap is still waiting, and still owns the model`);
      const r4 = await answer4;
      assert(r4.status === 200, `4b: the answer in flight: ${r4.status} ${r4.text.slice(0, 200)}`);
      await sleep(700); // room for a swap, if one was going to happen
      assert(runsOf(other4) === 0 && stateOf(busy4) === 'running',
        `4b: a swap was made for a client that had left: ${runsOf(other4)} launch(es) of its model, the model that was running is "${stateOf(busy4)}"`);
      assert(lastRow('other4').status === 499, `4b: the request is logged as a hang-up (499), got ${lastRow('other4').status}`);
      ok(`4b. a client that left while its swap waited for an answer: the wait ended with it (the next request took ${quick.ms} ms), nothing was swapped, the log says 499`);

      await clear();

      // Left while queued behind somebody else's swap: when its turn comes,
      // nothing is stopped and nothing is loaded. The swap ahead of it is one
      // that fails — no answer is in flight when the turn comes, so it is not
      // the wait above that notices the client is gone.
      setSetting('proxy_queue_max_s', '2');
      const never4 = await mk('never4', { how: ['--ready-after', 'never'] });
      const third4 = await mk('third4');
      const holder = post('never4'); // the swap ahead of it: 2 s, then a 503
      await isLoading(never4);
      await askAndLeave('third4', 500);
      const rh = await holder;
      assert(rh.status === 503, `4c: the swap ahead of it: ${rh.status} ${rh.text.slice(0, 200)}`);
      await sleep(700);
      assert(runsOf(third4) === 0 && stateOf(never4) === 'loading',
        `4c: a swap was made for a client that left while it queued: ${runsOf(third4)} launch(es) of its model, the model before it is "${stateOf(never4)}"`);
      assert(lastRow('third4').status === 499, `4c: the request is logged as a hang-up (499), got ${lastRow('third4').status}`);
      ok('4c. a client that left while it queued behind another swap: its turn stops nothing and loads nothing, the log says 499');

      // The same, queued for a model that is still loading when its turn
      // comes: the turn is given up at once and logged as the hang-up it is.
      // It is not spent waiting on that load until the bound, to be logged
      // as a timeout with the queue held behind it.
      const never4d = await mk('never4d', { how: ['--ready-after', 'never'] });
      const first4d = post('never4d'); // its turn: 2 s, then a 503 — and the model goes on loading
      await isLoading(never4d);
      await askAndLeave('never4d', 300); // queued behind it for the same model, and gone
      const r4d = await first4d;
      assert(r4d.status === 503, `4d: the request ahead of it: ${r4d.status} ${r4d.text.slice(0, 200)}`);
      const rows4d = () => getDb().prepare("SELECT status FROM proxy_requests WHERE route = 'never4d' ORDER BY id").all().map((r) => r.status);
      await waitFor(() => rows4d().length === 2, { timeoutMs: 4000, everyMs: 50, what: 'the row of the request whose client left' });
      assert(JSON.stringify(rows4d()) === '[503,499]',
        `4d: a client that left while queued for a model still loading must be logged as a hang-up when its turn comes, not waited on: the log says ${JSON.stringify(rows4d())}`);
      ok('4d. a client that left while queued for a model that is still loading: its turn is given up at once, the log says 499');
      setSetting('proxy_queue_max_s', '120');
      await clear();
    }

    // A raw client for the two legs below: `onResponse` gets the response as
    // it arrives, before anything reads it.
    const rawPost = (route, standin, onResponse) => {
      // No route: a request with no model field, which falls through to the one running model.
      const payload = Buffer.from(JSON.stringify({ ...(route ? { model: route } : {}), standin, messages: [{ role: 'user', content: 'hi' }] }));
      const creq = http.request({
        host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      }, onResponse);
      creq.end(payload);
      return creq;
    };

    // --- 5. a client that stops reading does not make the proxy hold the answer ---
    // Every chunk from the model was written to the client whether or not the
    // client was taking them: for one that had stalled, the whole answer
    // piled up in Sindri's memory.
    {
      const MB = 128;
      const bigsrv = await mk('bigsrv');
      const upBig = await post('bigsrv');
      assert(upBig.status === 200, `bigsrv's first request: ${upBig.status} ${upBig.text.slice(0, 200)}`);
      let cres = null;
      let failed = null;
      const ended = new Promise((resolve) => {
        const creq = rawPost('bigsrv', { big_mb: MB }, (r) => {
          cres = r; // nothing reads it yet: the client has stalled
          r.on('end', resolve);
          r.on('error', (e) => { failed = e; resolve(); });
        });
        creq.on('error', (e) => { failed = e; resolve(); });
      });
      await waitFor(() => cres || failed, { timeoutMs: 5000, everyMs: 25, what: 'the big answer to start' });
      assert(!failed, `5: the big request failed before it began: ${failed && failed.message}`);
      // What the model's server has been able to send, once that stops growing.
      let sent = -1;
      await waitFor(async () => {
        const now = (await standinStats(bigsrv)).sent;
        const level = now === sent;
        sent = now;
        return level;
      }, { timeoutMs: 15_000, everyMs: 400, what: 'the stand-in to stop sending (it is still being read from)' });
      const sentMb = Math.round(sent / 1048576);
      assert(sent < (MB / 4) * 1048576,
        `5: with the client not reading, the model's server got ${sentMb} MB of ${MB} out — the proxy took the answer into its own memory`);
      // The client reads again: every byte arrives, in order.
      const hash = crypto.createHash('sha256');
      let bytes = 0;
      cres.on('data', (c) => { bytes += c.length; hash.update(c); });
      await ended;
      const fin = await standinStats(bigsrv);
      assert(!failed && bytes === MB * 1048576 && hash.digest('hex') === fin.sha256,
        `5: after the stall the client must get the whole answer: ${bytes} bytes of ${MB * 1048576}${failed ? `, ${failed.message}` : ''}, the hashes ${fin.sha256 ? 'differ' : 'cannot be compared (the server never finished)'}`);
      ok(`5. a client that stops reading holds the model's server back (${sentMb} MB of ${MB} sent while it stalled), and gets every byte when it reads again`);
      await clear();
    }

    // 5b to 5e. A client that takes nothing for two minutes while bytes wait
    // for it counts as one that has left (2026-12-16). Its answer
    // used to stay in flight for as long as its connection was open, and every
    // swap waits for the answers in flight: one frozen app held the queue
    // until somebody stopped the model by hand. The limit is 2 s here.
    {
      const LIMIT_MS = 2000;
      // A client that takes nothing until it is told to. `take(bytes)` reads
      // up to that many of what has arrived; `rest` reads to the end.
      const stalledClient = async (route, standin) => {
        const c = { res: null, error: null, bytes: 0, hash: crypto.createHash('sha256'), at: Date.now() };
        const creq = rawPost(route, standin, (r) => { c.res = r; r.on('error', (e) => { c.error = e; }); });
        creq.on('error', (e) => { c.error = e; });
        await waitFor(() => c.res || c.error, { timeoutMs: 5000, everyMs: 25, what: `${route}'s answer to start` });
        assert(!c.error, `${route}'s answer failed before it began: ${c.error && c.error.message}`);
        const got = (b) => { c.bytes += b.length; c.hash.update(b); };
        c.take = (want) => {
          for (let left = want; left > 0;) {
            const b = c.res.read(Math.min(left, c.res.readableLength || left));
            if (!b) return;
            left -= b.length;
            got(b);
          }
        };
        c.rest = () => new Promise((resolve) => {
          c.res.on('end', resolve).on('error', resolve).on('close', resolve);
          c.res.on('data', got);
        });
        c.leave = () => creq.destroy();
        return c;
      };
      const whole = async (p, c, mb, leg) => {
        const { sha256 } = await standinStats(p);
        assert(!c.error && c.bytes === mb * 1048576 && c.hash.digest('hex') === sha256,
          `${leg}: the client must get the whole answer: ${c.bytes} bytes of ${mb * 1048576}${c.error ? `, ${c.error.message}` : ''}, the hashes ${sha256 ? 'differ' : 'cannot be compared (the server never finished)'}`);
      };
      const inFlightOf = (p) => { const r = proxy.statusPayload().resident.find((x) => x.profileId === p.id); return r ? r.inFlight : 0; };

      setSetting('proxy_client_stall_s', String(LIMIT_MS / 1000));
      const frozen5 = await mk('frozen5');
      await mk('next5');
      assert((await post('frozen5')).status === 200, '5b: frozen5 did not answer');
      const frozen = await stalledClient('frozen5', { big_mb: 128 });
      let cutAfter = null;
      const cutSeen = waitFor(() => lastRow('frozen5').status === 499, { timeoutMs: 9000, everyMs: 25, what: 'the frozen client to be dropped' })
        .then(() => { cutAfter = Date.now() - frozen.at; }, () => {});
      const next = await Promise.race([post('next5'), sleep(9000)]);
      assert(next, `5b: 9 s on, with a limit of ${LIMIT_MS} ms, a request for another model still waits for an app that takes nothing (${inFlightOf(frozen5)} answer in flight on "${stateOf(frozen5)}" frozen5)`);
      assert(next.status === 200, `5b: the request behind the frozen app: ${next.status} ${next.text.slice(0, 200)}`);
      await cutSeen;
      assert(cutAfter != null && cutAfter >= LIMIT_MS, `5b: the frozen app is logged as a hang-up (499) once ${LIMIT_MS} ms are over, not before: ${cutAfter == null ? `the log says ${lastRow('frozen5').status}` : `${cutAfter} ms`}`);
      frozen.leave();
      ok(`5b. an app that takes nothing for the limit (${LIMIT_MS} ms) is dropped after ${cutAfter} ms, logged 499, and the swap behind it is served`);
      await clear();

      // Slow is not frozen: something is taken every 700 ms, for three limits.
      const slow5 = await mk('slow5');
      assert((await post('slow5')).status === 200, '5c: slow5 did not answer');
      const slow = await stalledClient('slow5', { big_mb: 32 });
      while (Date.now() - slow.at < LIMIT_MS * 3) { await sleep(700); slow.take(1048576); }
      assert(inFlightOf(slow5) === 1 && !slow.error, `5c: a client that takes 1 MB every 700 ms was dropped (limit ${LIMIT_MS} ms): ${slow.error ? slow.error.message : `${inFlightOf(slow5)} in flight`}`);
      const takenSlowly = Math.round(slow.bytes / 1048576);
      await slow.rest();
      await whole(slow5, slow, 32, '5c');
      ok(`5c. a client that takes a little now and then is not dropped (${takenSlowly} MB over ${LIMIT_MS * 3} ms), and gets every byte`);

      // Nor is a client that has nothing to take: the model is silent for
      // longer than the limit in the middle of its answer, and the client has
      // read all there was.
      const quiet = await stalledClient('slow5', { big_mb: 32, pause_ms: LIMIT_MS * 2 });
      await quiet.rest();
      assert(!quiet.error, `5d: a client that had read all there was got cut off while the model was silent: ${quiet.error && quiet.error.message}, after ${Date.now() - quiet.at} ms`);
      assert(Date.now() - quiet.at >= LIMIT_MS * 2, '5d: the stand-in did not pause');
      await whole(slow5, quiet, 32, '5d');
      ok(`5d. a model that is silent for ${LIMIT_MS * 2} ms in the middle of an answer does not cost its client the answer`);

      // 0 = never. So is a number so large that Node's timers cannot hold it:
      // they turn one over 24.8 days into 1 ms.
      for (const never of ['0', '999999999']) {
        setSetting('proxy_client_stall_s', never);
        const held = await stalledClient('slow5', { big_mb: 128 });
        await sleep(1500);
        assert(inFlightOf(slow5) === 1 && !held.error, `5e: with the limit at ${never}, a stalled client was dropped: ${held.error ? held.error.message : 'nothing in flight'}`);
        held.leave();
        await waitFor(() => inFlightOf(slow5) === 0, { timeoutMs: 5000, everyMs: 25, what: 'the stalled client to be gone' });
      }
      setSetting('proxy_client_stall_s', '120');
      ok('5e. with the limit at 0, or at a number no timer can hold, a stalled client is left alone');
      await clear();
    }

    // --- 6. a server that dies in the middle of an answer that is not a stream ---
    // The proxy had already passed the headers on, so it could not send an
    // error — and sent nothing, and left the response open: the client waited
    // for the rest of the body until its own timeout.
    {
      const cutsrv = await mk('cutsrv');
      const upCut = await post('cutsrv');
      assert(upCut.status === 200, `cutsrv's first request: ${upCut.status} ${upCut.text.slice(0, 200)}`);
      // The same server reached three ways: by its route, by a request with
      // no model field, and as the target of an external route.
      assert(proxy.saveExternal({ route: 'ext-cut', baseUrl: `http://127.0.0.1:${runOf(cutsrv).port}` }).ok, 'the external route was not saved');
      const cutVia = (route) => {
        const t = Date.now();
        return new Promise((resolve) => {
          const creq = rawPost(route, { cut_after: 200 }, (r) => {
            let n = 0;
            const say = (how) => resolve({ how, status: r.statusCode, bytes: n, ms: Date.now() - t });
            r.on('data', (c) => { n += c.length; });
            r.on('end', () => say('whole'));
            r.on('error', () => say('cut'));
            r.on('close', () => say('cut'));
          });
          creq.on('error', (e) => resolve({ how: 'cut', bytes: 0, ms: Date.now() - t, error: e.message }));
          setTimeout(() => { resolve({ how: 'open', ms: Date.now() - t }); creq.destroy(); }, 5000);
        });
      };
      const took = [];
      for (const [what, route] of [['by its route', 'cutsrv'], ['with no model field', null], ['through an external route', 'ext-cut']]) {
        const outcome = await cutVia(route);
        assert(outcome.how === 'cut' && outcome.ms < 3000,
          `6: asked ${what}, the model's server died 200 bytes into a 1000-byte answer; the client's response must be cut, and at once: ${JSON.stringify(outcome)}`);
        took.push(`${what} ${outcome.ms} ms`);
      }
      assert(lastRow('cutsrv').status === 502 && lastRow('ext-cut').status === 502, `6: the requests are logged 502, got ${lastRow('cutsrv').status} and ${lastRow('ext-cut').status}`);
      ok(`6. a server that dies in the middle of a JSON answer: the client's response is cut, not left open (${took.join(', ')})`);
      await clear();
    }

    // --- 7. a model the proxy loaded and never served is idle-unloaded like any other ---
    // The idle clock started with the first request served. A model loaded
    // for a request that gave up had no clock at all, and stayed for good.
    {
      setSetting('proxy_queue_max_s', '1');
      setSetting('proxy_idle_unload_min', String(1.5 / 60)); // 1.5 s
      const late7 = await mk('late7', { how: ['--ready-after', '2500'] });
      const gaveUp = await post('late7'); // out of time 1 s in; its model is ready 1.5 s later, for nobody
      assert(gaveUp.status === 503 && /timed out waiting for the model to load/.test(gaveUp.text), `7: the request that gave up: ${gaveUp.status} ${gaveUp.text.slice(0, 200)}`);
      // Not "wait until it is running, then until it is stopped": it is
      // running for less than one tick of the sweeper, and a look every 25 ms
      // can miss that. The run's row says both things afterwards — a load
      // time, so it did become ready; and why it was stopped.
      const run7 = runOf(late7).runId;
      const row7 = () => getDb().prepare('SELECT status, stop_reason, started_at, ended_at, load_time_ms FROM runs WHERE id = ?').get(run7);
      const idled = await waitFor(() => row7().stop_reason === 'proxy-idle' && row7().ended_at, { // the reason is written at the stop, the end once the process is gone
        timeoutMs: 9000, everyMs: 100, what: 'the idle unload' }).catch(() => false);
      assert(idled, `7: a model loaded for a request that gave up was not idle-unloaded: 9 s on, with an idle limit of 1.5 s and a 2.5 s load, it is "${stateOf(late7)}" (${JSON.stringify(row7())})`);
      assert(row7().load_time_ms != null, `7: the model was stopped before it had finished loading — a load is not idleness: ${JSON.stringify(row7())}`);
      // Idle is counted from when it was ready, not from its launch: this
      // load (2.5 s) is longer than the idle limit (1.5 s), and a clock that
      // started at the launch has run out before the model can serve anyone
      // — the retry of the request that gave up would find it unloaded, load
      // it again, and give up again.
      const readyFor = Date.parse(row7().ended_at) - (Date.parse(row7().started_at) + row7().load_time_ms);
      assert(readyFor >= 1400,
        `7: the model was idle-unloaded ${readyFor} ms after it became ready; the idle limit is 1500 ms — its load time was counted as idleness (${JSON.stringify(row7())})`);
      ok(`7. a model the proxy loaded for a request that gave up is idle-unloaded, ${readyFor} ms after it became ready (limit 1500; loaded in ${row7().load_time_ms} ms, never served)`);
      setSetting('proxy_idle_unload_min', '0');
      setSetting('proxy_queue_max_s', '120');
      await clear();
    }

    // --- 8. a request that runs out of time says what is going on ----------------
    // The load goes on without it, for as long as its files take to read
    // (B15). The app got "timed out waiting for the model to load" and nothing
    // else said that the model was on its way.
    {
      setSetting('proxy_queue_max_s', '1');
      notices.length = 0;
      const slow8 = await mk('slow8', { how: ['--ready-after', '3500'] });
      const [a, b] = await Promise.all([post('slow8'), post('slow8')]);
      assert(a.status === 503 && b.status === 503 && stateOf(slow8) === 'loading', `8a: ${a.status} ${b.status}, the model is "${stateOf(slow8)}"`);
      const msg = a.json.error.message;
      assert(/still loading/.test(msg) && /up to 5 min/.test(msg) && /waited 1s/.test(msg) && /Ask again/.test(msg),
        `8a: the app's error does not say that the load goes on, for how long it may, how long this request waited and what to do: "${msg}"`);
      await waitFor(() => notices.length > 0, { timeoutMs: 1000, everyMs: 25, what: '8a: a notice that the model is still loading' });
      const [first] = notices;
      assert(/"p5-slow8" is still loading/.test(first.title) && /waited 1s/.test(first.content) && /up to 5 min/.test(first.content), `8a: ${said()}`);
      // Two requests gave up on this load: it is told once, and once more at its end.
      await isRunning(slow8);
      await waitFor(() => notices.length > 1, { timeoutMs: 1000, everyMs: 25, what: '8a: a notice that the model is ready' });
      await sleep(300);
      assert(notices.length === 2 && /"p5-slow8" is ready/.test(notices[1].title) && /took [34]s to load/.test(notices[1].content), `8a: ${said()}`);
      const again = await post('slow8');
      assert(again.status === 200 && notices.length === 2, `8a: asked again: ${again.status}, ${said()}`);
      ok(`8a. a request that gave up on a load: the app's error says the load goes on, Windows says it once and again when it is ready — ${first.title}: ${first.content} / ${notices[1].title}: ${notices[1].content}`);
      await clear();

      // The load then fails: whoever was told to try again is told that too.
      notices.length = 0;
      await mk('dies8', { how: ['--ready-after', 'never', '--die-after', '2500'] });
      const d = await post('dies8');
      assert(d.status === 503 && /still loading/.test(d.text), `8b: ${d.status} ${d.text.slice(0, 200)}`);
      await waitFor(() => notices.length > 1, { timeoutMs: 4000, everyMs: 25, what: '8b: a notice that the model did not load' });
      assert(/"p5-dies8" did not load/.test(notices[1].title) && /Servers page/.test(notices[1].content), `8b: ${said()}`);
      ok(`8b. a load that fails after a request gave up on it: ${notices[1].title} — ${notices[1].content}`);
      await clear();

      // Nothing is said of a load somebody stopped, or to an app that has left.
      notices.length = 0;
      const stop8 = await mk('stop8', { how: ['--ready-after', 'never'] });
      await post('stop8');
      assert(notices.length === 1, `8c: ${said()}`);
      await supervisor.stopRun(runOf(stop8).runId, 'user-stop');
      await sleep(500);
      assert(notices.length === 1, `8c: a load stopped by hand was announced: ${said()}`);
      await clear();
      notices.length = 0;
      const left8 = await mk('left8', { how: ['--ready-after', '2500'] });
      await askAndLeave('left8', 300);
      await isRunning(left8);
      await sleep(300);
      assert(!notices.length, `8c: nobody was waiting any more, and it said ${said()}`);
      ok('8c. a load stopped by hand and a client that has left are not announced');
      await clear();

      // Of a load that a PROGRAM stopped, something is said
      // (2026-12-16): the first notice promised "try again when it is ready",
      // and that load never will be. Four ways a program can stop one. None of
      // the apps named is this gate's to choose: it is whatever Windows calls
      // the process that asked.
      const announced = async (route) => {
        notices.length = 0;
        const p = await mk(route, { how: ['--ready-after', 'never'] });
        const r = await post(route);
        assert(r.status === 503 && notices.length === 1 && /is still loading/.test(notices[0].title), `8g ${route}: ${r.status}, ${said()}`);
        return p;
      };
      const toldOfStop = async (route, why) => {
        await waitFor(() => notices.length > 1, { timeoutMs: 2000, everyMs: 25, what: `8g: a notice that "${route}" was stopped before it was ready` });
        await sleep(200);
        const [, n] = notices;
        assert(notices.length === 2 && n.title === `"p5-${route}" was stopped before it was ready` && why.test(n.content) && /can ask for it again/.test(n.content) && /Nothing has failed/.test(n.content),
          `8g ${route}: ${said()}`);
        return n.content;
      };
      setSetting('proxy_queue_max_s', '1');
      await announced('swapped8');
      await mk('takes8');
      const takes = await post('takes8');
      assert(takes.status === 200, `8g: the model that took the card: ${takes.status} ${takes.text.slice(0, 200)}`);
      const bySwap = await toldOfStop('swapped8', /"p5-takes8".*again\.$/);
      await clear();

      await announced('unloaded8');
      const un = await httpJson(port, '/api/v0/unload', { method: 'POST', body: { all: true }, ...FRESH });
      assert(un.status === 200 && un.json.unloaded.length === 1, `8g: the unload: ${un.status} ${un.text.slice(0, 200)}`);
      const byUnload = await toldOfStop('unloaded8', /asked Sindri to unload it/);
      await clear();

      await announced('held8');
      const hold8 = await httpJson(port, '/api/v0/hold', { method: 'POST', body: { reason: 'p5-gate' }, ...FRESH });
      assert(hold8.status === 200 && hold8.json.held === true, `8g: the hold: ${hold8.status} ${hold8.text.slice(0, 200)}`);
      const byHold = await toldOfStop('held8', /p5-gate.*released.*again after that\.$/);
      await httpJson(port, '/api/v0/release', { method: 'POST', ...FRESH });
      await clear();

      await announced('swept8');
      const prior = await residency.takeSnapshot({ stopReason: 'sweep-snapshot' });
      const bySweep = await toldOfStop('swept8', /sweep.*again after that\.$/);
      proxy.setConfig({ enabled: prior.proxyEnabled === '1' });
      await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'the proxy to listen again' });
      ok(`8g. a load that was announced and then stopped by a program is told too — swap: ${bySwap} / unload: ${byUnload} / hold: ${byHold} / sweep: ${bySweep}`);

      // The same launch over it from a person's click (the editor, the Servers
      // page, the tray) was asked about first: they know.
      await announced('clicked8');
      const over8 = await mk('over8');
      const click = await supervisor.startProfile(over8.id, { stopActive: true });
      assert(click.ok && stateOf({ id: over8.id }) !== 'none', `8g: the click: ${JSON.stringify(click)}`);
      await sleep(500);
      assert(notices.length === 1, `8g: a person's own launch over a loading model was announced: ${said()}`);
      ok('8g. ... and one stopped by a person launching something else is not');
      await clear();

      // A request that first waited out an answer waited longer than the bound,
      // and is not told that this was the longest Sindri holds one.
      setSetting('proxy_queue_max_s', '1');
      await mk('talks8');
      await mk('after8', { how: ['--ready-after', 'never'] });
      assert((await post('talks8')).status === 200, '8f: talks8 did not answer');
      const talk = post('talks8', { hold_ms: 3000 });
      await sleep(300);
      const after = await post('after8');
      await talk;
      const said8 = after.json.error.message;
      assert(after.status === 503 && after.ms > 3000 && /waited 4s/.test(said8) && /holds one for 1s, not counting/.test(said8) && !/the longest/.test(said8),
        `8f: a request that waited 2.7 s for an answer and 1 s for its load: after ${after.ms} ms, "${said8}"`);
      ok(`8f. a wait that was longer than the bound is told as it was: ${said8}`);
      await clear();

      // Out of time before its turn: the error and the notice say what it waited for.
      setSetting('proxy_queue_max_s', '2');
      const block8 = await mk('block8', { how: ['--ready-after', 'never'] });
      await mk('turn8');
      const blocker = post('block8');
      await isLoading(block8);
      setSetting('proxy_queue_max_s', '1');
      notices.length = 0;
      const [t1, t2] = await Promise.all([post('turn8'), post('turn8')]);
      await blocker;
      assert(t1.status === 503 && t2.status === 503 && /its turn/.test(t1.text) && /nothing was loaded for this request/.test(t1.text), `8d: ${t1.status} ${t1.text.slice(0, 300)}`);
      const turn = notices.filter((n) => /"p5-turn8" was not loaded/.test(n.title));
      assert(turn.length === 1 && /other models were loaded first/.test(turn[0].content), `8d: two requests, one notice: ${said()}`);
      ok(`8d. out of time before its turn: ${turn[0].title} — ${turn[0].content}`);
      await clear();

      // A notice that cannot be shown takes no answer with it.
      const keep = tray.notify;
      tray.notify = () => { throw new Error('p5: no notification area'); };
      await mk('mute8', { how: ['--ready-after', '2000'] });
      const m = await post('mute8');
      tray.notify = keep;
      assert(m.status === 503 && /still loading/.test(m.text), `8e: ${m.status} ${m.text.slice(0, 200)}`);
      ok('8e. a notice that cannot be shown does not stand in the way of the answer');
      setSetting('proxy_queue_max_s', '120');
      await clear();
    }

    await supervisor.stopAll('smoke-done');
    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    try { require('../src/main/supervisor').stopAll('smoke-fail'); } catch { }
    fail(e.stack || String(e));
  }
});
