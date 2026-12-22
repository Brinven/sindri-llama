'use strict';
// Arg-string parse <-> generate (AD-4, M4). Sindri's signature feature.
//
// Guarantees:
//  - Every token lands somewhere: a canonical field or the visible unrecognized
//    bucket with a reason. Nothing is ever silently swallowed (hard rule 3).
//  - Round-trip parse -> generate is lossless: unrecognized tokens are re-emitted
//    verbatim, in their original relative order.
//  - Alias normalization comes from the registry (never hardcoded).

// --- tokenizer -----------------------------------------------------------------
// Handles: double/single quotes, backslash + newline and caret + newline line
// continuations, and an optional leading `llama-server[.exe]` (bare or as a path).
//
// Backslashes and double quotes follow the Windows rule, the one
// llama-server.exe is read by (3.5.4, review B8; gate m4 asks Windows itself,
// and llama-swap's own splitter — shlex.Windows of billziss-gh/golib, read
// 2026-12-15 — states the same rule). A backslash is itself — C:\models\x.gguf
// is untouched — unless a run of them reaches a double quote: 2n and a quote
// are n backslashes and a quote that opens or closes a quoted part, 2n+1 are n
// backslashes and a quote that belongs to the value. Inside quotes and outside
// them: {\"a\":1} is the JSON {"a":1}. So "C:\my dir\\" is the path
// C:\my dir\, and in "C:\slots\" --port 8080 the quote never closes: that is
// Windows' reading too, quoteArg below never writes it, and validation names
// it on the path it lands in. Two things are Sindri's own. Single quotes, for
// a line copied from a Linux page: everything inside them is itself. And ""
// inside a quoted part closes and opens, where Windows has a rule of its own
// that its two readers do not agree on.
//
// A backslash (a Linux page) or a caret (cmd.exe) that ends a line means the
// command goes on, and counts as a space — outside quotes. Inside them the
// line end and what stands before it are the value's: a template or a prompt
// of several lines, which quoteArg writes as it is. Until 3.5.4 the two were
// joined before the quotes were looked at, and such a value came back changed.
function tokenize(input) {
  const src = String(input);
  const lineEndsAt = (at) => src[at] === '\n' || (src[at] === '\r' && src[at + 1] === '\n');
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\' && quote !== "'") {
      let run = 1;
      while (src[i + run] === '\\') run++;
      if (!quote && lineEndsAt(i + run)) { // the last of them goes on to the next line; the line end is the space
        if (run > 1) { cur += '\\'.repeat(run - 1); started = true; }
        i += run - 1;
        continue;
      }
      started = true;
      if (src[i + run] !== '"') { cur += '\\'.repeat(run); i += run - 1; continue; }
      cur += '\\'.repeat(Math.floor(run / 2));
      if (run % 2) { cur += '"'; i += run; }  // odd: the quote is part of the value
      else i += run - 1;                       // even: the quote is next, and opens or closes
      continue;
    }
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '^' && lineEndsAt(i + 1)) continue;
    if (/\s/.test(ch)) {
      if (started) { tokens.push(cur); cur = ''; started = false; }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (started) tokens.push(cur);

  // Strip a leading program token: "llama-server", "llama-server.exe", or any
  // path ending in llama-server(.exe).
  if (tokens.length && /(^|[\\/])llama-server(\.exe)?$/i.test(tokens[0])) tokens.shift();
  return tokens;
}

function looksLikeFlag(token) {
  // "-5" or "-1.5" are values, not flags (no letter after the dash).
  return /^-{1,2}[A-Za-z]/.test(token);
}

