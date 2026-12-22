// The profile editor's unsaved-work test and its one-action-at-a-time latch
// (3.5.2, review B2), as pure functions so a gate can hold them — the renderer
// has no test runner of its own (gate m3).
//
// Rules for this folder: no imports from src/main, no Node or DOM APIs.

// What saving this draft would write, as one string. Two drafts are the same
// draft exactly when these are equal: the flags by name, whatever order the
// object holds them in; the name without its padding; no route as ''. Values
// keep their types — '8192' and 8192 are different things to save.
export function draftSnapshot({ name, parsed, restartOnCrash, proxyEnabled, proxyRoute, proxyPinned, companion }) {
  const p = parsed || {};
  const args = p.args || {};
  const aliases = p.boolAliases || {};
  return JSON.stringify({
    name: String(name || '').trim(),
    args: Object.keys(args).sort().map((k) => [k, args[k]]),
    boolAliases: Object.keys(aliases).sort().map((k) => [k, aliases[k]]),
    order: p.order || null,
    unrecognized: p.unrecognized || [],
    restartOnCrash: !!restartOnCrash,
    proxyEnabled: !!proxyEnabled,
    proxyRoute: String(proxyRoute || '').trim(),
    proxyPinned: !!proxyPinned,
    companion: !!companion,
  });
}

// Wraps `fn` so one call runs at a time: a call made while another is in
// flight does not run, and resolves undefined. `onBusy(true | false)` brackets
// each run — the editor disables its buttons with it. A throw or a rejection
// releases the latch and reaches the caller.
export function oneAtATime(fn, onBusy = () => {}) {
  let inFlight = false;
  return async (...args) => {
    if (inFlight) return undefined;
    inFlight = true;
    onBusy(true);
    try {
      return await fn(...args);
    } finally {
      inFlight = false;
      onBusy(false);
    }
  };
}
