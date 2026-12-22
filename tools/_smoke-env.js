'use strict';
// What the gates and the page proofs need from the PC they run on: a
// llama-server.exe, a small model, and the files the live legs use. The one
// place that looks for them (B20, B22).
//
// The order: the environment, then smoke.local.env beside this file, then what
// is installed. The local file is gitignored, so each PC keeps its own paths in
// it and `npm test` needs no typing; smoke.example.env lists every variable.
// Node's own loader reads it: backslashes as they are, and a variable that is
// already set wins, an empty one included (SINDRI_SMOKE_MODEL= turns it off).
//
// Plain node: no Electron here, the runner and the page proofs use it too.
const fs = require('node:fs');
const path = require('node:path');

const LOCAL_FILE = path.join(__dirname, 'smoke.local.env');
if (fs.existsSync(LOCAL_FILE)) process.loadEnvFile(LOCAL_FILE);

// The file a variable names, or null when it is not set. One that leads nowhere
// is an error: the gates used to take another build instead, and m5 left its
// real-model leg out, both without a word.
function envFile(name) {
  const p = process.env[name];
  if (!p) return null;
  if (!fs.existsSync(p)) throw new Error(`${name} is set to ${p}, and there is no such file`);
  return p;
}

// Where the updater installs is a setting (`llama_install_dir`, PRD §4.14). That
// one row is read from the real database, read-only; nothing else of the real
// userData is touched, and a PC with no Sindri on it has none. `app` is missing
// in a plain node script.
function liveInstallDir() {
  try {
    const { app } = require('electron');
    const Database = require('better-sqlite3');
    const appData = app ? app.getPath('appData') : process.env.APPDATA;
    const db = new Database(path.join(appData, 'Sindri', 'sindri.db'), { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'llama_install_dir'").get();
      return row && row.value ? row.value : null;
    } finally { db.close(); }
  } catch { return null; }
}

// C:\Tools is where Sindri installs builds until a folder is picked.
// SINDRI_SMOKE_LLAMA_ROOTS (`;`-separated) replaces the list.
function llamaRoots() {
  if (process.env.SINDRI_SMOKE_LLAMA_ROOTS) return process.env.SINDRI_SMOKE_LLAMA_ROOTS.split(';').map((s) => s.trim()).filter(Boolean);
  const roots = ['C:\\Tools'];
  const live = liveInstallDir();
  if (live && !roots.some((r) => r.toLowerCase() === live.toLowerCase())) roots.push(live);
  return roots;
}

// The gates' default build is the NEWEST installed one — the highest-numbered
// llama-b<N>, the updater's layout. It was a fixed b10068 until 2026-10-07: the
// app moved to b11445 over two months of updates while every "35/35" proved
// July's build, and the first run against the current one was 31/35 (lesson
// #52). SINDRI_SMOKE_LLAMA pins another; SINDRI_SMOKE_LLAMA_NEW pins `newest`
// alone (m10's convert leg). `old` is a second build for the legs about two:
// SINDRI_SMOKE_LLAMA_OLD, or the oldest other one installed.
function findLlamaBuilds() {
  const found = [];
  for (const root of llamaRoots()) {
    let names;
    try { names = fs.readdirSync(root); } catch { continue; }   // a root that is not there is not an error
    for (const d of names) {
      const m = d.match(/^llama(?:-b(\d+))?$/);                 // a bare `llama` folder comes last
      const exe = m && path.join(root, d, 'llama-server.exe');
      if (exe && fs.existsSync(exe)) found.push({ n: Number(m[1] || 0), exe });
    }
  }
  found.sort((a, b) => b.n - a.n);
  const installed = found.length ? found[0].exe : null;
  const current = envFile('SINDRI_SMOKE_LLAMA') || installed;
  const others = found.filter((b) => b.exe !== current);
  return {
    current,
    old: envFile('SINDRI_SMOKE_LLAMA_OLD') || (others.length ? others[others.length - 1].exe : null),
    newest: envFile('SINDRI_SMOKE_LLAMA_NEW') || installed,
  };
}

// The small model every gate with a real server in it loads, on the CPU.
const findSmokeModel = () => envFile('SINDRI_SMOKE_MODEL');

const NO_BUILD = 'no llama-server.exe found. Install a llama.cpp build from Sindri\'s Setup page (it looks in C:\\Tools and the folder picked there), or set SINDRI_SMOKE_LLAMA to a llama-server.exe; tools/smoke.example.env has every variable';
const NO_MODEL = 'no small model. Set SINDRI_SMOKE_MODEL to a small chat model\'s .gguf, about 1 GB; tools/smoke.example.env names the one these gates were written with';

// A leg behind one of these waits on a real model or a download, on clocks of
// its own: the runner gives the gates longer when one is set.
const LIVE_LEGS = ['SINDRI_SMOKE_LLAMA_REAL', 'SINDRI_SMOKE_NET', 'SINDRI_SMOKE_EMBED_MODEL', 'SINDRI_SMOKE_SPLIT_PART1', 'SINDRI_SMOKE_FT'];
const liveLegsOn = () => LIVE_LEGS.some((name) => process.env[name] && process.env[name] !== '0');

module.exports = { envFile, findLlamaBuilds, findSmokeModel, liveLegsOn, NO_BUILD, NO_MODEL };
