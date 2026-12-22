'use strict';
// Runs every test:smoke:* gate from package.json, SERIALLY, and reports one
// line per gate plus a summary. CLAUDE.md §7 calls the gates a flat acceptance
// checklist; until 2026-09-05 that meant 36 commands by hand.
//
// Serial is not optional: every gate wipes and reuses the same Sindri-smoke
// userData dir, and several spawn the real llama-server.exe.
//
//   npm test                       every gate, stop at the first FAIL
//   npm test -- --continue         every gate, keep going after a FAIL
//   npm test -- --only=m4,m9       just those (ids are the suffix of test:smoke:<id>)
//   npm test -- --verbose          print each gate's full output, not only on FAIL
//   npm test -- --timeout=900      seconds a gate may take (see LIMIT_S)
//   npm test -- --anyway           run although Sindri is measuring something
//
// A gate passes only when its process exits 0 AND prints its <ID>_SMOKE_PASS
// sentinel with no <ID>_SMOKE_FAIL. Three other endings (B20, 2026-12-17):
//   TIMED OUT      it ran past its limit; it and everything it started is ended
//   COULD NOT RUN  <ID>_SMOKE_BLOCKED: this PC has no llama-server or no small
//                  model. The gates after it still run, and the summary names
//                  the variable to set
//   SKIPPED        <ID>_SMOKE_SKIP: the whole gate is a leg nobody asked for
// A passing gate can have left legs out; each says so through skip() in
// _smoke-helpers.js and the summary lists them. What a gate needs from the PC
// is found by _smoke-env.js, and smoke.example.env lists the variables.
//
// Exit code: 0 everything this PC was asked to run passed; 1 a gate failed or
// timed out; 2 bad arguments; 3 stopped, Sindri is measuring; 4 nothing failed,
// but some gates could not run here.
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');
const electron = require('electron'); // under plain node this is the path to the binary
const { liveLegsOn } = require('./_smoke-env');

const REPO = path.join(__dirname, '..');

