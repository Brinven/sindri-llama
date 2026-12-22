'use strict';
// M11 gate: round-trip a real llama-swap config. Import -> one profile per model
// entry (unrecognized preserved); export -> valid YAML whose cmds parse back to
// the same canonical args.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, guardFs, windowsArgv, pickToggle, requireBuild } = require('./_smoke-helpers');

// Realistic llama-swap config (shape per mostlygeek/llama-swap README).
const SAMPLE_YAML = `
healthCheckTimeout: 120
models:
  "qwen-coder":
    cmd: |
      llama-server --port \${PORT} -m C:/models/qwen2.5-coder-7b-Q4_K_M.gguf
      -ngl 99 -c 32768 -fa on --temp 0.7 --top-p 0.8
    ttl: 300
  "big-moe":
    cmd: >
      llama-server --port \${PORT} -m C:/models/moe-30b.gguf --n-cpu-moe 24
      --cache-type-k q8_0 --cache-type-v q8_0 --jinja --totally-future-flag 5
    proxy: "http://127.0.0.1:\${PORT}"
`;

setupSmokeEnv('M11');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profilesMod = require('../src/main/profiles');
    const swap = require('../src/main/llama-swap');
    const ap = require('../src/main/arg-parser');
    const yaml = require('js-yaml');

    const { current } = requireBuild();
    const b = (await builds.registerBuild(current)).build;
    const { flags } = await reg.ensureRegistry(b.id);

    // --- import ---
    const imp = await swap.importYaml(SAMPLE_YAML, b.id);
    assert(imp.ok, `import failed: ${imp.error}`);
    assert(imp.imported.length === 2, `expected 2 profiles, got ${imp.imported.length} (errors: ${imp.errors})`);
    ok('import: 2 model entries -> 2 profiles');

    const qwen = profilesMod.getProfile(imp.imported.find((i) => i.name === 'qwen-coder').profileId, null);
    assert(qwen.args['--ctx-size'] === '32768', `qwen ctx lost: ${JSON.stringify(qwen.args)}`);
    assert(qwen.ctx === 32768, 'ctx column not derived');
    const nglName = flags.find((f) => f.aliases.includes('-ngl')).name;
    assert(qwen.args[nglName] === '99', '-ngl not normalized on import');
    assert(qwen.args['--port'] === undefined, '${PORT} macro leaked into args');
    ok('import: aliases normalized, PORT macro stripped');

    const moe = profilesMod.getProfile(imp.imported.find((i) => i.name === 'big-moe').profileId, null);
    assert(moe.unrecognized.length === 1 && moe.unrecognized[0].tokens[0] === '--totally-future-flag',
      `future flag not preserved: ${JSON.stringify(moe.unrecognized)}`);
    ok('import: unknown flags preserved in bucket');

    // --- export ---
    const { text } = swap.exportYaml([qwen.id, moe.id], b.id);
    const doc = yaml.load(text);
    assert(doc && doc.models && Object.keys(doc.models).length === 2, `export shape wrong:\n${text}`);
    assert(/\$\{PORT\}/.test(doc.models['qwen-coder'].cmd), 'exported cmd missing ${PORT}');
    ok('export: valid YAML with ${PORT}');

    // --- round-trip: exported cmd parses back to identical canonical args ---
    const cmd = doc.models['big-moe'].cmd.replace(/--port\s+\$\{PORT\}/, '');
    const reparsed = ap.parseString(cmd, flags);
    const orig = { ...moe.args };
    delete orig['--port']; delete orig['--host'];
    for (const [k, v] of Object.entries(orig)) {
      assert(String(reparsed.args[k]) === String(v), `round-trip lost ${k}: ${v} -> ${reparsed.args[k]}`);
    }
    assert(reparsed.unrecognized.length === 1, 'future flag lost in export round-trip');
    ok('export cmd round-trips losslessly');

    // --- 3.5.4, review B9: every arg is written, and the exe is one argument ---
    // The export wrote only what the export build's registry lists. Every other
    // arg of a profile was dropped without a word — all of them when the build
    // had no registry — and an exe in a folder with a space was written bare.
    // Now: an arg the build does not list is written by the definition of the
    // build the profile was made on, or as it is in the profile when no build
    // defines it, and the file's first lines (and `notes`) name it. The one
    // thing that cannot be written is said too.
    {
      const db = require('../src/main/db').getDb();
      const now = new Date().toISOString();
      const cut = (line) => line.replace(/--port\s+\$\{PORT\}/, '');
      const head = (t) => t.slice(0, t.indexOf('models:')); // the comment lines above the YAML
      // A second build, in a folder with a space, whose --help lists two flags:
      // --model as ever, and the context size under another name (llama.cpp
      // does rename them: --webui-config became an alias of --ui-config).
      const spacedExe = 'C:\\Program Files\\llama cpp\\llama-server.exe';
      const partial = Number(db.prepare('INSERT INTO builds (path, version, build_number, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)')
        .run(spacedExe, 'b9 two flags', 2, now, now).lastInsertRowid);
      const copyFlag = db.prepare(`INSERT INTO flag_registry (build_id, name, aliases_json, value_type, enum_values_json, default_value, help_text, env_var, section)
        SELECT ?, ?, aliases_json, value_type, enum_values_json, default_value, help_text, env_var, section FROM flag_registry WHERE build_id = ? AND name = ?`);
      assert(copyFlag.run(partial, '--model', b.id, '--model').changes === 1 && copyFlag.run(partial, '--context-renamed', b.id, '--ctx-size').changes === 1,
        'the fixture build takes two definitions from the real one');
      const partialFlags = reg.loadRegistry(partial);
      assert(partialFlags.length === 2 && partialFlags.find((f) => f.name === '--context-renamed').aliases.includes('--ctx-size'), 'the fixture build lists --model, and --ctx-size as an alias only');

      // (a) Two profiles made on the real build, exported for that one. What it
      //     lists is written as ever, the alias is written and is no news, and
      //     the rest is written by the real build's definitions and named.
      const outA = swap.exportYaml([qwen.id, moe.id], partial);
      const docA = yaml.load(outA.text);
      const cmdA = docA.models['big-moe'].cmd;
      const argvA = windowsArgv(cmdA);
      assert(argvA[0] === spacedExe && argvA[1] === '--port' && argvA[2] === '${PORT}',
        `an exe in a folder with a space is one argument to Windows: ${JSON.stringify(argvA.slice(0, 4))} from ${cmdA}`);
      const backA = ap.parseString(cut(cmdA), flags);
      for (const [k, v] of Object.entries(orig)) {
        assert(String(backA.args[k]) === String(v), `exported for a build that does not list it, ${k} must still be written: ${v} -> ${backA.args[k]} in ${cmdA}`);
      }
      assert(backA.unrecognized.length === 1 && backA.unrecognized[0].tokens[0] === '--totally-future-flag',
        `the bucket is written as before, and nothing else lands in it: ${JSON.stringify(backA.unrecognized)}`);
      const noteA = outA.notes.find((n) => n.profile === 'big-moe');
      const restA = Object.keys(orig).filter((k) => k !== '--model');
      assert(noteA && JSON.stringify([...noteA.kept].sort()) === JSON.stringify([...restA].sort()) && noteA.left.length === 0,
        `the flags the build does not list are named for the profile, and --model is not: ${JSON.stringify(outA.notes)}`);
      assert(/^#/.test(outA.text) && head(outA.text).includes('big-moe: ') && head(outA.text).includes('--n-cpu-moe') && /will refuse/.test(head(outA.text)),
        `…and at the top of the file: ${head(outA.text)}`);
      const backQ = ap.parseString(cut(docA.models['qwen-coder'].cmd), flags);
      const noteQ = outA.notes.find((n) => n.profile === 'qwen-coder');
      assert(backQ.args['--ctx-size'] === '32768' && noteQ && !noteQ.kept.includes('--ctx-size') && noteQ.kept.includes(nglName),
        `a flag the build takes under another name is written and is not news: ${docA.models['qwen-coder'].cmd} / ${JSON.stringify(noteQ)}`);
      // A switch that is OFF is the arg only a definition can write: "off" has
      // its own spelling (--no-x), and the profile holds just `false` when the
      // switch was flipped on the form. The build the profile was made on
      // knows the spelling.
      const tog = pickToggle(flags);
      assert(tog, 'no --x / --no-x pair in this build');
      const offId = Number(db.prepare("INSERT INTO profiles (name, args_json, order_json, unrecognized_json, build_id_authored, created_at, updated_at) VALUES ('switch-off', ?, NULL, '[]', ?, ?, ?)")
        .run(JSON.stringify({ '--model': 'C:/models/s.gguf', [tog.def.name]: false }), b.id, now, now).lastInsertRowid);
      const outS = swap.exportYaml([offId], partial);
      const cmdS = yaml.load(outS.text).models['switch-off'].cmd;
      const backS = ap.parseString(cut(cmdS), flags);
      assert(backS.args[tog.def.name] === false && backS.unrecognized.length === 0 && windowsArgv(cmdS).some((t) => tog.def.negativeAliases.includes(t)),
        `a switch that is off is written by its "off" spelling from the build the profile was made on: ${cmdS}`);
      assert(JSON.stringify(outS.notes) === JSON.stringify([{ profile: 'switch-off', kept: [tog.def.name], left: [] }]), `…and named, not left out: ${JSON.stringify(outS.notes)}`);
      ok(`export: a flag the export build does not list is written by the definition of the build the profile was made on (a switch that is off as ${tog.neg}), and named; an alias is not news; the exe is one argument`);

      // (b) No build defines these (the one the profile was made on is gone).
      //     Written as the profile has them; a switch that is off is written
      //     only when the profile holds a --no- spelling for it.
      const goneArgs = {
        '--model': 'C:/models/x.gguf', '--gone-flag': 'C:\\my dir\\', '--gone-switch': true,
        '--gone-off': false, '--gone-mute': false, '--gone-pair': [['a b', 'c'], ['d', 'e']],
      };
      const goneId = Number(db.prepare("INSERT INTO profiles (name, args_json, order_json, unrecognized_json, build_id_authored, created_at, updated_at) VALUES ('gone-build', ?, ?, '[]', NULL, ?, ?)")
        .run(JSON.stringify(goneArgs), JSON.stringify({ order: [], boolAliases: { '--gone-off': '--no-gone-off', '--gone-mute': '-gm' } }), now, now).lastInsertRowid);
      const outB = swap.exportYaml([goneId], b.id);
      const cmdB = yaml.load(outB.text).models['gone-build'].cmd;
      const backB = ap.parseString(cut(cmdB), flags);
      assert(backB.args['--model'] === 'C:/models/x.gguf', `a flag the build lists is written as ever: ${cmdB}`);
      const wantB = ['--gone-flag', 'C:\\my dir\\', '--gone-switch', '--no-gone-off', '--gone-pair', 'a b', 'c', '--gone-pair', 'd', 'e'];
      assert(JSON.stringify(backB.unrecognized.flatMap((u) => u.tokens)) === JSON.stringify(wantB),
        `flags no build defines are written as the profile has them: ${JSON.stringify(backB.unrecognized.flatMap((u) => u.tokens))} from ${cmdB}`);
      const argvB = windowsArgv(cmdB);
      assert(wantB.every((t) => argvB.includes(t)) && !argvB.some((t) => /gone-mute|^-gm$/.test(t)),
        `…and Windows reads the same arguments, the folder that ends in a backslash among them: ${JSON.stringify(argvB)}`);
      const noteB = outB.notes.find((n) => n.profile === 'gone-build');
      assert(noteB && JSON.stringify(noteB.kept) === JSON.stringify(['--gone-flag', '--gone-switch', '--gone-off', '--gone-pair']) && JSON.stringify(noteB.left) === JSON.stringify(['--gone-mute']),
        `what was written and what could not be: ${JSON.stringify(outB.notes)}`);
      assert(head(outB.text).includes('--gone-mute') && /not written/i.test(head(outB.text)), `the file says what it left out: ${head(outB.text)}`);
      ok('export: flags no build defines are written as the profile has them; an "off" with no spelling is left out and said');

      // (c) Nothing to say: no comment lines, no notes.
      const outC = swap.exportYaml([qwen.id], b.id);
      assert(outC.notes.length === 0 && outC.text.startsWith('models:'), `a profile whose flags the build lists is exported without a word: ${outC.text.slice(0, 200)}`);
      // (d) A build id with no row and no flag list: still every arg, a bare
      //     exe name, and one sentence instead of a list of everything.
      const outD = swap.exportYaml([qwen.id], 987654);
      const cmdD = yaml.load(outD.text).models['qwen-coder'].cmd;
      const backD = ap.parseString(cut(cmdD), flags);
      assert(cmdD.startsWith('llama-server --port ${PORT} ') && backD.args['--ctx-size'] === '32768' && backD.args[nglName] === '99',
        `a build Sindri has no row for: ${cmdD}`);
      assert(outD.notes.length === 1 && /does not know/.test(head(outD.text)) && /no list of that build's flags/.test(head(outD.text)) && !head(outD.text).includes('qwen-coder:'),
        `…and the file says so in a sentence, not flag by flag: ${head(outD.text)}`);
      ok('export: nothing is said when there is nothing to say; a build with no flag list still gets every arg');

      // (e) The first lines are comments, and a name is not allowed to end one.
      //     A profile's name can come from someone else's file — a llama-swap
      //     key, a restored backup — and a flag's name from a backup's args. One
      //     with a line break in it closed the comment and put the rest of
      //     itself into the YAML: a `cmd` of its own choosing, in a file whose
      //     whole purpose is to be run. Every way YAML ends a line is tried.
      //     (js-yaml ends a line at LF and CR; llama-swap's parser, like the
      //     YAML 1.1 ones, at NEL, LS and PS as well — so the lines are looked
      //     at directly, not only through js-yaml.)
      const breaks = { LF: '\n', CR: '\r', CRLF: '\r\n', NEL: '\u0085', LS: '\u2028', PS: '\u2029' };
      const anyBreak = /[\n\r\u0085\u2028\u2029]/;
      for (const [what, brk] of Object.entries(breaks)) {
        // Each would leave a line of its own that is YAML: a top-level key,
        // with the rest of the comment hidden behind a # of its own.
        const evilName = `evil ${what}${brk}planted_by_name_${what}: yes #`;
        const evilFlag = `--gone-${what}${brk}planted_by_flag_${what}: yes #`;
        const evilId = Number(db.prepare('INSERT INTO profiles (name, args_json, order_json, unrecognized_json, build_id_authored, created_at, updated_at) VALUES (?, ?, NULL, \'[]\', NULL, ?, ?)')
          .run(evilName, JSON.stringify({ '--model': 'C:/models/e.gguf', [evilFlag]: 'v' }), now, now).lastInsertRowid);
        const outE = swap.exportYaml([evilId], b.id);
        const n = outE.said.length;
        const lines = outE.text.split('\n');
        assert(n >= 3 && lines.slice(0, n).every((l) => l.startsWith('# ') && !anyBreak.test(l)) && lines[n] === 'models:',
          `${what}: the first ${n} lines are comments with no line break inside, and the YAML starts right after: ${JSON.stringify(lines.slice(0, n + 1))}`);
        const docE = yaml.load(outE.text);
        assert(JSON.stringify(Object.keys(docE)) === '["models"]' && JSON.stringify(Object.keys(docE.models)) === JSON.stringify([evilName]),
          `${what}: the file holds the one profile and nothing a name planted: ${JSON.stringify(Object.keys(docE))} / ${JSON.stringify(Object.keys(docE.models || {}))}`);
        assert(outE.said.every((l) => !anyBreak.test(l)) && outE.said.some((l) => l.includes(`evil ${what}`) && l.includes(`--gone-${what}`)),
          `${what}: what is said names the profile and the flag, on one line: ${JSON.stringify(outE.said)}`);
      }
      ok(`export: a profile or flag name with a line break in it cannot end a comment line (${Object.keys(breaks).join(', ')})`);
    }

    // Malformed YAML degrades, not crashes:
    const bad = await swap.importYaml('models: "not-a-map', b.id);
    assert(!bad.ok, 'malformed YAML should fail cleanly');
    ok('malformed YAML rejected cleanly');

    // --- 3.5.3, review B7: a path on another computer, or a device, is not imported ---
    // A llama-swap config is someone else's file. A model path in it that Windows
    // resolves on another computer (a share, in either slash) or as a device was
    // opened during the import itself, then stored — for the Profiles page, the
    // estimate and a launch to open again. The entry is skipped and named; the
    // rest of the file is imported. From here to the end of the gate every fs
    // function is guarded (see guardFs): a path spelled like one of these is
    // answered "not there" and never reaches Windows, so no run looks a host up.
    {
      const BS = String.fromCharCode(92);
      const w = (s) => s.split('|').join(BS); // '|' stands for one backslash
      const isSep = (c) => c === BS || c === '/';
      const isNetSpelling = (p) => { const t = p.trim(); return (isSep(t[0]) && isSep(t[1])) || t.startsWith(w('|??|')); };
      const share = w('||b7-yaml.invalid|models|m.gguf');
      const fwd = '//b7-yaml-fwd.invalid/models/mmproj.gguf';
      const device = w('||.|pipe|b7-yaml');
      const ntPrefix = w('|??|UNC|b7-yaml-nt.invalid|models|d.gguf');
      for (const [s, codes] of [[share, [92, 92, 98, 55]], [fwd, [47, 47, 98, 55]], [device, [92, 92, 46, 92]], [ntPrefix, [92, 63, 63, 92]]]) {
        assert(codes.every((c, i) => s.charCodeAt(i) === c) && isNetSpelling(s), `a fixture is not spelled as meant: ${JSON.stringify(s)}`);
      }
      // name, the cmd after "llama-server --port ${PORT}", and the path the refusal must name
      const entries = [
        ['net-model', `-m ${share} -c 4096`, share],
        ['net-quoted', `-m "${share}" -c 2048`, share],
        ['net-equals', `--model=${share}`, share],
        ['net-projector', `-m C:/models/a.gguf --mmproj ${fwd}`, fwd],
        ['net-drafter', `-m C:/models/c.gguf --model-draft ${ntPrefix}`, ntPrefix],
        ['net-unknown-flag', `-m C:/models/b.gguf --totally-future-flag ${device}`, device],
        // A flag the build does not know keeps its token whole, value and all:
        // the path is not at the start of any string (found by an independent
        // read before 3.5.3).
        ['net-unknown-equals', `-m C:/models/e.gguf --totally-future-flag=${share}`, share],
        ['local-one', '-m C:/models/local.gguf -c 1024', null],
      ];
      const netYaml = 'models:\n' + entries.map(([name, rest]) => `  "${name}":\n    cmd: llama-server --port \${PORT} ${rest}\n`).join('');
      const net = guardFs(isNetSpelling);
      const got = await swap.importYaml(netYaml, b.id);
      const listed = profilesMod.listProfiles();
      assert(net.seen.length === 0, `a path from the YAML reached the disk: ${net.seen.map((x) => `${x.fn}(${x.path})`).join(', ')}`);
      assert(got.ok && got.imported.length === 1 && got.imported[0].name === 'local-one', `only the entry on this PC is imported: ${JSON.stringify(got.imported)} ${JSON.stringify(got.errors)}`);
      for (const [name, , named] of entries.filter((e) => e[2])) {
        const line = got.errors.find((e) => e.startsWith(`${name}:`));
        assert(line && /network or device path/.test(line) && line.includes(named), `${name} must be named as skipped, with its path: ${JSON.stringify(got.errors)}`);
        assert(!listed.some((p) => p.name === name), `${name} became a profile`);
      }
      assert(got.errors.length === entries.length - 1, `one line per skipped entry: ${JSON.stringify(got.errors)}`);
      const local = listed.find((p) => p.name === 'local-one');
      assert(local && local.args['--ctx-size'] === '1024', 'the entry beside them is imported whole');
      ok(`a llama-swap entry that names a network or device path is skipped and named (${entries.length - 1} spellings); the rest of the file is imported`);
    }

    // --- a file made to take for ever to read (the dependency audit, 2026-12-17) ---
    // Every entry merges the one before it, so the work grows far faster than
    // the file: js-yaml 4.1.0 held the main process for 7 s over 293 KB of this.
    // The versions with a limit refuse it by name. Ordinary anchors still work.
    {
      let chain = 'a0: &a0 { k0: 1 }\n';
      for (let i = 1; i < 2500; i++) chain += `a${i}: &a${i}\n  <<: *a${i - 1}\n  k${i}: 1\n`;
      const t0 = Date.now();
      const bomb = await swap.importYaml(`${chain}models:\n  x: { cmd: llama-server -m C:/models/x.gguf }\n`, b.id);
      assert(bomb.ok === false && /YAML parse failed: .*merge/i.test(bomb.error), `a chain of 2,500 merges was read, in ${Date.now() - t0} ms: ${JSON.stringify(bomb).slice(0, 200)}`);
      const shared = await swap.importYaml('common: &common\n  ttl: 60\nmodels:\n  merged:\n    <<: *common\n    cmd: llama-server -m C:/models/merged.gguf -c 2048\n', b.id);
      assert(shared.ok && shared.imported.length === 1 && shared.imported[0].name === 'merged', `a config that shares settings through an anchor: ${JSON.stringify(shared)}`);
      ok('a file made of merges upon merges is refused at once; one with an ordinary anchor is imported');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
