'use strict';
// Who has a file open, by asking Windows' Restart Manager: the same API
// Explorer's "the action can't be completed because the file is open in …"
// dialog uses. Written for the model delete (3.3.1): a GGUF another program
// still holds (LM Studio, a llama-server Sindri did not start) fails with the
// OS's bare "permission denied", which names neither the file's holder nor
// what to close. Read-only: it registers the paths with a throwaway session
// and lists the processes; it never asks anything to shut down.
//
// holdersOf(paths) → [{ pid, name }] (empty = nobody holds them), or null when
// the lookup itself is unavailable (not Windows, rstrtmgr.dll would not load,
// the session would not start). Null is "unknown", never "free".

const ERROR_MORE_DATA = 234;
const CCH_RM_SESSION_KEY = 32;
// RM_PROCESS_INFO: RM_UNIQUE_PROCESS (DWORD pid + FILETIME = 12 bytes),
// WCHAR strAppName[256], WCHAR strServiceShortName[64], then four 4-byte
// fields (ApplicationType, AppStatus, TSSessionId, bRestartable). Every
// member is 4-byte aligned, so no padding: 12 + 512 + 128 + 16.
const INFO_BYTES = 668;
const NAME_OFFSET = 12;
const NAME_CHARS = 256;

let api = null;
let initError = null;

function init() {
  if (api) return true;
  if (initError) return false;
  try {
    if (process.platform !== 'win32') throw new Error('file holder lookup is Windows-only');
    const koffi = require('koffi');
    const rm = koffi.load('rstrtmgr.dll');
    api = {
      RmStartSession: rm.func('uint32 __stdcall RmStartSession(_Out_ uint32* session, uint32 flags, void* key)'),
      RmRegisterResources: rm.func('uint32 __stdcall RmRegisterResources(uint32 session, uint32 nFiles, const char16_t** files, uint32 nApps, void* apps, uint32 nServices, void* services)'),
      RmGetList: rm.func('uint32 __stdcall RmGetList(uint32 session, _Out_ uint32* needed, _Inout_ uint32* count, void* info, _Out_ uint32* reasons)'),
      RmEndSession: rm.func('uint32 __stdcall RmEndSession(uint32 session)'),
    };
    return true;
  } catch (e) {
    initError = e;
    console.error('[file-holders] lookup unavailable — a failed delete will not name what holds the file:', e.message);
    return false;
  }
}

function readInfo(buf, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = i * INFO_BYTES;
    const pid = buf.readUInt32LE(o);
    const raw = buf.toString('utf16le', o + NAME_OFFSET, o + NAME_OFFSET + NAME_CHARS * 2);
    const name = raw.split('\u0000')[0] || `pid ${pid}`;
    out.push({ pid, name });
  }
  return out;
}

function holdersOf(paths) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p);
  if (!list.length) return [];
  if (!init()) return null;
  const session = [0];
  const key = Buffer.alloc((CCH_RM_SESSION_KEY + 1) * 2);
  let rc = api.RmStartSession(session, 0, key);
  if (rc !== 0) { console.error(`[file-holders] RmStartSession failed (${rc})`); return null; }
  try {
    rc = api.RmRegisterResources(session[0], list.length, list, 0, null, 0, null);
    if (rc !== 0) { console.error(`[file-holders] RmRegisterResources failed (${rc})`); return null; }
    let count = [8];
    let buf = Buffer.alloc(count[0] * INFO_BYTES);
    const needed = [0];
    const reasons = [0];
    rc = api.RmGetList(session[0], needed, count, buf, reasons);
    if (rc === ERROR_MORE_DATA) {
      // More holders than the first buffer: size it to what Windows asked for
      // (plus slack — the list can grow between the two calls).
      count = [needed[0] + 4];
      buf = Buffer.alloc(count[0] * INFO_BYTES);
      rc = api.RmGetList(session[0], needed, count, buf, reasons);
    }
    if (rc !== 0) { console.error(`[file-holders] RmGetList failed (${rc})`); return null; }
    return readInfo(buf, count[0]);
  } finally {
    api.RmEndSession(session[0]);
  }
}

// "LM Studio (pid 32620), llama-server (pid 8564)" — or null when there is
// nothing to say (lookup unavailable or nobody found).
function describeHolders(holders) {
  if (!holders || !holders.length) return null;
  return holders.map((h) => `${h.name} (pid ${h.pid})`).join(', ');
}

module.exports = { holdersOf, describeHolders };
