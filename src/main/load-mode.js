'use strict';
// The --load-mode convert (session 9, 2026-09-06). From b10107 llama-server
// replaces --mmap / --no-mmap, --mlock and --direct-io with one --load-mode
// MODE; the old flags still work but each one SETS the mode and the last on
// the command line wins, so a profile that passes --mmap --mlock gets one of
// them (mmap 374 times, mlock 123 times across 1,500 stored runs; CLAUDE.md
// §5). Most profiles made before it carry an old flag.
//
// Two steps, both user-initiated from the Profiles list, never on a timer or
// a first run: planConvert() reads every profile and says what it would do;
// applyConvert() re-plans, writes a backup of every profile about to change,
// then saves each through profiles.saveProfileFrom (the one way to save).
//
// The value set is the resolved build's own (--load-mode's enumValues from
// its --help, AD-1): b10107 none/mmap/mlock/dio with mlock meaning
// mmap-and-lock, b10152 adds mmap+mlock (and mlock alone stops mapping),
// b10405 adds auto. A value the build lacks is a skip with a reason, never a
// guess; a build that predates the flag is left alone.

const path = require('node:path');
const fs = require('node:fs');
const { getDb } = require('./db');
const { resolveForProfile } = require('./builds');
const { ensureRegistry, loadRegistry } = require('./flag-registry');
const profiles = require('./profiles');
const { backupsDir } = require('./paths');
const { nowIso } = require('./util');

const NEW_FLAG = '--load-mode';

// true / false / undefined from the stored value; a toggle stored as a string
// (an old hand-edited profile) reads the same way, never as a truthy 'false'.
function asBool(v) {
  if (v === undefined || v === null) return undefined;
  if (v === true || v === 'true' || v === 1) return true;
  if (v === false || v === 'false' || v === 0) return false;
  return !!v;
}

// The old flags this build deprecates in favour of --load-mode, by canonical
// name — read from the registry, not a list (a build may deprecate one this
// module has no mapping for; that profile is then skipped, not guessed).
function oldFlagsOf(registryFlags) {
  return registryFlags.filter((f) => f.deprecated && f.deprecatedFor === NEW_FLAG).map((f) => f.name);
}

// What the stored old flags mean, against the values THIS build offers.
// Returns { to } for a value to set, { clear: true } when nothing was ever
// passed (only false toggles were stored), or { skip } with the reason.
function targetMode(args, oldFlags, values) {
  const has = (v) => values.includes(v);
  const known = new Set(['--mmap', '--mlock', '--direct-io']);
  const unknown = oldFlags.filter((f) => !known.has(f) && args[f] !== undefined);
  if (unknown.length) return { skip: `no mapping for ${unknown.join(', ')} — clear it by hand` };

  const mmap = oldFlags.includes('--mmap') ? asBool(args['--mmap']) : undefined;
  const mlock = oldFlags.includes('--mlock') ? asBool(args['--mlock']) === true : false;
  const dio = oldFlags.includes('--direct-io') ? asBool(args['--direct-io']) === true : false;

  if (dio) {
    if (mlock || mmap === false) return { skip: '--direct-io beside --mlock / --no-mmap has no single --load-mode value' };
    return has('dio') ? { to: 'dio' } : { skip: "this build's --load-mode has no dio" };
  }
  if (mlock && mmap === true) {
    // The pair: the intent is both. b10152+ spells it mmap+mlock; on
    // b10107–b10142 `mlock` itself means mmap-and-lock.
    if (has('mmap+mlock')) return { to: 'mmap+mlock' };
    if (has('mlock')) return { to: 'mlock' };
    return { skip: "this build's --load-mode has neither mmap+mlock nor mlock" };
  }
  if (mlock && mmap === false) {
    // No mmap, locked: `mlock` means exactly that only once mmap+mlock exists
    // beside it (b10152+); before that `mlock` still maps the file.
    if (has('mmap+mlock') && has('mlock')) return { to: 'mlock' };
    return { skip: "this build's mlock still maps the file — no exact value for --no-mmap --mlock" };
  }
  if (mlock) return has('mlock') ? { to: 'mlock' } : { skip: "this build's --load-mode has no mlock" };
  if (mmap === true) return has('mmap') ? { to: 'mmap' } : { skip: "this build's --load-mode has no mmap" };
  if (mmap === false) return has('none') ? { to: 'none' } : { skip: "this build's --load-mode has no none" };
  return { clear: true };
}

