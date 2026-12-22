'use strict';
// The profile editor's unsaved-edit guard, proved on the real page (3.5.2,
// review B2). Not a gate: it needs a built bundle and a window, which the
// gates do without. Run it after any change to ProfilesPage.jsx, App.jsx,
// ProfileEditor.jsx or useProfileDraft.js:
//
//   npm run ui:proof               every scenario
//   npm run ui:proof -- --only=3,9 just those (numbers as printed)
//
// It builds the bundle (ui-shot renders out/, not src/), empties the
// Sindri-smoke userData, seeds two profiles and two builds there, and drives
// each scenario through tools/ui-shot.js. A scenario passes when ui-shot exits
// 0: its --expect-dialog-count, --expect-dialog and --expect-js all held and
// the page logged no error. Exit code: 0 all passed, 1 otherwise.
//
// The last two are the shell's own (3.5.4): Sindri's version in the header,
// with a build registered and with none. The number they expect is read from
// package.json when the tool runs, never written here.
//
// The seed registers a llama.cpp build: the one the gates use (_smoke-env.js).
// Never run it beside `npm test`: both use the Sindri-smoke userData.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const electron = require('electron'); // under plain node: the path to the binary
const Database = require('better-sqlite3');

const REPO = path.join(__dirname, '..');
const SMOKE = path.join(process.env.APPDATA || '', 'Sindri-smoke');
const SHOT = path.join(REPO, 'ui-shot.png'); // ui-shot's default output, gitignored
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7).split(',').map(Number).filter(Boolean) : [];

const NAME = 'input[placeholder^=profile]';
const FIRST = '[data-profile-name^="ornith"]';
const SECOND = '[data-profile-name^="second"]';
const nameIs = (text) => `--expect-js=document.querySelector("${NAME}").value === ${JSON.stringify(text)}`;
const nameStartsWith = (text) => `--expect-js=document.querySelector("${NAME}").value.startsWith(${JSON.stringify(text)})`;
const asked = (n) => `--expect-dialog-count=${n}`;
const stamp = Date.now(); // a saved name must differ from the one already saved
// The label names Sindri: beside the llama.cpp selector a bare "v3.5.4" could
// be read as llama.cpp's, whose stable tags are vX.Y.Z too.
const VERSION = 'Sindri v' + require('../package.json').version;
const LABEL = 'document.querySelector("header [data-app-version]")';
const versionShown = `--expect-js=(${LABEL} || {}).textContent === ${JSON.stringify(VERSION)}`;

