'use strict';
// Tray gate (PRD §4.18, 3.3.0): the notification-area icon, its menu, and
// closing the window to it. The menu and the load flow are proved as pure
// functions with the supervisor injected; the icon, the Tray object and the
// hide-on-close are proved on real Electron objects (a hidden window, a real
// tray icon for the length of the gate).
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, skip } = require('./_smoke-helpers');

setupSmokeEnv('TRAY');

// Electron quits when the last window closes unless someone listens; this gate
// closes windows on purpose and must outlive them.
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const windows = [];
  let tray;
  try {
    const db = require('../src/main/db').getDb();
    const { setSetting, getSetting } = require('../src/main/db');
    const profiles = require('../src/main/profiles');
    tray = require('../src/main/tray');
    const { SETTINGS } = require('../src/main/shared/settings-keys.js');

    // --- recent profiles: by last real launch, sweeps do not count ----------
    const ids = {};
    for (const name of ['old', 'swept', 'newest', 'never-run', 'edited-last']) {
      ids[name] = (await profiles.saveProfile({ name, buildId: null, args: {} })).id;
      await sleep(5);
    }
    db.prepare("UPDATE profiles SET updated_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(ids['never-run']);
    db.prepare("UPDATE profiles SET updated_at = '2026-11-10T00:00:00.000Z' WHERE id = ?").run(ids['edited-last']);
    const sweepId = db.prepare("INSERT INTO sweeps (profile_id, knob_flag, status, started_at) VALUES (?, '--n-cpu-moe', 'done', '2026-11-15T00:00:00.000Z')").run(ids.swept).lastInsertRowid;
    const run = (name, at, sweep = null) => db.prepare("INSERT INTO runs (profile_id, started_at, status, args_json, sweep_id) VALUES (?, ?, 'stopped', '{}', ?)").run(ids[name], at, sweep);
    run('old', '2026-11-01T10:00:00.000Z');
    run('swept', '2026-11-02T10:00:00.000Z');
    run('swept', '2026-11-16T10:00:00.000Z', sweepId); // a sweep candidate last night: not use
    run('newest', '2026-11-12T10:00:00.000Z');
    const recent = tray.recentProfiles().map((p) => p.name);
    assert(recent.join() === 'newest,swept,old,edited-last,never-run', `recent order: ${recent.join()}`);
    assert(tray.recentProfiles(2).map((p) => p.name).join() === 'newest,swept', 'the list is capped');
    assert(tray.recentProfiles(4).map((p) => p.name).join() === 'newest,swept,old,edited-last', 'short history is topped up by last edit');
    ok('recent profiles: last real launch first, sweep candidates ignored, topped up by last edit');

    // --- the menu ----------------------------------------------------------
    const calls = [];
    const actions = {
      open: () => calls.push(['open']), openPage: (p) => calls.push(['openPage', p]),
      unload: (id) => calls.push(['unload', id]), unloadAll: (list) => calls.push(['unloadAll', list]),
      load: (id, name) => calls.push(['load', id, name]), quit: () => calls.push(['quit']),
    };
    const labels = (t) => t.filter((i) => i.type !== 'separator').map((i) => i.label);
    const item = (t, re) => t.find((i) => i.label && re.test(i.label));

    let t = tray.buildTemplate({ residents: [], recent: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], busy: null, held: null }, actions);
    assert(labels(t).join('|') === 'Open Sindri|Nothing loaded|Load|Quit Sindri', `idle menu: ${labels(t).join('|')}`);
    assert(item(t, /^Nothing loaded$/).enabled === false, '"Nothing loaded" is a statement, not a button');
    const loadMenu = item(t, /^Load$/);
    assert(loadMenu.enabled === true && loadMenu.submenu.filter((i) => i.label).map((i) => i.label).join('|') === 'A|B|All profiles…', 'Load lists the recent profiles, then the way to the rest');
    loadMenu.submenu[1].click();
    loadMenu.submenu.at(-1).click();
    item(t, /^Open Sindri$/).click();
    item(t, /^Quit Sindri$/).click();
    assert(JSON.stringify(calls) === JSON.stringify([['load', 2, 'B'], ['openPage', 'profiles'], ['open'], ['quit']]), `clicks reach the actions with their ids: ${JSON.stringify(calls)}`);
    calls.length = 0;

    const residents = [
      { runId: 11, profileId: 1, profileName: 'A', state: 'running', companion: false, cpuOnly: false },
      { runId: 12, profileId: 7, profileName: 'embedder', state: 'running', companion: true, cpuOnly: true },
      { runId: 13, profileId: 8, profileName: 'vision', state: 'loading', companion: true, cpuOnly: false },
    ];
    t = tray.buildTemplate({ residents, recent: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], busy: null, held: null }, actions);
    assert(item(t, /^Unload A$/) && item(t, /^Unload embedder \(companion, CPU\)$/) && item(t, /^Unload vision \(companion, loading\)$/),
      `each resident has its own Unload, tagged: ${labels(t).join('|')}`);
    assert(item(t, /^Unload all 2 on the GPU$/), 'Unload all counts what is on the card, not the CPU embedder');
    item(t, /^Unload embedder/).click();
    item(t, /^Unload all/).click();
    assert(JSON.stringify(calls) === JSON.stringify([['unload', 12], ['unloadAll', [11, 13]]]), `unload clicks: ${JSON.stringify(calls)}`);
    calls.length = 0;
    const loadWith = item(t, /^Load$/).submenu;
    assert(loadWith[0].label === 'A (loaded)' && loadWith[0].enabled === false && loadWith[1].enabled === true, 'a profile already loaded is shown as such and cannot be loaded twice');
    t = tray.buildTemplate({ residents: [residents[0]], recent: [], busy: null, held: null }, actions);
    assert(!item(t, /^Unload all/), 'one model on the card needs no "Unload all"');
    assert(item(t, /^Load$/).submenu[0].label === 'No profiles yet', 'an empty profile list says so');

    t = tray.buildTemplate({ residents, recent: [{ id: 2, name: 'B' }], busy: 'a sweep is measuring — unloading now would corrupt its measurements', held: null }, actions);
    assert(item(t, /^a sweep is measuring — load and unload are off until it ends$/), `busy line: ${labels(t).join('|')}`);
    assert(t.filter((i) => /^Unload/.test(i.label || '')).every((i) => i.enabled === false) && item(t, /^Load$/).enabled === false, 'during a sweep nothing can be loaded or unloaded from the tray');
    assert(item(t, /^Open Sindri$/).enabled !== false && item(t, /^Quit Sindri$/).enabled !== false, 'Open and Quit always work');
    t = tray.buildTemplate({ residents: [], recent: [{ id: 2, name: 'B' }], busy: null, held: { reason: 'Voice app', by: 'voice-launcher', at: 'x' } }, actions);
    assert(item(t, /^GPU held for Voice app/), `held line: ${labels(t).join('|')}`);
    ok('menu: Open / Unload each / Unload all on the GPU / Load recent / Quit; off during a sweep; says when the GPU is held');

    // --- loading from the menu --------------------------------------------
    const flow = (script) => {
      const seen = [];
      const deps = {
        startProfile: async (id, opts) => { seen.push(['start', id, !!opts.stopActive]); return script.start.shift(); },
        waitForRun: async (runId) => { seen.push(['wait', runId]); if (script.wait) throw script.wait; },
        confirm: async (msg, okLabel) => { seen.push(['confirm', msg, okLabel]); return script.confirm; },
        error: async (msg) => { seen.push(['error', msg]); },
      };
      return { seen, deps };
    };
    let f = flow({ start: [{ ok: true, runId: 5 }] });
    let r = await tray.loadProfile(3, 'C', f.deps);
    assert(r.ok && JSON.stringify(f.seen) === JSON.stringify([['start', 3, false], ['wait', 5]]), `clean load: ${JSON.stringify(f.seen)}`);

    f = flow({ start: [{ ok: false, reason: 'exclusive-conflict', active: [{ runId: 1, profileName: 'A' }] }, { ok: true, runId: 6 }], confirm: true });
    r = await tray.loadProfile(3, 'C', f.deps);
    assert(r.ok && f.seen[1][0] === 'confirm' && /Stop "A" and load "C"\?/.test(f.seen[1][1]) && JSON.stringify(f.seen[2]) === JSON.stringify(['start', 3, true]),
      `a launch that displaces a model asks first: ${JSON.stringify(f.seen)}`);
    f = flow({ start: [{ ok: false, reason: 'exclusive-conflict', active: [{ runId: 1, profileName: 'A' }] }], confirm: false });
    r = await tray.loadProfile(3, 'C', f.deps);
    assert(r.reason === 'declined' && f.seen.length === 2, 'declining the confirm launches nothing');

    f = flow({ start: [{ ok: false, reason: 'held', detail: 'the GPU is held for Voice app' }] });
    r = await tray.loadProfile(3, 'C', f.deps);
    assert(!r.ok && f.seen.at(-1)[0] === 'error' && /Could not load "C": the GPU is held for Voice app/.test(f.seen.at(-1)[1]), `a refused launch says why: ${JSON.stringify(f.seen)}`);

    f = flow({ start: [{ ok: true, runId: 7 }], wait: Object.assign(new Error('run ended'), { state: 'crashed', card: { title: 'Model file not found' } }) });
    r = await tray.loadProfile(3, 'C', f.deps);
    assert(r.reason === 'did-not-load' && /"C" did not load: Model file not found/.test(f.seen.at(-1)[1]), `a run that dies loading is reported: ${JSON.stringify(f.seen)}`);
    f = flow({ start: [{ ok: true, runId: 8 }], wait: Object.assign(new Error('stopped'), { state: 'stopped' }) });
    r = await tray.loadProfile(3, 'C', f.deps);
    assert(r.reason === 'stopped' && !f.seen.some((s) => s[0] === 'error'), 'a run the user stopped is not reported as a failure');
    ok('load from the menu: asks before displacing a model, and a refusal or a failed load is always said');

    // --- the icon ---------------------------------------------------------
    assert(fs.existsSync(tray.iconPath()), `tray icon file missing: ${tray.iconPath()}`);
    const builder = fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8');
    assert(/from: assets\/icon\/icon-small-32\.png\s+to: tray-icon\.png/.test(builder), 'the installer must ship the tray icon beside the app (extraResources)');
    const plainImg = tray.iconImage(null);
    const greenImg = tray.iconImage('running');
    const amberImg = tray.iconImage('loading');
    for (const img of [plainImg, greenImg, amberImg]) assert(!img.isEmpty() && img.getSize().width === 32 && img.getSize().height === 32, 'icon is 32x32');
    const px = (img, x, y) => { const b = img.toBitmap(); const i = (y * 32 + x) * 4; return [b[i + 2], b[i + 1], b[i], b[i + 3]]; }; // -> r,g,b,a
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 3);
    assert(near(px(greenImg, 23, 23), [0x6f, 0xbf, 0x73, 255]), `running dot is green at its centre: ${px(greenImg, 23, 23)}`);
    assert(near(px(amberImg, 23, 23), [0xe0, 0xb3, 0x4c, 255]), `loading dot is amber: ${px(amberImg, 23, 23)}`);
    assert(near(px(greenImg, 4, 4), px(plainImg, 4, 4)), 'the dot does not touch the rest of the icon');
    assert(!near(px(plainImg, 23, 23), [0x6f, 0xbf, 0x73, 255]), 'no dot when nothing is on the card');
    assert(tray.tooltipFor([]) === 'Sindri — nothing loaded', 'idle tooltip');
    assert(tray.tooltipFor([{ profileName: 'A', state: 'running' }, { profileName: 'B', state: 'loading' }, { profileName: 'gone', state: 'stopped' }]) === 'Sindri — A, B (loading)', 'tooltip names what is live');
    assert(tray.tooltipFor(Array.from({ length: 12 }, (_, i) => ({ profileName: `a-rather-long-profile-name-${i}`, state: 'running' }))).length <= 120, 'tooltip stays under the Windows limit');
    ok('icon: loads from a real file, carries a green / amber dot only when a model is on the card; tooltip names what is loaded');

    // --- close to the tray ---------------------------------------------------
    const mkWin = () => { const w = new BrowserWindow({ show: false, width: 300, height: 200 }); windows.push(w); return w; };
    let quitting = false;

    // No tray icon yet: a window must never be hidden with nothing to bring it back.
    assert(tray.shouldHideOnClose({ quitting: false }) === false, 'without a tray icon, close means close');
    const w0 = mkWin();
    tray.attachCloseToTray(w0, { isQuitting: () => quitting });
    w0.close();
    await sleep(150);
    assert(w0.isDestroyed(), 'no tray icon -> the window really closes');

    assert(tray.create({ showWindow: () => {}, navigate: () => {}, getWindow: () => null }) === true, 'the tray icon is created');
    assert(tray.create({}) === true, 'creating it twice is a no-op');
    tray.update([{ profileName: 'A', state: 'running', cpuOnly: false }]);
    tray.update([{ profileName: 'emb', state: 'running', cpuOnly: true }]);
    tray.update([]);

    assert(getSetting(SETTINGS.closeToTray, null) === null && tray.shouldHideOnClose({ quitting: false }) === true, 'close-to-tray is on by default');
    // The window is never shown and the balloon is a spy: a gate must not put
    // a window or a "Sindri is still running" balloon on the desktop.
    const w1 = mkWin();
    let hides = 0;
    let hints = 0;
    const realHide = w1.hide.bind(w1);
    w1.hide = () => { hides++; realHide(); };
    tray.attachCloseToTray(w1, { isQuitting: () => quitting, hint: () => { hints++; } });
    w1.close();
    await sleep(150);
    assert(!w1.isDestroyed() && w1.isVisible() === false && hides === 1 && hints === 1, `X hides the window; it is still there (hides ${hides}, hints ${hints})`);
    w1.close();
    await sleep(100);
    assert(!w1.isDestroyed() && hides === 2, 'and again');
    let balloons = 0;
    assert(tray.hintOnce(() => { balloons++; }) === true && tray.hintOnce(() => { balloons++; }) === false && balloons === 1 && getSetting('tray_hint_shown', '') === '1',
      'the balloon that says where the window went is shown once per install');

    setSetting(SETTINGS.closeToTray, '0');
    assert(tray.shouldHideOnClose({ quitting: false }) === false, 'the setting turns it off');
    const w2 = mkWin();
    tray.attachCloseToTray(w2, { isQuitting: () => quitting });
    w2.close();
    await sleep(150);
    assert(w2.isDestroyed(), 'with the setting off, X closes the window');

    setSetting(SETTINGS.closeToTray, '1');
    quitting = true; // the app is quitting (tray Quit, installer, shutdown)
    assert(tray.shouldHideOnClose({ quitting: true }) === false, 'a quit is never turned into a hide');
    w1.close();
    await sleep(150);
    assert(w1.isDestroyed(), 'during a quit the hidden window closes for real');
    ok('close to tray: on by default, off by the setting, never without an icon, never during a quit');

    // --- the bootstrap wires it ------------------------------------------------
    const index = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
    assert(/app\.on\('second-instance', \(\) => \{ if \(app\.isReady\(\)\) showWindow\(\); \}\)/.test(index), 'starting Sindri again must show the hidden window');
    // 3.5.4: a quit that waits for its question ("a model is in the middle of
    // an answer") is not a quit yet — with the flag set, a declined one would
    // leave an X that closes the window for good. Once allowed, the flag leads.
    assert(/app\.on\('before-quit', \(e\) => \{\s+if \(quitAllowed\(\) === 'wait'\) \{ e\.preventDefault\(\); return; \}\s+appQuitting = true;/.test(index),
      'the quit flag is set as soon as the quit is allowed, before anything else can return, and not while it waits for its question');
    assert(/attachCloseToTray\(mainWindow, \{ isQuitting: \(\) => appQuitting \}\)/.test(index), 'every window gets the close handler');
    assert(/mainWindow\.show\(\);\s+mainWindow\.focus\(\);/.test(index), 'showWindow shows a hidden window, not only a minimized one');
    ok('bootstrap: second launch shows the window, the quit flag leads before-quit');

    // --- which copy Windows is told about (3.5.4; 3.5.5, B25) ------------------
    // Windows files a notice under the app's id. The installer gives the Start
    // menu entry one, and Electron makes up another ("electron.app.Sindri")
    // unless it is told: the installed app's notices then belong to no app.
    // And Electron writes a Start menu shortcut of its own for whichever copy
    // first touches Windows notices. On 2026-12-16 that was a build folder's,
    // and a search and a taskbar pin opened it instead of the installed
    // Sindri. So only the installed copy does either.
    {
      const identity = require('../src/main/installed-copy');
      const appId = require('js-yaml').load(fs.readFileSync(path.join(__dirname, '..', 'electron-builder.yml'), 'utf8')).appId;
      assert(appId && identity.APP_ID === appId, `the app calls itself ${identity.APP_ID}, the installer ${appId}`);
      const place = path.join(app.getPath('userData'), 'copies');
      fs.rmSync(place, { recursive: true, force: true });
      const copy = (name, uninstaller) => {
        const exe = path.join(place, name, 'Sindri.exe');
        fs.mkdirSync(path.dirname(exe), { recursive: true });
        fs.writeFileSync(exe, 'stand-in');
        if (uninstaller) fs.writeFileSync(path.join(place, name, 'Uninstall Sindri.exe'), 'stand-in');
        return exe;
      };
      const installed = copy('installed', true);
      const unpacked = copy('win-unpacked', false);
      const told = [];
      const as = (isPackaged) => ({ isPackaged, setAppUserModelId: (id) => told.push(id) });
      assert(identity.isInstalledCopy(as(true), installed) === true, 'packaged, with its uninstaller beside it: the installed copy');
      assert(identity.isInstalledCopy(as(true), unpacked) === false, 'packaged, with none: a build folder');
      assert(identity.isInstalledCopy(as(false), installed) === false, 'from source: never');
      for (const [packaged, exe] of [[true, unpacked], [false, installed], [true, installed]]) identity.claimAppId(as(packaged), exe);
      assert(told.join() === appId, `only the installed copy claims the id: ${JSON.stringify(told)}`);

      // A notice. Asking Electron "is it supported" is already what makes the
      // shortcut (its GetNotificationPresenter), so nothing of it is touched.
      const asked = [];
      class Fake { constructor(o) { asked.push(o.title); } static isSupported() { asked.push('supported?'); return true; } on() {} show() { asked.push('shown'); } }
      tray.notify({ title: 'from a build folder', content: 'x' }, { installed: false, Notification: Fake });
      assert(asked.length === 0, `any other copy leaves Windows' notices alone: ${JSON.stringify(asked)}`);
      tray.notify({ title: 'installed', content: 'x' }, { installed: true, Notification: Fake });
      assert(asked.join() === 'supported?,installed,shown', `the installed one shows it: ${JSON.stringify(asked)}`);
      ok(`notices: only the installed copy uses Windows' own, under the installer's id (${appId}); any other shows a balloon`);

      // The shortcut an older build folder left behind, on real .lnk files.
      const { shell } = require('electron');
      const programs = path.join(place, 'Programs');
      fs.mkdirSync(programs, { recursive: true });
      const lnk = path.join(programs, 'Sindri.lnk');
      const CLSID = '{F351EFBC-EF60-410F-A300-446398C4ADC8}';
      const write = (over) => { fs.rmSync(lnk, { force: true }); assert(shell.writeShortcutLink(lnk, 'create', { target: unpacked, cwd: path.dirname(unpacked), appUserModelId: appId, toastActivatorClsid: CLSID, ...over }), 'the fixture shortcut was not written'); };
      const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
      const repair = (over = {}) => identity.repairShortcut({ installed: true, exe: installed, programs, ...over });

      assert(repair() === 'none' && !fs.existsSync(lnk), 'none there: none is made');
      write({});
      assert(repair({ installed: false }) === 'left' && same(shell.readShortcutLink(lnk).target, unpacked), 'a build folder repairs nothing');
      assert(repair() === 'repaired', 'one that opens another copy is repaired');
      let now = shell.readShortcutLink(lnk);
      assert(same(now.target, installed) && same(now.cwd, path.dirname(installed)), `it opens the installed one: ${JSON.stringify(now)}`);
      assert(now.appUserModelId === appId && same(now.toastActivatorClsid, CLSID), `and is still the one Windows' notices go by: ${JSON.stringify(now)}`);
      const bytes = fs.readFileSync(lnk);
      assert(repair() === 'left' && bytes.equals(fs.readFileSync(lnk)), 'one that is right is not written again');
      write({ appUserModelId: 'com.someone.else' });
      assert(repair() === 'left' && same(shell.readShortcutLink(lnk).target, unpacked), 'a shortcut of that name that is not Sindri\'s own is not touched');
      fs.writeFileSync(lnk, 'not a shortcut');
      const quiet = console.error; let said = '';
      console.error = (...a) => { said += a.join(' '); };
      let damaged; try { damaged = repair(); } finally { console.error = quiet; }
      assert(damaged === 'failed' && /shortcut/.test(said) && fs.readFileSync(lnk, 'utf8') === 'not a shortcut', `a damaged one stops nothing and is logged: ${JSON.stringify([damaged, said])}`);
      ok('a Start menu shortcut that opens another copy is put right at start; anyone else\'s is left alone');

      const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.js'), 'utf8');
      const at = main.indexOf("require('./installed-copy').claimAppId(app)");
      const ready = main.indexOf('app.whenReady()');
      assert(at > 0 && at < ready, 'the app does not claim its id before it is ready');
      assert(main.indexOf("require('./installed-copy').repairShortcut()") > ready, 'the app does not repair the shortcut at start');
    }

    // --- the uninstaller takes Electron's shortcut away (3.5.5, B25) ------------
    // Installed for all users, the uninstaller removes its own entry from the
    // all-users Start menu and never looks in the user's, where Electron put
    // the other. The macro is compiled into a program of its own and run as
    // this user; the real uninstaller includes the same file.
    {
      const { spawnSync } = require('node:child_process');
      const cache = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
      const find = (dir, depth = 0) => {
        let names; try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
        const hit = names.find((n) => n.isFile() && n.name.toLowerCase() === 'makensis.exe');
        if (hit) return path.join(dir, hit.name);
        if (depth < 4) for (const n of names) if (n.isDirectory()) { const deeper = find(path.join(dir, n.name), depth + 1); if (deeper) return deeper; }
        return null;
      };
      const makensis = find(cache);
      if (!makensis) skip('the uninstaller takes Electron\'s shortcut away', 'needs makensis.exe, which building the installer once (npm run build) fetches');
      else {
        const work = path.join(app.getPath('userData'), 'nsis');
        fs.rmSync(work, { recursive: true, force: true });
        fs.mkdirSync(work, { recursive: true });
        const name = `Sindri-smoke-${process.pid}`;
        const mine = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${name}.lnk`);
        const uninstall = (mode, updated) => {
          const out = path.join(work, `${mode}-${updated}.txt`);
          const exe = path.join(work, `${mode}-${updated}.exe`);
          const nsi = path.join(work, `${mode}-${updated}.nsi`);
          fs.writeFileSync(nsi, '\ufeff' + ['Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', `OutFile "${exe}"`, '!include LogicLib.nsh',
            '!define isUpdated \'"$updated" == "1"\'', `!define SHORTCUT_NAME "${name}"`, 'Var installMode', 'Var updated',
            `!include "${path.join(__dirname, '..', 'build', 'installer.nsh')}"`, 'Section', `StrCpy $installMode "${mode}"`, `StrCpy $updated "${updated}"`,
            `SetShellVarContext ${mode === 'all' ? 'all' : 'current'}`, '!insertmacro customUnInstall', `FileOpen $0 "${out}" w`, 'FileWrite $0 "$SMPROGRAMS"', 'FileClose $0', 'SectionEnd'].join('\r\n'));
          const built = spawnSync(makensis, ['/V2', '/WX', nsi], { encoding: 'utf8', windowsHide: true });
          assert(built.status === 0, `the macro does not compile: ${(built.stdout + built.stderr).slice(-400)}`);
          fs.writeFileSync(mine, 'stand-in');
          const ran = spawnSync(exe, [], { windowsHide: true, timeout: 30_000 });
          assert(ran.status === 0, `the macro did not run: ${ran.status} ${ran.error || ''}`);
          return { there: fs.existsSync(mine), context: fs.readFileSync(out, 'utf8') };
        };
        try {
          const all = uninstall('all', 0);
          assert(all.there === false, 'uninstalled for all users: the user\'s own shortcut goes too');
          assert(/ProgramData/i.test(all.context), `and the rest of the uninstall goes on in the all-users folders: ${all.context}`);
          assert(uninstall('all', 1).there === true, 'an update keeps it');
          const one = uninstall('CurrentUser', 0);
          assert(one.there === true && !/ProgramData/i.test(one.context), `installed for one user there is only the installer's, which it removes itself: ${JSON.stringify(one)}`);
        } finally { fs.rmSync(mine, { force: true }); }
        ok('uninstalling for all users removes the shortcut Electron made in the user\'s Start menu; an update keeps it');
      }
    }

    tray.destroy();
    for (const w of windows) if (!w.isDestroyed()) w.destroy();
    pass();
  } catch (e) {
    try { if (tray) tray.destroy(); } catch { /* best effort */ }
    for (const w of windows) { try { if (!w.isDestroyed()) w.destroy(); } catch { /* best effort */ } }
    fail(e.stack || String(e));
  }
});
