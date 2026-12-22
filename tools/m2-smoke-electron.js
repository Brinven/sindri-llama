'use strict';
// M2 gate: --help parsed into the registry; overlay applies; registry diff
// between the two real builds shows the flag-surface drift.
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, pickToggle, skip, requireBuild } = require('./_smoke-helpers');

setupSmokeEnv('M2');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const overlayMod = require('../src/main/overlay');

    const { current } = requireBuild();
    const b1 = (await builds.registerBuild(current)).build;

    const r1 = await reg.ensureRegistry(b1.id);
    assert(!r1.degraded, `registry degraded: ${r1.error}`);
    assert(r1.flags.length >= 100, `implausibly few flags parsed: ${r1.flags.length}`);
    ok(`${r1.flags.length} flags parsed from b${b1.build_number}`);

    const byName = new Map(r1.flags.map((f) => [f.name, f]));

    // Alias sets from real help: -ngl / --gpu-layers / --n-gpu-layers are one flag.
    const ngl = r1.flags.find((f) => f.aliases.includes('-ngl'));
    assert(ngl, '-ngl not found');
    assert(ngl.aliases.includes('--n-gpu-layers') && ngl.aliases.includes('--gpu-layers'),
      `-ngl aliases wrong: ${ngl.aliases.join(', ')}`);
    ok('alias sets (-ngl)');

    // Enum extraction: cache-type-k allowed values, flash-attn [on|off|auto].
    const ctk = r1.flags.find((f) => f.aliases.includes('--cache-type-k'));
    assert(ctk && ctk.valueType === 'enum' && ctk.enumValues.includes('q8_0'),
      `cache-type-k enum wrong: ${ctk && JSON.stringify(ctk.enumValues)}`);
    const fa = r1.flags.find((f) => f.aliases.includes('--flash-attn'));
    assert(fa && fa.valueType === 'enum' && ['on', 'off', 'auto'].every((v) => fa.enumValues.includes(v)),
      `flash-attn enum wrong: ${fa && JSON.stringify(fa.enumValues)}`);
    ok('enum extraction');

    // Toggle pairs: --x / --no-x are one bool flag. The pair is discovered
    // (--mmap where the build still lists it; it left --help at b10893).
    const tog = pickToggle(r1.flags);
    assert(tog && tog.def.valueType === 'bool' && tog.def.aliases.includes(tog.pos) && tog.def.negativeAliases.includes(tog.neg),
      `no --x / --no-x toggle pair read as one bool flag: ${tog && JSON.stringify(tog.def)}`);
    ok(`toggle pairs (${tog.pos} / ${tog.neg})`);
    const mmap = r1.flags.find((f) => f.aliases.includes('--mmap'));

    // Bullet-list enums (parser v3, 2026-09-06): "- value: description" lines
    // are the third enum shape. --numa has them on every build on this machine
    // (b5857 through b10816); --load-mode has them from b10107 and, when the
    // gate build has it, must be an enum whose values are the BUILD's (four
    // on b10107, six from b10405). --log-verbosity lists 0-5 and takes any
    // int, so its numeric bullets must not become an enum.
    const numa = r1.flags.find((f) => f.aliases.includes('--numa'));
    assert(numa && numa.valueType === 'enum' && ['distribute', 'isolate', 'numactl'].every((v) => numa.enumValues.includes(v)),
      `--numa bullet-list enum not read: ${numa && JSON.stringify(numa)}`);
    const lv = r1.flags.find((f) => f.aliases.includes('--log-verbosity'));
    assert(lv && lv.valueType !== 'enum', `--log-verbosity's numeric bullets became an enum: ${lv && JSON.stringify(lv)}`);
    const lm = r1.flags.find((f) => f.aliases.includes('--load-mode'));
    if (lm) {
      assert(lm.valueType === 'enum' && lm.enumValues.includes('mmap') && lm.enumValues.includes('none') && lm.enumValues.includes(lm.defaultValue),
        `--load-mode enum wrong: ${JSON.stringify(lm)}`);
      // The deprecated pair says so in its help text, and the registry reads
      // it — on the builds that still list the pair (b10107–b10867).
      if (mmap) {
        assert(mmap.deprecated === true && mmap.deprecatedFor === '--load-mode',
          `--mmap not marked deprecated in favor of --load-mode: ${JSON.stringify(mmap)}`);
      }
      ok(`bullet-list enums (--load-mode: ${lm.enumValues.join('/')}; ${mmap ? '--mmap deprecated' : 'this build no longer lists --mmap'})`);
    } else {
      assert(mmap && !mmap.deprecated, '--mmap missing, or marked deprecated on a build whose help does not say so');
      ok('bullet-list enums (--numa; this build predates --load-mode)');
    }
    // Whatever this build deprecates, the registry reads from the help text.
    const saysDeprecated = r1.flags.filter((f) => /DEPRECATED/.test(f.helpText || ''));
    assert(saysDeprecated.every((f) => f.deprecated === true),
      `help says DEPRECATED but the registry does not: ${saysDeprecated.filter((f) => !f.deprecated).map((f) => f.name).join(', ')}`);
    ok(`deprecation read from help (${saysDeprecated.length} flag(s) on this build: ${saysDeprecated.map((f) => f.name).join(', ') || 'none'})`);

    // Defaults + env vars.
    const ctx = r1.flags.find((f) => f.aliases.includes('--ctx-size'));
    assert(ctx && ctx.envVar === 'LLAMA_ARG_CTX_SIZE', `ctx-size env wrong: ${ctx && ctx.envVar}`);
    const temp = r1.flags.find((f) => f.aliases.includes('--temp'));
    assert(temp && temp.defaultValue === '0.80', `temp default wrong: ${temp && temp.defaultValue}`);
    ok('defaults + env vars');

    // Cache hit on second call.
    const r1b = await reg.ensureRegistry(b1.id);
    assert(r1b.cached, 'second ensureRegistry did not hit cache');
    ok('registry cache');

    // A registry written by an OLDER parser is stale even though the rows are
    // present and well-formed. Without this, a parser fix ships in code and
    // never reaches the machines that already cached the old output — which is
    // exactly what happened on 2026-07-27: the --spec-type enum fix was correct
    // and every one of six registered builds still served enum=null, so the
    // dropdown rendered empty (field report). lessons.md #11, second occurrence.
    //
    // Note this smoke runs on a THROWAWAY userData dir and therefore always
    // parses fresh — which is precisely why the earlier gate could not see the
    // bug. Staleness has to be simulated to be tested.
    const dbMod = require('../src/main/db');
    dbMod.setSetting(`registry_parser_version:${b1.id}`, reg.PARSER_VERSION - 1);
    dbMod.getDb().prepare(
      "UPDATE flag_registry SET enum_values_json = NULL, value_type = 'string' WHERE build_id = ? AND name = '--flash-attn'"
    ).run(b1.id);
    assert(reg.registryIsStale(b1.id), 'an older parser stamp did not read as stale');
    const healed = await reg.ensureRegistry(b1.id);
    assert(healed.reparsed, 'a stale-parser registry was served from cache instead of re-parsed');
    const faHealed = healed.flags.find((f) => f.aliases.includes('--flash-attn'));
    assert(faHealed.valueType === 'enum' && (faHealed.enumValues || []).includes('auto'),
      `stale derived fields not healed by the re-parse: ${JSON.stringify(faHealed.enumValues)}`);
    assert(!reg.registryIsStale(b1.id), 'the re-parse did not re-stamp the parser version');
    const afterHeal = await reg.ensureRegistry(b1.id);
    assert(afterHeal.cached, 'a healed registry should go back to serving from cache');
    ok('stale-parser registry re-parses once, then caches again');

    // Overlay loads and resolves against the registry.
    const { overlay, error } = overlayMod.loadOverlay();
    assert(!error, `overlay load error: ${error}`);
    const { byCanonical, unmatched } = overlayMod.resolveForRegistry(overlay, r1.flags);
    assert(byCanonical.size >= 25, `overlay resolved too few flags: ${byCanonical.size}`);
    assert(byCanonical.has(ngl.name), 'overlay did not resolve -ngl via alias');
    console.log(`  overlay: ${byCanonical.size} resolved, ${unmatched.length} unmatched (build-mismatch warnings): ${unmatched.join(', ') || 'none'}`);
    ok('overlay resolution');

    // --- shipped additions reach an EXISTING userData overlay (2026-08-02) ----
    // Until today, ensureUserOverlay only copied when the file was ABSENT, so a
    // flag added to the shipped overlay could never arrive on an install that
    // already had one — every future overlay addition silently lost. The smoke
    // could not have caught it either: smokes start from a clean userData dir
    // and therefore always take the first-run copy path (lesson #16's blind
    // spot, verbatim). So this drives the merge from PREVIOUSLY WRITTEN data.
    const fsx = require('node:fs');
    const overlayPath = require('../src/main/paths').overlayPath();
    const shipped = JSON.parse(fsx.readFileSync(require('../src/main/paths').shippedOverlayPath(), 'utf8'));

    // A stale user overlay: older version, one flag missing, one flag the user
    // has EDITED, and one flag that is theirs alone.
    const stale = JSON.parse(JSON.stringify(shipped));
    stale.version = (Number(shipped.version) || 1) - 1;
    const victim = Object.keys(shipped.flags).find((k) => k !== '--n-gpu-layers');
    delete stale.flags[victim];
    stale.flags['--n-gpu-layers'] = { group: 'GPU / Offload', level: 'simple', widget: 'int', label: 'MY OWN LABEL' };
    stale.flags['--totally-mine'] = { group: 'Advanced', level: 'raw', widget: 'text', label: 'hand-added' };
    // ...and one flag still in its OLD shipped shape (the v4 --dry-multiplier),
    // which the user never touched — the only case a changed entry may replace.
    const OLD_DRY = { group: 'Sampling', level: 'raw', widget: 'slider-float', min: 0, max: 5, step: 0.05, label: 'DRY multiplier' };
    stale.flags['--dry-multiplier'] = { ...OLD_DRY };
    fsx.writeFileSync(overlayPath, JSON.stringify(stale, null, 2));

    overlayMod.mergeShippedAdditions(overlayPath);
    const merged = JSON.parse(fsx.readFileSync(overlayPath, 'utf8'));
    assert(merged.flags[victim], `merge did not add the missing shipped flag ${victim}`);
    assert(merged.flags['--n-gpu-layers'].label === 'MY OWN LABEL',
      'merge OVERWROTE a flag the user had edited — additive means additive');
    assert(merged.flags['--totally-mine'], 'merge dropped a flag the user added themselves');
    assert(merged.flags['--dry-multiplier'].level === 'tuned' && merged.flags['--dry-multiplier'].danger,
      `an UNTOUCHED old-shape entry must take the shipped update: ${JSON.stringify(merged.flags['--dry-multiplier'])}`);
    assert(Number(merged.version) === Number(shipped.version), 'merge did not stamp the shipped version');
    assert(fsx.existsSync(overlayPath + '.bak-' + new Date().toISOString().slice(0, 10).replace(/-/g, '')),
      'merge rewrote the user\'s overlay without backing it up first');

    // Idempotent: at the same version it must not touch the file again.
    const before = fsx.readFileSync(overlayPath, 'utf8');
    overlayMod.mergeShippedAdditions(overlayPath);
    assert(fsx.readFileSync(overlayPath, 'utf8') === before, 'merge rewrote an already-current overlay');

    // The other branch: the same key, but EDITED by the user (old shape plus
    // their own label) — must be left exactly as it is.
    const stale2 = JSON.parse(JSON.stringify(shipped));
    stale2.version = (Number(shipped.version) || 1) - 1;
    stale2.flags['--dry-multiplier'] = { ...OLD_DRY, label: 'MY DRY' };
    fsx.writeFileSync(overlayPath, JSON.stringify(stale2, null, 2));
    overlayMod.mergeShippedAdditions(overlayPath);
    const merged2 = JSON.parse(fsx.readFileSync(overlayPath, 'utf8'));
    assert(merged2.flags['--dry-multiplier'].label === 'MY DRY' && merged2.flags['--dry-multiplier'].level === 'raw',
      `merge OVERWROTE a superseded entry the user had edited: ${JSON.stringify(merged2.flags['--dry-multiplier'])}`);
    assert(Number(merged2.version) === Number(shipped.version), 'edited-branch merge did not stamp the version');

    // The sequencing hazard: an OLDER Sindri's additive merge already stamped
    // the current version (e.g. "Reload overlay" clicked before the restart
    // that carries the superseded logic). The old shape is still inside, and
    // the version gate must not hide it from the new code.
    const stale3 = JSON.parse(JSON.stringify(shipped));
    stale3.flags['--dry-multiplier'] = { ...OLD_DRY };   // version stays current
    fsx.writeFileSync(overlayPath, JSON.stringify(stale3, null, 2));
    overlayMod.mergeShippedAdditions(overlayPath);
    const merged3 = JSON.parse(fsx.readFileSync(overlayPath, 'utf8'));
    assert(merged3.flags['--dry-multiplier'].level === 'tuned',
      `superseded entry behind an already-current version was not healed: ${JSON.stringify(merged3.flags['--dry-multiplier'])}`);
    const before3 = fsx.readFileSync(overlayPath, 'utf8');
    overlayMod.mergeShippedAdditions(overlayPath);
    assert(fsx.readFileSync(overlayPath, 'utf8') === before3, 'healed-at-current-version merge is not idempotent');
    ok('superseded entries heal even when the version is already current (Reload-before-restart hazard)');

    // v6 (2026-09-02): the breaker's v5 shape (one text field) heals into the
    // repeatable list entry — the SUPERSEDED table carries the exact prior shape.
    const stale4 = JSON.parse(JSON.stringify(shipped));
    stale4.version = (Number(shipped.version) || 1) - 1;
    stale4.flags['--dry-sequence-breaker'] = JSON.parse(JSON.stringify(overlayMod.SUPERSEDED['--dry-sequence-breaker'][0]));
    fsx.writeFileSync(overlayPath, JSON.stringify(stale4, null, 2));
    overlayMod.mergeShippedAdditions(overlayPath);
    const merged4 = JSON.parse(fsx.readFileSync(overlayPath, 'utf8'));
    assert(merged4.flags['--dry-sequence-breaker'].repeatable === true,
      `v5 breaker shape did not heal into the repeatable entry: ${JSON.stringify(merged4.flags['--dry-sequence-breaker'])}`);
    ok('v5 --dry-sequence-breaker heals into the v6 list entry');

    // v9 (2026-10-07): a RULE whose shipped shape changed heals the same way —
    // by id, only from a byte-identical prior shape, and also when the version
    // is already current. A rule the user edited under the same id is theirs.
    const ruleId = 'load-mode-last-wins';
    const priorRule = JSON.parse(JSON.stringify(overlayMod.SUPERSEDED_RULES[ruleId][0]));
    const shippedRule = shipped.rules.find((r) => r.id === ruleId);
    assert(shippedRule && shippedRule.builds.max === 10867 && priorRule.builds.max === null,
      `the shipped rule and its recorded prior are not the pair this leg is about: ${JSON.stringify(shippedRule && shippedRule.builds)}`);
    const withRule = (rule) => {
      const o = JSON.parse(JSON.stringify(shipped));
      o.rules = o.rules.map((r) => (r.id === ruleId ? rule : r));
      fsx.writeFileSync(overlayPath, JSON.stringify(o, null, 2));
      overlayMod.mergeShippedAdditions(overlayPath);
      return JSON.parse(fsx.readFileSync(overlayPath, 'utf8')).rules.find((r) => r.id === ruleId);
    };
    assert(withRule(priorRule).builds.max === 10867, 'the prior shipped rule did not heal at the current version');
    const edited = { ...priorRule, message: 'my own wording' };
    const kept = withRule(edited);
    assert(kept.message === 'my own wording' && kept.builds.max === null, `a user-edited rule was overwritten: ${JSON.stringify(kept)}`);
    ok('a superseded RULE heals by id from its prior shipped shape; an edited one is left alone');

    // And the control this whole path exists to deliver actually lands.
    overlayMod.loadOverlay({ force: true });
    const { overlay: o2 } = overlayMod.loadOverlay({ force: true });
    assert(o2.flags['--skip-chat-parsing'], '--skip-chat-parsing missing from the overlay');
    assert(o2.flags['--skip-chat-parsing'].widget === 'toggle', '--skip-chat-parsing should render as a toggle');
    assert(o2.flags['--skip-chat-parsing'].danger, '--skip-chat-parsing must carry the tool-call caveat');
    ok('shipped overlay additions merge into an existing userData copy, additively');

    // --- retired stubs + bare-comma enums (2026-07-27) ------------------------
    // Pure-function assertions against REAL captured b10152 help text, so they
    // hold whichever build is installed (lessons.md #1: every parser regex gets
    // a smoke against real output, never against what the format "should" be).
    const rm = reg.detectRemoved('the argument has been removed. use --spec-draft-n-max or --spec-ngram-mod-n-max');
    assert(rm && rm.removed, 'detectRemoved missed a real removed-stub help line');
    assert(rm.removedUse === '--spec-draft-n-max or --spec-ngram-mod-n-max',
      `removedUse wrong: ${rm.removedUse}`);
    assert(reg.detectRemoved('number of tokens to draft for speculative decoding') === null,
      'detectRemoved false-positived on ordinary help text');
    ok('removed-stub detection');

    // b10152 writes --spec-type's values as a BARE comma list, no brackets — the
    // shape that made draft-mtp typeable but invisible before this landed.
    const specVals = reg.detectEnum(
      'none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache',
      'comma-separated list of types of speculative decoding to use (default: none)');
    assert(specVals && specVals.includes('draft-mtp') && specVals.includes('none'),
      `bare comma-list enum not detected: ${JSON.stringify(specVals)}`);
    // ...but a usage placeholder is a shape hint, not a value list.
    assert(reg.detectEnum('<dev1,dev2,..>', '') === null,
      '--device placeholder list was read as an enum');
    ok('bare comma-list enum (+ placeholder rejection)');

    // Bullet-list shape (2026-09-06), verbatim b10816 --load-mode help joined
    // the way finalizeFlag joins continuation lines.
    const lmVals = reg.detectEnum('MODE',
      'model loading mode (default: auto) - auto: mmap, unless a device does not support it - none: no special loading mode - mmap: memory-map model (if mmap disabled, slower load but may reduce pageouts if not using mlock) - mlock: force system to keep model in RAM rather than swapping or compressing - mmap+mlock: mmap + force system to keep model in RAM rather than swapping or compressing - dio: use DirectIO if available');
    assert(lmVals && lmVals.join(',') === 'auto,none,mmap,mlock,mmap+mlock,dio', `bullet-list enum wrong: ${JSON.stringify(lmVals)}`);
    // A default the list omits is appended (--reasoning-format, every build).
    assert((reg.detectEnum('FORMAT', 'one of: - none: leaves thoughts unparsed - deepseek: puts thoughts in reasoning_content - deepseek-legacy: keeps tags (default: auto)') || []).join(',') === 'none,deepseek,deepseek-legacy,auto',
      'a default absent from the bullet list was not appended');
    // A "(default)" tag inside a bullet (--split-mode's shape) does not break the list.
    assert((reg.detectEnum(null, 'how to split, one of: - none: use one GPU only - layer (default): split layers - row: split by rows') || []).join(',') === 'none,layer,row',
      'the "(default)" tag inside a bullet broke the list');
    assert(reg.detectEnum('N', 'verbosity - 0: off - 1: errors - 2: warnings - 3: info') === null,
      'an all-numeric bullet list became an enum');
    assert(reg.detectEnum('N', 'the batch size - not a list, just a dash') === null, 'prose with a dash was read as an enum');
    const dep = reg.detectDeprecated('DEPRECATED in favor of `--load-mode`: whether to memory-map model.');
    assert(dep && dep.deprecated && dep.deprecatedFor === '--load-mode', `detectDeprecated wrong: ${JSON.stringify(dep)}`);
    assert(reg.detectDeprecated('whether to memory-map model') === null, 'detectDeprecated false-positived on ordinary help text');
    ok('bullet-list enum + deprecated detection (pure)');

    // The overlay must not curate a flag that exits at arg parse.
    assert(!overlay.flags['--draft-max'] && !overlay.flags['--draft-min'],
      'retired --draft-max/--draft-min are still curated as controls in the shipped overlay');
    assert(overlay.flags['--spec-type'], 'shipped overlay has no --spec-type entry');
    assert(overlay.unrecognizedHints['--draft-max'],
      'no paste hint explaining the --draft-max rename');
    ok('overlay retired-flag hygiene');

    // Live check when the installed build actually has the new surface.
    const specType = byName.get('--spec-type');
    if (specType) {
      assert(specType.valueType === 'enum' && (specType.enumValues || []).includes('draft-mtp'),
        `--spec-type did not resolve as an enum: ${JSON.stringify(specType.enumValues)}`);
      const stubs = r1.flags.filter((f) => f.removed);
      assert(stubs.length > 0, 'build has --spec-type but no removed stubs were marked');
      assert(stubs.every((f) => f.helpText.includes('has been removed')), 'a stub was marked without the phrase');
      console.log(`  live b${b1.build_number}: --spec-type enum ${specType.enumValues.length} values, ${stubs.length} removed stubs (${stubs.map((f) => f.name).join(', ')})`);
      ok('live spec surface');
    } else {
      skip(`--spec-type and the flags it replaced, on b${b1.build_number}`, 'needs a build that has --spec-type');
    }

    // Registry diff against an old build (the drift is the point of AD-1):
    // b5857's own --help, the fixture gate m4 reads too. Two installed builds
    // can lie too close together for the newer one to have added a flag.
    const r2 = reg.parseHelp(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-help-b5857.txt'), 'utf8'));
    const diff = reg.diffRegistries(r2, r1.flags);
    console.log(`  diff b5857 -> b${b1.build_number}: +${diff.added.length} / -${diff.removed.length}`);
    assert(diff.added.includes('--reasoning') && diff.removed.length > 0, `flags added and removed since b5857: ${JSON.stringify(diff)}`);
    ok('registry diff across versions');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
