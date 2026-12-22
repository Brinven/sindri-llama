'use strict';
// Which of the log parser's patterns have gone silent (3.5.5). llama.cpp
// renames its log lines without notice: "CLIP using CUDA0 backend" became
// "mtmd_backends: using CUDA0 backend" in November 2026, and for a month the
// "vision encoder on CPU" warning was dead and every vision run's projector was
// missing from its "actual" figure. Gate m8 could not see it: it holds each
// pattern to a line captured once, from the build of that day.
//
// This replays the stored run logs through the real parser and prints, per
// pattern, the share of started servers it fired for, month by month. A pattern
// that fired before and does not now is named at the end. Not every one is a
// fault: a flag that went out of use is silent too. Read it after a run of
// llama.cpp updates.
//
//   npm run log:liveness
//
// A plain node script; it only reads (SINDRI_DB points it at another database).
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createLogParser } = require('../src/main/log-parser');

const HEAD_BYTES = 2_000_000; // a load, and the first requests after it
const FIRED = 0.05;           // "fired before": in one server of twenty, in some earlier month
const ENOUGH = 20;            // a month with fewer servers than this says little

const dbPath = process.env.SINDRI_DB || path.join(process.env.APPDATA || '', 'Sindri', 'sindri.db');
if (!fs.existsSync(dbPath)) { console.error(`no Sindri database at ${dbPath} (set SINDRI_DB)`); process.exit(1); }
const db = new Database(dbPath, { readonly: true });

const servers = {};         // month -> servers that came up
const fired = new Map();    // pattern id -> { month: servers it fired for }
for (const r of db.prepare('SELECT started_at, log_path FROM runs WHERE log_path IS NOT NULL ORDER BY id').all()) {
  let fd;
  try { fd = fs.openSync(r.log_path, 'r'); } catch { continue; } // pruned
  const ids = new Set();
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, fs.fstatSync(fd).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    const parser = createLogParser({ onEvent: (e) => ids.add(e.id) });
    parser.push(buf);
    parser.flush();
  } finally { fs.closeSync(fd); }
  if (!ids.has('listening')) continue;
  const month = String(r.started_at).slice(0, 7);
  servers[month] = (servers[month] || 0) + 1;
  for (const id of ids) {
    if (!fired.has(id)) fired.set(id, {});
    fired.get(id)[month] = (fired.get(id)[month] || 0) + 1;
  }
}

const months = Object.keys(servers).sort();
if (!months.length) { console.log('no stored run log of a server that came up'); process.exit(0); }
const share = (id, month) => (fired.get(id)[month] || 0) / servers[month];
console.log('pattern'.padEnd(18) + months.map((m) => m.padStart(9)).join(''));
console.log('(servers)'.padEnd(18) + months.map((m) => String(servers[m]).padStart(9)).join(''));
for (const id of [...fired.keys()].sort()) console.log(id.padEnd(18) + months.map((m) => `${Math.round(100 * share(id, m))}%`.padStart(9)).join(''));

const last = months.filter((m) => servers[m] >= ENOUGH).pop();
const silent = last ? [...fired.keys()].filter((id) => !fired.get(id)[last] && months.some((m) => m < last && servers[m] >= ENOUGH && share(id, m) >= FIRED)) : [];
console.log(silent.length
  ? `\nsilent in ${last}, and not before: ${silent.join(', ')} — renamed by llama.cpp, or no longer used?`
  : `\nnothing that fired before is silent in ${last || 'the last month'}`);
