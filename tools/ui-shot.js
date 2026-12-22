'use strict';
// Dev utility: boot the real UI offscreen, drive it to the view you care about,
// capture a screenshot, dump the rendered text, and report renderer console
// errors.
//
// Why it grew (2026-08-21): it could only ever screenshot the landing page with
// the first sidebar item clicked, so every renderer change was verified by
// "it built and the gates are green" and then by hand. Two display bugs reached
// the user that way in one session — an applied sweep candidate shown as the
// winner, and a profile card headlining the wrong tok/s. Both were visible in
// the DOM and neither was reachable by any automated check.
//
//   npx electron tools/ui-shot.js [out.png] [flags]
//
//   --real-userdata        drive a COPY of the real database and overlay, made
//                          fresh in %APPDATA%\Sindri-shot (default: the
//                          Sindri-smoke one). Only the data is a copy: the model
//                          folders and the backup folder it names are the real
//                          ones, so click nothing there that deletes or saves.
//                          Run logs are not copied.
//   --page=<id>            profiles | servers | sweep | history | models | setup | overnight
//   --profile=<id|text>    select a profile by id, or by case-insensitive name match
//   --sweep=<id|latest>    open a stored sweep (implies --page=sweep)
//   --wait=<ms>            settle after each step (default 2500 initial / 900 per step)
//   --dump-text[=sel]      print the rendered text (optionally of one selector)
//   --expect="<text>"      assert the text appears; repeatable; exit 3 if any is missing
//   --seed                 build a throwaway profile first (original behaviour)
//   --click="<button text>" click the button with that (trimmed, case-insensitive)
//                          text after the page/profile steps; repeatable; a
//                          missing button is exit 4 ("New profile" reaches the
//                          editor's new-profile path, which no attribute marks)
//   --click-sel=<selector> click the first element matching the CSS selector — a
//                          row, or one button among several with the same text;
//                          a selector that matches nothing is exit 4 (3.5.2)
//   --fill=<selector>=<text> type into the first input matching the CSS selector
//                          (the Models page's search box is the only way to
//                          its file list); repeatable; a missing input is exit
//                          4. --fill, --click and --click-sel run in the order
//                          they are given (3.5.2: fills used to run first, so a
//                          field that a click opens could not be typed into).
//                          Not called --type: that is
//                          Chromium's own process-type switch, and Electron
//                          dies at startup (exit 0x80000003, no output) when
//                          it is given anything else
//   --send=<channel>=<json> push one main->renderer event (webContents.send)
//                          before the shot, to prove a preload `on()` listener
//                          and its page handler end to end; repeatable
//   --then-click="<text>"   like --click, but AFTER the --send pushes, for a
//                          button the pushes create (the Servers page's
//                          "Clear N ended", 3.3.1); repeatable
//   --dialog=<answers>     how the native dialogs the page asks for are answered:
//                          ok | ok+check | cancel, comma-separated for one after
//                          another (the last repeats). Default: cancel. No
//                          dialog is ever opened — a modal box from a headless
//                          tool would sit on screen with nobody to answer it —
//                          and each is printed as a DIALOG line (3.5.2)
//   --pick=<path>          what a folder or file picker the page opens answers
//                          with (the Models page's "Add folder…"); without it
//                          a picker is answered as cancelled. Like the message
//                          boxes, none is ever opened, and each is printed as
//                          a PICK line (3.5.3). A save dialog is answered the
//                          same way: the path is where the file goes (3.5.4)
//   --expect-dialog="<text>" assert some dialog's message or detail holds the
//                          text; repeatable; exit 3 if none does
//   --expect-dialog-count=<n> assert exactly n dialogs were asked for (0 proves
//                          that nothing prompted); exit 3 otherwise
//   --expect-js="<expr>"   assert a JavaScript expression is truthy in the page
//                          after every step — a field's value, a button's
//                          disabled state, which row is selected: what the
//                          rendered text cannot say; repeatable; exit 3
//   --fail-ipc=<channel>   make that invoke channel reject, as a handler that
//                          threw in main would, to prove the page copes;
//                          repeatable
//   --answer-ipc=<channel>=<json>
//                          that invoke channel answers with this and does
//                          nothing: a running server, an answer in flight, a
//                          stop that is only written down; repeatable. Every
//                          call to one prints an IPC line
//   --expect-ipc=<channel> an answered channel was called; repeatable; exit 3
//   --expect-no-ipc=<channel>  ... was not
//   --reject="<message>"   fire an unhandled rejection in the page before the
//                          shot (Electron's remote-method shape if the message
//                          starts with "Error invoking remote method"), to prove
//                          the ErrorToasts backstop renders it; pair with
//                          --dump-text="[data-error-toasts]" and --expect
//
// Exit codes: 0 ok · 2 renderer console errors · 3 an --expect missed · 4 a step
// could not find its target · 5 a miss or a failed step while no build is
// registered (the welcome screen, not the page — FIRST_RUN_STATE says so).
// A step that cannot find its target is a FAILURE,
// never a silently skipped step — that is how "it screenshotted something" gets
// mistaken for "it screenshotted the thing".
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { sleep } = require('./_smoke-helpers');
const { findLlamaBuilds, NO_BUILD } = require('./_smoke-env');

