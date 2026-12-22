'use strict';
// M3 gate (headless half): registry + overlay resolve into render specs covering
// every widget type, and flags absent from the overlay land in Advanced.
// The visual half (widgets actually render) is covered by tools/ui-shot.js
// (--page=profiles --click="New profile"), not by this gate.
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, requireBuild } = require('./_smoke-helpers');

setupSmokeEnv('M3');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const overlayMod = require('../src/main/overlay');

    const { current } = requireBuild();
    const b = (await builds.registerBuild(current)).build;
    const { flags } = await reg.ensureRegistry(b.id);
    const { overlay } = overlayMod.loadOverlay();
    const { byCanonical } = overlayMod.resolveForRegistry(overlay, flags);

    // Every widget type the form renderer supports appears in the resolved set.
    const widgets = new Set([...byCanonical.values()].map((e) => e.widget));
    for (const w of ['path', 'slider-int', 'slider-float', 'segmented', 'dropdown', 'toggle', 'pow2', 'int', 'text']) {
      assert(widgets.has(w), `no overlay entry uses widget "${w}"`);
    }
    ok('all widget types present');

    // Disclosure levels all populated.
    const levels = new Set([...byCanonical.values()].map((e) => e.level));
    for (const l of ['simple', 'tuned', 'raw']) assert(levels.has(l), `no flags at level ${l}`);
    ok('disclosure levels');

    // A registry flag NOT in the overlay must still be renderable -> Advanced.
    const uncovered = flags.filter((f) => !byCanonical.has(f.name));
    assert(uncovered.length > 0, 'expected some registry flags without overlay entries');
    // e.g. --swa-full exists in help but is deliberately not in the overlay
    const swa = uncovered.find((f) => f.aliases.includes('--swa-full'));
    assert(swa, '--swa-full should be an uncovered (Advanced) flag');
    console.log(`  ${uncovered.length} flags fall through to Advanced (by design)`);
    ok('unknown flags -> Advanced');

    // Slider ranges: model-bounded entries declare maxFrom for the renderer.
    const ngl = flags.find((f) => f.aliases.includes('-ngl'));
    const nglOverlay = byCanonical.get(ngl.name);
    assert(nglOverlay && nglOverlay.maxFrom === 'layersPlusOne', '-ngl overlay lacks maxFrom binding');
    ok('model-bounded range binding');

    // Repeatable flags (2026-09-02): declared in the overlay, resolved to this
    // build's canonical names, and the breaker is one of them.
    const rep = overlayMod.repeatableSet(overlay, flags);
    const brk = flags.find((f) => f.aliases.includes('--dry-sequence-breaker'));
    assert(brk && rep.has(brk.name) && byCanonical.get(brk.name).repeatable === true, '--dry-sequence-breaker must be declared repeatable');
    assert([...rep].every((n) => flags.some((f) => f.name === n)), `repeatable set must be canonical names of this build: ${[...rep].join(', ')}`);
    console.log(`  repeatable on this build: ${[...rep].join(', ')}`);
    ok('repeatable flags resolved from the overlay');

    // --load-mode (2026-09-06): an enum read from the build's bullet list, a
    // dropdown at tuned in Model & Paths, the deprecated pair demoted to raw.
    // On a build that predates the flag the overlay key is a build-mismatch
    // warning and the paste hint exists — the designed outcome, not a failure.
    const lmDef = flags.find((f) => f.aliases.includes('--load-mode'));
    if (lmDef) {
      const lmEntry = byCanonical.get(lmDef.name);
      assert(lmEntry && lmEntry.widget === 'dropdown' && lmEntry.level === 'tuned' && lmEntry.group === 'Model & Paths',
        `--load-mode overlay entry wrong: ${JSON.stringify(lmEntry)}`);
      assert(lmDef.valueType === 'enum' && lmDef.enumValues.length >= 4,
        `--load-mode is not an enum on b${b.build_number}: ${JSON.stringify(lmDef)}`);
      // --mmap is listed beside --load-mode only on b10107–b10867; from b10893
      // it is gone from --help and there is nothing to demote.
      const mmapDef = flags.find((f) => f.aliases.includes('--mmap'));
      if (mmapDef) assert(byCanonical.get(mmapDef.name).level === 'raw', '--mmap should be demoted to raw beside --load-mode');
      ok(`--load-mode renders as a dropdown of ${lmDef.enumValues.length} modes (${lmDef.enumValues.join('/')})${mmapDef ? '; --mmap demoted to raw' : `; b${b.build_number} no longer lists --mmap`}`);
    } else {
      const { unmatched } = overlayMod.resolveForRegistry(overlay, flags);
      assert(unmatched.includes('--load-mode'), '--load-mode should be a build-mismatch warning on a build that lacks it');
      assert(overlay.unrecognizedHints['--load-mode'], 'no unrecognized hint for --load-mode on an older build');
      ok(`--load-mode: b${b.build_number} predates it — mismatch warning + paste hint`);
    }

    // Unsaved work in the editor (3.5.2, review B2): clicking another profile
    // or page dropped typed flags without a word. The page asks first when the
    // draft differs from what was loaded or last saved; this is that test.
    {
      const { draftSnapshot, oneAtATime } = require('../src/main/shared/draft-guard.js');
      const base = {
        name: 'P', restartOnCrash: false, proxyEnabled: true, proxyRoute: '', proxyPinned: false, companion: false,
        parsed: { args: { '--model': 'C:/m.gguf', '--ctx-size': '8192' }, boolAliases: { '--flash-attn': '-fa' }, order: ['--model', '--ctx-size'], unrecognized: [] },
      };
      const withArgs = (args) => ({ ...base, parsed: { ...base.parsed, args } });
      // The same draft, spelled differently, is not an edit.
      const respelled = { ...base, name: ' P ', proxyRoute: null, parsed: { ...base.parsed, args: { '--ctx-size': '8192', '--model': 'C:/m.gguf' } } };
      assert(draftSnapshot(base) === draftSnapshot(respelled), 'a draft with its flags in another order, a padded name and no route reads as edited');
      const edits = {
        'a flag\'s value': withArgs({ ...base.parsed.args, '--ctx-size': '4096' }),
        'a flag removed': withArgs({ '--model': 'C:/m.gguf' }),
        'a flag added': withArgs({ ...base.parsed.args, '--threads': '8' }),
        'a value\'s type (8192 the number, not the text)': withArgs({ ...base.parsed.args, '--ctx-size': 8192 }),
        'the name': { ...base, name: 'Q' },
        'a token in the unrecognized bucket': { ...base, parsed: { ...base.parsed, unrecognized: [{ token: '--reasoning on', reason: 'not in this build' }] } },
        'the order the flags are written in': { ...base, parsed: { ...base.parsed, order: ['--ctx-size', '--model'] } },
        'which spelling of a flag was pasted': { ...base, parsed: { ...base.parsed, boolAliases: {} } },
        'restart on crash': { ...base, restartOnCrash: true },
        'the proxy tick': { ...base, proxyEnabled: false },
        'the route': { ...base, proxyRoute: 'p-fast' },
        'pin': { ...base, proxyPinned: true },
        'beside others': { ...base, companion: true },
      };
      for (const [what, changed] of Object.entries(edits)) {
        assert(draftSnapshot(changed) !== draftSnapshot(base), `${what} changed and the draft still reads as saved`);
      }
      ok(`the editor's unsaved-work test: ${Object.keys(edits).length} kinds of edit are seen, a respelling is not one`);

      // One action at a time: a second click on Launch while the first is
      // still saving and starting must not start a second one.
      let runs = 0;
      let release;
      const busy = [];
      const slow = oneAtATime(async (x) => { runs++; await new Promise((r) => { release = r; }); return x; }, (isBusy) => busy.push(isBusy));
      const first = slow('a');
      const second = slow('b');
      assert(runs === 1, `a second call while the first was in flight ran (${runs} runs)`);
      assert((await second) === undefined, 'the call that did not run returned a value');
      release();
      assert((await first) === 'a' && busy.join() === 'true,false', `the first call's value and the busy flag: ${busy}`);
      const third = slow('c');
      release();
      assert((await third) === 'c' && runs === 2, 'after the first settled the next call did not run');
      let fails = 0;
      const boom = oneAtATime(async () => { fails++; throw new Error('the save was rejected'); });
      const e1 = await boom().then(() => null, (e) => e);
      const e2 = await boom().then(() => null, (e) => e);
      assert(e1 && e2 && fails === 2, `a call that throws must release the latch and pass its error on (${fails} runs)`);
      ok('one action at a time: a call in flight shuts out the next, and a failure releases it');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
