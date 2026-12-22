'use strict';
// Hardware fingerprint + VRAM probes (AD-5), with vramTotalMB() for the
// estimator's budget bar (detect, never
// hardcode — PRD §4.6). All nvidia-smi calls are best-effort with fallbacks.

const os = require('node:os');
const { execFile } = require('node:child_process');

let _cachedFingerprint = null;
let _cachedTotal = null;
// nvidia-smi answers in ~100 ms; a wedged driver must not stall a launch or a save.
const SMI_TIMEOUT_MS = 5000;

function smiQuery(fields) {
  return new Promise((resolve) => {
    execFile('nvidia-smi', [`--query-gpu=${fields}`, '--format=csv,noheader,nounits'],
      { timeout: SMI_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(null);
        resolve(String(stdout).trim().split('\n')[0]);
      });
  });
}

// Current total VRAM in use across the GPU (all processes), MB. Null if no nvidia-smi.
async function vramUsedMB() {
  const line = await smiQuery('memory.used');
  // Number(null) is 0: a failed or timed-out nvidia-smi read as "nothing in
  // use" until 3.5.1, which blinded the sweep's baseline and its foreign-VRAM
  // check for that reading.
  if (line == null || !String(line).trim()) return null;
  const n = Number(line);
  return Number.isFinite(n) ? n : null;
}

// Total device VRAM, MB. Cached after first success. Null if no nvidia-smi.
async function vramTotalMB() {
  if (_cachedTotal != null) return _cachedTotal;
  const line = await smiQuery('memory.total');
  const n = Number(line);
  if (Number.isFinite(n) && n > 0) _cachedTotal = n;
  return _cachedTotal;
}

// The card as a person would write it: "NVIDIA GeForce RTX 5080, 16 GB". Null
// if no nvidia-smi. (The fingerprint's gpuTag is a cache key, not a name.)
async function gpuLabel() {
  const line = await smiQuery('name,memory.total');
  if (!line) return null;
  const [name, mb] = line.split(',').map((s) => s.trim());
  return cardLabel({ name, totalMb: Number(mb) });
}

function cardLabel({ name, totalMb }) {
  const gb = Math.round(totalMb / 1024);
  return Number.isFinite(gb) && gb > 0 ? `${name}, ${gb} GB` : name || null;
}

// --- what is in this PC, for words on the screen (3.5.5) ---------------------
// Every number Sindri works with is the FIRST card's (the readers above). This
// one reads them all, with the driver, so that the app can say what it does
// not handle: no NVIDIA card, a second one, a driver or a card the updater's
// builds do not run on (gpu-notices.js). Nothing is calculated from it, and
// nothing is cached: it is asked when the window opens, when the Setup page
// does, and at an update check.
//
// A gate puts a stand-in in nvidia-smi's place. Production never calls this.
const survey = { smiCommand: ['nvidia-smi'], smiTimeoutMs: SMI_TIMEOUT_MS };
function configure(over) { Object.assign(survey, over); }