// The command-line spelling of a stored old flag, for the row's `from`. The
// registry spells the negative while the build still lists the flag; from
// b10893 the old flags are gone from --help altogether (and are an `invalid
// argument` exit — verified on b11445, 2026-10-07), so there the spelling the
// user pasted is the only one left to show.
function spellOld(name, value, def, pasted) {
  const b = asBool(value);
  if (b === false) {
    const neg = def && (def.negativeAliases || []).find((a) => a.startsWith('--no-'));
    return neg || (typeof pasted === 'string' && pasted.startsWith('--no-') ? pasted : `${name}=false`);
  }
  return name;
}

// One row per profile that stores an old flag: what it passes today, what
// the convert would write, or why it leaves the profile alone.
//   action: 'set'   — write --load-mode <to>, drop the old flags
//           'keep'  — --load-mode is already set; drop the old flags
//           'clear' — only false toggles were stored (nothing is passed); drop them
//           'skip'  — left alone, `reason` says why
async function planConvert() {
  const rows = getDb().prepare('SELECT * FROM profiles ORDER BY updated_at DESC').all();
  const registries = new Map(); // build id -> { byName, oldFlags, values, lmName, stale }
  // ensureRegistry, not loadRegistry: the cache is re-parsed lazily after a
  // parser bump, and only the active build ever gets that from the UI. Read
  // raw, nine of ten builds' --load-mode rows had no value list on 2026-09-06
  // and every profile on them read as "predates the flag". The truth is the
  // build's own --help (AD-1); a build whose help cannot be read keeps its
  // cache and says so.
  const registryFor = async (build) => {
    if (!registries.has(build.id)) {
      let flags;
      let stale = null;
      try {
        const r = await ensureRegistry(build.id);
        flags = r.flags;
        if (r.degraded) stale = r.error || 'help parse degraded';
      } catch (e) {
        flags = loadRegistry(build.id);
        stale = e && e.message ? e.message : String(e);
      }
      const lm = flags.find((f) => f.name === NEW_FLAG || (f.aliases || []).includes(NEW_FLAG));
      registries.set(build.id, {
        byName: new Map(flags.map((f) => [f.name, f])),
        oldFlags: oldFlagsOf(flags),
        values: lm && Array.isArray(lm.enumValues) && lm.enumValues.length ? lm.enumValues : null,
        lmName: lm ? lm.name : null,
        stale,
      });
    }
    return registries.get(build.id);
  };

  const out = [];
  for (const row of rows) {
    let args;
    try { args = JSON.parse(row.args_json || '{}'); } catch { continue; } // db.safeJsonParse reports these elsewhere
    const build = resolveForProfile(row);
    if (!build) continue;
    const reg = await registryFor(build);
    // Without a registry the build's deprecations are unknown: fall back to the
    // three canonical names so a profile is never silently invisible here.
    const oldFlags = reg.oldFlags.length ? reg.oldFlags : ['--mmap', '--mlock', '--direct-io'];
    // In argv order — the pasted sequence first (it is what decides last-wins),
    // then anything set from the form, in registry order (generateArgs's order).
    let seq;
    try { seq = JSON.parse(row.order_json || 'null'); } catch { seq = null; }
    const sequenced = ((seq && seq.order) || []).filter((e) => e.kind === 'flag').map((e) => e.name);
    const stored = [...new Set([...sequenced, ...oldFlags])].filter((f) => oldFlags.includes(f) && args[f] !== undefined);
    if (!stored.length) continue;
    const base = {
      id: row.id, name: row.name, buildVersion: build.version, buildId: build.id,
      from: stored.map((f) => spellOld(f, args[f], reg.byName.get(f), seq && seq.boolAliases && seq.boolAliases[f])),
      oldFlags: stored,
    };
    if (!reg.lmName) {
      out.push({ ...base, action: 'skip', to: null, reason: `${build.version} predates --load-mode (b10107); the old flags are the only spelling there${reg.stale ? ` (its --help could not be re-read: ${reg.stale})` : ''}` });
      continue;
    }
    if (!reg.values) {
      out.push({ ...base, action: 'skip', to: null, reason: `${build.version} has --load-mode but its value list could not be read${reg.stale ? `: ${reg.stale}` : ''} — re-register the build on the Setup page` });
      continue;
    }
    if (args[NEW_FLAG] !== undefined || (reg.lmName && args[reg.lmName] !== undefined)) {
      const current = args[NEW_FLAG] !== undefined ? args[NEW_FLAG] : args[reg.lmName];
      out.push({ ...base, action: 'keep', to: String(current), reason: null });
      continue;
    }
    const t = targetMode(args, oldFlags, reg.values);
    if (t.skip) out.push({ ...base, action: 'skip', to: null, reason: t.skip });
    else if (t.clear) out.push({ ...base, action: 'clear', to: null, reason: null });
    else out.push({ ...base, action: 'set', to: t.to, reason: null });
  }
  return { rows: out, actionable: out.filter((r) => r.action !== 'skip').length, backupDir: backupsDir() };
}

