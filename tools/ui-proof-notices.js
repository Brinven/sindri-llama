'use strict';
// What a backup refuses, said where it is set up (3.5.3, B7u), proved on the
// real pages — and, since 3.5.5, what is said about the graphics card: the
// strip under the header and the Setup page's line and warning. Not a gate: it
// needs a built bundle and a window, which the gates do without — and the
// notices on the Models page, with the backup mark of a row whose job waits or
// runs (3.5.4), have no gate at all. Run it after any change to
// ModelsPage.jsx, ModelPicker.jsx, the profile editor's findings column,
// useProfileDraft.js, shared/network-path.js, gpu-notices.js, App.jsx or the
// Setup page's update panel:
//
//   node tools/ui-proof-notices.js              every scenario
//   node tools/ui-proof-notices.js --only=2,4   just those (numbers as printed)
//
// It builds the bundle (ui-shot renders out/, not src/), empties the
// Sindri-smoke userData, registers a build there, and drives each scenario
// through tools/ui-shot.js. A scenario passes when ui-shot exits 0: every
// --expect, --expect-js, --expect-dialog and --expect-dialog-count held and
// the page logged no error. Exit code: 0 all passed, 1 otherwise.
//
// The "network" folder here is a DEVICE path on this PC — \\?\<drive>:\… —
// which the rule treats as it treats a share, and which Windows resolves on
// the local drive. ui-shot has no fs guard (tools/_smoke-helpers.js guardFs is
// for the gates), so no scenario may name a host: it would be looked up, with
// a wait of seconds and a broadcast on the network.
//
// Not here: a path attached to its flag (`--flag=<path>`). ui-shot's --fill
// splits at the last "=", so that text cannot be typed; gate m6 holds it.
//
// SINDRI_SMOKE_LLAMA names the llama-server.exe the seed registers; unset, it
// is the newest installed build, as for the gates. Never run it beside
// `npm test`: both use the Sindri-smoke userData.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const electron = require('electron'); // under plain node: the path to the binary
const Database = require('better-sqlite3');
const { makeTestGguf } = require('./_smoke-helpers');
const { findLlamaBuilds, NO_BUILD } = require('./_smoke-env');

const REPO = path.join(__dirname, '..');
const SMOKE = path.join(process.env.APPDATA || '', 'Sindri-smoke');
const SHOT = path.join(REPO, 'ui-shot.png'); // ui-shot's default output, gitignored
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7).split(',').map(Number).filter(Boolean) : [];
const LLAMA = findLlamaBuilds().current;
if (!LLAMA) { console.error(NO_BUILD); process.exit(1); }

const BS = String.fromCharCode(92); // the real ones are easy to lose on the way into a file
const LOCAL = path.join(SMOKE, 'locallib');
const OTHER = path.join(SMOKE, 'otherlib');
const NET = BS + BS + '?' + BS + path.join(SMOKE, 'netlib'); // \\?\C:\…\netlib: this PC, by a device path
const DEVICE_FILE = `${BS}${BS}?${BS}C:${BS}nothere${BS}y.gguf`;
const ARGBOX = 'textarea[placeholder^=llama-server]';
const count = (selector, n) => `--expect-js=document.querySelectorAll(${JSON.stringify(selector)}).length === ${n}`;
const absent = (text) => `--expect-js=!document.body.innerText.includes(${JSON.stringify(text)})`;
const asked = (n) => `--expect-dialog-count=${n}`;

// The llama-swap export (3.5.4, review B9): a flag the build does not list is
// written all the same, and said when the file is saved.
const EXPORT_CLEAN = path.join(SMOKE, 'export-clean.yaml');
const EXPORT_NOTED = path.join(SMOKE, 'export-noted.yaml');
const fileSays = (file, test, what) => () => {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return `${file} was not written (${e.code})`; }
  return test(text) ? null : `${what}: ${text.slice(0, 300)}`;
};
function addProfile(name, args) {
  const db = new Database(path.join(SMOKE, 'sindri.db'));
  const now = new Date().toISOString();
  db.prepare("INSERT INTO profiles (name, args_json, unrecognized_json, created_at, updated_at) VALUES (?, ?, '[]', ?, ?)").run(name, JSON.stringify(args), now, now);
  db.close();
}