// Each scenario: what it shows, then ui-shot's flags, then (one of them) what
// it needs first. Steps run in the order given.
const scenarios = [
  ['an edited name, another profile clicked, Cancel: asked, and the edit is still there',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, `--click-sel=${SECOND}`, '--dialog=cancel', '--expect-dialog=Discard the unsaved changes', asked(1), nameIs('ornith renamed')]],
  ['the same, Discard: the other profile opens',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, `--click-sel=${SECOND}`, '--dialog=ok', asked(1), nameStartsWith('second')]],
  ['nothing edited, another profile clicked: not asked',
    ['--profile=ornith', `--click-sel=${SECOND}`, asked(0), nameStartsWith('second')]],
  ['an edit, then the Models page, Cancel: asked, still on Profiles with the edit',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, '--click-sel=[data-nav="models"]', '--dialog=cancel', asked(1), nameIs('ornith renamed')]],
  ['an edit, then New profile, Cancel: asked, the edit is still there',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, '--click=New profile', '--dialog=cancel', asked(1), nameIs('ornith renamed')]],
  ['text typed into the command-line box and not parsed, another profile clicked, Cancel: asked',
    ['--profile=ornith', '--fill=.w-96 textarea=llama-server -m typed.gguf -c 1234', `--click-sel=${SECOND}`, '--dialog=cancel', asked(1),
      '--expect-js=document.querySelector(".w-96 textarea").value.includes("typed.gguf")']],
  ['a flag changed through its own field (the system prompt), another profile clicked, Cancel: asked',
    ['--profile=ornith', '--fill=textarea[placeholder^="e.g. You are"]=Answer in one line.', `--click-sel=${SECOND}`, '--dialog=cancel', asked(1),
      '--expect-js=document.querySelector("textarea[placeholder^=\\"e.g. You are\\"]").value === "Answer in one line."']],
  ['a profile-level tick (restart on crash), another profile clicked, Cancel: asked',
    ['--profile=ornith', '--click-sel=label input[type=checkbox]', `--click-sel=${SECOND}`, '--dialog=cancel', asked(1)]],
  ['a new profile with a name typed, a saved one clicked, Cancel: asked as a new profile',
    ['--click=New profile', `--fill=${NAME}=never saved`, `--click-sel=${FIRST}`, '--dialog=cancel', '--expect-dialog=Discard this unsaved new profile', asked(1), nameIs('never saved')]],
  ['a new profile left untouched, a saved one clicked: not asked',
    ['--click=New profile', `--click-sel=${SECOND}`, asked(0), nameStartsWith('second')]],
  ['an edit, then duplicate on another profile, Cancel: asked, and nothing is duplicated',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, `--click-sel=${SECOND} button`, '--dialog=cancel', asked(1),
      '--expect-js=document.querySelectorAll("[data-profile-id]").length === 2']],
  ['an edit, then the other build picked, Cancel: asked, the build and the edit stay',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, '--fill=header select=OTHER_BUILD', '--dialog=cancel', asked(1),
      '--expect-js=document.querySelector("header select").value === "ACTIVE_BUILD"', nameIs('ornith renamed')]],
  ['Launch goes through the one-at-a-time latch, and the buttons come back',
    ['--profile=second', '--click=▶ Launch', '--dialog=cancel', '--expect-dialog=Launch anyway', '--expect-js=document.querySelector("[data-save]").disabled === false']],
  ['a save that main rejects: the Save button is usable again',
    ['--profile=ornith', `--fill=${NAME}=ornith renamed`, '--click=Save', '--fail-ipc=profiles:save', '--expect-js=document.querySelector("[data-save]").disabled === false']],
  ['an edit, Save, another profile clicked: not asked — the save is the new baseline',
    ['--profile=second', `--fill=${NAME}=second profile, saved ${stamp}`, '--click=Save', `--click-sel=${FIRST}`, asked(0), nameStartsWith('ornith')]],
  [`Sindri's version (${VERSION}) is in the header, beside the build selector`,
    [versionShown, `--expect-js=!!${LABEL} && ${LABEL}.parentElement === document.querySelector("header select").parentElement`]],
  // Keep this one last: `empty` wipes the userData, so no build is registered
  // and the welcome screen is up. The header has no selector there.
  [`no build registered: the version (${VERSION}) is in the header all the same`,
    [versionShown, '--expect-js=!document.querySelector("header select")'], { empty: true }],
];

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...opts });
}
function shot(args) {
  const r = run(electron, [path.join(__dirname, 'ui-shot.js'), SHOT, ...args], { timeout: 120_000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// --- the bundle
const built = run(process.execPath, [path.join(REPO, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build']);
if (built.status !== 0) { console.error('the bundle did not build:\n' + (built.stdout + built.stderr).slice(-1500)); process.exit(1); }

// An empty smoke userData. The retries wait out a scanner's moment on a file
// the last run closed a second ago.
function emptyUserData() {
  fs.rmSync(SMOKE, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.mkdirSync(SMOKE, { recursive: true });
}

// --- the fixture: an empty smoke userData, one seeded profile, a second one,
// and a second build row to switch to (never launched: the switch is refused).
emptyUserData();
const seeded = shot(['--seed']);
if (!seeded.out.includes('SHOT_SAVED')) { console.error('the seed run failed:\n' + seeded.out.slice(-1500)); process.exit(1); }
const db = new Database(path.join(SMOKE, 'sindri.db'));
const now = new Date().toISOString();
const build = db.prepare('SELECT id, version, build_number FROM builds ORDER BY id LIMIT 1').get();
if (!build) { console.error('the seed registered no llama.cpp build'); process.exit(1); }
db.prepare("INSERT INTO profiles (name, args_json, unrecognized_json, build_id_authored, created_at, updated_at) VALUES ('second profile', ?, '[]', ?, ?, ?)")
  .run(JSON.stringify({ '--ctx-size': '4096' }), build.id, now, now);
const other = db.prepare('INSERT INTO builds (path, version, build_number, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)')
  .run(path.join(SMOKE, 'no-such-build', 'llama-server.exe'), 'not a real build', 1, now, now).lastInsertRowid;
db.close();

// --- the scenarios
let failed = 0;
for (const [i, [what, flags, opts]] of scenarios.entries()) {
  const n = i + 1;
  if (only.length && !only.includes(n)) continue;
  if (opts && opts.empty) emptyUserData();
  const args = flags.map((f) => f.replace('OTHER_BUILD', String(other)).replace('ACTIVE_BUILD', String(build.id)));
  const r = shot(args);
  if (r.status === 0) { console.log(`  ${String(n).padStart(2)} PASS  ${what}`); continue; }
  failed++;
  console.log(`  ${String(n).padStart(2)} FAIL  ${what} (exit ${r.status})`);
  for (const line of r.out.split(/\r?\n/).filter((l) => /_MISS|STEP_FAILED|^DIALOG|^CONSOLE_ERRORS|^ {2}\S/.test(l)).slice(0, 8)) console.log(`         ${line.slice(0, 300)}`);
}
const ran = only.length ? only.length : scenarios.length;
console.log(failed ? `\n${failed} of ${ran} scenario(s) FAILED` : `\nall ${ran} scenarios passed`);
process.exit(failed ? 1 : 0);