const argv = process.argv.slice(2);
const flag = (name) => {
  const a = argv.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return null;
  const i = a.indexOf('=');
  return i === -1 ? true : a.slice(i + 1);
};
const flagAll = (name) => argv
  .filter((x) => x.startsWith(`--${name}=`))
  .map((x) => x.slice(x.indexOf('=') + 1));

const outPath = argv.find((a) => a.endsWith('.png')) || path.join(__dirname, '..', 'ui-shot.png');
const useReal = !!flag('real-userdata');
const wantPage = flag('page');
const wantProfile = flag('profile');
const wantSweep = flag('sweep');
const dumpText = flag('dump-text'); // true, or a CSS selector to narrow the dump
const expects = flagAll('expect');
// The page actions, in the order given on the command line.
const actions = argv
  .filter((x) => x.startsWith('--click=') || x.startsWith('--click-sel=') || x.startsWith('--fill='))
  .map((x) => {
    const value = x.slice(x.indexOf('=') + 1);
    if (x.startsWith('--click-sel=')) return { kind: 'click-sel', value };
    if (x.startsWith('--click=')) return { kind: 'click', value };
    const i = value.lastIndexOf('=');
    if (i < 1) { console.error(`--fill needs <selector>=<text>: ${value}`); process.exit(2); }
    return { kind: 'fill', selector: value.slice(0, i), text: value.slice(i + 1) };
  });
