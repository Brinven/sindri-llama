'use strict';
// Mutation check: prove that a gate's legs can fail. Break one piece of a
// source file, run one gate, report the first FAIL line, put the file back —
// for every mutation in a spec. A fix is test-first when its leg was red
// before the code existed; this is the same question asked afterwards, of
// every branch the fix has (written 2026-12-15, for the pre-release fixes).
//
//   node tools/mutate.js <spec.js> [options for run-smokes.js]
//
// --timeout=<seconds> is the one to give: a mutation can make a gate hang, and
// the runner's own limit is ten minutes.
//
// The spec is a throwaway file, usually in a scratch folder:
//
//   module.exports = {
//     file: 'src/main/db.js',          // repo-relative
//     gate: 'migrate',                 // a test:smoke:<id>
//     mutations: [
//       { name: 'no transaction round a step', old: "d.exec('BEGIN');\n", new: '' },
//     ],
//   };
//
// Each `old` must occur exactly once in the file, or the mutation is skipped
// and counted as not caught. Exit code: 0 every mutation caught, 1 otherwise.
//
// READ WHY EACH ONE FAILED. "caught" means the gate went red, not that the
// leg written for that branch did: a fixture an earlier run changed, or a
// scenario that never leaves the state it claims to, also reads as caught —
// or as survived. The FAIL line is printed so the reason can be checked
// against the mutation's name (both happened on the day this was written).
//
// A gate that was never run proves nothing: when run-smokes.js refuses (a sweep
// is running) or the gate cannot run on this PC, this stops, with the file put
// back.
//
// The source file is restored in a `finally`, but a killed run leaves the
// last mutation in place: `git diff` the file after an interrupted run.
// Gates share one userData and must run serially — never beside `npm test`.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const specPath = process.argv[2];
if (!specPath) { console.error('usage: node tools/mutate.js <spec.js>'); process.exit(2); }
const spec = require(path.resolve(specPath));
if (!spec || typeof spec.file !== 'string' || typeof spec.gate !== 'string' || !Array.isArray(spec.mutations)) {
  console.error('the spec must export { file, gate, mutations: [{ name, old, new }] }');
  process.exit(2);
}

const target = path.resolve(REPO, spec.file);
const original = fs.readFileSync(target, 'utf8');
let notCaught = 0;
try {
  for (const m of spec.mutations) {
    const count = original.split(m.old).length - 1;
    if (count !== 1) {
      console.log(`${m.name}: SKIPPED — the text to replace occurs ${count} times`);
      notCaught++;
      continue;
    }
    fs.writeFileSync(target, original.replace(m.old, () => m.new));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'run-smokes.js'), `--only=${spec.gate}`, ...process.argv.slice(3)], { cwd: REPO, encoding: 'utf8' });
    const out = (r.stdout || '') + (r.stderr || '');
    if (r.status === 0) {
      console.log(`${m.name}: SURVIVED — the gate still passes`);
      notCaught++;
      continue;
    }
    if (r.status !== 1) throw new Error(`the gate did not run, so "${m.name}" is not answered (run-smokes.js ended with ${r.status === null ? r.signal : r.status}):\n${out.trim()}`);
    const failLine = out.split(/\r?\n/).find((l) => /_SMOKE_FAIL|TIMED OUT/.test(l));
    console.log(`${m.name}: caught — ${(failLine || out.trim().split(/\r?\n/).slice(-3).join(' | ')).trim().slice(0, 300)}`);
  }
} finally {
  fs.writeFileSync(target, original);
}
console.log(notCaught ? `${notCaught} of ${spec.mutations.length} mutation(s) not caught` : `all ${spec.mutations.length} mutations caught`);
process.exit(notCaught ? 1 : 0);
