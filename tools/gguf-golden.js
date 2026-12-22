'use strict';
// Golden snapshot of gguf-meta's readers over every GGUF the REAL database
// knows (models table + every profile's --model / --model-draft / --mmproj).
// Not a gate — a dev helper for refactoring the binary-format code: run it
// before the change and after, and diff the two files. The gates' hand-made
// GGUFs cannot see a per-layer array or a 57-key tokenizer table the way a
// real Gemma4 file does; 106 real files can (first use 2026-09-05, when the
// two byte readers became one — byte-identical output before and after).
//
//   npm run gguf:golden -- before.json
//   ... change gguf-meta.js ...
//   npm run gguf:golden -- after.json
//   fc before.json after.json        (or `cmp` / `diff` under Git Bash)
// A plain node script since session 8 (2026-09-06); it ran under
// ELECTRON_RUN_AS_NODE before, when better-sqlite3 was Electron-ABI.
//
// Opens the DB read-only; the app may be running. Chat templates are recorded
// as length + sha1 so the snapshot stays small. Four readers per file: the
// metadata walk, the kind probe, the part facts and the chat template.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const repo = path.join(__dirname, '..');
const Database = require(path.join(repo, 'node_modules', 'better-sqlite3'));
const gguf = require(path.join(repo, 'src', 'main', 'gguf-meta.js'));

const out = process.argv[2];
if (!out) {
  console.error('usage: npm run gguf:golden -- <out.json>');
  process.exit(2);
}
const dbPath = process.env.SINDRI_DB || path.join(process.env.APPDATA, 'Sindri', 'sindri.db');
const db = new Database(dbPath, { readonly: true });
const paths = new Set();
for (const r of db.prepare('SELECT path FROM models').all()) paths.add(r.path);
for (const r of db.prepare('SELECT model_path, args_json FROM profiles').all()) {
  if (r.model_path) paths.add(r.model_path);
  try {
    const a = JSON.parse(r.args_json || '{}');
    for (const k of ['--model', '--model-draft', '--spec-draft-model', '--mmproj']) {
      if (typeof a[k] === 'string' && a[k]) paths.add(a[k]);
    }
  } catch { /* a corrupt args_json contributes no paths */ }
}
db.close();

const result = {};
let n = 0;
const t0 = Date.now();
for (const p of [...paths].sort()) {
  if (!fs.existsSync(p)) { result[p] = 'missing'; continue; }
  const rec = {};
  try { rec.meta = gguf.parseGgufMeta(p); } catch (e) { rec.meta = 'ERR ' + e.message; }
  try { rec.kind = gguf.probeGgufKind(p); } catch (e) { rec.kind = 'ERR ' + e.message; }
  // The file's own part facts, tensor table included (2026-12-15): probeGgufKind
  // keeps three of them, and a change to the tensor walk moved nothing here.
  try { rec.parts = gguf.readPartFacts(p); } catch (e) { rec.parts = 'ERR ' + e.message; }
  try {
    const t = gguf.readChatTemplate(p);
    rec.template = t == null ? null : { len: t.length, sha1: crypto.createHash('sha1').update(t).digest('hex') };
  } catch (e) { rec.template = 'ERR ' + e.message; }
  result[p] = rec;
  n++;
}
fs.writeFileSync(out, JSON.stringify(result, null, 1));
console.log(`${n} files read (${paths.size} paths) in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${out}`);