// The profile's stored shape with the old flags gone and --load-mode in the
// FIRST old flag's place in the pasted order (the flag lands where the user
// had it; generateArgs appends unsequenced flags in registry order otherwise).
function convertedShape(shape, row) {
  const args = { ...shape.args };
  for (const f of row.oldFlags) delete args[f];
  if (row.action === 'set') args[NEW_FLAG] = row.to;
  const boolAliases = { ...(shape.boolAliases || {}) };
  for (const f of row.oldFlags) delete boolAliases[f];
  let order = shape.order;
  if (Array.isArray(order)) {
    const old = new Set(row.oldFlags);
    let placed = row.action !== 'set' || order.some((e) => e.kind === 'flag' && e.name === NEW_FLAG);
    order = order.flatMap((e) => {
      if (e.kind !== 'flag' || !old.has(e.name)) return [e];
      if (placed) return [];
      placed = true;
      return [{ kind: 'flag', name: NEW_FLAG }];
    });
  }
  return { args, order, boolAliases };
}

// Re-plans (the list the user confirmed may be minutes old), backs up every
// profile about to change, then saves each one. A save that fails is reported
// on its row and the loop goes on — nothing here fails silently, and the
// backup is written BEFORE the first write so a half-applied convert is still
// fully restorable by hand.
async function applyConvert() {
  const plan = await planConvert();
  const todo = plan.rows.filter((r) => r.action !== 'skip');
  if (!todo.length) return { ok: true, changed: 0, failed: 0, rows: plan.rows, backupPath: null };

  const shapes = new Map(todo.map((r) => [r.id, profiles.getProfile(r.id)]));
  const backupPath = path.join(backupsDir(), `load-mode-convert-${nowIso().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({
    writtenAt: nowIso(),
    what: 'profiles as stored before the --load-mode convert; args_json / order_json shapes',
    profiles: todo.map((r) => {
      const s = shapes.get(r.id);
      return { id: r.id, name: r.name, args: s.args, order: s.order, boolAliases: s.boolAliases, unrecognized: s.unrecognized };
    }),
  }, null, 2));

  let changed = 0;
  let failed = 0;
  for (const r of todo) {
    const shape = shapes.get(r.id);
    if (!shape) { r.error = 'profile vanished between plan and apply'; failed++; continue; }
    const res = await profiles.saveProfileFrom(shape, convertedShape(shape, r));
    if (res && res.ok) { changed++; r.done = true; } else { failed++; r.error = (res && (res.message || res.reason)) || 'save failed'; }
  }
  return { ok: failed === 0, changed, failed, rows: plan.rows, backupPath };
}

module.exports = { planConvert, applyConvert, targetMode, convertedShape };