const thenClicks = flagAll('then-click');
const injectReject = flag('reject');
const expectDialogs = flagAll('expect-dialog');
const expectJs = flagAll('expect-js');
const failIpc = flagAll('fail-ipc');
const answerIpc = flagAll('answer-ipc').map((s) => {
  const i = s.indexOf('=');
  if (i < 0) { console.error(`--answer-ipc needs <channel>=<json>: ${s}`); process.exit(2); }
  try { return { channel: s.slice(0, i), value: JSON.parse(s.slice(i + 1)) }; }
  catch (e) { console.error(`--answer-ipc value is not JSON (${e.message}): ${s}`); process.exit(2); }
});
const ipcCalls = [];
const expectIpc = [...flagAll('expect-ipc').map((c) => [c, true]), ...flagAll('expect-no-ipc').map((c) => [c, false])];
for (const [c] of expectIpc) {
  if (!answerIpc.some((a) => a.channel === c)) { console.error(`--expect-ipc / --expect-no-ipc: ${c} is not an --answer-ipc channel, so its calls are not seen`); process.exit(2); }
}
const expectDialogCount = flag('expect-dialog-count') == null ? null : Number(flag('expect-dialog-count'));
if (expectDialogCount != null && !Number.isInteger(expectDialogCount)) { console.error('--expect-dialog-count needs a whole number'); process.exit(2); }
const dialogAnswers = flagAll('dialog').join(',').split(',').map((s) => s.trim()).filter(Boolean);
const badAnswer = dialogAnswers.find((a) => !['ok', 'ok+check', 'cancel'].includes(a));
if (badAnswer) { console.error(`--dialog takes ok, ok+check or cancel: ${badAnswer}`); process.exit(2); }
// Every dialog main would show (app:confirm, app:confirm-option, app:alert all
// end in showMessageBox) is answered here and kept for --expect-dialog.
const dialogsSeen = [];
dialog.showMessageBox = async (...a) => {
  const opts = a.length > 1 ? a[1] : a[0];
  const answer = dialogAnswers[Math.min(dialogsSeen.length, dialogAnswers.length - 1)] || 'cancel';
  const buttons = opts.buttons || ['OK'];
  const seen = { message: opts.message || '', detail: opts.detail || '', buttons, checkboxLabel: opts.checkboxLabel || null, answered: buttons.length > 1 ? answer : 'ok' };
  dialogsSeen.push(seen);
  console.log('DIALOG ' + JSON.stringify(seen));
  const ok = answer.startsWith('ok') || buttons.length === 1;
  return { response: ok ? 0 : (opts.cancelId != null ? opts.cancelId : buttons.length - 1), checkboxChecked: answer === 'ok+check' && !!opts.checkboxLabel };
};
// A picker is answered here as well: with --pick's path, or as cancelled. One
// opened from an offscreen window would wait for a click nobody can make.
const pickPath = typeof flag('pick') === 'string' ? flag('pick') : null;
dialog.showOpenDialog = async (...a) => {
  const opts = (a.length > 1 ? a[1] : a[0]) || {};
  console.log('PICK ' + JSON.stringify({ title: opts.title || '', properties: opts.properties || [], answered: pickPath || 'cancelled' }));
  return pickPath ? { canceled: false, filePaths: [pickPath] } : { canceled: true, filePaths: [] };
};
// A save dialog is a picker too (3.5.4): --pick's path is where the file goes.
dialog.showSaveDialog = async (...a) => {
  const opts = (a.length > 1 ? a[1] : a[0]) || {};
  console.log('PICK ' + JSON.stringify({ title: opts.title || '', save: true, answered: pickPath || 'cancelled' }));
  return pickPath ? { canceled: false, filePath: pickPath } : { canceled: true, filePath: undefined };
};
const sends = flagAll('send').map((s) => {
  const i = s.indexOf('=');
  if (i < 0) { console.error(`--send needs <channel>=<json>: ${s}`); process.exit(2); }
  try { return { channel: s.slice(0, i), payload: JSON.parse(s.slice(i + 1)) }; }
  catch (e) { console.error(`--send payload is not JSON (${e.message}): ${s}`); process.exit(2); }
});
// Startup re-probes every registered build with `llama-server --version`, so a
// real profile with several builds needs far longer to settle than the seeded
// one — the fixed delay silently captured a half-loaded UI that looked like an
// empty app (2026-08-20).
const WAIT = (() => {
  const n = Number(flag('wait'));
  return Number.isFinite(n) && n > 0 ? n : null;
})();
const STEP_WAIT = WAIT ? Math.max(400, Math.round(WAIT / 3)) : 900;