// The backup mark of a row while its job waits or runs (3.5.4). The jobs and
// the marks are told to the page in main's place: nothing is copied, and the
// folder named here is never opened.
const BACKLIB = path.join(SMOKE, 'backlib');
const modelOf = (n) => path.join(BACKLIB, 'pubB', 'repoB', `B${n}-of-three.gguf`);
const jobOf = (n, state, kind = 'backup') => ({
  id: `${kind}-${n}`, kind, model: `B${n}-of-three`, path: modelOf(n), state, phase: null, file: null,
  bytesDone: 0, bytesTotal: 0, bps: 0, error: null, result: null, createdAt: new Date().toISOString(), endedAt: null,
});
const answer = (channel, value) => `--answer-ipc=${channel}=${JSON.stringify(value)}`;
const push = (job) => `--send=model-backup:progress=${JSON.stringify(job)}`;
// B1 was backed up and has changed since, B2 is backed up, B3 never was.
const BACKED = [
  answer('model-backup:dir:get', { dir: path.join(SMOKE, 'no-such-backup'), reachable: true, freeBytes: 1e12 }),
  answer('model-backup:restore:list', { ok: true, items: [] }),
  answer('model-backup:state:list', { dir: 'x', reachable: true, states: {
    [modelOf(1).toLowerCase()]: { state: 'out-of-date', backedUpAt: '2026-12-01T12:00:00.000Z', settingsFile: 'x', reasons: ['B1 changed since the backup'] },
    [modelOf(2).toLowerCase()]: { state: 'backed-up', backedUpAt: '2026-12-01T12:00:00.000Z', settingsFile: 'x', reasons: [] },
  } }),
];
const markSays = (n, text) => `--expect-js=(() => { const row = [...document.querySelectorAll('[data-model-path]')].find((b) => b.innerText.includes('B${n}-of-three')); const mark = row && row.querySelector('[data-backup-mark]'); return (mark ? mark.innerText.trim() : 'no mark') ${text instanceof RegExp ? `.match(${text})` : `=== ${JSON.stringify(text)}`}; })()`;

// The graphics card (3.5.5). Main is answered for, with main's own sentences
// about a PC this is not (gpu-notices.js; what it reads and when it speaks is
// gate gpu's). Only the last of them asks the real driver.
const gpuNotices = require('../src/main/gpu-notices');
const card = (name, totalMb, computeCap) => ({ name, totalMb, computeCap });
const NO_CARD = { status: 'none', cards: [], driver: null, driverCuda: null, detail: null };
const TWO_CARDS = { status: 'ok', cards: [card('NVIDIA GeForce RTX 5080', 16303, 12), card('NVIDIA GeForce RTX 4060', 8188, 8.9)], driver: '621.24', driverCuda: '13.5', detail: null };
const OLD_DRIVER = { status: 'ok', cards: [card('NVIDIA GeForce RTX 2070', 8192, 7.5)], driver: '566.36', driverCuda: '12.7', detail: null };
const MID_DRIVER = { ...OLD_DRIVER, driver: '591.44', driverCuda: '13.1' };
const gpuState = (gpu) => answer('gpu-notices:state:get', { strip: gpuNotices.stripFor(gpu), line: gpuNotices.lineFor(gpu), updater: gpuNotices.buildWarnings(gpu, { major: 13, minor: null }) });
// A check that found a newer build, made for CUDA 13.5.
const offer = (gpu) => answer('llama-update:check', {
  ok: true, gpuWarnings: gpuNotices.buildWarnings(gpu, { major: 13, minor: 5 }), channel: 'nightly', minAgeDays: 0, tag: 'b99001', stableTag: null, label: 'b99001',
  buildNumber: 99001, currentBuildNumber: 1, upToDate: false, totalBytes: 6.5e8, assets: [], changelog: null, note: null,
});
const says = (selector, text) => `--expect-js=(document.querySelector('${selector}') || { innerText: '' }).innerText.includes(${JSON.stringify(text)})`;
const canDownload = "--expect-js=[...document.querySelectorAll('button')].some((b) => b.innerText.startsWith('Download b99001') && !b.disabled)";

