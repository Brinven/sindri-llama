// Argument-structure invariants, owned ONCE and consumed by both the main
// process (CommonJS, `require('./shared/arg-ops.js')` — Electron 43 is Node 24,
// so require(esm) is native) and the renderer (ESM import).
//
// Before 2026-09-05 the renderer carried its own copies of occurrencesOf, the
// default-on regex, and the order/boolAliases bookkeeping that AD-4's lossless
// round-trip depends on. A copy that drifts changes what gets launched.
//
// Rules for this folder: no imports from src/main (main requires us, never
// the other way), no Node or DOM APIs — pure functions and constants only.

// The occurrences a stored value stands for, each as its list of value tokens.
// The registry's nValues disambiguates the array shapes:
//   nValues 1: 'x' -> [['x']]        ['x','y'] -> [['x'],['y']]     (repeated)
//   nValues 2: ['a','b'] -> [['a','b']]   [['a','b'],['c','d']] -> itself (repeated)
// Shared by generateArgs, the supervisor's spawn builder and the repeat-list
// control so a repeated flag reaches the string, the argv and the form the
// same way (2026-09-02).
export function occurrencesOf(def, value) {
  if (value === undefined || value === null) return [];
  const n = (def && def.nValues) || 1;
  if (!Array.isArray(value)) return [[value]];
  if (n === 1) return value.map((v) => (Array.isArray(v) ? v : [v]));
  if (value.length && Array.isArray(value[0])) return value;
  return [value];
}

// Does llama-server's help say this boolean/flag defaults to ON? The help
// prints defaults as 'enabled', 'true', '1' or 'on' depending on the flag.
export function isDefaultOn(def) {
  const dv = def && def.defaultValue;
  return /^(enabled|true|1|on)/i.test(String(dv == null ? '' : dv));
}

// Set (or clear, with v === undefined) one canonical flag on a parsed-args
// structure, keeping the round-trip bookkeeping consistent:
// - `order` keeps the pasted sequence; a new flag appends, a cleared flag is
//   removed from it (an existing flag keeps its position).
// - `boolAliases` remembers the pasted alias (e.g. --no-mmproj-offload); a
//   deliberate edit forgets it — the emitters polarity-check anyway, but a
//   stale alias has no business outliving the edit (2026-07-19).
// Returns a NEW structure; the input is not mutated.
export function setArg(parsed, flagName, v) {
  const args = { ...parsed.args };
  const boolAliases = { ...(parsed.boolAliases || {}) };
  delete boolAliases[flagName];
  let order = parsed.order ? [...parsed.order] : null;
  if (v === undefined) {
    delete args[flagName];
    if (order) order = order.filter((e) => !(e.kind === 'flag' && e.name === flagName));
  } else {
    const isNew = args[flagName] === undefined;
    args[flagName] = v;
    if (order && isNew) order.push({ kind: 'flag', name: flagName });
  }
  return { ...parsed, args, boolAliases, order };
}

// Drop the idx-th unrecognized token group, re-indexing the order entries
// that point past it so the remaining groups keep their places.
export function removeUnrecognized(parsed, idx) {
  const unrecognized = (parsed.unrecognized || []).filter((_, i) => i !== idx);
  const order = parsed.order ? parsed.order
    .filter((e) => !(e.kind === 'unrecognized' && e.index === idx))
    .map((e) => (e.kind === 'unrecognized' && e.index > idx ? { ...e, index: e.index - 1 } : e)) : null;
  return { ...parsed, unrecognized, order };
}