if (!useReal) {
  app.setName('Sindri-smoke');
  app.setPath('userData', path.join(app.getPath('appData'), 'Sindri-smoke'));
} else {
  // MUST be explicit. Run as `electron tools/ui-shot.js` the app name is
  // "Electron", so getPath('userData') resolves to %APPDATA%\Electron — an
  // empty profile. --real-userdata then silently rendered the first-run
  // welcome screen instead of the user's data, which looks like a working
  // screenshot of a broken app rather than a broken screenshot (2026-08-20).
  //
  // A copy since schema v15 (3.5.4; the review's B21). This tool opens the
  // database as the app does, which upgrades it, and it does not take the
  // app's single-instance lock: pointed at the real one, a tree with a newer
  // schema upgraded it under the installed app, which then refuses its own
  // database at the next start.
  const real = path.join(app.getPath('appData'), 'sindri');
  const copy = path.join(app.getPath('appData'), 'Sindri-shot');
  fs.rmSync(copy, { recursive: true, force: true });
  fs.mkdirSync(copy, { recursive: true });
  const db = new (require('better-sqlite3'))(path.join(real, 'sindri.db'), { readonly: true, fileMustExist: true });
  try { db.prepare('VACUUM INTO ?').run(path.join(copy, 'sindri.db')); } finally { db.close(); }
  for (const name of ['flag-overlay.json', 'chat-templates']) {
    if (fs.existsSync(path.join(real, name))) fs.cpSync(path.join(real, name), path.join(copy, name), { recursive: true });
  }
  app.setPath('userData', copy);
}

const consoleMsgs = [];
const steps = [];
let exitCode = 0;

