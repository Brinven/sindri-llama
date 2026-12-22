'use strict';
// M0 gate: app scaffold boots headless, DB file created with all tables.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert } = require('./_smoke-helpers');

setupSmokeEnv('M0');

app.whenReady().then(() => {
  try {
    const { getDb, getSetting, setSetting } = require('../src/main/db');
    const db = getDb();

    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`).all().map((r) => r.name);
    for (const t of ['builds', 'flag_registry', 'profiles', 'runs', 'models', 'settings']) {
      assert(tables.includes(t), `missing table ${t} (have: ${tables.join(', ')})`);
    }
    ok('schema tables');

    assert(db.pragma('journal_mode', { simple: true }) === 'wal', 'WAL not enabled');
    assert(db.pragma('foreign_keys', { simple: true }) === 1, 'foreign keys not enabled');
    ok('pragmas (WAL, FK)');

    setSetting('smoke_test', 'value1');
    assert(getSetting('smoke_test') === 'value1', 'settings round-trip failed');
    ok('settings round-trip');

    // profiles.order_json column present (supervision needs it)
    const cols = db.prepare(`PRAGMA table_info(profiles)`).all().map((c) => c.name);
    assert(cols.includes('order_json'), 'profiles.order_json missing');
    const runCols = db.prepare(`PRAGMA table_info(runs)`).all().map((c) => c.name);
    for (const c of ['status', 'pid', 'pid_ctime', 'stop_reason', 'failure_mode', 'restart_of']) {
      assert(runCols.includes(c), `runs.${c} missing`);
    }
    ok('supervision columns');

    assert(cols.includes('build_version_authored'), 'profiles.build_version_authored missing (schema v6)');
    assert(cols.includes('companion'), 'profiles.companion missing (schema v13)');
    const reqCols = db.prepare(`PRAGMA table_info(proxy_requests)`).all().map((c) => c.name);
    for (const c of ['caller', 'caller_pid', 'caller_detail']) {
      assert(reqCols.includes(c), `proxy_requests.${c} missing (schema v14)`);
    }
    const tsIndex = db.prepare("SELECT name FROM pragma_index_list('proxy_requests')").all().some((i) => {
      const on = db.prepare('SELECT name FROM pragma_index_info(?)').all(i.name).map((c) => c.name);
      return on.length === 1 && on[0] === 'ts';
    });
    assert(tsIndex, 'proxy_requests has no index on ts (schema v15)');
    assert(db.pragma('user_version', { simple: true }) === 15, `schema version is ${db.pragma('user_version', { simple: true })}, expected 15`);
    ok('provenance column');

    // Category lock (2026-07-27): profiles.build_id_authored was declared
    // REFERENCES builds(id) with NO delete action, so SQLite's default
    // (NO ACTION) blocked every build removal that had profiles authored
    // against it — and the renderer swallowed the throw, so the button just
    // did nothing. Any FK into a table the app actually deletes rows from has
    // to say what happens to the child row. (runs.restart_of is knowingly
    // exempt: nothing in the app ever deletes a run.)
    const deletedFrom = ['builds', 'profiles'];
    const fkOffenders = [];
    for (const t of tables) {
      for (const fk of db.prepare(`PRAGMA foreign_key_list(${t})`).all()) {
        if (deletedFrom.includes(fk.table) && fk.on_delete === 'NO ACTION') {
          fkOffenders.push(`${t}.${fk.from} -> ${fk.table}.${fk.to}`);
        }
      }
    }
    assert(fkOffenders.length === 0,
      `FK with no ON DELETE action into a table rows get deleted from: ${fkOffenders.join(', ')}`);
    ok('every FK into builds/profiles declares an ON DELETE action');

    // Native alert()/confirm() regression lock (2026-07-23): after the modal
    // closes, Windows text fields ignore typing until the window is blurred and
    // refocused (bit the profile-name box live). All renderer dialogs must go
    // through api.app.alert/confirm — main-process showMessageBox via IPC.
    const fs = require('node:fs');
    const path = require('node:path');
    const offenders = [];
    (function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(jsx?|tsx?)$/.test(ent.name)) {
          const m = fs.readFileSync(p, 'utf8').match(/(?<![.\w])(alert|confirm)\s*\(/);
          if (m) offenders.push(`${ent.name}: ${m[0].trim()}`);
        }
      }
    })(path.join(__dirname, '..', 'src', 'renderer'));
    assert(offenders.length === 0,
      `bare alert()/confirm() in renderer (breaks typing on Windows — use api.app.*): ${offenders.join(', ')}`);
    ok('no native alert()/confirm() in renderer');

    // Bridge parity (session 8, 2026-09-06; session 2 ran this once as a
    // scratch script). The preload's `invoke('x')` and `on('x')` are the whole
    // renderer-facing surface: every invoke must have exactly one main
    // `handle('x')`, every `on` at least one main `send('x')`, and the other
    // way round — a method with no handler rejects at runtime, a push with no
    // listener is a silent no-op. Channels are `<namespace>:<entity>:<action>`
    // with the namespace equal to the preload key (camelCase in the bridge,
    // kebab-case on the wire: chatTemplate <-> chat-template:). CLAUDE.md §8.
    const mainDir = path.join(__dirname, '..', 'src', 'main');
    const preload = fs.readFileSync(path.join(mainDir, 'preload.js'), 'utf8');
    const invokes = new Map(); // channel -> preload key
    const listens = new Map();
    let ns = null;
    for (const line of preload.split('\n')) {
      const open = line.match(/^ {2}(\w+): \{/);
      if (open) ns = open[1];
      for (const m of line.matchAll(/\b(invoke|on)\('([^']+)'\)/g)) {
        (m[1] === 'invoke' ? invokes : listens).set(m[2], ns);
      }
    }
    const handles = new Map(); // channel -> how many handle() calls
    const sends = new Set();
    for (const f of fs.readdirSync(mainDir)) {
      if (!f.endsWith('.js') || f === 'preload.js') continue;
      const src = fs.readFileSync(path.join(mainDir, f), 'utf8');
      // proxy.js imports ipc-handle's `handle` as `ipcHandle` (it has an HTTP
      // handle of its own); both spellings are the same registration.
      for (const m of src.matchAll(/\b(?:handle|ipcHandle)\('([^']+)'/g)) handles.set(m[1], (handles.get(m[1]) || 0) + 1);
      for (const m of src.matchAll(/\bsend\('([^']+)'/g)) sends.add(m[1]);
    }
    const kebab = (s) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
    const shape = /^[a-z][a-z-]*(:[a-z][a-z-]*){1,2}$/;
    const problems = [];
    for (const [ch, key] of invokes) {
      if (!handles.has(ch)) problems.push(`preload invoke ${ch} has no main handle`);
      else if (handles.get(ch) !== 1) problems.push(`${ch} is handled ${handles.get(ch)} times`);
      if (!shape.test(ch)) problems.push(`${ch} is not <namespace>:<entity>:<action>`);
      if (ch.split(':')[0] !== kebab(key)) problems.push(`${ch} sits under preload key ${key}`);
    }
    for (const [ch, key] of listens) {
      if (!sends.has(ch)) problems.push(`preload on ${ch} has no main send`);
      if (!shape.test(ch)) problems.push(`${ch} is not <namespace>:<event>`);
      if (ch.split(':')[0] !== kebab(key)) problems.push(`${ch} sits under preload key ${key}`);
    }
    for (const ch of handles.keys()) if (!invokes.has(ch)) problems.push(`main handle ${ch} has no preload invoke`);
    for (const ch of sends) if (!listens.has(ch)) problems.push(`main send ${ch} has no preload listener`);
    assert(invokes.size > 50 && listens.size > 5, `bridge scan found ${invokes.size} invokes / ${listens.size} listeners — the preload parse is broken`);
    assert(problems.length === 0, `bridge parity: ${problems.join('; ')}`);
    ok(`bridge parity: ${invokes.size} invoke channels, ${listens.size} push channels, every name in shape`);

    // Every licence goes along with what ships (3.5.8). Sindri is MIT, and MIT
    // asks for one thing: its text is in every copy. React, Tailwind and the
    // rest are built into the pages, where the bundler drops their notices, so
    // electron-builder.yml puts each package's licence file beside the exe. It
    // passes over a `from` that is not there without failing the build, which is
    // why the files are looked at here.
    const root = path.join(__dirname, '..');
    const readJson = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
    const pkg = readJson('package.json');
    const lock = readJson('package-lock.json').packages;
    const builder = require('js-yaml').load(fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8'));
    const beside = (builder.extraFiles || []).map((e) => `${e.from} -> ${e.to}`);
    assert(pkg.license === 'MIT' && lock[''].license === 'MIT', `package.json says ${pkg.license}, the lockfile ${lock[''].license}`);
    assert(/^MIT License\n/.test(fs.readFileSync(path.join(root, 'LICENSE'), 'utf8')), 'LICENSE is not the MIT text');
    assert(beside.includes('LICENSE -> LICENSE.txt'), 'the installer does not ship Sindri\'s own LICENSE');
    // What ships: the runtime dependencies, what the pages import by name, and
    // what those need in turn.
    const inApp = new Set(Object.keys(pkg.dependencies));
    for (const ent of fs.readdirSync(path.join(root, 'src', 'renderer'), { recursive: true })) {
      if (!/\.(jsx?|css)$/.test(ent)) continue;
      for (const m of fs.readFileSync(path.join(root, 'src', 'renderer', ent), 'utf8').matchAll(/(?:\bfrom|@?\bimport)\s*\(?['"]((?:@[\w.-]+\/)?[\w][\w.-]*)/g)) inApp.add(m[1]);
    }
    for (const name of inApp) for (const dep of Object.keys(lock[`node_modules/${name}`]?.dependencies || {})) inApp.add(dep);
    const known = ['argparse', 'better-sqlite3', 'js-yaml', 'koffi', 'node-addon-api', 'react', 'react-dom', 'scheduler', 'tailwindcss'];
    assert(known.every((n) => inApp.has(n)), `the scan of what ships is broken, it found: ${[...inApp].join(', ')}`);
    const bare = [...inApp].filter((name) => {
      const dir = path.join(root, 'node_modules', name);
      const file = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => /^licen[cs]e(\.\w+)?$/i.test(f));
      return !file || !beside.includes(`node_modules/${name}/${file} -> licenses/${name.replace('/', '-')}.txt`);
    });
    assert(bare.length === 0, `shipped without its licence (extraFiles in electron-builder.yml): ${bare.join(', ')}`);
    ok(`licences: Sindri's own and those of the ${inApp.size} packages in the app ship beside the exe`);

    // Nothing the app says sends anyone to a document they do not have (3.5.8):
    // the PRD, CLAUDE.md, the lessons and the task files are not public. Three
    // texts did. Comments may cite them, so whole comment lines are passed over;
    // a citation after code on the same line reads as a text, and is moved.
    const cites = [];
    const PRIVATE_DOC = /\bPRD\b|CLAUDE\.md|\blessons?(?:\.md| #)|\btasks\//;
    for (const ent of [...fs.readdirSync(path.join(root, 'src'), { recursive: true }).map((f) => path.join('src', f)), path.join('resources', 'flag-overlay.json')]) {
      if (!/\.(jsx?|html|json)$/.test(ent)) continue;
      fs.readFileSync(path.join(root, ent), 'utf8').split('\n').forEach((line, i) => {
        if (PRIVATE_DOC.test(line) && !/^\s*(?:\/\/|\*|\/\*|\{\/\*)/.test(line)) cites.push(`${ent}:${i + 1}`);
      });
    }
    assert(cites.length === 0, `a text in the app cites a document that is not public: ${cites.join(', ')}`);
    ok('no text in the app cites a document that is not public');

    // Electron checks spelling unless told not to, and for a language Windows has
    // no speller for it fetches a dictionary from Google when the window opens,
    // with no click (seen 2026-12-17: a start with --lang=bg). Only a session
    // with no languages keeps it from that: `spellcheck: false` on the window and
    // setSpellCheckerEnabled(false) both still fetched. This holds the line in
    // its place; what the built app asks for is tools/net-check.js's to say.
    const windows = fs.readdirSync(mainDir).filter((f) => f.endsWith('.js'))
      .filter((f) => /new BrowserWindow\(/.test(fs.readFileSync(path.join(mainDir, f), 'utf8')));
    assert(windows.join() === 'index.js', `a window is made in ${windows.join(', ')}: it needs the spell checker line too`);
    const making = /\nfunction createWindow\(\) \{([\s\S]*?)new BrowserWindow\(/.exec(fs.readFileSync(path.join(mainDir, 'index.js'), 'utf8'));
    assert(making && /^ {2}session\.defaultSession\.setSpellCheckerLanguages\(\[\]\);$/m.test(making[1]), 'the window opens with the spell checker on, which can fetch a dictionary from Google');
    ok('the spell checker has no languages before a window opens, so it fetches no dictionary');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
