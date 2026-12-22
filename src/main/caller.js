'use strict';
// Who is on the other end of a proxied request (2026-10-11). The proxy binds
// 127.0.0.1, so every client is a process on this machine, and Windows knows
// which one owns the client side of the connection.
//
// Field report behind it: a 12B model kept being loaded every ten minutes and
// nothing in Sindri could say by whom — proxy_requests recorded the route and
// never the caller.
//
// Two stages, because the first has to happen while the connection is open and
// the second is slow:
//   1. synchronous, at request arrival: client port -> owning PID
//      (GetExtendedTcpTable) -> exe path. A one-shot curl is gone before a
//      PowerShell could start, so this floor is taken immediately.
//   2. asynchronous, cached per process: the command line (CIM), and for a PM2
//      service its name. PM2's fork mode runs every app as
//      `node …\pm2\lib\ProcessContainerFork.js` — the script is in the
//      environment, not the command line — so the name comes from PM2's own
//      pid files.
// The label is a best guess and is shown as one: the PID, exe and command line
// travel with it. Nothing here may ever take a request down — every entry
// point returns null on failure.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const jobObject = require('./job-object');

const AF_INET = 2;
const TCP_TABLE_OWNER_PID_CONNECTIONS = 4;
const ERROR_INSUFFICIENT_BUFFER = 122;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ROW_BYTES = 24;          // MIB_TCPROW_OWNER_PID: six DWORDs
const DETAIL_TIMEOUT_MS = 8000;
const CACHE_MAX = 300;

let api = null;
let initError = null;

function init() {
  if (api) return true;
  if (initError) return false;
  try {
    if (process.platform !== 'win32') throw new Error('caller lookup is Windows-only');
    const koffi = require('koffi');
    const iphlp = koffi.load('iphlpapi.dll');
    const k32 = koffi.load('kernel32.dll');
    api = {
      GetExtendedTcpTable: iphlp.func('uint32 __stdcall GetExtendedTcpTable(void* table, _Inout_ uint32* size, int order, uint32 af, int cls, uint32 reserved)'),
      OpenProcess: k32.func('void* __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)'),
      QueryFullProcessImageNameW: k32.func('int __stdcall QueryFullProcessImageNameW(void* h, uint32 flags, void* buf, _Inout_ uint32* size)'),
      CloseHandle: k32.func('int __stdcall CloseHandle(void* h)'),
    };
    return true;
  } catch (e) {
    initError = e;
    console.error('[caller] lookup unavailable — proxied requests will not name their caller:', e.message);
    return false;
  }
}

// The table stores ports in network byte order in the low 16 bits of a DWORD.
function tablePort(dword) { return ((dword & 0xff) << 8) | ((dword >>> 8) & 0xff); }

// PID owning the CLIENT end of a loopback connection: the row whose local port
// is the client's and whose remote port is ours. (The same connection has a
// second row, ours, with the two swapped.) Null when not found.
function pidForConnection(clientPort, serverPort) {
  if (!init()) return null;
  let buf = Buffer.alloc(64 * 1024);
  const size = [buf.length];
  let rc = api.GetExtendedTcpTable(buf, size, 0, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
  if (rc === ERROR_INSUFFICIENT_BUFFER) {
    buf = Buffer.alloc(size[0] + 4096);
    size[0] = buf.length;
    rc = api.GetExtendedTcpTable(buf, size, 0, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
  }
  if (rc !== 0) return null;
  const n = buf.readUInt32LE(0);
  for (let i = 0; i < n; i++) {
    const o = 4 + i * ROW_BYTES;
    if (o + ROW_BYTES > buf.length) break;
    if (tablePort(buf.readUInt32LE(o + 8)) !== clientPort) continue;
    if (tablePort(buf.readUInt32LE(o + 16)) !== serverPort) continue;
    return buf.readUInt32LE(o + 20) || null;
  }
  return null;
}

function exePathForPid(pid) {
  if (!init()) return null;
  const h = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const buf = Buffer.alloc(2 * 1024);
    const size = [buf.length / 2];
    if (!api.QueryFullProcessImageNameW(h, 0, buf, size)) return null;
    return buf.toString('utf16le', 0, size[0] * 2) || null;
  } finally {
    api.CloseHandle(h);
  }
}

// --- the label -------------------------------------------------------------------
// Processes whose own name says nothing about the app: the app is whatever
// they were told to run.
const RUNTIMES = new Set([
  'node', 'python', 'pythonw', 'python3', 'electron', 'bun', 'deno', 'uv', 'java', 'javaw',
  'dotnet', 'ruby', 'php', 'pwsh', 'powershell', 'cmd',
]);
// A request relayed from inside a VM: the PID is the relay, not the app.
const RELAYS = {
  'com.docker.backend': 'a Docker container',
  vpnkit: 'a Docker container',
  wslrelay: 'WSL',
  wslhost: 'WSL',
};
const BROWSERS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi', 'camoufox']);
const ROOT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'requirements.txt'];

