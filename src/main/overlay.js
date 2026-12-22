'use strict';
// Metadata overlay (AD-1, M2). The overlay controls RENDERING only — which widget,
// what range, which group, what tooltip — plus declarative validation rules and
// explanations for known-imposter flags. Help output remains the source of truth
// for what exists.
//
// Shipped copy: resources/flag-overlay.json. On first run it is copied to
// userData/flag-overlay.json, and the userData copy is what the app reads —
// user-editable without a rebuild, expected to drift ahead of the app.

const fs = require('node:fs');
const paths = require('./paths');

let cache = null;

function ensureUserOverlay() {
  const userPath = paths.overlayPath();
  if (!fs.existsSync(userPath)) {
    fs.copyFileSync(paths.shippedOverlayPath(), userPath);
    return userPath;
  }
  mergeShippedAdditions(userPath);
  return userPath;
}

// The userData copy is authoritative and expected to drift ahead of the app —
// which meant, until 2026-08-02, that a flag added to the SHIPPED overlay could
// never reach an existing install. Every overlay addition silently failed to
// arrive, and the only workaround was "reset to shipped", i.e. discard the
// user's own edits. Found when --skip-chat-parsing needed a control.
//
// This is lessons #11/#16 for the third time (a persisted copy outliving the fix
// that would heal it), so the repair is the one those lessons prescribe: a
// version stamp plus an upgrade path, exercised by a gate that starts from
// PREVIOUSLY WRITTEN data rather than from scratch.
//
// Strictly additive by design. A key the user already has — edited or not — is
// left exactly as it is; only keys absent from their file are copied in. Their
// overlay is their document, and a merge that overwrites is a delete in
// disguise (lesson #10c). The pre-merge file is backed up regardless.
// Shipped entries whose SHAPE changed after they first shipped. The additive
// merge cannot deliver those — and must not guess, because it cannot tell
// "the user edited this" from "the shipped copy moved on". The one case it can
// decide is when the user's entry is byte-for-byte a previous shipped shape:
// nothing of theirs is in it, so replacing it loses nothing. Each key lists the
// prior shipped shapes it may replace; anything else is left alone.
//   v5 (2026-09-01): --dry-multiplier raw -> tuned, with docs and a danger note.
//   v6 (2026-09-02): --dry-sequence-breaker single text -> repeatable list.
//   v6 also marks --alias / --override-tensor / --api-key repeatable (shapes
//   otherwise unchanged since v4, so the v4 entry is the prior).
//   v8 (2026-09-06): --mmap / --mlock raw + deprecated, --reasoning-format dropdown.
const SUPERSEDED = {
  '--dry-multiplier': [
    { group: 'Sampling', level: 'raw', widget: 'slider-float', min: 0, max: 5, step: 0.05, label: 'DRY multiplier' },
  ],
  '--dry-sequence-breaker': [
    {"group":"Sampling","level":"raw","widget":"text","label":"DRY sequence breaker","tooltip":"A string at which DRY stops matching, so structural tokens are not counted as repeats. Build default set: newline, ':', '\"', '*'. Passing ANY breaker REPLACES that whole set (llama.cpp clears the defaults on the first one); the value \"none\" removes all breakers. llama-server accepts the flag repeatedly, one breaker each — Sindri's form and arg-string parser currently keep ONE value per profile (a pasted repeat keeps the last), so for a multi-breaker set leave this unset and rely on the defaults."},
  ],
  '--alias': [
    {"group": "Model & Paths", "level": "tuned", "widget": "text", "label": "API model alias", "tooltip": "Name served via /v1/models."},
  ],
  '--override-tensor': [
    {"group": "GPU / Offload", "level": "raw", "widget": "text", "label": "Tensor buffer overrides (-ot)"},
  ],
  '--api-key': [
    {"group": "Server", "level": "tuned", "widget": "text", "label": "API key"},
  ],
  // v8 (2026-09-06): --mmap / --mlock demoted to raw as deprecated (their
  // shapes had not changed since v1); --reasoning-format text -> dropdown now
  // that the registry reads its bullet-list enum (parser v3).
  '--mmap': [
    {"group":"Model & Paths","level":"tuned","widget":"toggle","label":"Memory-map model (mmap)","tooltip":"On (build default): weights page in from disk lazily — faster start, but the OS can evict pages under memory pressure and cause stutter later. Off: the whole file is read into RAM up front — slower load, steadier afterwards (llama.cpp: 'may reduce pageouts if not using mlock')."},
  ],
  '--mlock': [
    {"group":"Model & Paths","level":"tuned","widget":"toggle","label":"Lock model in RAM (mlock)","tooltip":"Forces the OS to keep model memory resident instead of swapping/compressing it. Needs enough free RAM to hold the CPU-side weights."},
  ],
  '--reasoning-format': [
    {"group":"Reasoning","level":"tuned","widget":"text","label":"Reasoning format"},
  ],
};
// The same for RULES, by id (v9, 2026-10-07). A rule the user carries under a
// shipped id is theirs unless it is byte-for-byte a shape Sindri shipped before.
//   v9: load-mode-last-wins gains builds.max 10867 — llama.cpp removed the
//   deprecated flags at b10893, and the rule kept warning "the last one wins"
//   beside the not-in-build blocks about flags that now exit at arg parse.
const SUPERSEDED_RULES = {
  'load-mode-last-wins': [
    {"id":"load-mode-last-wins","builds":{"min":10107,"max":null},"if":{"flag":"--mlock","equals":"true"},"requires":{"flag":"--mmap","isSet":false},"severity":"warn","message":"--mlock and --mmap / --no-mmap are both set. Since b10107 each deprecated flag SETS the load mode and the last one on the command line wins (--mmap→mmap, --no-mmap→none, --mlock→mlock), so this profile gets one of them, never both: the same --mmap --mlock args landed on mmap 374 times and on mlock 123 times across 1,500 stored runs (2026-09-06). Clear both and set --load-mode (mmap+mlock, mlock or none)."},
  ],
};
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortKeys(v[k]);
    return o;
  }
  return v;
}
const canonJson = (v) => JSON.stringify(sortKeys(v));

