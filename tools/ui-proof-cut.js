'use strict';
// Every click that stops a server in the middle of an answer asks first
// (3.5.4), proved on the real pages. Not a gate: it needs a built bundle and a
// window. What decides whether something is being answered, and the tray and
// the quit, are in gate `cut`; this is the pages' half. Run it after any
// change to cutWarning.js, cut-text.js, or a page's Stop, Restart, Launch,
// Test, sweep or queue start, or to the Sweep page's context box (3.5.5), or
// the Servers page's memory line (3.5.7):
//
//   node tools/ui-proof-cut.js              every scenario
//   node tools/ui-proof-cut.js --only=2,4   just those (numbers as printed)
//
// No server runs: ui-shot's --answer-ipc says that one does and what it is
// answering, and writes down a stop or a start instead of doing it. As for the
// other proofs it builds the bundle first and empties the Sindri-smoke
// userData; never run it beside `npm test`. Exit code: 0 all passed, 1 not.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const electron = require('electron'); // under plain node: the path to the binary
const Database = require('better-sqlite3');
const { makeTestGguf } = require('./_smoke-helpers');
const { findLlamaBuilds, NO_BUILD } = require('./_smoke-env');

const REPO = path.join(__dirname, '..');
const SMOKE = path.join(process.env.APPDATA || '', 'Sindri-smoke');
const SHOT = path.join(REPO, 'ui-shot.png');
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice(7).split(',').map(Number).filter(Boolean) : [];
const LLAMA = findLlamaBuilds().current;
if (!LLAMA) { console.error(NO_BUILD); process.exit(1); }

const run = (runId, name, state, extra = {}) => ({
  runId, profileId: 70 + runId, profileName: name, companion: false, cpuOnly: false, state, pid: 4242, port: 59999,
  startedAt: '2026-12-15T12:00:00.000Z', elapsedMs: 60000, ...extra,
});
const CHAT = run(1, 'gemma-chat', 'running');
const answering = (...a) => `--answer-ipc=proxy:answers=${JSON.stringify(a)}`;
const FOR_APP = answering({ runId: 1, profileName: 'gemma-chat', count: 1, callers: ['Story app'], direct: 0 });
const ON_PAGE = answering({ runId: 1, profileName: 'gemma-chat', count: 1, callers: [], direct: 1 });
const NOTHING = answering();
const servers = (...list) => `--answer-ipc=proc:server:list=${JSON.stringify(list)}`;
const does = (channel, reply) => `--answer-ipc=${channel}=${JSON.stringify(reply)}`;
const called = (c) => `--expect-ipc=${c}`;
const notCalled = (c) => `--expect-no-ipc=${c}`;
const asked = (n) => `--expect-dialog-count=${n}`;
const SAYS = '--expect-dialog=in the middle of an answer for Story app';
const CUTS = '--expect-dialog=Stopping it now cuts that answer off';
const STOP = 'proc:server:stop';
const RESTART = 'proc:server:restart';
const START = 'proc:server:start';
const CONFLICT = { ok: false, reason: 'exclusive-conflict', active: [{ runId: 1, profileName: 'gemma-chat', port: 59999 }] };

const STARTS = does('sweep:start', { ok: false, reason: 'x', message: 'not really' });
const box = (test) => `--expect-js=(() => { const box = document.querySelector('[data-sweep-ctx]'); return !!box && (${test}); })()`;

