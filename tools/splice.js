'use strict';
// Anchor splice for scripted refactors (2026-09-05, session 4 of the hygiene
// follow-ups — every long-function split landed through this).
//
//   node tools/splice.js <file> <startAnchor> <endAnchor> <replacementFile>
//
// Replaces the lines from the one containing startAnchor (inclusive) up to
// the one containing endAnchor (exclusive) with the replacement file's
// content. Each anchor must match exactly ONE line or nothing is written —
// the same all-or-nothing rule as apply-edits.js, for the case apply-edits
// is wrong for: a 200-line body that would otherwise have to be pasted
// verbatim as `old`. Preserves the file's own EOL.
//
// Not a build or runtime dependency; a dev helper beside apply-edits.js.
const fs = require('node:fs');

const [file, startAnchor, endAnchor, replFile] = process.argv.slice(2);
if (!file || !startAnchor || !endAnchor || !replFile) {
  console.error('usage: node tools/splice.js <file> <startAnchor> <endAnchor> <replacementFile>');
  process.exit(2);
}
const src = fs.readFileSync(file, 'utf8');
const eol = src.includes('\r\n') ? '\r\n' : '\n';
const lines = src.split(eol);
const idx = (a) => {
  const hits = lines.map((l, i) => (l.includes(a) ? i : -1)).filter((i) => i >= 0);
  if (hits.length !== 1) {
    console.error(`anchor ${JSON.stringify(a)} matched ${hits.length} lines; nothing written`);
    process.exit(1);
  }
  return hits[0];
};
const s = idx(startAnchor);
const e = idx(endAnchor);
if (e <= s) { console.error('end anchor precedes start anchor; nothing written'); process.exit(1); }
let repl = fs.readFileSync(replFile, 'utf8').replace(/\r\n/g, '\n');
if (repl.endsWith('\n')) repl = repl.slice(0, -1);
const out = [...lines.slice(0, s), ...repl.split('\n'), ...lines.slice(e)].join(eol);
fs.writeFileSync(file, out);
console.log(`${file}: replaced lines ${s + 1}-${e} (${e - s} lines) with ${repl.split('\n').length} lines`);
