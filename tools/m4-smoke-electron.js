'use strict';
// M4 gate — the AD-4 proof:
//  1. The PRD §1.1 example command round-trips losslessly.
//  2. `--reasoning on` surfaces as unrecognized WITH an explanation against a
//     build that lacks the flag (b5857, its --help a fixture) — and parses cleanly against a build
//     that has it (b8508). Discovered 2026-07-18: llama.cpp ADDED --reasoning,
//     which is exactly why AD-1 says discover, never hardcode.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, pickToggle, windowsArgv, requireBuild } = require('./_smoke-helpers');

const PRD_EXAMPLE = `llama-server -m ornith-1.0-35b-Q4_K_M.gguf -ngl 99 --n-cpu-moe 24 -c 170000 \\
  -fa on -np 1 --cache-type-k q8_0 --cache-type-v q8_0 -b 2048 -ub 1024 \\
  --temp 0.6 --top-p 0.95 --top-k 20 --min-p 0.0 --presence-penalty 0.0 \\
  --repeat-penalty 1.0`;

setupSmokeEnv('M4');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const overlayMod = require('../src/main/overlay');
    const ap = require('../src/main/arg-parser');

    const { current } = requireBuild();
    const bNew = (await builds.registerBuild(current)).build;
    const { flags: newFlags } = await reg.ensureRegistry(bNew.id);
    const { overlay } = overlayMod.loadOverlay();
    const hints = overlay.unrecognizedHints;

    // --- 1. PRD example: parse + alias normalization ---
    const parsed = ap.parseString(PRD_EXAMPLE, newFlags, { unrecognizedHints: hints });
    assert(parsed.unrecognized.length === 0,
      `PRD example produced unrecognized tokens: ${JSON.stringify(parsed.unrecognized)}`);
    const nglName = newFlags.find((f) => f.aliases.includes('-ngl')).name;
    assert(parsed.args[nglName] === '99', `-ngl 99 not normalized (${nglName}=${parsed.args[nglName]})`);
    const ncmoeName = newFlags.find((f) => f.aliases.includes('--n-cpu-moe')).name;
    assert(parsed.args[ncmoeName] === '24', '--n-cpu-moe 24 lost');
    const ctxName = newFlags.find((f) => f.aliases.includes('-c')).name;
    assert(parsed.args[ctxName] === '170000', '-c 170000 lost');
    assert(parsed.args['--cache-type-k'] === 'q8_0' || Object.values(parsed.args).includes('q8_0'), 'cache-type-k q8_0 lost');
    ok('PRD example parses + normalizes');

    // --- round-trip stability: parse -> generate -> parse -> generate fixed point ---
    const gen1 = ap.generateArgs(parsed, newFlags);
    const parsed2 = ap.parseString(gen1, newFlags, { unrecognizedHints: hints });
    const gen2 = ap.generateArgs(parsed2, newFlags);
    assert(gen1 === gen2, `round-trip not stable:\n  gen1: ${gen1}\n  gen2: ${gen2}`);
    assert(JSON.stringify(parsed.args) === JSON.stringify(parsed2.args),
      'args changed across round-trip');
    ok('round-trip lossless + stable');

    // --- JSON-valued flag round-trip (2026-07-19, --webui-config system prompt) ---
    // The value carries embedded double quotes, so this exercises quoteArg's
    // \" escaping AND the tokenizer's escaped-quote handling. Backslashes in the
    // prompt text (JSON-escaped to \\) must survive too — Windows paths depend on
    // lone backslashes staying literal.
    const uiDef = newFlags.find((f) => f.aliases.includes('--webui-config'));
    assert(uiDef, 'current build lacks --webui-config — system prompt seeding assumption broken');
    const sysJson = JSON.stringify({ systemMessage: 'You are a "creative" partner.\nVary themes: memory\\dream\\loss.' });
    const pj = ap.parseArgs([uiDef.name, sysJson, '-c', '4096'], newFlags, { unrecognizedHints: hints });
    assert(pj.args[uiDef.name] === sysJson, 'JSON value mangled at parseArgs');
    const gj1 = ap.generateArgs(pj, newFlags);
    const pj2 = ap.parseString(gj1, newFlags, { unrecognizedHints: hints });
    assert(pj2.args[uiDef.name] === sysJson,
      `JSON value not lossless through generate->parse:\n  want: ${sysJson}\n  got:  ${pj2.args[uiDef.name]}`);
    assert(gj1 === ap.generateArgs(pj2, newFlags), 'JSON round-trip not a fixed point');
    ok('JSON-valued flag (--webui-config) round-trips losslessly');

    // --- 2. unknown flag preservation, order intact ---
    const withFake = 'llama-server -ngl 99 --totally-fake-flag xyz -c 4096';
    const pf = ap.parseString(withFake, newFlags, { unrecognizedHints: hints });
    assert(pf.unrecognized.length === 1 && pf.unrecognized[0].tokens.join(' ') === '--totally-fake-flag xyz',
      `fake flag not bucketed verbatim: ${JSON.stringify(pf.unrecognized)}`);
    const genF = ap.generateArgs(pf, newFlags);
    assert(/--totally-fake-flag xyz/.test(genF), 'fake flag dropped on generate');
    assert(genF.indexOf('--totally-fake-flag') < genF.indexOf('--ctx-size') || genF.indexOf('--totally-fake-flag') < genF.indexOf('-c'),
      `unrecognized token order not preserved: ${genF}`);
    ok('unrecognized bucket preserves verbatim + order');

    // --- repeated flags (2026-09-02) ------------------------------------------
    const rep = overlayMod.repeatableSet(overlay, newFlags);
    const brk = newFlags.find((f) => f.aliases.includes('--dry-sequence-breaker'));
    assert(brk && rep.has(brk.name), `overlay must declare --dry-sequence-breaker repeatable (set: ${[...rep].join(', ')})`);
    const P = (s) => ap.parseString(s, newFlags, { unrecognizedHints: hints, repeatable: rep });
    // (a) an accumulating flag keeps every occurrence, in order, and re-emits each
    const pa = P('--dry-sequence-breaker : -c 4096 --dry-sequence-breaker "a b" --dry-sequence-breaker none');
    assert(JSON.stringify(pa.args[brk.name]) === JSON.stringify([':', 'a b', 'none']) && pa.unrecognized.length === 0,
      `accumulation wrong: ${JSON.stringify(pa.args[brk.name])} / ${JSON.stringify(pa.unrecognized)}`);
    const ga = ap.generateArgs(pa, newFlags);
    assert((ga.match(/--dry-sequence-breaker/g) || []).length === 3 && /--dry-sequence-breaker "a b"/.test(ga),
      `repeat not re-emitted per occurrence: ${ga}`);
    const pa2 = P(ga);
    assert(JSON.stringify(pa2.args) === JSON.stringify(pa.args) && ap.generateArgs(pa2, newFlags) === ga,
      `repeat round-trip not a fixed point:\n  ${ga}\n  ${ap.generateArgs(pa2, newFlags)}`);
    // (b) a REAL newline character survives string -> parse (DRY's default breaker)
    const pn2 = ap.parseArgs([brk.name, '\n', brk.name, 'x'], newFlags, { unrecognizedHints: hints, repeatable: rep });
    const gn = ap.generateArgs(pn2, newFlags);
    assert(JSON.stringify(P(gn).args[brk.name]) === JSON.stringify(['\n', 'x']), `newline breaker lost through generate->parse: ${JSON.stringify(gn)}`);
    // (c) a two-value repeatable (--spec-replace TARGET DRAFT shape), synthetic def
    const pairDef = [{ name: '--pair', aliases: ['--pair'], valueType: 'string', nValues: 2, negativeAliases: [], metavar: 'A B' }];
    const pp = ap.parseString('--pair a b --pair c d', pairDef, { repeatable: ['--pair'] });
    assert(JSON.stringify(pp.args['--pair']) === JSON.stringify([['a', 'b'], ['c', 'd']]), `2-value repeat wrong: ${JSON.stringify(pp.args)}`);
    assert(ap.generateArgs(pp, pairDef) === '--pair a b --pair c d', `2-value repeat generate wrong: ${ap.generateArgs(pp, pairDef)}`);
    assert(JSON.stringify(ap.occurrencesOf(pairDef[0], ['a', 'b'])) === JSON.stringify([['a', 'b']]), 'a single 2-value occurrence must stay one occurrence');
    ok('repeatable flags accumulate, re-emit per occurrence, round-trip (incl. a real newline and a 2-value flag)');
    // (d) a NON-accumulating flag pasted twice: last wins in the form, the earlier
    //     occurrence sits in the bucket in its original slot — nothing swallowed
    const pd = P('-c 4096 -ngl 10 -c 8192');
    assert(pd.args[ctxName] === '8192', `last value must win: ${pd.args[ctxName]}`);
    assert(pd.unrecognized.length === 1 && pd.unrecognized[0].tokens.join(' ') === '-c 4096' && /repeated flag/.test(pd.unrecognized[0].reason),
      `earlier occurrence not bucketed: ${JSON.stringify(pd.unrecognized)}`);
    const gd = ap.generateArgs(pd, newFlags);
    assert(gd.indexOf('-c 4096') === 0 && gd.indexOf('8192') > gd.indexOf('10'), `earlier occurrence not in its slot: ${gd}`);
    const pd2 = P(gd);
    assert(JSON.stringify(pd2.args) === JSON.stringify(pd.args) && ap.generateArgs(pd2, newFlags) === gd, `duplicate round-trip not a fixed point: ${gd}`);
    ok('a repeated non-accumulating flag keeps its earlier occurrence in the bucket (last value wins, as llama-server does)');
    // (e) bucket tokens are re-quoted on generate (they are post-tokenizer)
    const pq = P('--totally-fake-flag "a b" -c 4096');
    const gq = ap.generateArgs(pq, newFlags);
    assert(/--totally-fake-flag "a b"/.test(gq), `spacey bucket token not re-quoted: ${gq}`);
    assert(P(gq).unrecognized.length === 1 && P(gq).unrecognized[0].tokens[1] === 'a b', `spacey bucket token split on re-parse: ${JSON.stringify(P(gq).unrecognized)}`);
    ok('bucket tokens with spaces survive the string round-trip');

    // --- quoting by the Windows rule, both ways (3.5.4, review B8) --------------
    // A value is written the way llama-server.exe reads a command line. Inside
    // double quotes a backslash is itself unless a run of them reaches a quote:
    // 2n and a quote are n backslashes and the END of the quoted part, 2n+1 are
    // n backslashes and a quote that belongs to the value. Until 3.5.4 Sindri
    // wrote "C:\my dir\" for a path ending in a backslash, then read its own
    // closing quote as part of the value — and every flag after it with it.
    // What each row expects was worked by hand from the rule, and Windows is
    // asked as well: a child process started on the line, untouched, says what
    // arguments it got. In these tables ~ stands for a backslash.
    const bs = (s) => s.replace(/~/g, '\\');
    const WRITES = [ // a value, and what Sindri writes for it
      ['C:~my dir~', '"C:~my dir~~"'],
      // A value that ENDS in a backslash is quoted even with no space in it.
      // Bare, that backslash can be the last thing on a line, and two readers
      // take a line's last backslash for "continued on the next": llama-swap
      // (it drops it from `cmd`) and this tokenizer, on a pasted command.
      ['C:~slots~', '"C:~slots~~"'],
      ['C:~models~x.gguf', 'C:~models~x.gguf'],
      ['C:~my dir~x.gguf', '"C:~my dir~x.gguf"'],
      ['x y~~', '"x y~~~~"'],
      ['say "hi"', '"say ~"hi~""'],
      ['a~"b', '"a~~~"b"'],
      ['a~~"b', '"a~~~~~"b"'],
      ['{"systemMessage":"say ~"hi~""}', '"{~"systemMessage~":~"say ~~~"hi~~~"~"}"'],
      ['{"p":"C:~~dir~~"}', '"{~"p~":~"C:~~dir~~~~~"}"'],
      ['"', '"~""'],
      ['~', '"~~"'],
      ['', '""'],
      ["it's", '"it\'s"'],
      ['tab\there', '"tab\there"'],
      // A value of several lines, one of which ends in a backslash or a caret
      // (a template, a prompt). Inside quotes that is not "continued on the
      // next line"; the pair was read as one space.
      ['one~\ntwo', '"one~\ntwo"'],
      ['one ^\r\ntwo', '"one ^\r\ntwo"'],
      ['one~~\n"two"', '"one~~\n~"two~""'],
    ].map((row) => row.map(bs));
    const READS = [ // a command line, and the arguments in it
      ['"C:~my dir~~" --port 8080', ['C:~my dir~', '--port', '8080']],
      ['"a~~~"b" x', ['a~"b', 'x']],
      ['"a~"b" x', ['a"b', 'x']],
      ['"a~~~~"b x', ['a~~b', 'x']],
      ['"C:~models~x y.gguf" x', ['C:~models~x y.gguf', 'x']],
      ['"a~~b c" x', ['a~~b c', 'x']],
      ['"x y~~~~" z', ['x y~~', 'z']],
      ['"" x', ['', 'x']],
      ['a"b c"d e', ['ab cd', 'e']],
      // The rule holds outside quotes as well. JSON without quotes round it is
      // how a cmd.exe user writes --chat-template-kwargs.
      ['{~"a~":1} x', ['{"a":1}', 'x']],
      ['a~~"b c" d', ['a~b c', 'd']],
      ['C:~dir~ x', ['C:~dir~', 'x']],
      ['C:~slots~ --port 8080', ['C:~slots~', '--port', '8080']],
      ['~ x', ['~', 'x']],
      ['~~server~share~m.gguf x', ['~~server~share~m.gguf', 'x']],
      // A path quoted from the middle: the backslash before the quote makes
      // the quote part of the name. Wrong for the user, and Windows' reading.
      ['C:~models~"my model.gguf" x', ['C:~models"my', 'model.gguf x']],
      // The trap itself. ONE backslash before the closing quote keeps the quote
      // open — for Windows, so for llama-server, so here — and the rest of the
      // line is part of the value. Sindri never writes this shape any more; a
      // pasted one is named on the path it lands in (gate m6, path-has-quote).
      ['--slot-save-path "C:~slots~" --port 8080', ['--slot-save-path', 'C:~slots" --port 8080']],
    ].map(([line, args]) => [bs(line), args.map(bs)]);
    // Sindri's own dialect, which Windows does not share: single quotes, for a
    // line copied from a Linux page. Everything inside them is itself.
    const SINGLE = [
      ["'a \"b\" c' x", ['a "b" c', 'x']],
      ["'C:~dir~' x", ['C:~dir~', 'x']],
      ["'one ~\ntwo' x", ['one ~\ntwo', 'x']],
      // And a backslash or a caret at the end of a line, outside quotes: the
      // command goes on, for a line copied from a page.
      ['--a 1 ~\n  --b 2', ['--a', '1', '--b', '2']],
      ['--a 1 ^\r\n--b 2', ['--a', '1', '--b', '2']],
      ['a~\r\nb', ['a', 'b']],
      ['a^\nb', ['a', 'b']],
      ['C:~dir~~\nx', ['C:~dir~', 'x']],
      ['~\nx', ['x']],
      ['"a b" ~\n"c d"', ['a b', 'c d']],
      // JSON as a Linux page writes it: the backslash before a double quote is
      // part of the JSON here, not the Windows rule's.
      ["'{\"k\":\"say ~\"hi~\"\"}' x", ['{"k":"say ~"hi~""}', 'x']],
    ].map(([line, args]) => [bs(line), args.map(bs)]);

    // With no registry every token goes to the bucket, in order, none dropped:
    // flattened, that is the line as the tokenizer split it.
    const sindriReads = (line) => ap.parseString(line, []).unrecognized.flatMap((u) => u.tokens);
    const windowsReads = windowsArgv; // a child process's argv (_smoke-helpers)
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const show = (x) => JSON.stringify(x);
    const aliasDef = newFlags.find((f) => f.aliases.includes('--alias'));
    const portDef = newFlags.find((f) => f.aliases.includes('--port'));
    assert(aliasDef && portDef, 'this build lists no --alias or no --port: the quoting legs need a string flag and one after it');
    assert(typeof ap.quoteArg === 'function', 'arg-parser exports no quoteArg');

    const quoting = [];
    for (const [value, written] of WRITES) {
      const got = ap.quoteArg(value);
      if (got !== written) quoting.push(`writes ${show(value)} as ${got}, not ${written}`);
      const line = `${got} --port 8080`;
      const want = [value, '--port', '8080'];
      if (!same(windowsReads(line), want)) quoting.push(`Windows reads ${line} as ${show(windowsReads(line))}, not ${show(want)}`);
      if (!same(sindriReads(line), want)) quoting.push(`Sindri reads ${line} as ${show(sindriReads(line))}, not ${show(want)}`);
      // The same value through the real generator: as a known flag's value and
      // as a bucket token, with a flag after it that must still be a flag.
      const p1 = ap.parseArgs([aliasDef.name, value, '--totally-fake-flag', value, portDef.name, '8080'], newFlags, { unrecognizedHints: hints });
      const g1 = ap.generateArgs(p1, newFlags);
      const p2 = ap.parseString(g1, newFlags, { unrecognizedHints: hints });
      if (p2.args[aliasDef.name] !== value) quoting.push(`${show(value)} as a flag's value came back as ${show(p2.args[aliasDef.name])} from ${g1}`);
      if (p2.args[portDef.name] !== '8080') quoting.push(`the flag after ${show(value)} was lost: ${show(p2.args)} from ${g1}`);
      if (!same(p2.unrecognized.map((u) => u.tokens), [['--totally-fake-flag', value]])) quoting.push(`${show(value)} as a bucket token came back as ${show(p2.unrecognized.map((u) => u.tokens))} from ${g1}`);
      if (ap.generateArgs(p2, newFlags) !== g1) quoting.push(`${show(value)}: generate → parse → generate is not a fixed point (${g1} / ${ap.generateArgs(p2, newFlags)})`);
    }
    for (const [line, want] of READS) {
      if (!same(windowsReads(line), want)) quoting.push(`Windows reads ${line} as ${show(windowsReads(line))}, not ${show(want)} — the table is wrong`);
      if (!same(sindriReads(line), want)) quoting.push(`Sindri reads ${line} as ${show(sindriReads(line))}, not ${show(want)}`);
    }
    for (const [line, want] of SINGLE) {
      if (!same(sindriReads(line), want)) quoting.push(`Sindri reads ${line} as ${show(sindriReads(line))}, not ${show(want)}`);
    }
    // The first one sits on the FAIL line itself, and the list is cut short:
    // run-smokes shows a failed gate's last 40 lines, and a longer list pushed
    // the FAIL line out of them.
    assert(quoting.length === 0, `quoting, ${quoting.length} wrong, the first: ${quoting[0]}`
      + (quoting.length > 1 ? `\n    then:\n    ${quoting.slice(1, 9).join('\n    ')}${quoting.length > 9 ? `\n    … and ${quoting.length - 9} more` : ''}` : ''));
    ok(`a value is written as Windows reads it: ${WRITES.length} values, each read back by Windows and by Sindri, as a flag's value and as a bucket token, with the flag after it intact`);
    ok(`a command line is read as Windows reads it: ${READS.length} lines, the swallowed closing quote among them; single quotes stay Sindri's own (${SINGLE.length})`);

    // --- 3. --reasoning on: the build-dependent case ---
    // CLAUDE.md §7 names this as M4's proof of AD-4: a flag the build lacks is
    // shown with its value and a reason, never dropped. It needs a build from
    // before --reasoning, which hardly any PC still has, and the gate failed on
    // the others. So b5857's own --help is kept as a fixture (captured
    // 2026-12-17 from that build) and read by the same parser (B22).
    const help = fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-help-b5857.txt'), 'utf8');
    const oldFlags = reg.parseHelp(help);
    assert(oldFlags.length > 100 && oldFlags.some((f) => f.aliases.includes('--reasoning-budget')), `b5857's help did not parse: ${oldFlags.length} flags`);
    assert(!oldFlags.some((f) => f.aliases.includes('--reasoning')), 'b5857 has no --reasoning: the fixture is not that build\'s');
    const pr = ap.parseString('llama-server --reasoning on -c 4096', oldFlags, { unrecognizedHints: hints });
    assert(pr.unrecognized.length === 1, `--reasoning on not bucketed: ${JSON.stringify(pr.unrecognized)}`);
    assert(pr.unrecognized[0].tokens.join(' ') === '--reasoning on', 'value not kept with unknown flag');
    assert(pr.unrecognized[0].reason, 'no reason attached');
    assert(pr.unrecognized[0].hint && /--reasoning-budget/.test(pr.unrecognized[0].hint),
      `no explanation hint naming --reasoning-budget: ${JSON.stringify(pr.unrecognized[0])}`);
    ok('--reasoning on unrecognized WITH explanation on b5857');

    const hasReasoningNew = newFlags.some((f) => f.aliases.includes('--reasoning'));
    if (hasReasoningNew) {
      const pr2 = ap.parseString('--reasoning on', newFlags, { unrecognizedHints: hints });
      assert(pr2.unrecognized.length === 0, '--reasoning should be recognized on the new build');
      ok(`--reasoning recognized on b${bNew.build_number} (flag registry discovered it — AD-1 working)`);
    }

    // --- negative numeric values ---
    const pn = ap.parseString('--reasoning-budget -1 --top-nsigma -1.0', newFlags, { unrecognizedHints: hints });
    assert(pn.args['--reasoning-budget'] === '-1', `negative value eaten: ${JSON.stringify(pn.args)}`);
    assert(pn.unrecognized.length === 0, `negatives bucketed wrongly: ${JSON.stringify(pn.unrecognized)}`);
    ok('negative numeric values');

    // --- toggle round-trip: the pasted negative alias survives ---
    // The pair is discovered: --mmap / --no-mmap where the build still lists
    // it (it left --help at b10893), another --x / --no-x pair otherwise.
    const tog = pickToggle(newFlags);
    assert(tog, 'no --x / --no-x toggle pair in the newer build');
    const togName = tog.def.name;
    const toks = (s) => s.split(/\s+/);
    const pt = ap.parseString(`${tog.neg} -c 4096`, newFlags, { unrecognizedHints: hints });
    assert(pt.args[togName] === false, `${tog.neg} did not parse as bool false`);
    assert(toks(ap.generateArgs(pt, newFlags)).includes(tog.neg), `${tog.neg} lost on generate`);
    ok(`negation alias round-trip (${tog.neg})`);

    // Stale-alias polarity guard (2026-07-19, the --no-mmproj-offload no-op):
    // flipping a toggle after pasting must flip the emitted flag — the
    // remembered alias is fidelity, the value is truth.
    const ptFlip = ap.parseString(`${tog.neg} -c 4096`, newFlags, { unrecognizedHints: hints });
    ptFlip.args[togName] = true; // the user toggles it back ON
    const genFlip = ap.generateArgs(ptFlip, newFlags);
    assert(!toks(genFlip).includes(tog.neg), `stale ${tog.neg} overrode value=true: ${genFlip}`);
    assert(toks(genFlip).some((t) => tog.def.aliases.includes(t)), `flipped toggle emitted nothing: ${genFlip}`);
    ok('stale bool alias never overrides a flipped toggle');

    // --- diff vs defaults ---
    const diff = ap.diffVsDefaults(parsed, newFlags);
    assert(diff.length >= 10, `diff-vs-defaults too small: ${diff.length}`);
    assert(diff.some((d) => d.name === ctxName && d.value === '170000'), 'ctx delta missing from diff');
    ok(`diff-vs-defaults (${diff.length} deltas)`);

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