function mergeShippedAdditions(userPath) {
  let user, shipped;
  try { user = JSON.parse(fs.readFileSync(userPath, 'utf8')); }
  catch { return; }        // corrupt: loadOverlay's fallback reports it properly
  try { shipped = JSON.parse(fs.readFileSync(paths.shippedOverlayPath(), 'utf8')); }
  catch { return; }        // no shipped copy (odd packaging): leave the user alone

  const sv = Number(shipped.version) || 0;
  const uv = Number(user.version) || 0;
  const added = { flags: [], updated: [], rules: [], hints: [], groups: [] };
  user.flags = user.flags || {};

  // The superseded pass runs REGARDLESS of version: a copy whose version an
  // older Sindri already bumped (its additive merge ran first — e.g. "Reload
  // overlay" clicked before the app restart that carried this code) still
  // holds the old shapes, and must heal the next time the new code loads it.
  // Idempotent: a replaced entry equals the shipped one and never matches again.
  for (const [k, priors] of Object.entries(SUPERSEDED)) {
    const mine = user.flags[k];
    const theirs = shipped.flags[k];
    if (!mine || !theirs) continue;
    const mineJson = canonJson(mine);
    if (mineJson === canonJson(theirs)) continue;
    if (priors.some((p) => canonJson(p) === mineJson)) { user.flags[k] = theirs; added.updated.push(k); }
  }
  for (const [id, priors] of Object.entries(SUPERSEDED_RULES)) {
    const at = (user.rules || []).findIndex((r) => r && r.id === id);
    const theirs = (shipped.rules || []).find((r) => r && r.id === id);
    if (at < 0 || !theirs) continue;
    const mineJson = canonJson(user.rules[at]);
    if (mineJson === canonJson(theirs)) continue;
    if (priors.some((p) => canonJson(p) === mineJson)) { user.rules[at] = theirs; added.updated.push(`rule ${id}`); }
  }

  if (sv > uv) {
    for (const [k, v] of Object.entries(shipped.flags || {})) {
      if (!(k in user.flags)) { user.flags[k] = v; added.flags.push(k); }
    }
    user.unrecognizedHints = user.unrecognizedHints || {};
    for (const [k, v] of Object.entries(shipped.unrecognizedHints || {})) {
      if (!(k in user.unrecognizedHints)) { user.unrecognizedHints[k] = v; added.hints.push(k); }
    }
    // Rules are identified by id; an id the user already carries is theirs.
    user.rules = user.rules || [];
    const haveRule = new Set(user.rules.map((r) => r && r.id).filter(Boolean));
    for (const r of shipped.rules || []) {
      if (r && r.id && !haveRule.has(r.id)) { user.rules.push(r); added.rules.push(r.id); }
    }
    // Groups are an ordered display list: append unknown ones, never reorder.
    user.groups = user.groups || [];
    for (const g of shipped.groups || []) {
      if (!user.groups.includes(g)) { user.groups.push(g); added.groups.push(g); }
    }
    user.version = sv;
  } else if (!added.updated.length) {
    return; // current version, nothing superseded: leave the file untouched
  }

  const touched = added.flags.length + added.updated.length + added.rules.length + added.hints.length + added.groups.length;
  try {
    // Back up before writing, always — this rewrites a file the user owns.
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    fs.copyFileSync(userPath, `${userPath}.bak-${stamp}`);
    fs.writeFileSync(userPath, JSON.stringify(user, null, 2));
    if (touched) {
      console.log(`[overlay] merged ${touched} shipped addition(s) -> v${sv}:`,
        [...added.flags, ...added.updated.map((k) => `${k} (updated)`), ...added.rules, ...added.hints, ...added.groups].join(', '));
    }
  } catch (e) {
    console.error('[overlay] merge write failed (keeping the existing file):', e.message);
  }
}

