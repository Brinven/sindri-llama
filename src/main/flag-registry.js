'use strict';
// Flag registry (AD-1, M2): parse `llama-server --help` into a structured registry,
// cache per (build, version) in SQLite, diff across versions.
//
// The parser was written against REAL b8508 output (captured 2026-07-18), not docs.
// Shapes it handles (all present in that output):
//   -h,    --help, --usage                  print usage and exit
//   -t,    --threads N                      ... (default: -1)
//                                           (env: LLAMA_ARG_THREADS)
//   -fa,   --flash-attn [on|off|auto]       ...
//   --rope-scaling {none,linear,yarn}       ...
//   --cpu-strict <0|1>                      ...
//   -ctk,  --cache-type-k TYPE              allowed values: f32, f16, ... (default: f16)
//   --mmap, --no-mmap                       toggle pair, no metavar
//   -kvo,  --kv-offload, -nkvo, --no-kv-offload      (aliases overflow the line)
//   --spec-replace TARGET DRAFT             two value tokens
//   -ot,   --override-tensor <tensor name pattern>=<buffer type>,...
// Failure posture (PRD §8): if parsing yields implausibly few flags the caller
// degrades to raw-arg-string-only mode; this module never throws on weird lines.

const { execFile } = require('node:child_process');
const { getDb, getSetting, setSetting } = require('./db');
const { getBuild } = require('./builds');

const HELP_TIMEOUT_MS = 20_000;
const MIN_PLAUSIBLE_FLAGS = 40;

// BUMP THIS WHENEVER parseHelp/finalizeFlag CHANGE WHAT THEY PRODUCE.
//
// flag_registry rows are cached PARSER OUTPUT, and a parser fix does not heal
// output that was already written (lessons.md #11 — 29 models sat on
// "metadata unreadable" for a day for exactly this reason). That lesson's
// prescribed prevention is to stamp derived data with the deriver's version and
// invalidate when it changes; not doing so here meant the 2026-07-27 enum fix
// landed in code but every registry on this machine kept its stale
// `--spec-type: enum=null`, so the new dropdown rendered empty on all six
// registered builds. Bumping this re-parses --help once per build, on demand.
//   1 = original (M2, 2026-07-18)
//   2 = bare comma-list enums + placeholder rejection + removed-stub marking
//   3 = "- value: description" bullet-list enums (--load-mode, --numa, ...)
const PARSER_VERSION = 3;

const parserVersionKey = (buildId) => `registry_parser_version:${buildId}`;

function runHelp(exePath) {
  return new Promise((resolve) => {
    execFile(exePath, ['--help'], {
      timeout: HELP_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      // help goes to stdout on current builds; backend noise to stderr. Join both.
      resolve(`${stdout}\n${stderr}`);
    });
  });
}

const ALIAS_RE = /^(-{1,2}[^\s,]+)/;

function isFlagLine(line) {
  return /^-{1,2}[^\s]/.test(line);
}

function isSectionLine(line) {
  const m = line.match(/^-{3,}\s*(.+?)\s*-{3,}\s*$/);
  return m ? m[1] : null;
}

// Consume comma-separated aliases from the start of a flag line.
// Returns { aliases, rest } where rest begins at the metavar or help text.
function consumeAliases(line) {
  const aliases = [];
  let pos = 0;
  for (;;) {
    const m = line.slice(pos).match(ALIAS_RE);
    if (!m) break;
    aliases.push(m[1]);
    pos += m.index + m[1].length;
    const after = line.slice(pos).match(/^,\s*/);
    if (after && line.slice(pos + after[0].length).match(/^-{1,2}[A-Za-z]/)) {
      pos += after[0].length;
      continue;
    }
    break;
  }
  return { aliases, rest: line.slice(pos) };
}

// After the aliases: exactly one space => a metavar follows (up to a 2+ space gap
// or EOL); two or more spaces => help text begins immediately (no metavar).
function splitMetavarAndHelp(rest) {
  const gap = rest.match(/^(\s*)/)[1];
  const body = rest.slice(gap.length);
  if (!body) return { metavar: null, help: '' };
  if (gap.length >= 2) return { metavar: null, help: body.trim() };
  const helpGap = body.match(/\s{2,}/);
  if (!helpGap) return { metavar: body.trim() || null, help: '' };
  return {
    metavar: body.slice(0, helpGap.index).trim() || null,
    help: body.slice(helpGap.index + helpGap[0].length).trim(),
  };
}

// A value token is a real enumerated value, not a usage placeholder. "dev1,dev2,.."
// on --device is a shape hint, not a value list — rendering it as a dropdown of
// "dev1 / dev2 / .." is worse than a text field.
const PLACEHOLDER_RE = /^\.{2,}$/;
function looksLikeValues(vals) {
  return vals.length > 1
    && vals.every((v) => /^[\w.+-]+$/.test(v))
    && !vals.some((v) => PLACEHOLDER_RE.test(v));
}