// --- parse ---------------------------------------------------------------------
// registryFlags: array from flag-registry.loadRegistry()
// unrecognizedHints: { "--flag": "explanation" } from the overlay (editable).
// repeatable: Set (or array) of canonical names whose occurrences ACCUMULATE —
//   the overlay's `repeatable: true`, resolved per build. llama-server keeps
//   every occurrence of those, so the parser does too (2026-09-02). Any OTHER
//   value flag pasted twice keeps its earlier occurrence in the bucket, because
//   llama-server takes the last one and the form shows exactly that.
//
// Returns {
//   args:        { canonicalName: value }   value: string | string[] | true | false
//                (a repeatable single-value flag: string[] of occurrences; a
//                 repeatable multi-value flag: string[][] — see occurrencesOf)
//   boolAliases: { canonicalName: aliasUsed }  so generate() re-emits faithfully
//   order:       [ {kind:'flag', name} | {kind:'unrecognized', index} ]
//   unrecognized:[ { tokens: [...], reason, hint? } ]
// }
function parseArgs(tokens, registryFlags, { unrecognizedHints = {}, repeatable = null } = {}) {
  const { aliasMap } = require('./flag-registry');
  const byAlias = aliasMap(registryFlags);
  const repeatSet = repeatable instanceof Set ? repeatable : new Set(repeatable || []);

  const args = {};
  const boolAliases = {};
  const order = [];
  const unrecognized = [];
  const seenToks = {}; // canonicalName -> the tokens of its latest occurrence, as typed

  const pushUnrecognized = (toks, reason, flagToken) => {
    const entry = { tokens: toks, reason };
    const hint = flagToken && unrecognizedHints[flagToken];
    if (hint) entry.hint = hint;
    unrecognized.push(entry);
    order.push({ kind: 'unrecognized', index: unrecognized.length - 1 });
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (!looksLikeFlag(tok)) {
      pushUnrecognized([tok], 'not a flag (stray value with no preceding flag)');
      continue;
    }

    // Support --flag=value form.
    let flagToken = tok;
    let inlineValue = null;
    const eq = tok.indexOf('=');
    if (tok.startsWith('--') && eq > 2) {
      flagToken = tok.slice(0, eq);
      inlineValue = tok.slice(eq + 1);
    }

    const def = byAlias.get(flagToken);
    if (!def) {
      // Unknown flag: keep it AND a following bare value together, verbatim.
      const toks = [tok];
      if (inlineValue === null && i + 1 < tokens.length && !looksLikeFlag(tokens[i + 1])) {
        toks.push(tokens[++i]);
      }
      pushUnrecognized(toks, 'not a recognized flag in this build', flagToken);
      continue;
    }

    if (def.valueType === 'flag') {
      args[def.name] = true;
      order.push({ kind: 'flag', name: def.name });
      if (inlineValue !== null) pushUnrecognized(['=' + inlineValue], 'flag ' + def.name + ' takes no value');
      continue;
    }

    if (def.valueType === 'bool') {
      const isNegative = def.negativeAliases.includes(flagToken);
      args[def.name] = !isNegative;
      boolAliases[def.name] = flagToken;
      order.push({ kind: 'flag', name: def.name });
      // `--mmap=false` is not "mmap off" to llama-server and must not vanish
      // here either (hard rule 3): the value goes to the bucket, with why.
      if (inlineValue !== null) pushUnrecognized(['=' + inlineValue], 'flag ' + def.name + ' takes no value');
      continue;
    }

    // Value-taking flag. Negative numbers ("-1", "-1.5") fail looksLikeFlag,
    // so e.g. --reasoning-budget -1 consumes its value cleanly.
    const n = def.nValues || 1;
    const values = [];
    if (inlineValue !== null) values.push(inlineValue);
    while (values.length < n && i + 1 < tokens.length) {
      if (looksLikeFlag(tokens[i + 1])) break;
      values.push(tokens[++i]);
    }
    if (!values.length) {
      pushUnrecognized([tok], 'flag ' + def.name + ' expects a value but none followed', flagToken);
      continue;
    }
    // This occurrence as typed, in case it has to go to the bucket later.
    const rawToks = inlineValue !== null ? [tok, ...values.slice(1)] : [tok, ...values];
    if (args[def.name] !== undefined) {
      if (repeatSet.has(def.name)) {
        // Accumulating flag: llama-server keeps every occurrence, in order, so
        // do we. Sequenced once, at the first occurrence's slot.
        const occ = occurrencesOf(def, args[def.name]);
        occ.push(values);
        args[def.name] = n === 1 ? occ.map((o) => o[0]) : occ;
        continue;
      }
      // Any other value flag pasted twice: llama-server uses the LAST value, so
      // the form shows that one — and the earlier occurrence goes to the bucket
      // verbatim, in its original slot (hard rule 3: nothing is swallowed).
      // Until 2026-09-02 this overwrote silently.
      unrecognized.push({
        tokens: seenToks[def.name] || [flagToken],
        reason: `repeated flag — llama-server uses the last value; this earlier ${def.name} is kept verbatim`,
      });
      const slot = order.findIndex((e) => e.kind === 'flag' && e.name === def.name);
      const entry = { kind: 'unrecognized', index: unrecognized.length - 1 };
      if (slot >= 0) order[slot] = entry; else order.push(entry);
    }
    args[def.name] = n === 1 ? values[0] : values;
    seenToks[def.name] = rawToks;
    order.push({ kind: 'flag', name: def.name });
  }

  return { args, boolAliases, order, unrecognized };
}

