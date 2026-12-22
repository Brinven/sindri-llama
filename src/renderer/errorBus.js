// Renderer-side failure bus (hygiene review 2026-09-05, session 1).
//
// ~70 `await api.*` / `.then(set…)` calls have no catch of their own. Before
// this, a rejected IPC call was an unhandled rejection: a line in DevTools
// that nobody had open, and a click that looked like it did nothing (the
// repo's own comments record it biting twice). Now every unhandled rejection,
// every uncaught renderer error and every main-process failure lands here
// and is shown by <ErrorToasts>. Call sites that can do better inline
// (a status slot, an alert) still do; this is the floor, not the ceiling.

const listeners = new Set();
let seq = 0;

export function pushError({ source, message, level = 'error' }) {
  const entry = { id: ++seq, level, source: source || 'renderer', message: String(message || 'unknown error'), at: Date.now() };
  (level === 'info' ? console.info : console.error)(`[${entry.source}] ${entry.message}`);
  for (const fn of listeners) {
    try { fn(entry); } catch (e) { console.error('[errorBus] listener threw:', e); }
  }
  return entry;
}

// Something the user should see that is not a failure (a build's version
// changed at startup, …). Same stack, calmer styling.
export function pushNotice({ source, message }) {
  return pushError({ source, message, level: 'info' });
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Electron reports a handler throw as
//   "Error invoking remote method 'profiles:list': Error: <message>"
// — the channel is the useful "source", the tail the useful message.
const REMOTE_RE = /^Error invoking remote method '([^']+)':\s*(?:[A-Za-z]*Error:\s*)?([\s\S]*)$/;

export function describeRejection(reason) {
  let raw;
  if (reason instanceof Error) raw = reason.message;
  else if (typeof reason === 'string') raw = reason;
  else {
    try { raw = JSON.stringify(reason); } catch { raw = String(reason); }
  }
  const m = REMOTE_RE.exec(raw || '');
  if (m) return { source: m[1], message: m[2].trim() || 'failed' };
  return { source: 'renderer', message: raw || 'unknown error' };
}
