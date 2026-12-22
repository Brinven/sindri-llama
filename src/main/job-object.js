'use strict';
// Windows Job Object wrapper (M7, hard rule 1). One of the two modules that
// touch koffi; caller.js is the other (who owns a proxy client's connection).
//
// Mechanism: children are assigned to a job created with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. The job handle lives in this process; when
// Sindri dies — including TerminateProcess from Task Manager — the kernel closes
// its handle table, the last job handle closes, and the kernel kills every
// process in the job. child.kill() alone is NOT sufficient on Windows.
//
// koffi 3.x notes (verified 2026-07-18): native binary ships in the
// @koromix/koffi-win32-x64 optionalDependency; HANDLEs surface as opaque
// values — treat them as such. If init fails, callers degrade (taskkill
// fallback + visible banner) rather than dying.

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JobObjectExtendedLimitInformation = 9;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

let api = null;
let initError = null;

function init() {
  if (api) return true;
  if (initError) return false;
  try {
    const koffi = require('koffi');
    const k32 = koffi.load('kernel32.dll');

    koffi.struct('FILETIME', {
      dwLowDateTime: 'uint32',
      dwHighDateTime: 'uint32',
    });
    const BASIC = koffi.struct('JOBOBJECT_BASIC_LIMIT_INFORMATION', {
      PerProcessUserTimeLimit: 'int64',
      PerJobUserTimeLimit: 'int64',
      LimitFlags: 'uint32',
      MinimumWorkingSetSize: 'size_t',
      MaximumWorkingSetSize: 'size_t',
      ActiveProcessLimit: 'uint32',
      Affinity: 'size_t',
      PriorityClass: 'uint32',
      SchedulingClass: 'uint32',
    });
    const IO_COUNTERS = koffi.struct('IO_COUNTERS', {
      ReadOperationCount: 'uint64',
      WriteOperationCount: 'uint64',
      OtherOperationCount: 'uint64',
      ReadTransferCount: 'uint64',
      WriteTransferCount: 'uint64',
      OtherTransferCount: 'uint64',
    });
    const EXT = koffi.struct('JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
      BasicLimitInformation: BASIC,
      IoInfo: IO_COUNTERS,
      ProcessMemoryLimit: 'size_t',
      JobMemoryLimit: 'size_t',
      PeakProcessMemoryUsed: 'size_t',
      PeakJobMemoryUsed: 'size_t',
    });

    // x64 ground truth: BASIC=64 bytes, EXT=144. A mismatch means the FFI layout
    // is wrong and SetInformationJobObject would corrupt memory — fail loudly.
    if (koffi.sizeof(EXT) !== 144 || koffi.sizeof(BASIC) !== 64) {
      throw new Error(`Job Object struct layout mismatch: ext=${koffi.sizeof(EXT)} basic=${koffi.sizeof(BASIC)} (expected 144/64)`);
    }

    api = {
      koffi,
      CreateJobObjectW: k32.func('void* __stdcall CreateJobObjectW(void* attrs, void* name)'),
      SetInformationJobObject: k32.func('int __stdcall SetInformationJobObject(void* hJob, int cls, JOBOBJECT_EXTENDED_LIMIT_INFORMATION* info, uint32 len)'),
      AssignProcessToJobObject: k32.func('int __stdcall AssignProcessToJobObject(void* hJob, void* hProc)'),
      IsProcessInJob: k32.func('int __stdcall IsProcessInJob(void* hProc, void* hJob, _Out_ int* result)'),
      TerminateJobObject: k32.func('int __stdcall TerminateJobObject(void* hJob, uint32 code)'),
      OpenProcess: k32.func('void* __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)'),
      GetProcessTimes: k32.func('int __stdcall GetProcessTimes(void* h, _Out_ FILETIME* c, _Out_ FILETIME* e, _Out_ FILETIME* k, _Out_ FILETIME* u)'),
      TerminateProcess: k32.func('int __stdcall TerminateProcess(void* h, uint32 code)'),
      CloseHandle: k32.func('int __stdcall CloseHandle(void* h)'),
      GetLastError: k32.func('uint32 __stdcall GetLastError()'),
    };
    return true;
  } catch (e) {
    initError = e;
    return false;
  }
}

