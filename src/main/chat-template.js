'use strict';
// H0 — chat templates as a first-class, inspectable, overridable surface.
//
// Why this module exists (measured 2026-08-02, full autopsy in tasks/lessons.md
// #18): some Gemma 4 merges ship a chat template whose FIRST LINE is
// `{%- set enable_thinking = true -%}`. That constant assignment overrides the
// value llama.cpp passes in from `--reasoning` / `--reasoning-budget`, so the
// rendered prompt opens a `<|think|>` channel on every request no matter what
// the user asks for. The model then thinks in-band forever and never emits its
// end-of-turn token, so generation runs to max_tokens: 597 lines of script
// against a 90-225 word budget. llama.cpp resolved `thinking = 0` and rendered
// `<|think|>` anyway — a control that visibly did nothing, sourced from DATA (a
// template baked into the model file) rather than from code.
//
// So: read the template, SAY when it cannot obey the server, and let the user
// swap it. Sindri does not rewrite templates behind anyone's back (AD-1's
// spirit — discover and surface, never silently curate).

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./paths');
const { readChatTemplate, getModelMeta } = require('./gguf-meta');

// Variables a template may use to gate reasoning. Overlay-overridable
// (`overlay.templateGates`) per §4.7's versioned-rule convention — llama.cpp's
// template conventions drift, and a compiled list would rot the same way a
// compiled flag list would.
const DEFAULT_GATES = ['enable_thinking', 'enable_reasoning', 'thinking', 'add_thinking'];

// --- analysis ------------------------------------------------------------------