function baseName(p) {
  return path.win32.basename(String(p || '')).replace(/\.exe$/i, '');
}

// Absolute Windows paths in a command line, quoted ones first (they may hold
// spaces), in the order they appear.
function pathsIn(cmdline) {
  const out = [];
  const s = String(cmdline || '');
  for (const m of s.matchAll(/"([A-Za-z]:[\\/][^"]+)"|([A-Za-z]:[\\/][^\s"]+)/g)) out.push(m[1] || m[2]);
  return out;
}

// The project a file belongs to: the folder holding node_modules or a venv
// when the path runs through one, else the nearest ancestor with a repo
// marker. `exists` is injectable so the gate can prove this without a disk.
function projectOf(file, exists = fs.existsSync) {
  const parts = path.win32.normalize(String(file)).split('\\');
  const nm = parts.findIndex((p) => p.toLowerCase() === 'node_modules');
  if (nm > 0) {
    // A global CLI lives in …\npm\node_modules\<package>: the package is the app.
    if (parts[nm - 1].toLowerCase() === 'npm' && parts[nm + 1]) return parts[nm + 1];
    return parts[nm - 1];
  }
  const venv = parts.findIndex((p) => /^(\.?venv|\.?env)$/i.test(p));
  if (venv > 0) return parts[venv - 1];
  for (let depth = parts.length - 1, climbed = 0; depth >= 2 && climbed < 8; depth--, climbed++) {
    const dir = parts.slice(0, depth).join('\\');
    // A home folder with a stray package.json or .git is not a project.
    if (dir.toLowerCase() === os.homedir().toLowerCase()) break;
    try { if (ROOT_MARKERS.some((mk) => exists(path.win32.join(dir, mk)))) return parts[depth - 1]; }
    catch { /* unreadable ancestor: keep climbing */ }
  }
  return null;
}

// -> { label, how }. `how` is the plain-words basis for the label, shown beside
// it so a guess is never read as a fact.
function deriveLabel({ pid, exe, name, cmdline, pm2Name, origin, parentExe, parentCmdline } = {}, exists = fs.existsSync) {
  const base = baseName(exe || name) || null;
  const lower = (base || '').toLowerCase();
  if (pid && pid === process.pid) return { label: 'Sindri', how: 'this app' };
  if (pm2Name) return { label: pm2Name, how: 'PM2 service' };
  if (!base) return { label: 'unknown', how: pid ? `pid ${pid} (already gone)` : 'not identified' };
  if (RELAYS[lower]) return { label: RELAYS[lower], how: base };
  if (BROWSERS.has(lower)) {
    let host = null;
    try { host = origin ? new URL(origin).host : null; } catch { /* not a URL */ }
    return { label: host ? `${base} — ${host}` : base, how: 'browser page' };
  }
  if (RUNTIMES.has(lower)) {
    // What it was told to run first (arguments), then where it was run from.
    const argv = pathsIn(cmdline);
    const self = argv.length && baseName(argv[0]).toLowerCase() === lower ? argv.shift() : null;
    for (const p of [...argv, self, exe].filter(Boolean)) {
      // The runtime's own install and PM2's launcher say nothing about the app.
      if (/[\\/]pm2[\\/]lib[\\/]/i.test(p)) continue;
      const project = projectOf(p, exists);
      if (project && project.toLowerCase() !== lower) return { label: project, how: base };
    }
    // `node server.js` from a start.bat, or a venv's python.exe (a redirector
    // whose child is the base interpreter): the launcher one step up names
    // the folder when the process itself does not.
    for (const p of [...pathsIn(parentCmdline), parentExe].filter(Boolean)) {
      if (/[\\/]pm2[\\/]/i.test(p)) continue;
      const project = projectOf(p, exists);
      if (project && project.toLowerCase() !== lower) return { label: project, how: `${base}, started from that folder` };
    }
    return { label: base, how: cmdline ? 'project not identifiable from the command line' : 'command line not read' };
  }
  return { label: base, how: 'program' };
}

// --- PM2 ---------------------------------------------------------------------------
function isPm2Child(cmdline) { return /[\\/]pm2[\\/]lib[\\/]ProcessContainer/i.test(String(cmdline || '')); }