// Convenience: tokenize + parse.
function parseString(input, registryFlags, opts) {
  return parseArgs(tokenize(input), registryFlags, opts);
}

// occurrencesOf (the occurrences a stored value stands for) and isDefaultOn
// (does the help say a bool defaults to on) are owned by shared/arg-ops.js
// since 2026-09-05: the renderer's repeat-list control and toggle need the
// identical reading. Re-exported below so the supervisor's
// require('./arg-parser').occurrencesOf keeps working.
const { occurrencesOf, isDefaultOn } = require('./shared/arg-ops.js');

// --- generate ------------------------------------------------------------------
// One argument as a Windows command line carries it (3.5.4, review B8): the
// reverse of the tokenizer's rule. The backslashes before a quote are doubled
// and the quote escaped; the ones before the closing quote are doubled, or
// that quote would not close — "C:\my dir\" was what Sindri wrote until then,
// and Windows reads it as a value that runs on through the flags after it.
// A value with no space and no quote in it is written as it is — unless it
// ENDS in a backslash. Bare, that backslash can be the last thing on a line,
// and two readers take a line's last backslash for "continued on the next":
// llama-swap, which drops it from a `cmd` (SanitizeCommand, read 2026-12-15),
// and the tokenizer above, on a pasted command. This is the one quoting
// function: the profile editor's command line, a backup's settings file and
// the llama-swap export all write with it.
function quoteArg(v) {
  const s = String(v);
  if (s === '') return '""';
  if (!/[\s"']/.test(s) && !s.endsWith('\\')) return s;
  let out = '"';
  let run = 0; // backslashes seen and not yet written
  for (const ch of s) {
    if (ch === '\\') { run++; continue; }
    out += ch === '"' ? '\\'.repeat(run * 2 + 1) + '"' : '\\'.repeat(run) + ch;
    run = 0;
  }
  return out + '\\'.repeat(run * 2) + '"';
}

// Regenerate the command line. Order comes from parse (or profile save); flags not
// in `order` (added via the form) are appended after, in registry order.
function generateArgs(parsed, registryFlags) {
  const byName = new Map(registryFlags.map((f) => [f.name, f]));
  const parts = [];
  const emitted = new Set();
  const boolAliases = parsed.boolAliases || {};

  const emitFlag = (name) => {
    if (emitted.has(name)) return;
    const def = byName.get(name);
    const value = parsed.args[name];
    if (value === undefined || def === undefined) return;
    emitted.add(name);
    if (def.valueType === 'flag') {
      if (value) parts.push(name);
      return;
    }
    if (def.valueType === 'bool') {
      // Re-emit the pasted alias ONLY while it still expresses the current value.
      // A stale alias must never override a flipped toggle: a profile pasted with
      // --no-mmproj-offload kept forcing the vision encoder onto the CPU after
      // the user turned offload back ON (2026-07-19) — fidelity is for round-
      // trips, the value is the truth.
      const usedAlias = boolAliases[name];
      if (usedAlias && def.negativeAliases.includes(usedAlias) === !value) {
        parts.push(usedAlias);
        return;
      }
      if (value) { parts.push(name); return; }
      const neg = def.negativeAliases.find((a) => a.startsWith('--no-')) || def.negativeAliases[0];
      parts.push(neg || name);
      return;
    }
    // One `name v…` per occurrence — a repeatable flag carries several.
    for (const occ of occurrencesOf(def, value)) {
      parts.push(name);
      for (const v of occ) parts.push(quoteArg(v));
    }
  };

  const order = parsed.order || [];
  for (const entry of order) {
    if (entry.kind === 'flag') {
      emitFlag(entry.name);
    } else if (entry.kind === 'unrecognized') {
      const u = (parsed.unrecognized || [])[entry.index];
      // Bucket tokens are post-tokenizer (quotes stripped): re-quote on the way
      // out, or a spacey value splits on the next parse (2026-09-02).
      if (u) parts.push(...u.tokens.map(quoteArg));
    }
  }
  // Anything set in args but never sequenced (form-added flags), registry order.
  for (const f of registryFlags) {
    if (parsed.args[f.name] !== undefined && !emitted.has(f.name)) emitFlag(f.name);
  }
  // Unrecognized entries not sequenced (defensive: never drop them).
  (parsed.unrecognized || []).forEach((u, idx) => {
    if (!order.some((e) => e.kind === 'unrecognized' && e.index === idx)) parts.push(...u.tokens.map(quoteArg));
  });

  return parts.join(' ');
}

// --- every arg, for a line something other than Sindri will run -----------------
// generateArgs writes what its registry defines and nothing else: in the editor
// a flag the build lacks is a validation block, said on the form. A backup's
// settings file and a llama-swap config are read elsewhere, by a person or by
// llama-swap, and there a dropped arg is a setting lost without a word (3.5.4,
// review B9; the backup wrote them from 3.4.0). So each arg is written by the
// first definition that has it:
//   1. `registryFlags`, by name — generateArgs as ever;
//   2. `registryFlags`, by alias — the build takes it under another name;
//   3. `also`, a second registry (the build the profile was made on);
//   4. none: `name value` as the profile has it, a switch that is on as `name`.
// A switch that is OFF needs a definition to say how "off" is spelled. With
// none it is written only when the profile holds a --no- spelling for it, and
// is otherwise reported — it is the one arg that cannot be written.
// → { line, unknown: [names 3 and 4 wrote], unwritable: [names] }
function looseArgTokens(name, v, typedAlias) {
  if (v === true) return [name];
  if (v === false) return /^--no-/.test(typedAlias || '') ? [typedAlias] : null;
  if (v == null) return [];
  if (!Array.isArray(v)) return [name, quoteArg(v)];
  // Without a definition a list is read as occurrences: `name x` for each, and
  // `name a b` for one that is itself a list.
  return v.flatMap((x) => (Array.isArray(x) ? [name, ...x.map(quoteArg)] : (looseArgTokens(name, x, typedAlias) || [])));
}

function generateEveryArg(parsed, registryFlags, also = []) {
  const { aliasMap } = require('./flag-registry');
  const args = parsed.args || {};
  const byName = new Set(registryFlags.map((f) => f.name));
  const byAlias = aliasMap(registryFlags);
  const alsoByName = new Map(also.map((f) => [f.name, f]));
  const borrowed = []; // definitions for names the registry lacks
  const unknown = [];
  const unwritable = [];
  const loose = [];
  for (const [name, v] of Object.entries(args)) {
    if (v === undefined || byName.has(name)) continue;
    const underAnotherName = byAlias.get(name);
    if (underAnotherName) { borrowed.push({ ...underAnotherName, name }); continue; }
    const fromAlso = alsoByName.get(name);
    if (fromAlso) { borrowed.push(fromAlso); unknown.push(name); continue; }
    const tokens = looseArgTokens(name, v, (parsed.boolAliases || {})[name]);
    if (tokens === null) { unwritable.push(name); continue; }
    loose.push(...tokens);
    unknown.push(name);
  }
  const main = generateArgs(parsed, borrowed.length ? [...registryFlags, ...borrowed] : registryFlags);
  return { line: [main, loose.join(' ')].filter(Boolean).join(' '), unknown, unwritable };
}

// --- diff vs defaults (PRD §4.4) ----------------------------------------------
function diffVsDefaults(parsed, registryFlags) {
  const byName = new Map(registryFlags.map((f) => [f.name, f]));
  const deltas = [];
  for (const [name, value] of Object.entries(parsed.args)) {
    const def = byName.get(name);
    if (!def) continue;
    const shown = Array.isArray(value) ? value.flat().join(' ') : String(value);
    if (def.valueType === 'flag' || def.valueType === 'bool') {
      const defaultOn = isDefaultOn(def);
      if (def.valueType === 'flag' || (value === true) !== defaultOn) {
        deltas.push({ name, value: value === true ? 'on' : 'off', default: def.defaultValue == null ? '(unset)' : def.defaultValue });
      }
      continue;
    }
    if (def.defaultValue == null || String(def.defaultValue) !== shown) {
      deltas.push({ name, value: shown, default: def.defaultValue == null ? '(unset)' : def.defaultValue });
    }
  }
  return deltas;
}

module.exports = { parseArgs, parseString, generateArgs, generateEveryArg, quoteArg, diffVsDefaults, occurrencesOf, isDefaultOn };