// Strip jinja comments so `{# {%- set enable_thinking = true -%} #}` cannot be
// read as a live assignment. Their line breaks stay: a finding names its line.
function stripComments(text) {
  return String(text || '').replace(/\{#[\s\S]*?#\}/g, (c) => c.replace(/[^\n]/g, ''));
}

// The gates a template sets to a LITERAL outside every block:
// `{%- set enable_thinking = true -%}`. One sourced from the caller
// (`... = enable_thinking is defined and ...`) is the correct, obedient shape.
// One inside an `if` is a choice the template makes, and the flag still rules
// whenever the condition does not hold: the Qwen4 merges turn thinking off so
// for one of their own message tags, and were read as hardcoded until 3.5.5.
// (Inside a `for` or a `macro` it does not reach the rest of the template.)
// A block is any tag the template also closes with an `end…`, so no list of
// jinja's tags is kept here; `set` is one only in its form without an `=`.
function constantGates(src, gateNames) {
  const tags = [...src.matchAll(/\{%[-+]?\s*(\w+)([\s\S]*?)[-+]?%\}/g)];
  const closes = new Set(tags.map((t) => t[1]).filter((name) => name.startsWith('end')));
  const literal = new RegExp(String.raw`^\s*(${gateNames.join('|')})\s*=\s*(true|false|0|1)\s*$`, 'i');
  const gates = [];
  let depth = 0;
  for (const { 0: text, 1: name, 2: rest, index } of tags) {
    if (closes.has(name)) { depth = Math.max(0, depth - 1); continue; }
    if (name === 'set' && rest.includes('=')) {
      const m = depth === 0 && literal.exec(rest);
      if (m) gates.push({ name: m[1], value: /^(true|1)$/i.test(m[2]), line: src.slice(0, index).split('\n').length, text });
    } else if (closes.has(`end${name}`)) depth += 1;
  }
  return gates;
}

/**
 * Static read of a jinja chat template.
 *
 * Returns:
 *   gates        [{ name, value, line }]  constant assignments to a gate variable,
 *                                         outside every block
 *   branchesOn   [name]                   gate variables the template reads
 *   deadKnob     {name, value, line}|null a gate that is BOTH constant-assigned
 *                                         and branched on — i.e. the server's
 *                                         flag is decorative
 *   thinkMarkers [string]                 think-channel tokens the template emits
 */
function analyze(text) {
  const src = stripComments(text);
  if (!src.trim()) return { empty: true, gates: [], branchesOn: [], deadKnob: null, thinkMarkers: [] };

  const gateNames = analyze.gates || DEFAULT_GATES;
  const gates = constantGates(src, gateNames);

  const branchesOn = gateNames.filter((g) => {
    const re = new RegExp(String.raw`\{%-?\s*(?:if|elif)[^%]*\b${g}\b`);
    return re.test(src);
  });

  // A gate assigned a constant AND consulted later: the branch can only ever go
  // one way, so whatever flag feeds that variable is inert.
  const dead = gates.find((g) => branchesOn.includes(g.name)) || null;

  // Think-channel tokens this template can emit. Captured for the panel, not for
  // logic — the marker family is model-specific and keeps growing.
  const thinkMarkers = [...new Set(
    (src.match(/<\|?(?:think|channel)[^'">\s]*\|?>/gi) || []).map((s) => s.trim()),
  )];

  // Reasoning-effort levels this template will ACCEPT (2026-09-02). Qwen 3.8's
  // template whitelists them — `{%- if resolved_reasoning_effort not in
  // ('xhigh', 'medium', 'low') %}` then raise_exception() — so a level outside
  // the set is a server that starts healthy and answers every chat request with
  // HTTP 500 (live on b10642: `--reasoning-effort high` → "Jinja Exception:
  // Unexpected reasoning effort high"). A template that reads the variable
  // without a whitelist (gpt-oss renders the word into its system header)
  // yields null: only what the template PROVABLY rejects is ever blocked.
  const usesEffort = /\breasoning_effort\b/.test(src);
  const whitelist = src.match(/reasoning_effort\s+not\s+in\s*\(([^)]*)\)/);
  const effortLevels = whitelist
    ? [...whitelist[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    : null;
  const effortDefaultM = src.match(/reasoning_effort\s*\|\s*default\(\s*['"]([^'"]+)['"]\s*\)/);
  const effortDefault = effortDefaultM ? effortDefaultM[1] : null;

  return { empty: false, gates, branchesOn, deadKnob: dead, thinkMarkers, usesEffort, effortLevels, effortDefault };
}
analyze.gates = null; // set from the overlay at load; null = use DEFAULT_GATES

function setGatesFromOverlay(overlay) {
  const g = overlay && Array.isArray(overlay.templateGates) ? overlay.templateGates.filter(Boolean) : null;
  analyze.gates = g && g.length ? g : null;
  return analyze.gates || DEFAULT_GATES;
}

// --- storage -------------------------------------------------------------------

function overridesDir() {
  const dir = path.join(paths.userDataDir(), 'chat-templates');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// The id reaches a file name, so it is a whole number or nothing: "..\\x"
// from a page must not name a file outside the folder.
function overridePath(profileId) {
  const id = Number(profileId);
  if (!Number.isInteger(id) || id <= 0) throw new Error(`not a profile id: ${String(profileId).slice(0, 40)}`);
  return path.join(overridesDir(), `profile-${id}.jinja`);
}

// Returns the path so the caller can put it straight into --chat-template-file.
function saveOverride(profileId, text) {
  const p = overridePath(profileId);
  fs.writeFileSync(p, String(text ?? ''), 'utf8');
  return p;
}

function deleteOverride(profileId) {
  try { fs.unlinkSync(overridePath(profileId)); return true; } catch { return false; }
}

// The user's own templates: files in the folder above, described by its
// index.json ([{ id, file, name, appliesTo }], appliesTo = the GGUF's
// architecture). Sindri ships none (3.5.5, review C13). No folder or no index
// is the ordinary case, not an error.
function listTemplates() {
  let index;
  try { index = JSON.parse(fs.readFileSync(path.join(overridesDir(), 'index.json'), 'utf8')); }
  catch { return []; }
  return (Array.isArray(index) ? index : [])
    .filter((e) => e && typeof e.file === 'string')
    .map((e) => ({ ...e, path: path.join(overridesDir(), path.basename(e.file)) }))
    .filter((e) => fs.existsSync(e.path));
}

// The one written for this model's architecture, or null: a chat template is
// the model's own turn markers, and another family's makes a server that runs
// and a model that is spoken to in tokens it was never taught. It was offered
// whatever the model was until 3.5.5.
function templateFor(architecture) {
  return listTemplates().find((t) => t.appliesTo && t.appliesTo === architecture) || null;
}

// The "script preset" (2026-08-02, lesson #18): the measured cure for a
// template that forces thinking on — a template that obeys the flag (the
// user's own for this architecture, above), --reasoning off, --skip-chat-parsing, and --repeat-penalty 1.1 when unset
// (llama.cpp defaults it to 1.0/off; LM Studio, the reference that worked,
// applies 1.1, and the residual runaway on these merges is repetition
// degeneration). Resolved through THIS build's registry so the renderer
// applies canonical names and never encodes llama.cpp semantics itself
// (2026-09-05). A build without a flag simply leaves it out — and says so.
const PRESET_FLAGS = [
  { alias: '--reasoning', value: 'off' },
  { alias: '--skip-chat-parsing', value: true, note: 'Skipping chat parsing also disables tool-call parsing — right for script/prose profiles, wrong for agentic ones.' },
  { alias: '--repeat-penalty', value: '1.1', onlyIfUnset: true },
];
function scriptPreset(registryFlags, architecture) {
  const template = templateFor(architecture);
  const byAlias = (alias) => (registryFlags || []).find((f) => (f.aliases || []).includes(alias)) || null;
  const patch = [];
  const missing = [];
  for (const p of PRESET_FLAGS) {
    const def = byAlias(p.alias);
    if (def) patch.push({ name: def.name, value: p.value, onlyIfUnset: !!p.onlyIfUnset, note: p.note || null });
    else missing.push(p.alias);
  }
  return { template, patch, missing };
}

// --- the whole picture for one profile ------------------------------------------
// One call the renderer can hang a panel on: what the model ships, what (if
// anything) overrides it, what is actually in force, and what is wrong with it.
// `buildId` resolves the preset's flags against that build's registry.
function describe({ profileId = null, modelPath = null, args = {}, buildId = null } = {}) {
  const embedded = modelPath ? readChatTemplate(modelPath) : null;
  const overrideFile = args['--chat-template-file'] ? String(args['--chat-template-file']) : null;

  let overrideText = null;
  let overrideMissing = false;
  if (overrideFile) {
    try { overrideText = fs.readFileSync(overrideFile, 'utf8'); }
    catch { overrideMissing = true; }
  }

  const effective = overrideText != null ? overrideText : embedded;
  const registryFlags = buildId ? require('./flag-registry').loadRegistry(buildId) : [];
  const meta = modelPath ? getModelMeta(modelPath) : null;
  return {
    profileId,
    architecture: (meta && meta.architecture) || null,
    embedded,
    embeddedAnalysis: embedded ? analyze(embedded) : null,
    overrideFile,
    overrideText,
    overrideMissing,
    isOverridden: overrideText != null,
    // What llama-server will actually render with.
    effectiveAnalysis: effective ? analyze(effective) : null,
    preset: scriptPreset(registryFlags, meta && meta.architecture),
  };
}

module.exports = {
  analyze, setGatesFromOverlay, describe,
  saveOverride, deleteOverride,
  listTemplates, templateFor,
};