const onServers = ['--page=servers', '--wait=2500'];
const scenarios = [
  ['Stop during an answer, declined: it says for whom, and nothing is stopped',
    [...onServers, servers(CHAT), FOR_APP, does(STOP, { ok: true }), '--click=■ Stop', '--dialog=cancel', SAYS, CUTS, asked(1), notCalled(STOP)]],
  ['Stop during an answer, agreed: stopped',
    [...onServers, servers(CHAT), FOR_APP, does(STOP, { ok: true }), '--click=■ Stop', '--dialog=ok', asked(1), called(STOP)]],
  ['Stop during a chat on the server\'s own page: the same question',
    [...onServers, servers(CHAT), ON_PAGE, does(STOP, { ok: true }), '--click=■ Stop', '--dialog=cancel', '--expect-dialog=on its own chat page', asked(1), notCalled(STOP)]],
  ['Stop with nothing being answered: no question',
    [...onServers, servers(CHAT), NOTHING, does(STOP, { ok: true }), '--click=■ Stop', asked(0), called(STOP)]],
  ['Stop when the question cannot be asked: stopped all the same',
    [...onServers, servers(CHAT), '--fail-ipc=proxy:answers', does(STOP, { ok: true }), '--click=■ Stop', asked(0), called(STOP)]],
  ['Restart during an answer, declined',
    [...onServers, servers(CHAT), FOR_APP, does(RESTART, { ok: true, runId: 2 }), '--click=↻ Restart', '--dialog=cancel', SAYS, asked(1), notCalled(RESTART)]],
  ['Restart with nothing being answered: no question',
    [...onServers, servers(CHAT), NOTHING, does(RESTART, { ok: true, runId: 2 }), '--click=↻ Restart', asked(0), called(RESTART)]],
  ['Restart of a crashed server that would displace one in the middle of an answer, declined: one question, no second start',
    [...onServers, servers(CHAT, run(2, 'crashed-one', 'crashed')), FOR_APP, does(START, CONFLICT), '--click=↻ Restart', '--dialog=cancel', SAYS, asked(1), called(START)]],
  ['Launch over a server in the middle of an answer: the question it always asks says so',
    ['--profile=ready-model', '--wait=2500', servers(CHAT), FOR_APP, does(START, CONFLICT), '--click=▶ Launch', '--dialog=cancel',
      '--expect-dialog=Exclusive mode: stop "gemma-chat"', SAYS, CUTS, asked(1), called(START)]],
  ['Launch over an idle server: the same question without it',
    ['--profile=ready-model', '--wait=2500', servers(CHAT), NOTHING, does(START, CONFLICT), '--click=▶ Launch', '--dialog=cancel',
      '--expect-dialog=Exclusive mode: stop "gemma-chat" and start this profile?', asked(1)]],
  ['Test during an answer, declined: no test, and the editor says why',
    ['--profile=ready-model', '--wait=2500', servers(CHAT), FOR_APP, does('sweep:test', { ok: false, reason: 'sweep-active', message: 'not really' }), '--click=🔬 Test', '--dialog=cancel',
      SAYS, asked(1), notCalled('sweep:test'), '--expect=Test did not start: a model is in the middle of an answer']],
  ['Test beside a companion that is answering: it stays loaded, so no question',
    ['--profile=ready-model', '--wait=2500', servers({ ...CHAT, companion: true }), FOR_APP, does('sweep:test', { ok: false, reason: 'sweep-active', message: 'not really' }), '--click=🔬 Test',
      asked(0), called('sweep:test')]],
  ['Start sweep during an answer: the question it always asks says so',
    ['--page=sweep', '--wait=2500', servers(CHAT), FOR_APP, does('sweep:start', { ok: false, reason: 'x', message: 'not really' }), '--click-sel=[data-sweep-start]', '--dialog=cancel',
      '--expect-dialog=will be stopped for the sweep', SAYS, asked(1), notCalled('sweep:start')]],
  ['Start overnight queue during an answer: the same',
    ['--page=overnight', '--wait=2500', servers(CHAT), FOR_APP, does('queue:start', { ok: false, reason: 'x', message: 'not really' }), '--click-sel=input[type=checkbox]', '--click=🌙 Start overnight queue', '--dialog=cancel',
      '--expect-dialog=will be stopped for the whole queue', SAYS, asked(1), notCalled('queue:start')]],
  // The memory line of the Servers page (3.5.7). Its words are gate m8's.
  ['a running model says what was estimated and what it took, above the settings',
    [...onServers, servers({ ...CHAT, loadTimeMs: 9000, vramEstimateMb: 13619, vramActualMb: 13127 }),
      '--expect-js=document.querySelector("[data-run-vram]")?.innerText.replace(/\\s+/g, " ").trim() === "VRAM 13,619 MB estimated → 13,127 MB actual"', asked(0)]],
  ['one that is still loading shows the estimate only',
    [...onServers, servers({ ...CHAT, state: 'loading', vramEstimateMb: 13619, vramActualMb: 6888 }),
      '--expect-js=/13,619 MB estimated → measured once it is loaded/.test(document.querySelector("[data-run-vram]")?.innerText)', asked(0)]],
  ['a run nothing is known of has no such line',
    [...onServers, servers(CHAT), '--expect-js=!document.querySelector("[data-run-vram]")', asked(0)]],
  // The context a sweep asks for (3.5.5, B24). Gate s2 holds what main does with
  // it; this is the box, and what Start sends.
  ['a profile with no context: the box offers one, the page says why, and Start says it will be saved',
    ['--page=sweep', '--wait=2500', servers(), STARTS, '--click-sel=[data-sweep-start]', '--dialog=cancel',
      '--expect=This profile has no context set', '--expect=131,072', box('Number(box.value) >= 4096'), '--expect-dialog=is saved to this profile first', asked(1), notCalled('sweep:start')],
    { ctx: null }],
  ['one typed just before the click is the one that is sent, not the one that was planned',
    ['--page=sweep', '--wait=2500', servers(), STARTS, '--fill=[data-sweep-ctx]=8192', '--click-sel=[data-sweep-start]', '--dialog=ok,ok',
      '--expect-dialog=The context 8,192 is saved', called('sweep:start')],
    { ctx: null, saw: /IPC sweep:start \[\d+,\{.*"ctx":8192\}\]/ }],
  ['nothing in the box: Start is off',
    ['--page=sweep', '--wait=2500', servers(), STARTS, '--fill=[data-sweep-ctx]=', box('document.querySelector("[data-sweep-start]").disabled'), asked(0)],
    { ctx: null }],
  ['a profile that has one: no box, and none is sent',
    ['--page=sweep', '--wait=2500', servers(), STARTS, '--click-sel=[data-sweep-start]', '--dialog=ok,ok',
      '--expect-js=!document.querySelector("[data-sweep-ctx]") && !document.body.innerText.includes("no context set")', called('sweep:start')],
    { saw: /IPC sweep:start \[\d+,\{(?!.*"ctx")/ }],
];

function spawn(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { cwd: REPO, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, SINDRI_SMOKE_LLAMA: LLAMA }, ...opts });
}
function shot(args) {
  const r = spawn(electron, [path.join(__dirname, 'ui-shot.js'), SHOT, ...args], { timeout: 120_000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const built = spawn(process.execPath, [path.join(REPO, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build']);
if (built.status !== 0) { console.error('the bundle did not build:\n' + (built.stdout + built.stderr).slice(-1500)); process.exit(1); }

// An empty smoke userData with one build, and a profile whose model is there
// (Launch and Test ask other questions about one that is not).
fs.rmSync(SMOKE, { recursive: true, force: true });
fs.mkdirSync(SMOKE, { recursive: true });
const seeded = shot(['--seed']);
if (!seeded.out.includes('SHOT_SAVED')) { console.error('the seed run failed:\n' + seeded.out.slice(-1500)); process.exit(1); }
const LIB = path.join(SMOKE, 'lib');
const gguf = makeTestGguf(path.join(LIB, 'pub', 'repo', 'ready.gguf'), { layers: 12, ctx: 131072 });
{
  const db = new Database(path.join(SMOKE, 'sindri.db'));
  const now = new Date().toISOString();
  db.prepare('DELETE FROM profiles').run();
  db.prepare("INSERT INTO profiles (name, model_path, args_json, unrecognized_json, created_at, updated_at) VALUES ('ready-model', ?, ?, '[]', ?, ?)")
    .run(gguf, JSON.stringify({ '--model': gguf, '--ctx-size': '4096' }), now, now);
  db.close();
}

// The one profile's context: 4096, or none for a scenario that says so.
function setCtx(ctx) {
  const db = new Database(path.join(SMOKE, 'sindri.db'));
  db.prepare('UPDATE profiles SET args_json = ?').run(JSON.stringify({ '--model': gguf, ...(ctx ? { '--ctx-size': ctx } : {}) }));
  db.close();
}

let failed = 0;
for (const [i, [what, flags, { ctx = '4096', saw } = {}]] of scenarios.entries()) {
  const n = i + 1;
  if (only.length && !only.includes(n)) continue;
  setCtx(ctx);
  const r = shot(flags);
  if (r.status === 0 && saw && !saw.test(r.out)) { r.status = 1; r.out += `\n  not seen in the output: ${saw}`; }
  if (r.status === 0) { console.log(`  ${String(n).padStart(2)} PASS  ${what}`); continue; }
  failed++;
  console.log(`  ${String(n).padStart(2)} FAIL  ${what} (exit ${r.status})`);
  for (const line of r.out.split(/\r?\n/).filter((l) => /_MISS|STEP_FAILED|^DIALOG|^IPC proc|^IPC sweep|^IPC queue|^CONSOLE_ERRORS|^ {2}\S/.test(l)).slice(0, 10)) console.log(`         ${line.slice(0, 300)}`);
}
const ran = only.length ? only.length : scenarios.length;
console.log(failed ? `\n${failed} of ${ran} scenario(s) FAILED` : `\nall ${ran} scenarios passed`);
process.exit(failed ? 1 : 0);