function detectEnum(metavar, helpText) {
  if (metavar) {
    let m = metavar.match(/^\[([^\]]+)\]$/) || metavar.match(/^\{([^}]+)\}$/) || metavar.match(/^<([^>]+)>$/);
    if (m) {
      const body = m[1];
      const sep = body.includes('|') ? '|' : (body.includes(',') ? ',' : null);
      if (sep) {
        const vals = body.split(sep).map((s) => s.trim());
        if (looksLikeValues(vals)) return vals;
      }
    } else if (metavar.includes(',') && !/[\s<>[\]{}=]/.test(metavar)) {
      // Bare comma list, no brackets at all — b10152 writes --spec-type this way:
      //   --spec-type none,draft-simple,draft-eagle3,draft-mtp,...
      // Without this branch draft-mtp is typeable but invisible: a text field
      // with the answer hidden in the tooltip (found 2026-07-27).
      const vals = metavar.split(',').map((s) => s.trim()).filter(Boolean);
      if (vals.length > 2 && looksLikeValues(vals)) return vals;
    }
  }
  const av = helpText.match(/allowed values:\s*([^(]+)/i);
  if (av) {
    const vals = av[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (looksLikeValues(vals)) return vals;
  }
  return detectBulletEnum(helpText);
}

// The third enum shape, found 2026-09-06 when --load-mode (in every build since
// b10107) turned out to be a plain string in the registry: the values are a
// bullet list in the help text, one "- value: description" per line, e.g.
//   -lm,   --load-mode MODE                 model loading mode (default: auto)
//                                           - auto: mmap, unless a device does not support it
//                                           - none: no special loading mode
// The list is build-dependent (b10107 has four modes, b10405 six), which is
// why it has to come from help and never from the overlay. Rules: the metavar
// and "allowed values:" shapes win when present (--split-mode has both braces
// and bullets); at least two values; not an all-numeric list (--log-verbosity
// bullets 0-5 but takes any int); a "(default: X)" absent from the list is
// appended, because help says X is accepted (--reasoning-format defaults to
// auto and lists none / deepseek / deepseek-legacy). helpText is the joined,
// space-collapsed help, so a bullet reads " - value: " here.
function detectBulletEnum(helpText) {
  const vals = [];
  for (const m of String(helpText || '').matchAll(/(?:^|\s)- ([\w.+-]+)(?: \(default\))?:\s/g)) {
    if (!vals.includes(m[1])) vals.push(m[1]);
  }
  if (vals.length < 2 || !looksLikeValues(vals)) return null;
  if (vals.every((v) => /^-?\d+$/.test(v))) return null;
  const dv = extractDefault(helpText);
  if (dv && /^[\w.+-]+$/.test(dv) && !vals.includes(dv)) vals.push(dv);
  return vals;
}

// llama.cpp retires flags by leaving them in --help as stubs whose help text says
// so, and then exiting at ARG PARSE if you actually pass one:
//   error while handling argument "--draft-max": the argument has been removed.
// They are "present in the build" by §4.7's only test, so validation waved them
// through and the overlay rendered two of them as real controls (2026-07-27).
// Derived from help_text — which loadRegistry already has — so cached registries
// heal without a migration or a re-parse.
function detectRemoved(helpText) {
  if (!/\bthe argument has been removed\b/i.test(String(helpText || ''))) return null;
  const use = String(helpText).match(/\buse\s+(--[\w-]+(?:\s+or\s+--[\w-]+)*)/i);
  return { removed: true, removedUse: use ? use[1].replace(/\s+/g, ' ').trim() : null };
}

// llama.cpp deprecates the way it retires: a note in the help text —
//   --mmap, --no-mmap    DEPRECATED in favor of `--load-mode`: whether to memory-map model.
// The flag still works (and logs "W DEPRECATED:" at startup), so this is a
// warning, not a block; what it is in favor of is read from the text, never
// listed here (2026-09-06: --mmap / --mlock / --direct-io -> --load-mode).
function detectDeprecated(helpText) {
  const s = String(helpText || '');
  if (!/\bDEPRECATED\b/.test(s)) return null;
  const m = s.match(/\bDEPRECATED in favou?r of\s+`?(-{1,2}[\w-]+)`?/i);
  return { deprecated: true, deprecatedFor: m ? m[1] : null };
}

function isNegativeAliasSet(aliases) {
  // Marks which aliases mean "off" for toggle flags.
  const negative = new Set();
  aliases.forEach((a, i) => {
    if (a.startsWith('--no-') || /^-no-?/.test(a)) negative.add(a);
  });
  // A short alias immediately preceding a --no- long form is its shorthand (-nkvo, -nr, -ndio).
  aliases.forEach((a, i) => {
    if (a.startsWith('--no-') && i > 0) {
      const prev = aliases[i - 1];
      if (!prev.startsWith('--') && !negative.has(prev)) negative.add(prev);
    }
  });
  return negative;
}

function inferValueType(metavar, helpText, enumValues, defaultValue) {
  if (enumValues) return 'enum';
  if (!metavar) return 'flag';
  if (/^(FNAME|FILE|PATH|JINJA_TEMPLATE_FILE)$/i.test(metavar)) return 'path';
  if (/^[A-Z][A-Z0-9_]*$/.test(metavar)) {
    // Single all-caps word: numeric-ish names get int/float via the default value.
    if (/^(N|INDEX|PORT|SECONDS|SIZE|TOKENS|MS)\d*$/.test(metavar) ||
        /^(SIMILARITY|P|BIAS|SCALE|THOLD)$/.test(metavar)) {
      if (defaultValue != null && /^-?\d+\.\d+$/.test(defaultValue)) return 'float';
      if (defaultValue == null || /^-?\d+$/.test(defaultValue) || /^(auto|all)$/i.test(String(defaultValue))) return 'int';
      return 'string';
    }
    return 'string';
  }
  return 'string';
}

function extractDefault(helpText) {
  // Defaults appear as "(default: X)" but also nested inside other parentheticals:
  // "('on', 'off', or 'auto', default: 'auto')". Match any "default:" and take the
  // LAST occurrence (help text may mention the word earlier in prose).
  const matches = [...helpText.matchAll(/\bdefault:\s*('[^']*'|"[^"]*"|[^),;]+)/g)];
  if (!matches.length) return null;
  let v = matches[matches.length - 1][1].trim();
  v = v.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
  return v === '' ? '' : (v || null);
}

function finalizeFlag(f) {
  const helpText = f.helpParts.join(' ').replace(/\s+/g, ' ').trim();
  const envMatch = helpText.match(/\(env:\s*([A-Z0-9_]+)\)/);
  const enumValues = detectEnum(f.metavar, helpText);
  const defaultValue = extractDefault(helpText);
  const negatives = isNegativeAliasSet(f.aliases);
  const isToggle = negatives.size > 0;

  const longPositives = f.aliases.filter((a) => a.startsWith('--') && !negatives.has(a));
  const canonical = longPositives.length ? longPositives[longPositives.length - 1]
                  : f.aliases.filter((a) => !negatives.has(a)).pop() || f.aliases[0];

  let valueType;
  let nValues = 1;
  if (isToggle) {
    valueType = 'bool';
  } else {
    valueType = inferValueType(f.metavar, helpText, enumValues, defaultValue);
    if (f.metavar && /^[A-Z][A-Z0-9_()+/-]*(\s+[A-Z][A-Z0-9_()+/-]*)+$/.test(f.metavar)) {
      nValues = f.metavar.split(/\s+/).length; // e.g. "TARGET DRAFT", "START END"
    }
  }

  const cleanHelp = helpText.replace(/\s*\(env:\s*[A-Z0-9_]+\)\s*/g, ' ').trim();
  const removed = detectRemoved(cleanHelp);

  return {
    name: canonical,
    aliases: f.aliases,
    negativeAliases: [...negatives],
    valueType,
    nValues,
    metavar: f.metavar,
    enumValues,
    defaultValue,
    helpText: cleanHelp,
    envVar: envMatch ? envMatch[1] : null,
    section: f.section,
    removed: !!(removed && removed.removed),
    removedUse: removed ? removed.removedUse : null,
  };
}

function parseHelp(text) {
  const flags = [];
  let section = null;
  let open = null; // flag currently accumulating continuation lines

  for (const rawLine of text.split(/\r?\n/)) {
    const sec = isSectionLine(rawLine);
    if (sec !== null) {
      if (open) { flags.push(finalizeFlag(open)); open = null; }
      section = sec;
      continue;
    }
    if (isFlagLine(rawLine)) {
      if (open) flags.push(finalizeFlag(open));
      const { aliases, rest } = consumeAliases(rawLine);
      if (!aliases.length) { open = null; continue; }
      const { metavar, help } = splitMetavarAndHelp(rest);
      open = { aliases, metavar, helpParts: help ? [help] : [], section };
      continue;
    }
    if (open && /^\s+\S/.test(rawLine)) {
      open.helpParts.push(rawLine.trim());
      continue;
    }
    // blank line or pre-help backend noise: ignore (does not close the open flag —
    // real output contains blank continuation lines inside a flag's help block)
  }
  if (open) flags.push(finalizeFlag(open));

  // De-dup by canonical name (help never repeats, but be safe).
  const byName = new Map();
  for (const f of flags) if (!byName.has(f.name)) byName.set(f.name, f);
  return [...byName.values()];
}

// --- SQLite cache --------------------------------------------------------------

function storeRegistry(buildId, flags) {
  const db = getDb();
  const wipe = db.prepare('DELETE FROM flag_registry WHERE build_id = ?');
  const ins = db.prepare(`
    INSERT INTO flag_registry (build_id, name, aliases_json, value_type, enum_values_json,
                               default_value, help_text, env_var, section)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    wipe.run(buildId);
    for (const f of flags) {
      ins.run(buildId, f.name,
        JSON.stringify({ aliases: f.aliases, negative: f.negativeAliases, nValues: f.nValues, metavar: f.metavar }),
        f.valueType,
        f.enumValues ? JSON.stringify(f.enumValues) : null,
        f.defaultValue, f.helpText, f.envVar, f.section);
    }
  })();
  // Stamp what produced these rows, so a later parser fix can invalidate them.
  setSetting(parserVersionKey(buildId), PARSER_VERSION);
}

// Rows written by an older parser are stale even though they are present and
// well-formed — the reason a cached registry cannot be trusted on its own.
function registryIsStale(buildId) {
  return Number(getSetting(parserVersionKey(buildId), 0)) !== PARSER_VERSION;
}

function loadRegistry(buildId) {
  const rows = getDb().prepare('SELECT * FROM flag_registry WHERE build_id = ?').all(buildId);
  return rows.map((r) => {
    const meta = JSON.parse(r.aliases_json);
    // Derived here rather than stored: every registry already cached before
    // 2026-07-27 gains the removed-stub marking on the next read, with no
    // migration and no forced re-parse of --help.
    const removed = detectRemoved(r.help_text);
    const deprecated = detectDeprecated(r.help_text);
    return {
      id: r.id,
      name: r.name,
      aliases: meta.aliases,
      negativeAliases: meta.negative || [],
      nValues: meta.nValues || 1,
      metavar: meta.metavar || null,
      valueType: r.value_type,
      enumValues: r.enum_values_json ? JSON.parse(r.enum_values_json) : null,
      defaultValue: r.default_value,
      helpText: r.help_text,
      envVar: r.env_var,
      section: r.section,
      removed: !!(removed && removed.removed),
      removedUse: removed ? removed.removedUse : null,
      deprecated: !!(deprecated && deprecated.deprecated),
      deprecatedFor: deprecated ? deprecated.deprecatedFor : null,
    };
  });
}

// Parse and cache if not present (or force). Returns { flags, degraded, error? }.
async function ensureRegistry(buildId, { force = false } = {}) {
  const build = getBuild(buildId);
  if (!build) return { flags: [], degraded: true, error: 'unknown build id ' + buildId };

  if (!force && !registryIsStale(buildId)) {
    const cached = loadRegistry(buildId);
    if (cached.length) return { flags: cached, degraded: false, cached: true };
  }

  const text = await runHelp(build.path);
  const flags = parseHelp(text);
  if (flags.length < MIN_PLAUSIBLE_FLAGS) {
    // AD-1 must not become a single point of total failure: keep any previous cache,
    // report degraded so the UI can fall back to raw-arg-string-only mode.
    return {
      flags: loadRegistry(buildId), degraded: true,
      error: `help parse yielded only ${flags.length} flags (< ${MIN_PLAUSIBLE_FLAGS}); raw output kept out of registry`,
    };
  }
  storeRegistry(buildId, flags);
  return { flags: loadRegistry(buildId), degraded: false, reparsed: true };
}

// Alias -> canonical flag lookup map for a registry.
function aliasMap(flags) {
  const map = new Map();
  for (const f of flags) {
    for (const a of f.aliases) map.set(a, f);
  }
  return map;
}

// New/removed canonical names between two registries (M2 diff view).
function diffRegistries(oldFlags, newFlags) {
  const oldNames = new Set(oldFlags.map((f) => f.name));
  const newNames = new Set(newFlags.map((f) => f.name));
  return {
    added: newFlags.filter((f) => !oldNames.has(f.name)).map((f) => f.name).sort(),
    removed: oldFlags.filter((f) => !newNames.has(f.name)).map((f) => f.name).sort(),
  };
}

module.exports = {
  ensureRegistry, loadRegistry, parseHelp,
  aliasMap, diffRegistries, detectEnum, detectRemoved, detectDeprecated, registryIsStale,
  PARSER_VERSION,
};