// Returns { overlay, error } — on unreadable/corrupt userData overlay, falls back
// to the shipped copy and reports the error instead of dying (the overlay is
// user-edited JSON; a typo must not take the app down).
function loadOverlay({ force = false } = {}) {
  if (cache && !force) return cache;
  let error = null;
  let overlay;
  try {
    overlay = JSON.parse(fs.readFileSync(ensureUserOverlay(), 'utf8'));
  } catch (e) {
    error = 'userData overlay unreadable (' + e.message + '); using shipped copy';
    try {
      overlay = JSON.parse(fs.readFileSync(paths.shippedOverlayPath(), 'utf8'));
    } catch (e2) {
      error = 'no readable overlay: ' + e2.message;
      overlay = { version: 0, groups: [], flags: {}, rules: [], unrecognizedHints: {} };
    }
  }
  overlay.flags = overlay.flags || {};
  overlay.rules = overlay.rules || [];
  overlay.unrecognizedHints = overlay.unrecognizedHints || {};
  overlay.groups = overlay.groups || [];
  cache = { overlay, error };
  return cache;
}

// The user's file is hand-edited: the copy it replaces is kept as
// flag-overlay.json.bak (one generation), and a reset that cannot keep it
// does not happen.
function resetToShipped() {
  const mine = paths.overlayPath();
  if (fs.existsSync(mine)) fs.copyFileSync(mine, mine + '.bak');
  fs.copyFileSync(paths.shippedOverlayPath(), mine);
  cache = null;
  return loadOverlay();
}

// Overlay keys are flag names as written by the overlay author; different builds
// may canonicalize differently (--gpu-layers vs --n-gpu-layers), so resolution
// goes through the registry's alias sets.
// Returns:
//   byCanonical: Map(canonicalName -> overlayEntry)
//   unmatched:   overlay keys not present in this build's help  (build-mismatch warning)
function resolveForRegistry(overlay, registryFlags) {
  const aliasToFlag = new Map();
  for (const f of registryFlags) for (const a of f.aliases) aliasToFlag.set(a, f);

  const byCanonical = new Map();
  const unmatched = [];
  for (const [key, entry] of Object.entries(overlay.flags)) {
    const f = aliasToFlag.get(key);
    if (f) byCanonical.set(f.name, { ...entry, overlayKey: key });
    else unmatched.push(key);
  }
  return { byCanonical, unmatched };
}

// Flags the overlay declares as accumulating (`repeatable: true`): llama-server
// keeps EVERY occurrence, so the parser must too. Resolved by alias against the
// build's registry like every other overlay key. Returns canonical names.
function repeatableSet(overlay, registryFlags) {
  const { byCanonical } = resolveForRegistry(overlay, registryFlags);
  const out = new Set();
  for (const [name, entry] of byCanonical) if (entry && entry.repeatable) out.add(name);
  return out;
}

module.exports = {
  loadOverlay, resetToShipped, resolveForRegistry, ensureUserOverlay,
  mergeShippedAdditions, repeatableSet, SUPERSEDED, SUPERSEDED_RULES, // exported so the m2 gate can drive it from a stale file
};