function note(line) { steps.push(line); console.log(line); }

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1360, height: 880, show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'out', 'preload', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      offscreen: true,
    },
  });
  win.webContents.on('console-message', (e, level, message) => {
    consoleMsgs.push({ level, message });
  });

  // The main-process side must be live for IPC to answer. This used to register
  // only ipc + supervisor, which is why the Sweep page rendered as three
  // "No handler registered for 'sweep:*'" errors and an empty panel — the one
  // page whose display bugs reached the user was the one page this tool could
  // not draw (2026-08-21).
  //
  // Reconciles and the proxy bind are suppressed: this attaches to a database
  // the running app may own, and a screenshot must not close the user's live
  // sweep as interrupted or fight it for port 4610.
  require('../src/main/db').getDb();
  require('../src/main/ipc').registerIpc(() => win);
  require('../src/main/supervisor').registerSupervisor(() => win);
  require('../src/main/proxy').registerProxy(() => win, { bind: false });
  require('../src/main/sweep').registerSweep(() => win, { reconcile: false });
  require('../src/main/queue').registerQueue(() => win, { reconcile: false });
  require('../src/main/llama-update').registerUpdater(() => win);
  require('../src/main/gpu-notices').registerGpuNotices();
  // No reconcile: against --real-userdata that would mark a download the
  // running app has in flight as paused.
  require('../src/main/model-download').registerModelDownload({ reconcile: false });
  require('../src/main/model-backup').registerModelBackup(() => win);
  require('../src/main/model-list').registerModelList(() => win);
  for (const channel of failIpc) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async () => { throw new Error(`forced failure of ${channel} (ui-shot --fail-ipc)`); });
  }

  for (const { channel, value } of answerIpc) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (e, ...args) => { ipcCalls.push(channel); console.log(`IPC ${channel} ${JSON.stringify(args)}`); return value; });
  }

  if (flag('seed')) {
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const ap = require('../src/main/arg-parser');
    const profiles = require('../src/main/profiles');
    const overlayMod = require('../src/main/overlay');
    const exe = findLlamaBuilds().current;
    if (!exe) { console.error(NO_BUILD); return app.exit(1); }
    const b = (await builds.registerBuild(exe)).build;
    const { flags } = await reg.ensureRegistry(b.id);
    const { overlay } = overlayMod.loadOverlay();
    const parsed = ap.parseString(
      'llama-server -m ornith-1.0-35b-Q4_K_M.gguf -ngl 99 --n-cpu-moe 24 -c 170000 -fa on -np 1 ' +
      '--cache-type-k q8_0 --cache-type-v q8_0 -b 2048 -ub 1024 --temp 0.6 --top-p 0.95 --top-k 20 ' +
      '--min-p 0.0 --presence-penalty 0.0 --repeat-penalty 1.0 --reasoning on',
      flags, { unrecognizedHints: overlay.unrecognizedHints });
    await profiles.saveProfile({
      name: 'ornith 35b — pasted from X', buildId: b.id,
      args: parsed.args, order: parsed.order, boolAliases: parsed.boolAliases,
      unrecognized: parsed.unrecognized,
    });
  }

  await win.loadFile(path.join(__dirname, '..', 'out', 'renderer', 'index.html'));
  await sleep(WAIT || 2500);

  // No build registered = the renderer shows the welcome screen on every page
  // but Setup (App.jsx firstRun). The gates leave the smoke userData in that
  // state, and a run against it used to end in EXPECT_MISS + NO_CONSOLE_ERRORS
  // — a page bug by every sign except the real one (lesson #43). Name it.
  const firstRun = require('../src/main/builds').listBuilds().length === 0;
  const firstRunBlocks = firstRun && (wantPage ? wantPage !== 'setup' : true)
    && !!(wantPage || wantProfile || wantSweep || actions.length || expects.length);
  if (firstRun) {
    note('FIRST_RUN no llama.cpp build is registered in this userData — every page but Setup renders the welcome screen'
      + (firstRunBlocks ? '; the steps below cannot reach their page. Use --seed (registers a build) or --real-userdata.' : ''));
  }

  const settle = () => sleep(STEP_WAIT);
  const js = (src) => win.webContents.executeJavaScript(src);

  // Click by attribute. Returns what it matched, or null — the caller decides
  // that null is fatal, so a missing target can never pass as a no-op.
  async function clickAttr(attr, value, { match = 'exact' } = {}) {
    return js(`
      (() => {
        const els = [...document.querySelectorAll('[${attr}]')];
        const want = ${JSON.stringify(String(value))}.toLowerCase();
        let el = els.find((e) => (e.getAttribute('${attr}') || '').toLowerCase() === want);
        if (!el && ${JSON.stringify(match)} === 'contains') {
          el = els.find((e) => (e.getAttribute('${attr}') || '').toLowerCase().includes(want));
        }
        if (!el) return null;
        el.click();
        return el.getAttribute('${attr}');
      })()
    `);
  }

  async function fail(code, msg) {
    note('STEP_FAILED ' + msg);
    exitCode = code;
  }

  if (flag('seed')) {
    const hit = await clickAttr('data-profile-id', '', { match: 'contains' });
    if (hit) { note('selected seeded profile ' + hit); await settle(); }
  }

  if (wantPage || wantSweep) {
    const page = wantSweep ? 'sweep' : wantPage;
    const hit = await clickAttr('data-nav', page);
    if (!hit) await fail(4, `no nav button for page "${page}"`);
    else { note('page -> ' + hit); await settle(); }
  }

  if (wantProfile && exitCode === 0) {
    // By id first (exact), then by name substring — ids are stable, names are
    // what a human remembers.
    let hit = /^\d+$/.test(String(wantProfile))
      ? await clickAttr('data-profile-id', wantProfile)
      : null;
    if (!hit) hit = await clickAttr('data-profile-name', wantProfile, { match: 'contains' });
    if (!hit) await fail(4, `no profile matching "${wantProfile}"`);
    else { note('profile -> ' + hit); await settle(); }
  }

  // Typing goes through the element's own value setter and an input event,
  // which is what a React-controlled field listens to; a <select> listens for
  // change instead (3.3.1, the Models page's sort), and React's value tracker
  // keeps the second event from firing a text field's onChange twice.
  const fillInput = async (t) => {
    const hit = await js(`
      (() => {
        const el = document.querySelector(${JSON.stringify(t.selector)});
        if (!el) return null;
        const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
        set.call(el, ${JSON.stringify(t.text)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value;
      })()
    `);
    if (hit == null) await fail(4, `no input matching "${t.selector}"`);
    else { note('typed -> ' + hit); await settle(); }
  };

  const clickButton = async (text) => {
    const hit = await js(`
      (() => {
        const want = ${JSON.stringify(String(text))}.toLowerCase();
        const el = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim().toLowerCase() === want);
        if (!el) return null;
        el.click();
        return (el.textContent || '').trim();
      })()
    `);
    if (!hit) await fail(4, `no button with text "${text}"`);
    else { note('clicked -> ' + hit); await settle(); }
  };
  const clickSelector = async (selector) => {
    const hit = await js(`
      (() => {
        const el = document.querySelector(${JSON.stringify(String(selector))});
        if (!el) return null;
        el.click();
        return el.tagName.toLowerCase();
      })()
    `);
    if (!hit) await fail(4, `nothing matches the selector "${selector}"`);
    else { note(`clicked -> ${selector} (<${hit}>)`); await settle(); }
  };
  for (const a of actions) {
    if (exitCode !== 0) break;
    if (a.kind === 'fill') await fillInput(a);
    else if (a.kind === 'click-sel') await clickSelector(a.value);
    else await clickButton(a.value);
  }

  if (wantSweep && exitCode === 0) {
    if (String(wantSweep) === 'latest') {
      const hit = await js(`
        (() => {
          const r = document.querySelector('[data-sweep-id]');
          if (!r) return null; r.click(); return r.getAttribute('data-sweep-id');
        })()
      `);
      if (!hit) await fail(4, 'no sweep rows for this profile');
      else { note('sweep -> ' + hit + ' (latest)'); await settle(); }
    } else {
      const hit = await clickAttr('data-sweep-id', wantSweep);
      if (!hit) await fail(4, `no sweep row with id ${wantSweep} for this profile`);
      else { note('sweep -> ' + hit); await settle(); }
    }
  }

  // Main -> renderer pushes (2026-09-05): the same webContents.send the app
  // uses, so a preload listener that nobody wired shows up as a missing
  // --expect instead of a silent no-op (builds:changed was one until today).
  for (const s of sends) {
    win.webContents.send(s.channel, s.payload);
    note(`sent ${s.channel} ${JSON.stringify(s.payload).slice(0, 120)}`);
    await settle();
  }
  for (const text of thenClicks) {
    if (exitCode !== 0) break;
    await clickButton(text);
  }

  // Renderer backstop proof (2026-09-05): an unhandled rejection must become a
  // toast. Fired from inside the page so the window's own listener sees it.
  if (typeof injectReject === 'string' && injectReject) {
    await js(`Promise.reject(new Error(${JSON.stringify(injectReject)})); undefined`);
    note('injected unhandled rejection: ' + injectReject);
    await settle();
  }

  const image = await win.webContents.capturePage();
  fs.writeFileSync(outPath, image.toPNG());
  console.log('SHOT_SAVED ' + outPath);

  // The rendered text is what makes this assertable instead of merely
  // photogenic: a screenshot still needs a human, a string does not.
  const dumpSel = typeof dumpText === 'string' && dumpText ? dumpText : null;
  const text = await js(`
    (() => {
      const root = ${JSON.stringify(dumpSel)}
        ? document.querySelector(${JSON.stringify(dumpSel)})
        : (document.querySelector('main') || document.body);
      if (!root) return '';
      // innerText depends on layout and collapses unpredictably in an offscreen
      // window — a whole sidebar came back as one unbroken string. Walk the block
      // elements instead so the dump is stable and greppable.
      const SEP = String.fromCharCode(1);
      const out = [];
      const walk = (el) => {
        for (const n of el.childNodes) {
          if (n.nodeType === 3) {
            const t = n.textContent.trim();
            if (t) out.push(t);
          } else if (n.nodeType === 1) {
            const d = getComputedStyle(n).display;
            const block = d && d !== 'inline' && d !== 'inline-block' && d !== 'contents';
            if (block) out.push(SEP);
            walk(n);
            if (block) out.push(SEP);
          }
        }
      };
      walk(root);
      return out.join(' ').split(SEP).map((x) => x.trim()).filter(Boolean).join(String.fromCharCode(10));
    })()
  `);
  if (dumpText) {
    console.log('--- RENDERED TEXT ---');
    console.log(text);
    console.log('--- END TEXT ---');
  }

  for (const want of expects) {
    if (text.toLowerCase().includes(want.toLowerCase())) {
      console.log('EXPECT_OK   ' + want);
    } else {
      console.log('EXPECT_MISS ' + want);
      if (exitCode === 0) exitCode = 3;
    }
  }

  for (const want of expectDialogs) {
    if (dialogsSeen.some((d) => `${d.message}\n${d.detail}`.toLowerCase().includes(want.toLowerCase()))) {
      console.log('EXPECT_DIALOG_OK   ' + want);
    } else {
      console.log('EXPECT_DIALOG_MISS ' + want);
      if (exitCode === 0) exitCode = 3;
    }
  }

  if (expectDialogCount != null) {
    if (dialogsSeen.length === expectDialogCount) console.log(`EXPECT_DIALOG_COUNT_OK   ${expectDialogCount}`);
    else {
      console.log(`EXPECT_DIALOG_COUNT_MISS wanted ${expectDialogCount}, saw ${dialogsSeen.length}`);
      if (exitCode === 0) exitCode = 3;
    }
  }
  for (const [channel, wanted] of expectIpc) {
    const n = ipcCalls.filter((c) => c === channel).length;
    if ((n > 0) === wanted) console.log(`EXPECT_IPC_OK   ${channel} ${wanted ? 'called' : 'not called'}`);
    else {
      console.log(`EXPECT_IPC_MISS ${channel} was called ${n} time(s)`);
      if (exitCode === 0) exitCode = 3;
    }
  }
  for (const expr of expectJs) {
    let value;
    try { value = await js(`(() => (${expr}))()`); } catch (e) { value = `threw: ${e.message}`; }
    if (value && !(typeof value === 'string' && value.startsWith('threw: '))) console.log('EXPECT_JS_OK   ' + expr);
    else {
      console.log(`EXPECT_JS_MISS ${expr} (was ${JSON.stringify(value)})`);
      if (exitCode === 0) exitCode = 3;
    }
  }

  // The injected rejection is logged by the bus on purpose; that line is the
  // expected trace, not a renderer error.
  const errors = consoleMsgs.filter((m) => (m.level === 3 || m.level === 'error')
    && !(typeof injectReject === 'string' && injectReject && String(m.message).includes(injectReject.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')))
    // Likewise a --send payload's message: the bus logs it on purpose.
    && !sends.some((sd) => sd.payload && typeof sd.payload.message === 'string' && String(m.message).includes(sd.payload.message))
    // And a --fail-ipc channel's forced failure.
    && !failIpc.some((ch) => String(m.message).includes(`forced failure of ${ch}`)));
  if (errors.length) {
    console.log('CONSOLE_ERRORS:');
    for (const e of errors) console.log('  ' + e.message);
    if (exitCode === 0) exitCode = 2;
  } else {
    console.log('NO_CONSOLE_ERRORS');
  }
  if (firstRunBlocks && exitCode !== 0 && exitCode !== 2) {
    console.log('FIRST_RUN_STATE the misses above are the welcome screen, not the page: no build is registered (--seed or --real-userdata)');
    exitCode = 5;
  }
  app.exit(exitCode);
// Anything thrown above would leave a window nobody closes, and the page proofs
// wait for this process.
}).catch((e) => { console.error(e); app.exit(1); });