// PM2 writes <name>-<id>.pid per app and leaves old ids behind: the newest
// file naming this PID is the live one.
function pm2NameForPid(pid, dir = path.join(process.env.PM2_HOME || path.join(os.homedir(), '.pm2'), 'pids')) {
  let best = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(.+)-\d+\.pid$/);
      if (!m) continue;
      const full = path.join(dir, f);
      if (fs.readFileSync(full, 'utf8').trim() !== String(pid)) continue;
      const mtime = fs.statSync(full).mtimeMs;
      if (!best || mtime > best.mtime) best = { name: m[1], mtime };
    }
  } catch { /* no PM2 on this machine */ }
  return best ? best.name : null;
}

// --- per-process facts, cached -------------------------------------------------------
// Keyed by pid AND kernel creation time, so a reused PID is a new process.
const procCache = new Map(); // key -> process facts

function fetchDetail(pid) {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      // The process and its parent, in that order (the parent may be gone).
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}"; $q = if ($p) { Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" }; ConvertTo-Json -Compress -InputObject @(@($p, $q) | Where-Object { $_ } | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine)`],
    { timeout: DETAIL_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
    (err, stdout) => {
      if (err || !stdout || !stdout.trim()) return resolve(null);
      try {
        const rows = [].concat(JSON.parse(stdout.trim()));
        const self = rows.find((r) => r && r.ProcessId === Number(pid)) || null;
        resolve(self ? { ...self, parent: rows.find((r) => r && r.ProcessId === self.ParentProcessId && r !== self) || null } : null);
      } catch { resolve(null); }
    });
  });
}

function relabel(p) {
  const { label, how } = deriveLabel(p);
  p.label = label;
  p.how = how;
}

function procForPid(pid) {
  const ctime = jobObject.getPidCreationTime(pid);
  const key = `${pid}:${ctime || '?'}`;
  const hit = procCache.get(key);
  if (hit) return hit;

  const exe = exePathForPid(pid);
  const p = { pid, exe, name: exe ? path.win32.basename(exe) : null, cmdline: null, pm2Name: null, parentExe: null, parentCmdline: null, label: null, how: null, ready: null };
  relabel(p);
  p.ready = (pid === process.pid ? Promise.resolve(null) : fetchDetail(pid)).then((d) => {
    if (d) {
      p.cmdline = d.CommandLine || null;
      if (!p.exe) p.exe = d.ExecutablePath || null;
      if (!p.name) p.name = d.Name || null;
      if (isPm2Child(p.cmdline)) p.pm2Name = pm2NameForPid(pid);
      if (d.parent) {
        p.parentExe = d.parent.ExecutablePath || null;
        p.parentCmdline = d.parent.CommandLine || null;
      }
    }
    relabel(p);
  }).catch((e) => { console.error(`[caller] detail lookup for pid ${pid} failed:`, e.message); });

  if (procCache.size >= CACHE_MAX) procCache.delete(procCache.keys().next().value);
  procCache.set(key, p);
  return p;
}

// One lookup per connection: a keep-alive client sends many requests down it.
const bySocket = new WeakMap();

// The caller of an incoming proxy request, or null: { proc, userAgent, origin,
// ready }. Returns at once with what is known now; `ready` settles when the
// command line and PM2 name are in, and `proc` is updated in place. The header
// facts are per connection — one browser process carries every tab.
function identify(req) {
  try {
    const sock = req.socket;
    if (!sock) return null;
    if (bySocket.has(sock)) return bySocket.get(sock);
    const pid = pidForConnection(sock.remotePort, sock.localPort);
    let c = null;
    if (pid) {
      const proc = procForPid(pid);
      c = {
        proc, ready: proc.ready,
        userAgent: req.headers['user-agent'] || null,
        origin: req.headers.origin || req.headers.referer || null,
      };
    }
    bySocket.set(sock, c);
    return c;
  } catch (e) {
    console.error('[caller] identify failed:', e.message);
    return null;
  }
}

// The stored / displayed shape, read at call time: plain data, no promise.
function describe(c) {
  if (!c) return null;
  const p = c.proc;
  const { label, how } = c.origin ? deriveLabel({ ...p, origin: c.origin }) : p;
  return {
    label, how, pid: p.pid, exe: p.exe, cmdline: p.cmdline,
    parent: p.parentCmdline || p.parentExe || null,
    userAgent: c.userAgent, origin: c.origin,
  };
}

module.exports = {
  identify, describe,
  deriveLabel, projectOf, pathsIn, pm2NameForPid, pidForConnection, exePathForPid, // exported for the p0 gate
};