function isAvailable() { return init(); }
function getInitError() { return initError; }

function lastErr() {
  // Best-effort: koffi does not guarantee last-error preservation across the FFI
  // boundary. Diagnostic only — never branch business logic on it.
  try { return api.GetLastError(); } catch { return -1; }
}

function createKillOnCloseJob() {
  if (!init()) throw initError || new Error('job objects unavailable');
  const hJob = api.CreateJobObjectW(null, null);
  if (!hJob) throw new Error('CreateJobObjectW failed, GetLastError=' + lastErr());
  const info = {
    BasicLimitInformation: {
      PerProcessUserTimeLimit: 0n,
      PerJobUserTimeLimit: 0n,
      LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
      MinimumWorkingSetSize: 0,
      MaximumWorkingSetSize: 0,
      ActiveProcessLimit: 0,
      Affinity: 0,
      PriorityClass: 0,
      SchedulingClass: 0,
    },
    IoInfo: {
      ReadOperationCount: 0n, WriteOperationCount: 0n, OtherOperationCount: 0n,
      ReadTransferCount: 0n, WriteTransferCount: 0n, OtherTransferCount: 0n,
    },
    ProcessMemoryLimit: 0,
    JobMemoryLimit: 0,
    PeakProcessMemoryUsed: 0,
    PeakJobMemoryUsed: 0,
  };
  if (!api.SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, info, 144)) {
    const e = lastErr();
    api.CloseHandle(hJob);
    throw new Error('SetInformationJobObject failed, GetLastError=' + e);
  }
  return hJob; // keep referenced for the run's lifetime — closing it kills the child
}

function filetimeToString(ft) {
  return ((BigInt(ft.dwHighDateTime) << 32n) | BigInt(ft.dwLowDateTime)).toString();
}

// Opens the child, assigns it to the job, reads its kernel creation time (the
// exact 64-bit FILETIME — this is what makes orphan matching immune to PID reuse).
function assignPid(hJob, pid) {
  if (!init()) throw initError || new Error('job objects unavailable');
  const hProcess = api.OpenProcess(
    PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!hProcess) throw new Error('OpenProcess failed for pid ' + pid + ', GetLastError=' + lastErr());
  if (!api.AssignProcessToJobObject(hJob, hProcess)) {
    const e = lastErr();
    api.CloseHandle(hProcess);
    // ERROR_ACCESS_DENIED (5) usually means an outer job denies nesting.
    throw new Error('AssignProcessToJobObject failed for pid ' + pid + ', GetLastError=' + e);
  }
  const c = {}, x = {}, k = {}, u = {};
  let ctime = null;
  if (api.GetProcessTimes(hProcess, c, x, k, u)) ctime = filetimeToString(c);
  return { hProcess, ctime };
}

function isPidInJob(hJob, pid) {
  if (!init()) return null;
  const h = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const out = [0];
    if (!api.IsProcessInJob(h, hJob, out)) return null;
    return out[0] !== 0;
  } finally {
    api.CloseHandle(h);
  }
}

// Exact creation FILETIME for any pid (orphan scan). Null on failure.
function getPidCreationTime(pid) {
  if (!init()) return null;
  const h = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!h) return null;
  try {
    const c = {}, x = {}, k = {}, u = {};
    if (!api.GetProcessTimes(h, c, x, k, u)) return null;
    return filetimeToString(c);
  } finally {
    api.CloseHandle(h);
  }
}

function terminateProcessHandle(hProcess, code = 1) {
  if (!api || !hProcess) return false;
  return !!api.TerminateProcess(hProcess, code);
}

function terminateJob(hJob, code = 1) {
  if (!api || !hJob) return false;
  return !!api.TerminateJobObject(hJob, code);
}

// Close handles ONLY after the child's exit is confirmed — closing the job handle
// is itself the kill switch.
function closeHandles({ hJob, hProcess }) {
  if (!api) return;
  try { if (hProcess) api.CloseHandle(hProcess); } catch { /* already closed */ }
  try { if (hJob) api.CloseHandle(hJob); } catch { /* already closed */ }
}

module.exports = {
  init, isAvailable, getInitError,
  createKillOnCloseJob, assignPid, isPidInJob, getPidCreationTime,
  terminateProcessHandle, terminateJob, closeHandles,
};
