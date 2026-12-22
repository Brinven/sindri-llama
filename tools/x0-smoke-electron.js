'use strict';
// X0 gate (PRD §9.6): external_routes CRUD, /v1/models merge, LM-shim rows.
// External route listed and MARKED external; declared-only fields render;
// unknown state reads `unknown`, never invented; a LAN target is refused while
// the gate setting is off and excluded from the route table if the setting is
// flipped back off after a save; a profile's claim on a route name wins.
const { app } = require('electron');
const path = require('node:path');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, requireBuild } = require('./_smoke-helpers');
const { freePort, httpJson, waitFor } = require('./_proxy-smoke-helpers');

setupSmokeEnv('X0');

app.whenReady().then(async () => {
  try {
    const { getDb, setSetting } = require('../src/main/db');
    getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const proxy = require('../src/main/proxy');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);
    const fakeModel = makeTestGguf(path.join(app.getPath('userData'), 'models', 'x0.gguf'), {});
    await profiles.saveProfile({
      name: 'Alpha Serve', buildId: build.id,
      args: { '--model': fakeModel, '--ctx-size': '512' },
      order: null, boolAliases: {}, unrecognized: [],
      restartOnCrash: false, proxyEnabled: true, proxyRoute: 'alpha',
    });

    // --- save + slug + declared fields ---
    const r1 = proxy.saveExternal({
      route: 'FreeToken 35B', baseUrl: 'http://127.0.0.1:59901',
      declaredType: 'llm', quant: 'NVFP4', ctx: 32768, note: 'WSL engine',
    });
    assert(r1.ok, `save failed: ${JSON.stringify(r1)}`);
    let listed = proxy.listExternal();
    assert(listed.length === 1 && listed[0].route === 'freetoken-35b',
      `slugged route wrong: ${JSON.stringify(listed)}`);
    assert(listed[0].local === true && listed[0].blocked === false && listed[0].probe === null,
      `fresh row shape wrong: ${JSON.stringify(listed[0])}`);
    ok('save + slug (freetoken-35b) + declared fields stored');

    // --- validation: bad URL, LAN refusal naming the setting ---
    assert(proxy.saveExternal({ route: 'x', baseUrl: 'not a url' }).reason === 'bad-url', 'bad URL accepted');
    const lan = proxy.saveExternal({ route: 'mac-lms', baseUrl: 'http://192.168.1.20:1234' });
    assert(lan.ok === false && lan.reason === 'lan-disabled' && /proxy_allow_lan_targets/.test(lan.detail),
      `LAN refusal wrong: ${JSON.stringify(lan)}`);
    ok('bad URL refused; LAN target refused, refusal names the setting (XR-2)');

    // --- LAN gate flip: accepted while on, EXCLUDED from routing when off again ---
    setSetting('proxy_allow_lan_targets', '1');
    const lan2 = proxy.saveExternal({ route: 'mac-lms', baseUrl: 'http://192.168.1.20:1234' });
    assert(lan2.ok, `LAN save with gate on failed: ${JSON.stringify(lan2)}`);
    assert(proxy.routeTable().routes.has('mac-lms'), 'LAN route missing while gate on');
    setSetting('proxy_allow_lan_targets', '0');
    assert(!proxy.routeTable().routes.has('mac-lms'), 'LAN route still served after gate turned OFF');
    const macRow = proxy.listExternal().find((e) => e.route === 'mac-lms');
    assert(macRow && macRow.blocked === true, 'blocked LAN row not surfaced');
    ok('LAN gate: served while on, excluded + surfaced as blocked when off again');

    // --- collisions: profile claim wins; duplicate external refused ---
    const c1 = proxy.saveExternal({ route: 'alpha', baseUrl: 'http://127.0.0.1:59902' });
    assert(c1.ok === false && c1.reason === 'route-taken' && /Alpha Serve/.test(c1.detail),
      `profile collision not refused: ${JSON.stringify(c1)}`);
    const c2 = proxy.saveExternal({ route: 'freetoken-35b', baseUrl: 'http://127.0.0.1:59903' });
    assert(c2.ok === false && c2.reason === 'route-taken', 'duplicate external accepted');
    ok('collisions refused: profile claim wins, external unique');

    // --- route table merge, marked external ---
    const { routes } = proxy.routeTable();
    assert(routes.has('alpha') && routes.has('freetoken-35b'), `merge wrong: ${[...routes.keys()].join(',')}`);
    const ext = routes.get('freetoken-35b');
    assert(ext.external === true && ext.baseUrl === 'http://127.0.0.1:59901/', `external entry wrong: ${JSON.stringify(ext)}`);
    assert(!routes.get('alpha').external, 'profile route marked external');
    ok('route table merges externals, marked, profiles untouched');

    // --- HTTP surfaces ---
    const port = await freePort(4685);
    proxy.setConfig({ enabled: true, port });
    await waitFor(() => proxy.statusPayload().listening, { timeoutMs: 5000, what: 'proxy listening' });
    const v1 = await httpJson(port, '/v1/models');
    const owned = Object.fromEntries(v1.json.data.map((m) => [m.id, m.owned_by]));
    assert(owned['freetoken-35b'] === 'external' && owned.alpha === 'sindri', `owned_by wrong: ${JSON.stringify(owned)}`);
    const v0 = await httpJson(port, '/api/v0/models');
    const row = v0.json.data.find((m) => m.id === 'freetoken-35b');
    assert(row && row.publisher === 'external' && row.state === 'unknown' && row.quantization === 'NVFP4'
      && row.max_context_length === 32768 && row.compatibility_type === null && row.type === 'llm',
      `shim row wrong: ${JSON.stringify(row)}`);
    ok('/v1/models marks external; shim row: declared fields, state unknown, nothing invented');

    // --- unload: cannot touch what Sindri does not own (XR-3) ---
    const un1 = await httpJson(port, '/api/v0/unload', { method: 'POST', body: { model: 'freetoken-35b' } });
    assert(un1.status === 200 && un1.json.ok && un1.json.unloaded.length === 0
      && un1.json.skipped.length === 1 && un1.json.skipped[0].reason === 'external',
      `named external unload wrong: ${un1.text}`);
    const un2 = await httpJson(port, '/api/v0/unload', { method: 'POST' });
    assert(un2.status === 200 && un2.json.ok
      && un2.json.skipped.some((s) => s.route === 'freetoken-35b' && s.reason === 'external'),
      `unload-all should name the external it cannot touch: ${un2.text}`);
    ok('unload skips external routes with reason (named + all)');

    // --- edit (disable) + remove ---
    const r2 = proxy.saveExternal({
      id: r1.id, route: 'freetoken-35b', baseUrl: 'http://127.0.0.1:59904',
      declaredType: 'llm', quant: 'NVFP4', ctx: 32768, enabled: false,
    });
    assert(r2.ok, `edit failed: ${JSON.stringify(r2)}`);
    listed = proxy.listExternal().find((e) => e.route === 'freetoken-35b');
    assert(listed.enabled === false && !proxy.routeTable().routes.has('freetoken-35b'),
      'disabled external still routed');
    assert(proxy.removeExternal(r1.id).ok, 'remove failed');
    assert(!proxy.listExternal().some((e) => e.route === 'freetoken-35b'), 'removed row still listed');
    ok('edit persists, disabled excluded from routing, remove works');

    proxy.setConfig({ enabled: false });
    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
