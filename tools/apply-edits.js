'use strict';
// Exact-match batch editor for scripted sessions (2026-09-05).
//
//   node tools/apply-edits.js <edits.json>
//
// edits.json = [{ file, old, new, count? }, ...] with `file` relative to the
// repo root. Every `old` must match exactly `count` times (default 1) in its
// file and all occurrences are replaced; CRLF files are handled by
// normalising the edit's "\n" to the file's own EOL. Nothing is written
// unless every edit in the batch matches — a miss aborts the whole run, so a
// half-applied batch cannot exist. The count assertion is the point: it
// caught a duplicated line that a plain replace would have silently doubled.
//
// Not a build or runtime dependency; a dev helper beside splice.js.
const fs = require('node:fs');
const path = require('node:path');

const repo = path.join(__dirname, '..');
const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/apply-edits.js <edits.json>');
  process.exit(2);
}
const edits = JSON.parse(fs.readFileSync(file, 'utf8'));
if (!Array.isArray(edits) || !edits.length) {
  console.error('edits.json must be a non-empty array of {file, old, new, count?}');
  process.exit(2);
}

const byFile = new Map();
for (const e of edits) {
  const p = path.join(repo, e.file);
  if (!byFile.has(p)) byFile.set(p, fs.readFileSync(p, 'utf8'));
  let s = byFile.get(p);
  const eol = s.includes('\r\n') ? '\r\n' : '\n';
  const oldS = e.old.replace(/\n/g, eol);
  const newS = e.new.replace(/\n/g, eol);
  const want = e.count || 1;
  const count = s.split(oldS).length - 1;
  if (count !== want) {
    console.error(`${e.file}: expected exactly ${want} match(es), found ${count} for:\n${e.old.slice(0, 200)}`);
    process.exit(1);
  }
  s = s.split(oldS).join(newS);
  byFile.set(p, s);
}
for (const [p, s] of byFile) fs.writeFileSync(p, s);
console.log(`applied ${edits.length} edit(s) across ${byFile.size} file(s)`);