const argv = process.argv.slice(2);
const valueOf = (name) => { const a = argv.findLast((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const only = (valueOf('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
const keepGoing = argv.includes('--continue');
const verbose = argv.includes('--verbose');
const anyway = argv.includes('--anyway');
const unknownFlags = argv.filter((a) => !['--continue', '--verbose', '--anyway'].includes(a) && !/^--(only|timeout|gates)=./.test(a));
if (unknownFlags.length) {
  console.error(`unknown option(s): ${unknownFlags.join(' ')}`);
  process.exit(2);
}

// The slowest gate (f1) took 130 s on 2026-12-17, on a 12-core PC with an SSD; a
// slower one must not run out of time. A live leg loads a real model or
// downloads a build, on clocks of its own.
const LIMIT_S = valueOf('timeout') !== null ? Number(valueOf('timeout')) : (liveLegsOn() ? 1800 : 600);
if (!(LIMIT_S > 0 && LIMIT_S <= 86400)) {
  console.error(`--timeout is a number of seconds, up to 86400: ${valueOf('timeout')}`);
  process.exit(2);
}

// --gates=<file.json> is for the runner's own gate: { id: script } instead of
// package.json's list.
const PREFIX = 'test:smoke:';
const gates = valueOf('gates')
  ? Object.entries(require(path.resolve(valueOf('gates')))).map(([id, script]) => ({ id, script }))
  : Object.entries(require(path.join(REPO, 'package.json')).scripts)
    .filter(([name]) => name.startsWith(PREFIX))
    .map(([name, cmd]) => ({ id: name.slice(PREFIX.length), script: cmd.replace(/^electron\s+/, '') }));

const missing = only.filter((id) => !gates.some((g) => g.id === id));
if (missing.length) {
  console.error(`unknown gate(s): ${missing.join(', ')}\nknown: ${gates.map((g) => g.id).join(' ')}`);
  process.exit(2);
}
const picked = only.length ? gates.filter((g) => only.includes(g.id)) : gates;

// Is the Sindri on this PC in the middle of a sweep? The gates keep the CPU
// busy and some load a model: on 2026-12-16 they skewed two
// sweeps by a third and more. Read-only, and looked at before every gate, since
// one can start while the gates run. No database, or one that cannot be read,
// is a PC where nothing is being measured.
function measuring() {
  if (anyway || !process.env.APPDATA) return null;
  let db;
  try { db = new (require('better-sqlite3'))(path.join(process.env.APPDATA, 'Sindri', 'sindri.db'), { readonly: true, fileMustExist: true }); } catch { return null; }
  const running = (table) => { try { return !!db.prepare(`SELECT 1 FROM ${table} WHERE status = 'running'`).get(); } catch { return false; } };
  try { return running('sweep_queues') ? 'a sweep queue' : running('sweeps') ? 'a sweep' : null; } finally { db.close(); }
}

// One gate, with a limit. Its whole tree is ended when it runs out: a gate's
// children (a stand-in server, m7's victim) would outlive their parent, and one
// that still holds the gate's output would keep a plain wait from ever ending.
const DRAIN_MS = 5000;
function runGate(script) {
  return new Promise((resolve) => {
    const child = spawn(electron, [path.resolve(REPO, script)], { cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const text = { stdout: '', stderr: '' };
    for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (d) => { text[name] += d; });
    let timedOut = false, drain = null;
    const done = (over) => {
      clearTimeout(limit); clearTimeout(drain);
      child.stdout.destroy(); child.stderr.destroy();
      resolve({ out: text.stdout + text.stderr, status: child.exitCode, signal: child.signalCode, timedOut, held: false, ...over });
    };
    const limit = setTimeout(() => {
      timedOut = true;
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => { child.kill(); });
    }, LIMIT_S * 1000);
    child.once('error', (e) => { text.stderr += `\n${e.message}`; done({}); });
    // 'exit' is the gate's end, 'close' the end of its output. The two lie apart
    // only when something the gate started still holds that output.
    child.once('exit', () => { drain = setTimeout(() => done({ held: true }), DRAIN_MS); });
    child.once('close', () => done({}));
  });
}

function tail(text, n) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-n).map((l) => '      ' + l).join('\n');
}

function verdict(id, r) {
  const line = (word) => { const m = new RegExp(`_SMOKE_${word}: (.+)`).exec(r.out); return m ? m[1].trim() : null; };
  const exit = `exit ${r.status === null ? r.signal : r.status}`;
  if (r.timedOut) return { state: 'failed', word: 'TIMED OUT', note: `the limit is ${LIMIT_S}s; --timeout=<seconds> sets another` };
  if (/_SMOKE_FAIL\b/.test(r.out)) return { state: 'failed', word: 'FAIL', note: exit };
  if (line('BLOCKED')) return { state: 'blocked', word: 'COULD NOT RUN', why: line('BLOCKED') };
  if (r.held) return { state: 'failed', word: 'FAIL', note: `${exit}, but a process it started is still running` };
  if (r.status === 0 && line('SKIP')) return { state: 'skipped', word: 'SKIPPED', legs: [line('SKIP')] };
  if (r.status === 0 && /_SMOKE_PASS\b/.test(r.out)) return { state: 'passed', word: 'PASS', legs: [...r.out.matchAll(/^ {2}SKIPPED: (.+?)\r?$/gm)].map((m) => m[1]) };
  return { state: 'failed', word: 'FAIL', note: exit };
}

async function main() {
  const results = [];
  const tStart = Date.now();
  console.log(`running ${picked.length} gate(s) serially${keepGoing ? '' : ' (stop at first FAIL)'}\n`);
  let busy = null;
  for (const g of picked) {
    busy = measuring();
    if (busy) break;
    const t0 = Date.now();
    process.stdout.write(`  ${g.id.padEnd(8)}`);
    const r = await runGate(g.script);
    const v = verdict(g.id, r);
    results.push({ id: g.id, legs: [], ...v });
    console.log(`${v.word}  ${((Date.now() - t0) / 1000).toFixed(1)}s${v.note ? ` (${v.note})` : ''}`);
    if (v.state === 'failed' || verbose) console.log(tail(r.out, v.state === 'failed' ? 40 : 200) + '\n');
    if (v.state === 'failed' && !keepGoing) break;
  }

  const of = (state) => results.filter((x) => x.state === state);
  const ids = (list) => list.map((x) => x.id).join(' ');
  const notRun = picked.length - results.length;
  console.log(`\n${of('passed').length}/${picked.length} passed in ${((Date.now() - tStart) / 1000).toFixed(0)}s`
    + (of('failed').length ? `, FAILED: ${ids(of('failed'))}` : '')
    + (of('blocked').length ? `, ${of('blocked').length} could not run` : '')
    + (of('skipped').length ? `, ${of('skipped').length} skipped` : '')
    + (notRun ? `, ${notRun} not run` : ''));
  for (const why of new Set(of('blocked').map((x) => x.why))) {
    console.log(`\ncould not run (${ids(of('blocked').filter((x) => x.why === why))}):\n  ${why}`);
  }
  const legs = results.flatMap((x) => x.legs.map((leg) => `  ${x.id.padEnd(8)}${leg}`));
  if (legs.length) console.log(`\nleft out, ${legs.length}:\n${legs.join('\n')}`);
  if (busy) {
    console.error(`\nstopped: Sindri is running ${busy}, and the gates would skew what it measures. Wait for it to end, or add --anyway.`
      + '\n(If Sindri is not open, the last one was cut off by a crash; opening Sindri closes it.)');
    return 3;
  }
  return of('failed').length || notRun ? 1 : of('blocked').length ? 4 : 0;
}

// exitCode, not exit(): a piped stdout would lose the end of the summary.
main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