function runSmi(args) {
  const [exe, ...before] = survey.smiCommand;
  return new Promise((resolve) => {
    execFile(exe, [...before, ...args], { timeout: survey.smiTimeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        out: String(stdout || ''),
        missing: !!err && err.code === 'ENOENT',       // there is no such tool on this PC
        timedOut: !!err && err.killed === true,
        code: !err ? 0 : typeof err.code === 'number' ? err.code : null,
        said: String(stdout || '').trim() || String(stderr || '').trim(),
      });
    });
  });
}
const linesOf = (text) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// { status, cards: [{ name, totalMb, computeCap }], driver, driverCuda, detail }
//   ok         the cards, in nvidia-smi's order
//   none       it was asked and there is none: the tool's own "No devices
//              were found" (exit 6)
//   no-tool    there is no nvidia-smi to ask. Most likely no NVIDIA card; but a
//              card without its driver looks the same, and so would a driver
//              so old that it keeps the tool in a folder nothing searches.
//   no-answer  it could not be asked — a hang, a driver that is not talking
//              (exit 9), an empty answer. NEVER read as "no card": a busy
//              driver must not tell someone their card is gone.
// What cannot be read is null. Three questions, because one field an old
// nvidia-smi does not know fails the whole query (exit 2), and it is the PC
// with the old driver that has to be told so.
async function gpuSurvey() {
  const [list, caps, table] = await Promise.all([
    runSmi(['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']),
    runSmi(['--query-gpu=compute_cap', '--format=csv,noheader,nounits']),
    runSmi([]),
  ]);
  const nothing = { cards: [], driver: null, driverCuda: null };
  if (list.missing) return { status: 'no-tool', ...nothing, detail: null };
  if (list.code === 6 || /no devices were found/i.test(list.out)) return { status: 'none', ...nothing, detail: null };
  // A card is a row with a comma. The tool may add a line of its own ("WARNING:
  // infoROM is corrupted at gpu …"), and that is not a second card.
  const rows = list.code === 0 ? linesOf(list.out).filter((l) => l.includes(',')) : [];
  if (!rows.length) {
    const detail = list.timedOut ? `nvidia-smi gave no answer in ${survey.smiTimeoutMs / 1000} s`
      : list.said ? linesOf(list.said)[0].slice(0, 200) : 'nvidia-smi answered with nothing';
    return { status: 'no-answer', ...nothing, detail };
  }
  const capRows = caps.code === 0 ? linesOf(caps.out).filter((l) => /^(\d|\[)/.test(l)) : []; // "12.0", "[N/A]"
  const cards = rows.map((row, i) => {
    const comma = row.lastIndexOf(',');
    const cap = capRows.length === rows.length ? Number(capRows[i]) : NaN;
    return { name: row.slice(0, comma).trim(), totalMb: Number(row.slice(comma + 1)), computeCap: cap > 0 ? cap : null };
  });
  // The table's first line names both. Two shapes of it are known: "Driver
  // Version" and "CUDA Version" (NVIDIA's example for 580.65.06), and "KMD
  // Version" and "CUDA UMD Version" (621.24, this PC). The query has no field
  // for the second, and its driver_version goes away in CUDA 14 (nvidia-smi's
  // own note). A third shape would read as unknown, and nothing would be said.
  const driver = /\b(?:Driver|KMD) Version:\s*(\d+(?:\.\d+)+)/.exec(table.out);
  const driverCuda = /\bCUDA (?:UMD )?Version:\s*(\d+\.\d+)/.exec(table.out);
  return { status: 'ok', cards, driver: driver && driver[1], driverCuda: driverCuda && driverCuda[1], detail: null };
}

async function getHardwareFingerprint() {
  if (_cachedFingerprint) return _cachedFingerprint;
  const cpu = cpuTag();
  const ram = `${Math.round(os.totalmem() / 1e9)}GB`;
  const gpu = await gpuTag();
  _cachedFingerprint = `${gpu}_${cpu}_${ram}RAM`;
  return _cachedFingerprint;
}

function cpuTag() {
  const model = ((os.cpus() && os.cpus()[0] && os.cpus()[0].model) || 'CPU').trim();
  const intel = model.match(/\bi[3579]-\w+/i);
  if (intel) return intel[0];
  const amd = model.match(/\b\d{3,4}[A-Z]{0,3}\d?\b/);
  if (amd) return amd[0];
  return model.replace(/\(R\)|\(TM\)|Processor|CPU|Core|@.*$/gi, '').replace(/\s+/g, '').slice(0, 16) || 'CPU';
}

function gpuTag() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: SMI_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve('GPU');
        try {
          const first = stdout.trim().split('\n')[0];
          const [nameRaw, memRaw] = first.split(',').map((s) => s.trim());
          const nameMatch = nameRaw.match(/RTX\s*\w+|GTX\s*\w+|[A-Z]\d{3,4}/i);
          const name = (nameMatch ? nameMatch[0] : nameRaw).replace(/\s+/g, '');
          const gb = Math.round(Number(memRaw) / 1024);
          resolve(Number.isFinite(gb) && gb > 0 ? `${name}-${gb}GB` : name);
        } catch {
          resolve('GPU');
        }
      });
  });
}

// Physical core count (not logical): the thread-polish ladder tops out at
// physical P-cores — hyperthreads against saturated memory bandwidth hurt.
// CIM query with a logical/2 fallback; cached after first success.
let _cachedCores = null;
function physicalCoreCount() {
  if (_cachedCores != null) return Promise.resolve(_cachedCores);
  return new Promise((resolve) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_Processor | Measure-Object -Sum NumberOfCores).Sum'],
      { timeout: 10_000, windowsHide: true },
      (err, stdout) => {
        const n = Number(String(stdout || '').trim());
        if (!err && Number.isFinite(n) && n > 0) { _cachedCores = n; return resolve(n); }
        const logical = (os.cpus() || []).length;
        _cachedCores = Math.max(1, Math.floor(logical / 2) || logical);
        resolve(_cachedCores);
      });
  });
}

module.exports = { getHardwareFingerprint, gpuLabel, cardLabel, gpuSurvey, configure, vramUsedMB, vramTotalMB, physicalCoreCount };