// Where builds install (3.5.5). SHUT is a folder of this fixture that Windows
// will not let anyone write in, as Program Files is for a program like this one.
const BUILDS = path.join(SMOKE, 'builds-here');
const SHUT = path.join(SMOKE, 'builds-shut');
const icacls = (...a) => spawnSync('icacls', a, { windowsHide: true });
function setInstallDir(dir) {
  const db = new Database(path.join(SMOKE, 'sindri.db'));
  db.prepare("INSERT INTO settings (key, value) VALUES ('llama_install_dir', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(dir);
  db.close();
}
const storedIs = (dir) => () => {
  const db = new Database(path.join(SMOKE, 'sindri.db'), { readonly: true });
  const row = db.prepare("SELECT value FROM settings WHERE key = 'llama_install_dir'").get();
  db.close();
  return row && row.value === dir ? null : `llama_install_dir should be ${dir}: ${JSON.stringify(row)}`;
};
const HAS_CARD = spawnSync('nvidia-smi', ['-L'], { encoding: 'utf8', windowsHide: true }).status === 0;

// Each scenario: what it shows, the model folders it starts from (null: as
// they are), then ui-shot's flags, then — for some — what to do first and what
// to check on disk afterwards. Steps run in the order given.
const scenarios = [
  ['a model folder on a network or device path says so under it, and its model says so on its row',
    [LOCAL, NET],
    ['--page=models', '--click=Rescan', '--wait=3500', '--expect=does not back them up', '--expect=cannot be backed up',
      count('[data-model-path]', 2), count('[data-model-dir-network]', 1), count('[data-backup-blocked]', 1),
      "--expect-js=document.querySelector('[data-backup-blocked]').getAttribute('data-backup-blocked').includes('N1-on-a-share')", asked(0)]],
  ['adding such a folder: a dialog at that moment, and the line under it straight away',
    [LOCAL],
    ['--page=models', `--pick=${NET}`, '--click=Add folder\u2026', '--wait=3500',
      '--expect-dialog=is a network or device path', '--expect-dialog=does not back them up', '--expect-dialog=drive letter', asked(1),
      count('[data-model-dir]', 2), count('[data-model-dir-network]', 1)]],
  ['adding a folder on this PC: nothing is said',
    [LOCAL],
    ['--page=models', `--pick=${OTHER}`, '--click=Add folder\u2026', '--wait=3500', asked(0),
      count('[data-model-dir]', 2), absent('does not back them up'), absent('cannot be backed up')]],
  ['the profile editor: a device path that is only in the unrecognized bucket is warned of',
    null,
    ['--profile=ornith', `--fill=${ARGBOX}=llama-server -m ornith-1.0-35b-Q4_K_M.gguf --totally-future-flag ${DEVICE_FILE}`, '--click=Parse \u2192 form', '--wait=3500',
      '--expect=begins like a network or device path', '--expect=will not back up this model', asked(0)]],
  ['the profile editor: a path on this PC in the same place is not',
    null,
    ['--profile=ornith', `--fill=${ARGBOX}=llama-server -m ornith-1.0-35b-Q4_K_M.gguf --totally-future-flag C:${BS}nothere${BS}y.gguf`, '--click=Parse \u2192 form', '--wait=3500',
      '--expect=totally-future-flag', absent('will not back up this model'), asked(0)]],
  ['a llama-swap export where the build lists every flag: the file is written and nothing is said',
    null,
    [`--pick=${EXPORT_CLEAN}`, '--click=Export llama-swap', '--wait=3500', asked(0)],
    { after: fileSays(EXPORT_CLEAN, (t) => t.startsWith('models:') && t.includes('ornith'), 'the file should begin at models: and hold the profile') }],
  ['the same with a profile that holds a flag this build does not list: said when the file is saved, in the words at the top of the file',
    null,
    [`--pick=${EXPORT_NOTED}`, '--click=Export llama-swap', '--wait=3500',
      '--expect-dialog=from the future: --flag-from-the-future', '--expect-dialog=will refuse', '--expect-dialog=export-noted.yaml', asked(1)],
    { before: () => addProfile('from the future', { '--ctx-size': '4096', '--flag-from-the-future': '1' }),
      after: fileSays(EXPORT_NOTED, (t) => t.startsWith('# Written by Sindri for llama.cpp ') && t.includes('#   from the future: --flag-from-the-future') && t.includes('--flag-from-the-future 1'),
        'the file should say it in its first lines and still write the flag') }],
  ['three models asked for: the one being copied says so, the two waiting are queued for backup, whatever their mark was',
    [BACKLIB],
    ['--page=models', ...BACKED, answer('model-backup:job:list', [jobOf(1, 'running'), jobOf(2, 'queued'), jobOf(3, 'queued')]), '--click=Rescan', '--wait=3500',
      markSays(1, 'backing up'), markSays(2, 'queued for backup'), markSays(3, 'queued for backup'), asked(0)]],
  ['as the jobs end each row goes back to its own mark; a restore is not a backup',
    [BACKLIB],
    ['--page=models', ...BACKED, answer('model-backup:job:list', [jobOf(1, 'running'), jobOf(2, 'queued'), jobOf(3, 'queued'), jobOf(2, 'queued', 'restore')]), '--click=Rescan', '--wait=3500',
      push(jobOf(1, 'failed')), push(jobOf(2, 'done')), push(jobOf(3, 'cancelled')),
      markSays(1, 'backup out of date \u2014 back up again'), markSays(2, /^backed up /), markSays(3, 'no mark'), asked(0)]],
  ['no NVIDIA card: the strip says it, and the Setup page has a line for it',
    null,
    ['--page=setup', gpuState(NO_CARD), '--wait=3000', count('[data-gpu-strip="none"]', 1), says('[data-gpu-strip]', 'No NVIDIA graphics card was found'),
      says('[data-gpu-line]', 'No NVIDIA card'), count('[data-gpu-warning]', 0), asked(0)]],
  ['no nvidia-smi to ask, on a first launch: over the welcome screen, with what to do if there is a card',
    null,
    [gpuState({ ...NO_CARD, status: 'no-tool' }), says('[data-gpu-strip="no-tool"]', 'install the newest driver'), answer('builds:list', []), '--wait=3000', '--expect=Welcome to Sindri', count('[data-gpu-strip]', 1), asked(0)]],
  ['two cards: the strip is on the Sweep page too, and Dismiss takes it away and is sent',
    null,
    ['--page=sweep', gpuState(TWO_CARDS), answer('gpu-notices:strip:dismiss', null), '--wait=3000',
      '--click=Dismiss', count('[data-gpu-strip]', 0), '--expect-ipc=gpu-notices:strip:dismiss', asked(0)]],
  ['two cards: the strip names the one Sindri reads, and the Setup line names both',
    null,
    ['--page=setup', gpuState(TWO_CARDS), '--wait=3000', says('[data-gpu-strip]', 'RTX 5080, 16 GB'), says('[data-gpu-strip]', '--device'),
      says('[data-gpu-line]', 'RTX 4060, 8 GB'), count('[data-gpu-warning]', 0)]],
  ['a driver too old for CUDA 13: said beside the updater before anything is checked or downloaded',
    null,
    ['--page=setup', gpuState(OLD_DRIVER), '--wait=3000', count('[data-gpu-warning]', 1), says('[data-gpu-warning]', '580 or newer'), says('[data-gpu-warning]', '566.36'), count('[data-gpu-strip]', 0)]],
  ['a driver too old for this build on this card: said once the check has found the build, and Download is still there',
    null,
    ['--page=setup', gpuState(MID_DRIVER), offer(MID_DRIVER), '--wait=3000', '--click=Check for llama.cpp update', count('[data-gpu-warning]', 1),
      says('[data-gpu-warning]', 'CUDA 13.5'), says('[data-gpu-warning]', '591.44'), canDownload, asked(0)]],
  ['the same before the check: nothing is claimed about a build nobody has looked up',
    null,
    ['--page=setup', gpuState(MID_DRIVER), '--wait=3000', count('[data-gpu-warning]', 0), says('[data-gpu-line]', '591.44')]],
  ...(HAS_CARD ? [['this PC, from the real driver: the Setup line names the card',
    null,
    ['--page=setup', '--wait=3000', says('[data-gpu-line]', 'driver'), says('[data-gpu-line]', 'GB')]]] : []),
  ['the Setup page names the folder new builds install to and its free space; a picked one takes its place',
    null,
    ['--page=setup', `--pick=${BUILDS}`, '--wait=3000', says('[data-install-folder]', 'GB free'), '--click-sel=[data-install-folder-change]', '--wait=1500',
      says('[data-install-folder]', 'builds-here'), says('[data-install-folder]', 'stay where they are'), count('[data-install-folder-error]', 0), count('[data-install-folder-network]', 0), asked(0)],
    { before: () => fs.mkdirSync(BUILDS, { recursive: true }), after: storedIs(BUILDS) }],
  ['a folder that cannot be written: said at once, and the one before it stays',
    null,
    ['--page=setup', `--pick=${SHUT}`, '--wait=3000', '--click-sel=[data-install-folder-change]', '--wait=1500',
      says('[data-install-folder-error]', 'cannot write in'), says('[data-install-folder-error]', 'builds-shut'), "--expect-js=document.querySelector('[data-install-folder]').getAttribute('data-install-folder').endsWith('builds-here')", asked(0)],
    { before: () => { setInstallDir(BUILDS); fs.mkdirSync(SHUT, { recursive: true }); icacls(SHUT, '/deny', '*S-1-1-0:(AD,WD)'); },
      after: () => { icacls(SHUT, '/remove:d', '*S-1-1-0'); return storedIs(BUILDS)(); } }],
  ['a network path for builds: used, with the warning under it',
    null,
    ['--page=setup', `--pick=${BS}${BS}?${BS}${BUILDS}`, '--wait=3000', '--click-sel=[data-install-folder-change]', '--wait=1500',
      says('[data-install-folder-network]', 'no model can start while it is out of reach'), count('[data-install-folder-error]', 0), asked(0)],
    { before: () => fs.mkdirSync(BUILDS, { recursive: true }), after: storedIs(`${BS}${BS}?${BS}${BUILDS}`) }],
  ['the Models page says how much of the free space Sindri leaves alone, for downloads and for backups',
    [LOCAL],
    ['--page=models', answer('model-download:job:list', { jobs: [], dir: LOCAL, dirs: [LOCAL], freeBytes: 70 * 1024 ** 3, floorBytes: 59.5 * 1024 ** 3 }),
      answer('model-backup:dir:get', { dir: OTHER, reachable: true, freeBytes: 900 * 1024 ** 3, floorBytes: 5 * 1024 ** 3 }), answer('model-backup:restore:list', { ok: true, items: [] }), '--wait=3000',
      says('[data-download-dir]', '70.0 GB free (Sindri leaves 59.5 GB of it)'), says('[data-backup-dir]', '900.0 GB free (Sindri leaves 5.0 GB of it)'), asked(0)]],
  ['Restore… says which settings files it left out of its list, and why (3.5.10)',
    [LOCAL],
    ['--page=models', answer('model-backup:dir:get', { dir: OTHER, reachable: true, freeBytes: 900 * 1024 ** 3, floorBytes: 5 * 1024 ** 3 }),
      answer('model-backup:restore:list', { ok: true, dir: OTHER, reachable: true, items: [], elsewhere: [path.join(OTHER, '.deleted', 'pub', 'repo', 'M.sindri-backup.json'), path.join(OTHER, 'pub', 'M.sindri-backup.json')] }),
      '--wait=3000', '--click-sel=[data-restore-open]', '--wait=1500',
      says('[data-restore-elsewhere]', 'Not listed: 2 settings files that are not'), says('[data-restore-elsewhere]', 'a folder of deleted files'),
      says('[data-restore-elsewhere]', path.join('.deleted', 'pub', 'repo', 'M.sindri-backup.json')), says('[data-restore-elsewhere]', 'and others.'), asked(0)]],
  ['Restore… with every settings file in its place says nothing more',
    [LOCAL],
    ['--page=models', answer('model-backup:dir:get', { dir: OTHER, reachable: true, freeBytes: 900 * 1024 ** 3, floorBytes: 5 * 1024 ** 3 }),
      answer('model-backup:restore:list', { ok: true, dir: OTHER, reachable: true, items: [], elsewhere: [] }),
      '--wait=3000', '--click-sel=[data-restore-open]', '--wait=1500',
      says('[data-restore-panel]', 'Nothing is backed up yet.'), count('[data-restore-elsewhere]', 0), asked(0)]],
  ['an export that fails says so',
    null,
    [`--pick=${path.join(SMOKE, 'export-failed.yaml')}`, '--click=Export llama-swap', '--fail-ipc=llama-swap:export', '--wait=3500', '--expect-dialog=Export failed', asked(1)]],
];

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, SINDRI_SMOKE_LLAMA: LLAMA }, ...opts });
}
function shot(args) {
  const r = run(electron, [path.join(__dirname, 'ui-shot.js'), SHOT, ...args], { timeout: 120_000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// --- the bundle
const built = run(process.execPath, [path.join(REPO, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build']);
if (built.status !== 0) { console.error('the bundle did not build:\n' + (built.stdout + built.stderr).slice(-1500)); process.exit(1); }

// --- the fixture: an empty smoke userData with one build and one profile
// (ui-shot --seed), a folder on this PC with a model in it, the same folder
// layout reached by a device path, and an empty folder to add.
fs.rmSync(SMOKE, { recursive: true, force: true });
fs.mkdirSync(SMOKE, { recursive: true });
const seeded = shot(['--seed']);
if (!seeded.out.includes('SHOT_SAVED')) { console.error('the seed run failed:\n' + seeded.out.slice(-1500)); process.exit(1); }
makeTestGguf(path.join(LOCAL, 'pubL', 'repoL', 'L1-on-this-pc.gguf'), { layers: 12, ctx: 4096 });
makeTestGguf(path.join(SMOKE, 'netlib', 'pubN', 'repoN', 'N1-on-a-share.gguf'), { layers: 12, ctx: 4096 });
for (const n of [1, 2, 3]) makeTestGguf(modelOf(n), { layers: 12, ctx: 4096 });
fs.mkdirSync(OTHER, { recursive: true });
function setModelDirs(dirs) {
  const db = new Database(path.join(SMOKE, 'sindri.db'));
  db.prepare("INSERT INTO settings (key, value) VALUES ('model_dirs', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(dirs));
  db.prepare('DELETE FROM models').run(); // the page's own scan lists them again
  db.close();
}

// --- the scenarios
let failed = 0;
for (const [i, [what, dirs, flags, extra]] of scenarios.entries()) {
  const n = i + 1;
  if (only.length && !only.includes(n)) continue;
  if (dirs) setModelDirs(dirs);
  if (extra && extra.before) extra.before();
  const r = shot(flags);
  const onDisk = r.status === 0 && extra && extra.after ? extra.after() : null;
  if (r.status === 0 && !onDisk) { console.log(`  ${String(n).padStart(2)} PASS  ${what}`); continue; }
  failed++;
  console.log(`  ${String(n).padStart(2)} FAIL  ${what} (exit ${r.status})`);
  if (onDisk) console.log(`         ON DISK  ${onDisk.slice(0, 400)}`);
  for (const line of r.out.split(/\r?\n/).filter((l) => /_MISS|STEP_FAILED|^DIALOG|^PICK|^CONSOLE_ERRORS|^ {2}\S/.test(l)).slice(0, 8)) console.log(`         ${line.slice(0, 300)}`);
}
const ran = only.length ? only.length : scenarios.length;
console.log(failed ? `\n${failed} of ${ran} scenario(s) FAILED` : `\nall ${ran} scenarios passed`);
process.exit(failed ? 1 : 0);
