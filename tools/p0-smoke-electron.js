'use strict';
// P0 gate: front-port server — settings toggle, /health, /v1/models from
// opted-in profiles. Two opted-in profiles both listed; a port conflict fails
// LOUDLY (status.error), never a silent shift to another port.
const { app } = require('electron');
const net = require('node:net');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, sleep, requireBuild } = require('./_smoke-helpers');
const { freePort, httpJson, waitFor } = require('./_proxy-smoke-helpers');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

setupSmokeEnv('P0');

app.whenReady().then(async () => {
  try {
    const { getDb } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const proxy = require('../src/main/proxy');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const fakeModel = makeTestGguf(path.join(app.getPath('userData'), 'models', 'p0.gguf'), {});
    const mk = (name, extra) => profiles.saveProfile({
      name, buildId: build.id,
      args: { '--model': fakeModel, '--ctx-size': '512' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, ...extra,
    });
    await mk('Alpha Serve', {
      proxyEnabled: true, proxyRoute: 'alpha',
      // vision profile: carries --mmproj so the /api/v0/models shim marks it vlm
      args: { '--model': fakeModel, '--ctx-size': '512', '--mmproj': fakeModel },
    });
    await mk('Beta Serve!! 27B', { proxyEnabled: true });
    await mk('Not Served', { proxyEnabled: false });
    const mkEmbed = () => mk('Embed Serve', {
      proxyEnabled: true, proxyRoute: 'embed', companion: true,
      args: { '--model': fakeModel, '--embedding': true, '--mmproj': fakeModel },
    });

    // --- routes resolve: explicit route + slugged name; disabled excluded ---
    const { routes, conflicts } = proxy.routeTable();
    assert(routes.size === 2, `expected 2 routes, got ${routes.size}`);
    assert(routes.has('alpha'), 'explicit route "alpha" missing');
    assert(routes.has('beta-serve-27b'), `slugged route missing: ${[...routes.keys()].join(',')}`);
    assert(conflicts.length === 0, 'phantom conflict');
    ok('route table: explicit + slug, disabled excluded');

    // --- conflict detection: second claim on "alpha" reported, not renamed ---
    await mk('Alpha Imposter', { proxyEnabled: true, proxyRoute: 'alpha' });
    const rt2 = proxy.routeTable();
    assert(rt2.routes.size === 2 && rt2.conflicts.length === 1 && rt2.conflicts[0].route === 'alpha',
      `conflict not reported: ${JSON.stringify(rt2.conflicts)}`);
    ok('route conflict reported, first claim wins');

    // --- bind conflict is LOUD ---
    const busyPort = await freePort(4681);
    const squatter = net.createServer();
    await new Promise((r) => squatter.listen(busyPort, '127.0.0.1', r));
    proxy.setConfig({ enabled: true, port: busyPort });
    await waitFor(() => proxy.statusPayload().error, { timeoutMs: 5000, what: 'bind error' });
    const stErr = proxy.statusPayload();
    assert(!stErr.listening && /already in use/.test(stErr.error), `bind failure not loud: ${JSON.stringify(stErr.error)}`);
    ok('port conflict fails loudly (no silent shift)');
    squatter.close();

    // --- healthy start: /health + /v1/models ---
    const port = await freePort(busyPort + 1);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });
    const health = await httpJson(port, '/health');
    assert(health.status === 200 && health.json.status === 'ok' && health.json.routes === 2,
      `health wrong: ${health.text}`);
    const models = await httpJson(port, '/v1/models');
    const ids = (models.json.data || []).map((m) => m.id).sort();
    assert(models.status === 200 && ids.join(',') === 'alpha,beta-serve-27b', `models wrong: ${models.text}`);
    ok(`/health + /v1/models on :${port} (${ids.join(', ')})`);

    // --- LM Studio-native shim: /api/v0/models (2026-07-21) ---
    // Apps built against LM Studio sniff vision from type === 'vlm' here;
    // a 404 made every Sindri route read as text-only.
    const v0 = await httpJson(port, '/api/v0/models');
    assert(v0.status === 200 && (v0.json.data || []).length === 2, `api/v0 wrong: ${v0.text}`);
    const byId = Object.fromEntries(v0.json.data.map((m) => [m.id, m]));
    assert(byId.alpha && byId.alpha.type === 'vlm', `alpha should be vlm: ${JSON.stringify(byId.alpha)}`);
    assert(byId['beta-serve-27b'] && byId['beta-serve-27b'].type === 'llm', 'beta should be llm');
    assert(byId.alpha.state === 'not-loaded' && byId.alpha.max_context_length === 512,
      `alpha shim fields wrong: ${JSON.stringify(byId.alpha)}`);
    ok('/api/v0/models shim (vlm from --mmproj, state, ctx)');

    // An embedding profile is LM Studio's third type, even with an mmproj: a
    // client that picks a chat model from this list must not be handed it.
    {
      const e = await mkEmbed();
      const v1 = await httpJson(port, '/api/v0/models');
      const row = (v1.json.data || []).find((m) => m.id === 'embed');
      assert(row && row.type === 'embeddings', `embedding profile should read type embeddings: ${JSON.stringify(row)}`);
      const t = proxy.routeTable().routes.get('embed');
      assert(t && t.embedding === true && t.companion === true, `route table lost embedding/companion: ${JSON.stringify(t)}`);
      const spelled = await mk('Embed Other Spelling', { proxyEnabled: true, proxyRoute: 'embed2', args: { '--model': fakeModel, '--embeddings': true } });
      assert(proxy.routeTable().routes.get('embed2').embedding === true, 'the --embeddings spelling was not read as an embedding profile');
      profiles.deleteProfile(e.id);
      profiles.deleteProfile(spelled.id);
      ok('/api/v0/models: an embedding profile reads type embeddings (either flag spelling)');
    }

    // --- the request log keeps 90 days (3.5.4, C11) ---
    // It never lost a row, and was 91 of the
    // database's 123 MB after five months. Looked at with the first request
    // after a start and then once a day — Sindri sits in the tray for weeks.
    {
      const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
      const add = (route, days) => getDb().prepare(
        "INSERT INTO proxy_requests (route, ts, method, path, status, swap_ms, caller) VALUES (?, ?, 'POST', '/v1/x', 200, 5, 'an app')").run(route, daysAgo(days));
      const left = () => getDb().prepare("SELECT route FROM proxy_requests WHERE route LIKE 'c11-%' ORDER BY route").all().map((r) => r.route).join(' ');
      const ask = () => httpJson(port, '/api/v0/unload', { method: 'POST' });
      const logged = () => getDb().prepare("SELECT COUNT(*) n FROM proxy_requests WHERE route = '(unload)'").get().n;
      assert(logged() === 0, 'a request was logged before this leg: "the first one after a start" is not what it tests');
      add('c11-a-91', 91);
      add('c11-b-89', 89);
      assert((await ask()).status === 200 && logged() === 1, 'the unload was not answered and logged');
      assert(left() === 'c11-b-89', `after the first request the log holds: ${left()}`);
      // The same day: not looked at again. A day later it is.
      add('c11-c-95', 95);
      add('c11-d-80', 80);
      await ask();
      assert(left() === 'c11-b-89 c11-c-95 c11-d-80', `the log is read through with every request: ${left()}`);
      const realNow = Date.now;
      Date.now = () => realNow() + 25 * 3_600_000;
      try { await ask(); } finally { Date.now = realNow; }
      assert(left() === 'c11-d-80', `25 hours on, the log holds: ${left()}`); // b is 90 days and an hour old by then
      // What the Servers page shows is all there.
      const p = proxy.callersPayload();
      assert(p.recentLoads.some((r) => r.route === 'c11-d-80') && p.byCaller.some((r) => r.route === '(unload)'), `the Callers panel lost something: ${JSON.stringify(p).slice(0, 400)}`);
      // A delete that fails takes neither the answer nor the row with it.
      add('c11-e-99', 99);
      getDb().exec("CREATE TRIGGER c11_no BEFORE DELETE ON proxy_requests BEGIN SELECT RAISE(ABORT, 'c11: the disk is full'); END");
      const before = logged();
      Date.now = () => realNow() + 50 * 3_600_000;
      let r;
      try { r = await ask(); } finally { Date.now = realNow; getDb().exec('DROP TRIGGER c11_no'); }
      assert(r.status === 200 && logged() === before + 1, `the prune failed and took the request's row or answer along: ${r.status}, ${logged() - before} row(s)`);
      getDb().prepare("DELETE FROM proxy_requests WHERE route LIKE 'c11-%'").run();
      ok('the request log keeps 90 days: looked at with the first request and once a day, the Callers panel keeps what it shows, a delete that fails stops nothing');
    }

    // --- who called (2026-10-11): the client's PID from its end of the connection ---
    // Field report: a route was loaded every ten minutes and the rollup could
    // not say by whom. An unload with nothing resident is the cheapest request
    // the proxy logs, so it carries the proof.
    {
      const callerMod = require('../src/main/caller');
      const lastRow = () => getDb().prepare("SELECT * FROM proxy_requests WHERE route = '(unload)' ORDER BY id DESC LIMIT 1").get();

      const own = await httpJson(port, '/api/v0/unload', { method: 'POST' });
      assert(own.status === 200, `unload answered ${own.status}: ${own.text}`);
      const mine = lastRow();
      assert(mine && mine.caller_pid === process.pid, `the gate's own request was attributed to pid ${mine && mine.caller_pid}, expected ${process.pid}`);
      assert(mine.caller === 'Sindri', `own-process caller reads "${mine.caller}"`);

      // A second process: a different PID, its exe at once, its command line
      // once the slow lookup lands — the row is corrected in place.
      const script = path.join(app.getPath('userData'), 'p0-client.js');
      fs.writeFileSync(script, [
        "const http = require('node:http');",
        `const req = http.request({ host: '127.0.0.1', port: ${port}, path: '/api/v0/unload', method: 'POST' }, (res) => { res.resume(); });`,
        'req.end();',
        'setTimeout(() => process.exit(0), 6000);', // outlive the command-line lookup
      ].join('\n'));
      const before = mine.id;
      const child = spawn(process.execPath, [script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'ignore' });
      try {
        await waitFor(() => lastRow().id > before, { timeoutMs: 8000, what: "the child's request row" });
        const first = lastRow();
        assert(first.caller_pid === child.pid && first.caller_pid !== process.pid, `child request attributed to pid ${first.caller_pid}, expected ${child.pid}`);
        assert(/electron\.exe$/i.test(JSON.parse(first.caller_detail).exe || ''), `exe not recorded at arrival: ${first.caller_detail}`);
        await waitFor(() => (JSON.parse(lastRow().caller_detail).cmdline || '').includes('p0-client.js'),
          { timeoutMs: 15000, what: "the child's command line reaching its row" });
        const settled = lastRow();
        assert(settled.id === first.id, 'the correction wrote a second row instead of updating the first');
        const agg = proxy.callersPayload();
        const hit = agg.byCaller.find((r) => r.caller === settled.caller && r.route === '(unload)');
        assert(hit && hit.n >= 1 && hit.detail && hit.detail.pid === child.pid, `callers payload has no row for "${settled.caller}": ${JSON.stringify(agg.byCaller)}`);
        ok(`caller recorded: own request -> pid ${process.pid} "Sindri"; child -> pid ${child.pid} "${settled.caller}" (${JSON.parse(settled.caller_detail).how}), command line stored`);
      } finally {
        child.kill();
      }

      // The label, case by case, with the disk stubbed.
      const repo = (root) => (p) => p.toLowerCase() === `${root}\\.git`.toLowerCase();
      const label = (facts, exists = () => false) => callerMod.deriveLabel(facts, exists).label;
      const pm2Launcher = 'node C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\pm2\\lib\\ProcessContainerFork.js';
      const cases = [
        ['a PM2 service is its PM2 name', label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: pm2Launcher, pm2Name: 'notes-api' }), 'notes-api'],
        ["PM2's launcher alone names nothing", label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: pm2Launcher }), 'node'],
        ['an Electron app is the folder holding node_modules', label({ exe: 'D:\\Apps\\PhotoDesk\\node_modules\\electron\\dist\\electron.exe' }), 'PhotoDesk'],
        ['a venv python is the folder holding the venv', label({ exe: 'C:\\Python311\\python.exe', cmdline: 'D:\\Apps\\VoiceApp\\.venv\\Scripts\\python.exe app.py' }), 'VoiceApp'],
        ['a script is its repo root', label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: 'node "D:\\Apps\\Notes\\scripts\\smoke.mjs"' }, repo('D:\\Apps\\Notes')), 'Notes'],
        ['a relative script falls back to what started it', label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: 'node server.js', parentCmdline: 'C:\\WINDOWS\\system32\\cmd.exe /c D:\\Apps\\Relay\\start.bat' }, repo('D:\\Apps\\Relay')), 'Relay'],
        ['nothing to go on stays the process name', label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: 'node server.js' }), 'node'],
        ['a global CLI is its package', label({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmdline: 'node C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\some-cli\\bin\\run.js' }), 'some-cli'],
        ['a container relay says so', label({ exe: 'C:\\Program Files\\Docker\\Docker\\resources\\com.docker.backend.exe' }), 'a Docker container'],
        ['a browser carries its page', label({ exe: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', origin: 'http://localhost:3000' }), 'chrome — localhost:3000'],
        ['any other program is its exe name', label({ exe: 'C:\\Program Files\\LM Studio\\LM Studio.exe' }), 'LM Studio'],
        ['a process that is already gone is unknown', label({ pid: 4 }), 'unknown'],
      ];
      for (const [what, got, want] of cases) assert(got === want, `label: ${what} — got "${got}", expected "${want}"`);
      // A home folder with a stray .git is not a project.
      const home = require('node:os').homedir();
      assert(callerMod.projectOf(path.join(home, 'scratch', 'x.js'), repo(home)) === null, 'the home folder was read as a project');

      // PM2 leaves old <name>-<id>.pid files behind: the newest naming the PID wins.
      const pidDir = path.join(app.getPath('userData'), 'p0-pm2-pids');
      fs.mkdirSync(pidDir, { recursive: true });
      fs.writeFileSync(path.join(pidDir, 'old-name-3.pid'), '4242');
      fs.writeFileSync(path.join(pidDir, 'my-app-7.pid'), '4242');
      fs.writeFileSync(path.join(pidDir, 'other-1.pid'), '99');
      fs.utimesSync(path.join(pidDir, 'old-name-3.pid'), new Date(Date.now() - 86400_000), new Date(Date.now() - 86400_000));
      assert(callerMod.pm2NameForPid(4242, pidDir) === 'my-app', `PM2 name wrong: ${callerMod.pm2NameForPid(4242, pidDir)}`);
      assert(callerMod.pm2NameForPid(1, pidDir) === null, 'a PID no file names got a PM2 name');
      ok(`caller label: ${cases.length} cases, home-folder guard, PM2 pid files (newest wins)`);
    }

    // --- the model field is read whatever the Content-Type says (3.5.1) ---
    // `curl -d` and Invoke-RestMethod send JSON as form data. Until 3.5.1 such
    // a request lost its model name and went to whichever model was loaded.
    {
      const named = '{"model":"no-such-route","messages":[{"role":"user","content":"hi"}]}';
      const bom = String.fromCharCode(0xFEFF);
      for (const [what, opts] of [
        ['sent as text/plain', { raw: named }],
        ['sent as form data', { raw: named, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }],
        ['with a byte-order mark and leading space', { raw: `${bom}  ${named}`, headers: { 'Content-Type': 'application/json' } }],
      ]) {
        const r = await httpJson(port, '/v1/chat/completions', { method: 'POST', ...opts });
        assert(r.status === 404 && /no Sindri route named "no-such-route"/.test(r.json.error.message),
          `a JSON body ${what} lost its model field: ${r.status} ${r.text.slice(0, 200)}`);
      }
      const notJson = await httpJson(port, '/v1/chat/completions', { method: 'POST', raw: 'model=alpha&x=1' });
      assert(notJson.status !== 404, `a form body was read as JSON: ${notJson.status} ${notJson.text.slice(0, 200)}`);
      ok('a JSON body names its route as text/plain, as form data and behind a byte-order mark');
    }

    // --- who may call (3.5.1, request-gate.js) ---
    // A web page on another site, or a name that is not this PC, is refused
    // before its body is read. Everything a local app sends is not.
    {
      const gate = require('../src/main/request-gate');
      const { setSetting } = require('../src/main/db');
      const local = `127.0.0.1:${port}`;
      const rq = (method, headers) => ({ method, headers });
      const none = () => [];
      // [who, request, refused as]
      const table = [
        ['curl or an SDK: no Origin, a local Host', rq('POST', { host: local }), null],
        ['localhost in capitals with no port', rq('GET', { host: 'LocalHost' }), null],
        ['the IPv6 loopback', rq('GET', { host: `[::1]:${port}` }), null],
        ['a Docker container', rq('POST', { host: `host.docker.internal:${port}` }), null],
        ['a container using the host\'s address', rq('POST', { host: `192.168.65.254:${port}` }), null],
        ['an IPv4-mapped loopback', rq('GET', { host: `[::ffff:127.0.0.1]:${port}` }), null],
        ['another loopback address', rq('GET', { host: '127.0.0.2' }), null],
        ['HTTP/1.0 with no Host', rq('GET', {}), null],
        ['a page on this PC, another port', rq('POST', { host: local, origin: 'http://localhost:3000' }), null],
        ['the proxy opened in a browser tab', rq('POST', { host: local, origin: `http://${local}` }), null],
        ['a same-site fetch', rq('POST', { host: local, 'sec-fetch-site': 'same-site' }), null],
        ['a link clicked on another site', rq('GET', { host: local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), null],
        ['a page on another site', rq('POST', { host: local, origin: 'https://example.com' }), 'origin'],
        ['a sandboxed frame', rq('POST', { host: local, origin: 'null' }), 'origin'],
        ['a file:// page', rq('POST', { host: local, origin: 'file://' }), 'origin'],
        ['a browser extension', rq('POST', { host: local, origin: 'chrome-extension://abcdefghijklmnop' }), 'origin'],
        ['an origin that starts like localhost', rq('POST', { host: local, origin: 'http://localhost.example.com' }), 'origin'],
        ['an origin that starts like 127.0.0.1', rq('POST', { host: local, origin: `http://127.0.0.1.example.com:${port}` }), 'origin'],
        ['an origin with a name before an @', rq('POST', { host: local, origin: 'http://127.0.0.1@example.com' }), 'origin'],
        ['DNS rebinding: the page sends its own domain', rq('POST', { host: `evil.example.com:${port}` }), 'host'],
        ['a Host that starts like 127.0.0.1', rq('GET', { host: '127.0.0.1.example.com' }), 'host'],
        ['a Host with an @ in it', rq('GET', { host: 'example.com:80@127.0.0.1' }), 'host'],
        ['a Host with a trailing dot', rq('GET', { host: `localhost.:${port}` }), 'host'],
        ['a Host with a name after the port', rq('GET', { host: `127.0.0.1:${port}.example.com` }), 'host'],
        ['a Host with the local name before an @', rq('GET', { host: '127.0.0.1:80@example.com' }), 'host'],
        ['an <img> tag on another site', rq('GET', { host: local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }), 'cross-site'],
        ['a cross-site POST with no Origin', rq('POST', { host: local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), 'cross-site'],
      ];
      for (const [who, req, want] of table) {
        const got = gate.check(req, none);
        assert((got ? got.why : null) === want, `gate: ${who} -> ${got ? got.why : 'allowed'}, expected ${want || 'allowed'}`);
        if (got) assert(got.message.startsWith('refused: ') && got.message.length < 500, `gate: ${who} has no usable message`);
      }
      const widened = (key) => (key === gate.SETTING_ORIGINS ? ['https://chat.example.com'] : ['sindri.lan']);
      assert(gate.check(rq('POST', { host: 'Sindri.LAN:4610' }), widened) === null, 'gate: a host named in the setting was refused');
      assert(gate.check(rq('POST', { host: local, origin: 'https://chat.example.com' }), widened) === null, 'gate: an origin named in the setting was refused');
      assert(gate.check(rq('POST', { host: local, origin: 'https://example.com' }), widened).why === 'origin', 'gate: the setting let another origin in');
      const star = () => ['*'];
      assert(gate.check(rq('POST', { host: 'anything.example', origin: 'https://example.com' }), star) === null, 'gate: * did not allow everything');
      assert(gate.check(rq('GET', { host: local, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }), star) === null, 'gate: * did not allow a cross-site GET');

      // The same over the wire. The first request is the one that mattered: a
      // page's "simple" POST (text/plain, no preflight) used to unload everything.
      const loggedBefore = getDb().prepare("SELECT COUNT(*) n FROM proxy_requests WHERE route = '(refused)'").get().n;
      const noCors = (r) => !Object.keys(r.headers).some((h) => h.startsWith('access-control-'));
      const refusedAs = (r) => r.status === 403 && r.json && r.json.error && r.json.error.type === 'sindri_refused';
      const page = await httpJson(port, '/api/v0/unload', { method: 'POST', raw: '{"all":true}', headers: { Origin: 'https://example.com' } });
      assert(refusedAs(page) && /example\.com/.test(page.json.error.message), `a page's unload was not refused: ${page.status} ${page.text.slice(0, 200)}`);
      assert(noCors(page), `a refusal carried a CORS header: ${JSON.stringify(page.headers)}`);
      const hold = await httpJson(port, '/api/v0/hold', { method: 'POST', raw: '{"reason":"page"}', headers: { Origin: 'https://example.com' } });
      assert(refusedAs(hold), `a page's hold was not refused: ${hold.status}`);
      assert((await httpJson(port, '/api/v0/hold')).json.held === false, 'a refused hold took the GPU');
      const preflight = await httpJson(port, '/v1/chat/completions', { method: 'OPTIONS', headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
      assert(refusedAs(preflight) && noCors(preflight), `a page's preflight was answered: ${preflight.status} ${JSON.stringify(preflight.headers)}`);
      const rebind = await httpJson(port, '/v1/models', { headers: { Host: `evil.example.com:${port}` } });
      assert(refusedAs(rebind) && /evil\.example\.com/.test(rebind.json.error.message), `a foreign Host was answered: ${rebind.status} ${rebind.text.slice(0, 200)}`);
      const img = await httpJson(port, '/health', { headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' } });
      assert(refusedAs(img), `a cross-site GET was answered: ${img.status}`);
      for (const [who, headers] of [
        ['a page on this PC', { Origin: 'http://localhost:3000' }],
        ['a Docker container', { Host: `host.docker.internal:${port}` }],
        ['a clicked link', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }],
      ]) {
        const r = await httpJson(port, '/health', { headers });
        assert(r.status === 200 && r.json.status === 'ok', `${who} was refused: ${r.status} ${r.text.slice(0, 200)}`);
      }
      // The two settings, read live.
      setSetting(gate.SETTING_ORIGINS, 'https://chat.example.com, chrome-extension://abcdefghijklmnop');
      setSetting(gate.SETTING_HOSTS, 'sindri.lan');
      try {
        assert((await httpJson(port, '/health', { headers: { Origin: 'https://chat.example.com' } })).status === 200, 'proxy_allowed_origins did not let its origin in');
        assert((await httpJson(port, '/health', { headers: { Origin: 'chrome-extension://abcdefghijklmnop' } })).status === 200, 'proxy_allowed_origins did not let the extension in');
        assert((await httpJson(port, '/health', { headers: { Host: `sindri.lan:${port}` } })).status === 200, 'proxy_allowed_hosts did not let its host in');
        assert(refusedAs(await httpJson(port, '/health', { headers: { Origin: 'https://example.com' } })), 'a setting for one origin let another in');
      } finally {
        setSetting(gate.SETTING_ORIGINS, '');
        setSetting(gate.SETTING_HOSTS, '');
      }
      assert(refusedAs(await httpJson(port, '/health', { headers: { Origin: 'https://chat.example.com' } })), 'clearing the setting did not close it');
      // Seven refusals above, three kinds: one row per kind reaches the
      // Callers panel, however often a page asks.
      const logged = getDb().prepare("SELECT status, method, path FROM proxy_requests WHERE route = '(refused)' ORDER BY id DESC LIMIT ?").all(10);
      const loggedNow = getDb().prepare("SELECT COUNT(*) n FROM proxy_requests WHERE route = '(refused)'").get().n - loggedBefore;
      assert(loggedNow === 3 && logged.slice(0, 3).every((r) => r.status === 403), `refusals logged: ${loggedNow} (want 3, one per kind): ${JSON.stringify(logged.slice(0, 5))}`);
      ok(`request gate: ${table.length} cases; a page's unload, hold and preflight refused with no CORS header; a foreign Host refused; local pages, Docker and both settings let in; ${loggedNow} rows for 7 refusals`);
    }

    // --- toggle off: port released ---
    proxy.setConfig({ enabled: false });
    await sleep(300);
    let refused = false;
    try { await httpJson(port, '/health', { timeoutMs: 1500 }); } catch { refused = true; }
    assert(refused, 'proxy still answering after disable');
    ok('disable releases the port');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
