'use strict';
// llama-swap YAML interoperability (M11, PRD §4.13). Import: one profile per
// model entry. Export: valid llama-swap YAML from selected profiles. Instant
// population for existing llama-swap users, and an exit path that doesn't lock
// work inside Sindri.
//
// llama-swap config shape (github.com/mostlygeek/llama-swap):
//   models:
//     "name":
//       cmd: |
//         /path/to/llama-server --port ${PORT} -m model.gguf ...
//       proxy: "http://127.0.0.1:${PORT}"   (optional)
//       ttl: 60                              (optional)

const yaml = require('js-yaml');
const { getDb, safeJsonParse } = require('./db');
const { parseString, generateEveryArg, quoteArg } = require('./arg-parser');
const { loadRegistry } = require('./flag-registry');
const { getModelMeta } = require('./gguf-meta');
const { getHardwareFingerprint } = require('./hardware');
const { loadOverlay, repeatableSet } = require('./overlay');
const { getBuild } = require('./builds');
const { networkPathInProfile } = require('./shared/network-path.js');

// Import a llama-swap YAML string. Each model entry's cmd is run through the
// arg parser against `buildId`'s registry (unrecognized tokens preserved, as
// always). Returns { ok, imported: [{name, profileId}], errors: [...] }.
async function importYaml(text, buildId) {
  let doc;
  try { doc = yaml.load(text); } catch (e) { return { ok: false, error: 'YAML parse failed: ' + e.message }; }
  if (!doc || typeof doc !== 'object' || !doc.models || typeof doc.models !== 'object') {
    return { ok: false, error: 'no `models:` map found — not a llama-swap config?' };
  }

  const registryFlags = loadRegistry(buildId);
  const { overlay } = loadOverlay();
  const db = getDb();
  const hw = await getHardwareFingerprint();
  const imported = [];
  const errors = [];
  // Each profile made below is written into the settings file of its model's
  // backup. Whether the backup's drive or share answers is asked once, here,
  // so that no write below stands still on one that does not (backup-reach.js).
  try { await require('./model-backup').settle(); } catch (e) { console.error('[llama-swap] asking after the backup folder failed:', e.message); }

  for (const [name, entry] of Object.entries(doc.models)) {
    try {
      const cmd = typeof entry === 'string' ? entry : entry && entry.cmd;
      if (!cmd) { errors.push(`${name}: no cmd`); continue; }
      // llama-swap macros: ${PORT} is llama-swap's port injection — Sindri also
      // injects its own port, so strip the pair entirely before parsing.
      const cleaned = String(cmd).replace(/--port\s+\$\{PORT\}/g, '').replace(/\$\{PORT\}/g, '0');
      const parsed = parseString(cleaned, registryFlags, {
        unrecognizedHints: overlay.unrecognizedHints,
        repeatable: repeatableSet(overlay, registryFlags),
      });

      // 3.5.3, review B7: the YAML is someone else's file, and a path in it on
      // another computer (or a device) would be opened right here, then stored
      // for the Profiles page, the estimate and a launch to open again. The
      // entry is skipped and named; the check is on what the parser made of
      // the line, quotes resolved. A flag the build knows has its `=` resolved
      // too; one it does not know keeps its token whole, and the walk reads
      // the value attached to it (shared/network-path.js). A profile made by
      // hand may point at a share: that is the user's own.
      const np = networkPathInProfile(parsed);
      if (np) {
        errors.push(`${name}: not imported — it names a network or device path (${np.trim().slice(0, 160)}), and Sindri does not take one from an imported file. Map the share to a drive letter, or make the profile by hand`);
        continue;
      }

      const modelPath = parsed.args['--model'] || null;
      const meta = modelPath ? getModelMeta(String(modelPath)) : null;
      const now = new Date().toISOString();
      const profileName = uniqueProfileName(db, String(name));
      const info = db.prepare(`
        INSERT INTO profiles (name, model_path, model_key, quant, ctx, hardware_key,
                              build_id_authored, build_version_authored, args_json,
                              order_json, unrecognized_json,
                              created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        profileName,
        modelPath, modelPath ? require('node:path').basename(String(modelPath)) : null,
        meta ? meta.quantName : null,
        parsed.args['--ctx-size'] != null ? Number(parsed.args['--ctx-size']) || null : null,
        hw, buildId,
        // provenance survives a later build removal (schema v6)
        buildId ? (getBuild(buildId) || {}).version || null : null,
        JSON.stringify(parsed.args),
        JSON.stringify({ order: parsed.order, boolAliases: parsed.boolAliases }),
        JSON.stringify(parsed.unrecognized),
        now, now,
      );
      imported.push({ name: profileName, profileId: info.lastInsertRowid, unrecognized: parsed.unrecognized.length });
      // A profile for a backed-up model joins that backup's settings (3.4.0).
      try { require('./model-backup').profileChanged(Number(info.lastInsertRowid)); } catch (e) { console.error('[llama-swap] backup hook failed:', e.message); }
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }
  return { ok: true, imported, errors };
}

function uniqueProfileName(db, base) {
  let name = base;
  let i = 2;
  while (db.prepare('SELECT 1 FROM profiles WHERE name = ?').get(name)) name = `${base} (${i++})`;
  return name;
}

// A line of the notice goes into the file as a comment, and a comment ends
// where its line does. A profile's name can come from someone else's file (a
// llama-swap key, a restored backup) and a flag's name from a backup's args:
// with a line break in it, the rest of the name was YAML — a key of its own
// choosing at the top of a file whose whole purpose is to be run. So every
// character a YAML reader may end a line at (LF, CR, NEL, LS, PS — llama-swap's
// reader knows all five, js-yaml the first two) and every other control
// character becomes a space, in whatever the line was put together from.
// (Written with code points, not escapes in a pattern: a line separator typed
// into a regex ends the regex.)
const endsALineOrIsAControl = (code) => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
const oneLine = (s) => Array.from(String(s), (ch) => (endsALineOrIsAControl(ch.codePointAt(0)) ? ' ' : ch)).join('');

// What an export has to say, as lines. The top of the file (as comments) and
// the message on the page are these same lines: one list, two places.
function exportNotice(notes, build, buildId, hasFlagList) {
  if (!notes.length) return [];
  const which = build
    ? `llama.cpp ${build.build_number ? 'b' + build.build_number : build.version} (${build.path})`
    : `a llama.cpp build Sindri does not know (id ${buildId})`;
  const lines = [`Written by Sindri for ${which}.`];
  const kept = notes.filter((n) => n.kept.length);
  if (!hasFlagList) {
    lines.push("Sindri has no list of that build's flags, so none could be checked: every flag is written as the profiles have it.");
  } else if (kept.length) {
    lines.push("These flags are not in that build's --help. They are written as the profiles have them, and llama-server will refuse them on this build:");
    for (const n of kept) lines.push(`  ${n.profile}: ${n.kept.join(', ')}`);
  }
  const left = notes.filter((n) => n.left.length);
  if (left.length) {
    lines.push('Not written: switched off in the profile, and no build Sindri knows says how "off" is spelled for them:');
    for (const n of left) lines.push(`  ${n.profile}: ${n.left.join(', ')}`);
  }
  return lines.map(oneLine);
}

// Export selected profiles to llama-swap YAML, for the build `buildId`.
// → { text, notes: [{ profile, kept: [flags], left: [flags] }], said: [lines] }
//
// Every arg of a profile is written (3.5.4, review B9). Until then only what
// the export build's registry lists was, and the rest was dropped without a
// word — all of it, for a build with no registry. An arg the build does not
// list is written by the definition of the build the profile was made on, or
// as the profile has it when no build defines it (arg-parser's
// generateEveryArg). llama-server will refuse it on this build, as a launch
// from Sindri would be blocked, so `notes` names it and the file's first lines
// say the same. The exe is quoted like any argument: one under
// "C:\Program Files" was three arguments to llama-swap.
function exportYaml(profileIds, buildId) {
  const db = getDb();
  const registryFlags = loadRegistry(buildId);
  const build = db.prepare('SELECT * FROM builds WHERE id = ?').get(buildId);
  const exe = quoteArg(build ? build.path : 'llama-server');
  const madeOn = new Map(); // a build id -> its registry, read once
  const registryOf = (id) => {
    if (!id) return [];
    if (!madeOn.has(id)) madeOn.set(id, loadRegistry(id));
    return madeOn.get(id);
  };

  const models = {};
  const notes = [];
  for (const id of profileIds) {
    const p = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id);
    if (!p) continue;
    const seq = safeJsonParse(p.order_json, null, `profile ${id} order_json`);
    const parsed = {
      args: safeJsonParse(p.args_json, {}, `profile ${id} args_json`),
      boolAliases: (seq && seq.boolAliases) || {},
      order: (seq && seq.order) || [],
      unrecognized: safeJsonParse(p.unrecognized_json, [], `profile ${id} unrecognized_json`),
    };
    delete parsed.args['--port'];
    delete parsed.args['--host'];
    const out = generateEveryArg(parsed, registryFlags, registryOf(p.build_id_authored));
    models[p.name] = {
      cmd: `${exe} --port \${PORT} ${out.line}`.trim(),
      proxy: 'http://127.0.0.1:${PORT}',
    };
    if (out.unknown.length || out.unwritable.length) notes.push({ profile: p.name, kept: out.unknown, left: out.unwritable });
  }
  const said = exportNotice(notes, build, buildId, registryFlags.length > 0);
  const text = said.map((line) => `# ${line}\n`).join('') + yaml.dump({ models }, { lineWidth: 200 });
  return { text, notes, said };
}

module.exports = { importYaml, exportYaml };
