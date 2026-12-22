'use strict';
// M6 gate: every §4.7 validation rule fires correctly; the overlay-defined
// flash-attn × KV-quant rule works and is editable without rebuild.
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, guardFs, skip, requireBuild } = require('./_smoke-helpers');

const dir = setupSmokeEnv('M6');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const overlayMod = require('../src/main/overlay');
    const gguf = require('../src/main/gguf-meta');
    const { validate } = require('../src/main/validation');
    const paths = require('../src/main/paths');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    const { flags } = await reg.ensureRegistry(build.id);
    const { overlay } = overlayMod.loadOverlay();

    const densePath = makeTestGguf(path.join(dir, 'models', 'dense.gguf'), { layers: 41, ctx: 8192 });
    const moePath = makeTestGguf(path.join(dir, 'models', 'moe.gguf'), { arch: 'qwen3moe', layers: 48, expertCount: 64, expertUsedCount: 8, ctx: 32768 });
    const dense = gguf.getModelMeta(densePath);
    const moe = gguf.getModelMeta(moePath);

    const run = (args, meta) => validate({
      args, meta, registryFlags: flags, overlay,
      buildNumber: build.build_number, vramTotalMb: 16302,
    });
    const has = (findings, code, severity) => findings.some((f) => f.code === code && (!severity || f.severity === severity));

    // -ub > -b  → block
    let f = run({ '--model': densePath, '--batch-size': '512', '--ubatch-size': '1024' }, dense);
    assert(has(f, 'ub-gt-b', 'block'), `ub>b not blocked: ${JSON.stringify(f)}`);
    ok('ub > b blocks');

    // A number with something stuck to it (3.5.6, sweep 924): llama-server reads
    // the front and drops the rest without a word. `-c 316,416` came up healthy
    // with 512 tokens, and a sweep measured that. Asked of b13359, 2026-12-17:
    // 316,416 / 64k / 12x / --temp 0,8 all start; `abc` exits with "invalid stoi
    // argument" (its own card); -ngl auto and all are values.
    {
      const cut = (args) => run({ '--model': densePath, ...args }, dense).filter((x) => x.code === 'number-cut-short');
      for (const [args, reads, write] of [
        [{ '--ctx-size': '316,416' }, 'as 316 ', 'Write 316416'],
        [{ '--ctx-size': '1,048,576' }, 'as 1 ', 'Write 1048576'],
        [{ '--ctx-size': '64k' }, 'as 64 ', 'digits only'],
        [{ '--ctx-size': ' 32k' }, 'as 32 ', 'digits only'],
        [{ '--ctx-size': '1e5' }, 'as 1 ', 'digits only'],
        [{ '--ctx-size': '316 416' }, 'as 316 ', 'digits only'],
        [{ '--n-gpu-layers': '12x' }, 'as 12 ', 'digits only'],
        [{ '--temperature': '0,8' }, 'as 0 ', 'Write 0.8'],
        [{ '--rope-freq-scale': '0,5' }, 'as 0 ', 'Write 0.5'], // a float that help gives no default for, so the registry says int
      ]) {
        const [name, value] = Object.entries(args)[0];
        assert(flags.some((x) => x.name === name), `this build has no ${name}`);
        const hit = cut(args);
        assert(hit.length === 1 && hit[0].severity === 'block', `${name} ${value} must block, once: ${JSON.stringify(hit)}`);
        assert([name, `"${value.trim()}"`, reads, write].every((s) => hit[0].message.includes(s)), `${name} ${value}: says what is read and what to write: ${hit[0].message}`);
      }
      for (const args of [
        { '--ctx-size': '316416' }, { '--ctx-size': 316416 }, { '--ctx-size': '0' }, { '--ctx-size': '8192 ' },
        { '--n-gpu-layers': 'auto' }, { '--n-gpu-layers': 'all' }, { '--n-gpu-layers': '-1' }, { '--ctx-size': 'abc' },
        { '--temperature': '0.8' }, { '--temperature': '.8' }, { '--temperature': '1e-1' }, { '--rope-freq-scale': '0.5' }, { '--rope-freq-scale': '1e-1' }, { '--rope-freq-scale': 1e-7 },
        { '--tensor-split': '3,1' }, { '--fit-target': '1024,512' }, { '--ctx-size': '' },
      ]) assert(!cut(args).length, `${JSON.stringify(args)} must not block: ${JSON.stringify(cut(args))}`);
      // Whatever a build prints as a numeric flag's default is a value it takes.
      const numeric = flags.filter((x) => ['int', 'float'].includes(x.valueType) && x.defaultValue != null);
      assert(numeric.length > 30, `numeric flags with a default: ${numeric.length}`);
      for (const d of numeric) assert(!cut({ [d.name]: d.defaultValue }).length, `${d.name}'s own default blocks: ${d.defaultValue}`);
      ok(`a number with something stuck to it blocks and says what llama-server reads; words, lists and ${numeric.length} defaults do not`);
    }

    // Embedding models (2026-10-07): known from the GGUF's pooling type, not
    // from a flag — the field case was a profile saved WITHOUT --embedding.
    {
      const embPath = makeTestGguf(path.join(dir, 'models', 'embedder.gguf'), { arch: 'gemma-embedding2', layers: 24, ctx: 262144, poolingType: 1 });
      const emb = gguf.getModelMeta(embPath);
      assert(emb.poolingType === 1 && dense.poolingType === null, `pooling type not read from the header: ${emb.poolingType} / ${dense.poolingType}`);
      const embDef = flags.find((x) => (x.aliases || []).includes('--embedding'));
      assert(embDef, 'this build has no --embedding flag');
      f = run({ '--model': embPath }, emb);
      assert(has(f, 'embedding-model-no-flag', 'warn') && f.find((x) => x.code === 'embedding-model-no-flag').message.includes(embDef.name),
        `an embedding model without the flag must warn and name the flag: ${JSON.stringify(f)}`);
      f = run({ '--model': embPath, [embDef.name]: true }, emb);
      assert(!has(f, 'embedding-model-no-flag') && !has(f, 'embedding-input-cap'), `flag on, no context set: must be quiet: ${JSON.stringify(f)}`);
      // The input cap is the micro-batch: a context above it buys nothing.
      f = run({ '--model': embPath, [embDef.name]: true, '--ctx-size': '64000' }, emb);
      const cap = f.find((x) => x.code === 'embedding-input-cap');
      assert(cap && cap.severity === 'warn' && cap.message.includes('512') && cap.message.includes('64000'),
        `-c 64000 on an embedding profile must say the cap is -ub 512: ${JSON.stringify(f)}`);
      f = run({ '--model': embPath, [embDef.name]: true, '--ctx-size': '2048', '--batch-size': '2048', '--ubatch-size': '2048' }, emb);
      assert(!has(f, 'embedding-input-cap'), `-c equal to -ub must be quiet: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath, '--ctx-size': '8192' }, dense);
      assert(!has(f, 'embedding-model-no-flag') && !has(f, 'embedding-input-cap'), 'a chat model must get neither embedding finding');
      ok('embedding model: no flag warns and names it; -c over -ub warns with both numbers; chat models untouched');
    }

    // JSON-valued flags (metavar JSON): llama-server exits at init on unparseable
    // JSON (live-verified b10068, 2026-07-19) — must block before launch.
    const uiDef = flags.find((x) => (x.aliases || []).includes('--webui-config'));
    if (uiDef) {
      f = run({ '--model': densePath, [uiDef.name]: '{"systemMessage":' }, dense);
      assert(has(f, 'bad-json', 'block'), `bad --webui-config JSON not blocked: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath, [uiDef.name]: '{"systemMessage":"vary your themes"}' }, dense);
      assert(!has(f, 'bad-json'), 'valid --webui-config JSON incorrectly blocked');
      ok('metavar-JSON validity blocks bad --webui-config');
    } else {
      skip('bad JSON for --webui-config blocks', 'needs a build that has the flag');
    }

    // Vision encoder on CPU (2026-07-19 incident): --no-mmproj-offload with an
    // mmproj set must warn — image encodes take minutes and look like a hang.
    const mmDef = flags.find((x) => (x.aliases || []).includes('--mmproj'));
    const mmOffDef = flags.find((x) => (x.aliases || []).includes('--mmproj-offload'));
    if (mmDef && mmOffDef) {
      f = run({ '--model': densePath, [mmDef.name]: densePath, [mmOffDef.name]: false }, dense);
      assert(has(f, 'mmproj-cpu-encode', 'warn'), `no warn for CPU vision encoder: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath, [mmDef.name]: densePath }, dense);
      assert(!has(f, 'mmproj-cpu-encode'), 'mmproj warn fired without --no-mmproj-offload');
      f = run({ '--model': densePath, [mmOffDef.name]: false }, dense);
      assert(!has(f, 'mmproj-cpu-encode'), 'mmproj warn fired with no mmproj at all');
      ok('--no-mmproj-offload warns (vision encoder on CPU)');

      // Gemma 4 images against the micro-batch (overlay v9, 2026-10-07): an
      // image over -ub aborts llama-server mid-request. The rule is the
      // overlay's — model-scoped, build-scoped, satisfied by either lever.
      const g4Path = makeTestGguf(path.join(dir, 'models', 'gemma4.gguf'), { arch: 'gemma4', layers: 48, ctx: 131072 });
      const g4 = gguf.getModelMeta(g4Path);
      assert(g4.architecture === 'gemma4', `fixture architecture: ${g4.architecture}`);
      const g4rule = overlay.rules.find((r) => r.id === 'gemma4-image-ubatch');
      assert(g4rule, 'overlay has no gemma4-image-ubatch rule');
      const ubDef = flags.find((x) => (x.aliases || []).includes('--ubatch-size'));
      const bDef = flags.find((x) => (x.aliases || []).includes('--batch-size'));
      const imgMaxDef = flags.find((x) => (x.aliases || []).includes('--image-max-tokens'));
      const g4base = { '--model': g4Path, [mmDef.name]: densePath };
      if (build.build_number >= g4rule.builds.min) {
        f = run(g4base, g4);
        assert(has(f, 'gemma4-image-ubatch', 'warn'), `Gemma 4 + mmproj at the default -ub must warn: ${JSON.stringify(f)}`);
        f = run({ ...g4base, [ubDef.name]: '1024', [bDef.name]: '2048' }, g4);
        assert(has(f, 'gemma4-image-ubatch', 'warn'), '-ub 1024 is still under a 1,102-token image');
        f = run({ ...g4base, [ubDef.name]: '2048', [bDef.name]: '2048' }, g4);
        assert(!has(f, 'gemma4-image-ubatch'), '-ub 2048 must satisfy the rule');
        if (imgMaxDef) {
          f = run({ ...g4base, [imgMaxDef.name]: '512' }, g4);
          assert(!has(f, 'gemma4-image-ubatch'), '--image-max-tokens 512 must satisfy the rule');
          f = run({ ...g4base, [imgMaxDef.name]: '1024' }, g4);
          assert(has(f, 'gemma4-image-ubatch', 'warn'), 'an image cap above the default -ub does not make it safe');
        }
        f = run({ '--model': g4Path }, g4);
        assert(!has(f, 'gemma4-image-ubatch'), 'no mmproj, no images: the rule must stay quiet');
        f = run({ '--model': densePath, [mmDef.name]: densePath }, dense);
        assert(!has(f, 'gemma4-image-ubatch'), 'another architecture decodes images causally and must not warn');
        f = run(g4base, null);
        assert(!has(f, 'gemma4-image-ubatch'), 'a model Sindri cannot identify must not trip a model-scoped rule');
        ok(`Gemma 4 vision profile with -ub under the image size warns; -ub 2048 ${imgMaxDef ? 'or --image-max-tokens 512 ' : ''}clears it; other models stay quiet`);
      } else {
        f = run(g4base, g4);
        assert(!has(f, 'gemma4-image-ubatch'), 'the rule fired on a build below its minimum');
        ok(`gemma4-image-ubatch is scoped to b${g4rule.builds.min}+ — quiet on b${build.build_number}`);
      }
    } else {
      skip('the rules about vision (--mmproj)', 'needs a build that has the flag');
    }

    // Deprecated flags (2026-09-06): --mmap / --mlock / --direct-io are marked
    // DEPRECATED in favor of --load-mode from b10107, still work, and do NOT
    // combine — the last one on the command line wins (1,500 stored runs).
    // One compiled warn read from help, plus the overlay's versioned rule.
    const lmDef = flags.find((x) => (x.aliases || []).includes('--load-mode'));
    const mmapDef = flags.find((x) => (x.aliases || []).includes('--mmap'));
    const mlockDef = flags.find((x) => (x.aliases || []).includes('--mlock'));
    const depOf = (findings) => findings.filter((x) => x.code === 'flag-deprecated');
    if (lmDef && !mmapDef && !mlockDef) {
      // b10893+: the old flags left --help and are an `invalid argument` exit
      // (verified on b11445, 2026-10-07). A profile still carrying one must
      // BLOCK as not-in-build — a deprecation warn would wave it into a crash.
      f = run({ '--model': densePath, '--mmap': true, '--mlock': true }, dense);
      const gone = f.filter((x) => x.code === 'flag-not-in-build' && x.severity === 'block');
      assert(gone.some((x) => /--mmap/.test(x.message)) && gone.some((x) => /--mlock/.test(x.message)),
        `removed --mmap / --mlock must each block as not-in-build: ${JSON.stringify(f)}`);
      // The last-wins overlay rule is bounded to b10107–b10867 (overlay v9): it
      // used to warn "the last one wins" here, beside the two blocks, about
      // flags that now exit at arg parse.
      assert(!has(f, 'flag-deprecated') && !has(f, 'load-mode-last-wins'),
        `deprecation findings for flags this build no longer has: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath, [lmDef.name]: 'mmap+mlock' }, dense);
      assert(!has(f, 'flag-not-in-build') && !has(f, 'flag-deprecated'), `--load-mode itself must be clean: ${JSON.stringify(f)}`);
      ok(`build removed --mmap / --mlock — a profile carrying them blocks as not-in-build; --load-mode is clean`);
    } else if (lmDef) {
      assert(mmapDef && mlockDef, 'a build with --load-mode lists one of --mmap / --mlock but not the other');
      f = run({ '--model': densePath, [mmapDef.name]: true, [mlockDef.name]: true }, dense);
      assert(depOf(f).length === 1 && depOf(f)[0].severity === 'warn', `deprecated pair must be ONE warn: ${JSON.stringify(f)}`);
      assert(/--mmap → --load-mode/.test(depOf(f)[0].message) && /--mlock → --load-mode/.test(depOf(f)[0].message),
        `deprecated warn does not name both flags and the replacement: ${depOf(f)[0].message}`);
      assert(has(f, 'load-mode-last-wins', 'warn'), `last-wins rule did not fire on --mmap + --mlock: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath, [mmapDef.name]: false, [mlockDef.name]: true }, dense);
      assert(has(f, 'load-mode-last-wins', 'warn'), '--no-mmap + --mlock is the same trap');
      f = run({ '--model': densePath, [mlockDef.name]: true }, dense);
      assert(has(f, 'flag-deprecated', 'warn') && !has(f, 'load-mode-last-wins'), 'mlock alone: deprecated, no last-wins');
      f = run({ '--model': densePath, [mlockDef.name]: false, [mmapDef.name]: true }, dense);
      assert(depOf(f).length === 1 && /--mmap/.test(depOf(f)[0].message) && !/--mlock/.test(depOf(f)[0].message),
        'a flag-type toggle stored false is not passed and must not be reported');
      assert(!has(f, 'load-mode-last-wins'), 'last-wins must not fire when --mlock is off');
      f = run({ '--model': densePath, [lmDef.name]: 'mmap+mlock' }, dense);
      assert(!has(f, 'flag-deprecated') && !has(f, 'load-mode-last-wins'), `--load-mode itself must be clean: ${JSON.stringify(f)}`);
      ok('deprecated flags warn once; --mmap + --mlock last-wins rule fires');
    } else {
      assert(mmapDef && mlockDef, 'no --mmap / --mlock in a build that predates --load-mode');
      f = run({ '--model': densePath, [mmapDef.name]: true, [mlockDef.name]: true }, dense);
      assert(!has(f, 'flag-deprecated') && !has(f, 'load-mode-last-wins'),
        `deprecation findings on a build that predates --load-mode: ${JSON.stringify(f)}`);
      skip('the rules about --load-mode', 'needs a build that has it, b10107 or later');
    }

    // -ngl > layers+1 → warn
    f = run({ '--model': densePath, '--n-gpu-layers': '99' }, dense);
    assert(has(f, 'ngl-over', 'warn'), 'ngl-over warn missing');
    assert(!f.some((x) => x.severity === 'block'), 'ngl 99 must not block (idiomatic shorthand)');
    ok('-ngl 99 warns, never blocks');

    // --n-cpu-moe on dense → warn
    f = run({ '--model': densePath, '--n-cpu-moe': '10' }, dense);
    assert(has(f, 'ncmoe-dense', 'warn'), 'ncmoe-dense warn missing');
    ok('--n-cpu-moe on dense warns');

    // --n-cpu-moe > layers on MoE → warn
    f = run({ '--model': moePath, '--n-cpu-moe': '99' }, moe);
    assert(has(f, 'ncmoe-over', 'warn'), 'ncmoe-over warn missing');
    ok('--n-cpu-moe over layer count warns');

    // -c > trained → warn, never block
    f = run({ '--model': densePath, '--ctx-size': '99999' }, dense);
    assert(has(f, 'ctx-over-trained', 'warn'), 'ctx-over-trained warn missing');
    assert(!f.some((x) => x.code === 'ctx-over-trained' && x.severity === 'block'), 'ctx over trained must never block');
    ok('-c over trained context warns');

    // model missing → block
    f = run({ '--model': 'C:\\nope\\missing.gguf' }, null);
    assert(has(f, 'model-missing', 'block'), 'model-missing block missing');
    f = run({}, null);
    assert(has(f, 'no-model', 'block'), 'no-model block missing');
    ok('missing model blocks');

    // A split model whose part 2 is not beside it (3.3.2): llama-server would
    // exit with "failed to load GGUF split" — block before launch, and say
    // which part and what to do.
    {
      const splitP1 = makeTestGguf(path.join(dir, 'models', 'split-00001-of-00002.gguf'), { layers: 41, ctx: 8192 });
      f = run({ '--model': splitP1 }, gguf.getModelMeta(splitP1));
      const miss = f.find((x) => x.code === 'model-part-missing');
      assert(miss && miss.severity === 'block' && miss.message.includes('split into 2 parts and part 2 (split-00002-of-00002.gguf) is not beside it') && /pair one on the Models page/.test(miss.message),
        `a missing part blocks, named: ${JSON.stringify(f)}`);
      f = run({ '--model': densePath }, dense);
      assert(!has(f, 'model-part-missing'), 'a one-file model is never flagged');
      ok('a split model missing a part blocks, naming the part');
    }

    // flag not in build → block
    f = run({ '--model': densePath, '--flag-from-the-future': '1' }, dense);
    assert(has(f, 'flag-not-in-build', 'block'), 'flag-not-in-build block missing');
    ok('flag not in build blocks');

    // Path-type flags validated pre-launch (the --mmproj folder mistake):
    f = run({ '--model': densePath, '--mmproj': path.dirname(densePath) }, dense);
    assert(has(f, 'path-is-folder', 'warn'), `folder-path warn missing: ${JSON.stringify(f)}`);
    f = run({ '--model': densePath, '--mmproj': 'C:\\nope\\mmproj.gguf' }, dense);
    assert(has(f, 'path-missing', 'warn'), 'missing-path warn missing');
    f = run({ '--model': densePath, '--mmproj': densePath }, dense);
    assert(!has(f, 'path-is-folder') && !has(f, 'path-missing'), 'valid path flagged wrongly');
    ok('path flags validated (folder / missing / valid)');
    // A repeatable path flag carries one path per occurrence — each is checked (2026-09-02).
    f = run({ '--model': densePath, '--lora': ['C:\\nope\\adapter.gguf', densePath] }, dense);
    assert(has(f, 'path-missing', 'warn'), `missing path inside a repeated flag not flagged: ${JSON.stringify(f)}`);
    f = run({ '--model': densePath, '--lora': [densePath] }, dense);
    assert(!has(f, 'path-missing') && !has(f, 'path-is-folder'), 'valid repeated path flagged wrongly');
    ok('repeated path flags validated per occurrence');
    // A path that took its closing quote with it (3.5.4, review B8). On a
    // Windows command line a backslash before a quote keeps the quote open, so
    // a pasted `--mmproj "C:\proj\" --port 8080` is ONE value to llama-server
    // and to Sindri alike (gate m4 asks Windows). No Windows path can hold a
    // double quote: the warning says what happened and how to write it, where
    // "does not exist" said nothing — and the disk is not asked about it.
    const swallowed = 'C:\\proj" --port 8080';
    f = run({ '--model': densePath, '--mmproj': swallowed }, dense);
    const quoteFinding = f.find((x) => x.code === 'path-has-quote');
    assert(quoteFinding && quoteFinding.severity === 'warn', `a path with a double quote in it is named: ${JSON.stringify(f)}`);
    assert(quoteFinding.message.includes(swallowed) && /closing quote/.test(quoteFinding.message) && quoteFinding.message.includes('\\\\"'),
      `the warning shows the value, says the closing quote was taken, and shows the spelling that works: ${quoteFinding.message}`);
    assert(!has(f, 'path-missing') && !has(f, 'path-is-folder'), `…and it is not also "missing": ${JSON.stringify(f)}`);
    f = run({ '--model': densePath, '--lora': [densePath, swallowed] }, dense);
    assert(has(f, 'path-has-quote', 'warn') && !has(f, 'path-missing'), `…inside a repeated flag too: ${JSON.stringify(f)}`);
    ok('a path that swallowed its closing quote is named, with the spelling that works');

    // Overlay rule: quantized V-cache without flash attention → warn.
    // --flash-attn defaults to auto (satisfies), so force it off:
    f = run({ '--model': densePath, '--cache-type-v': 'q8_0', '--flash-attn': 'off' }, dense);
    assert(has(f, 'kv-quant-v-needs-flash-attn', 'warn'), `overlay rule did not fire: ${JSON.stringify(f)}`);
    // With flash-attn on (or default auto): no fire.
    f = run({ '--model': densePath, '--cache-type-v': 'q8_0', '--flash-attn': 'on' }, dense);
    assert(!has(f, 'kv-quant-v-needs-flash-attn'), 'overlay rule fired despite -fa on');
    f = run({ '--model': densePath, '--cache-type-v': 'q8_0' }, dense);
    assert(!has(f, 'kv-quant-v-needs-flash-attn'), 'overlay rule fired despite default auto');
    ok('overlay rule fires correctly');

    // Overlay rules are EDITABLE WITHOUT REBUILD: rewrite the userData copy with
    // a custom rule and confirm the engine picks it up.
    const userOverlayPath = paths.overlayPath();
    const edited = JSON.parse(fs.readFileSync(userOverlayPath, 'utf8'));
    edited.rules.push({
      id: 'smoke-custom-rule',
      if: { flag: '--temp', equals: '9.9' },
      requires: { flag: '--top-k', equals: '1' },
      severity: 'warn',
      message: 'smoke custom rule fired',
    });
    fs.writeFileSync(userOverlayPath, JSON.stringify(edited));
    const { overlay: overlay2 } = overlayMod.loadOverlay({ force: true });
    f = validate({
      args: { '--model': densePath, '--temp': '9.9' }, meta: dense, registryFlags: flags,
      overlay: overlay2, buildNumber: build.build_number, vramTotalMb: 16302,
    });
    assert(has(f, 'smoke-custom-rule', 'warn'), 'edited overlay rule not picked up without rebuild');
    ok('overlay rule editable without rebuild');

    // --- retired stubs + speculative decoding (2026-07-27) --------------------
    // A flag that is IN --help but retired exits at arg parse, so the
    // flag-not-in-build rule can never see it. Registry defs are synthesized
    // here so the gate holds on any build, new or old.
    const stubFlags = [
      ...flags,
      { name: '--draft-max', aliases: ['--draft', '--draft-n', '--draft-max'], valueType: 'int',
        helpText: 'the argument has been removed. use --spec-draft-n-max or --spec-ngram-mod-n-max',
        removed: true, removedUse: '--spec-draft-n-max or --spec-ngram-mod-n-max' },
      { name: '--spec-type', aliases: ['--spec-type'], valueType: 'enum',
        enumValues: ['none', 'draft-simple', 'draft-eagle3', 'draft-mtp'], helpText: '' },
    ];
    // The draft-model flag's CANONICAL name is build-dependent — b10152 prints
    // `--spec-draft-model, -md, --model-draft` and Sindri canonicalizes to the
    // last long alias (--model-draft), while older builds print it the other way
    // round. Discover it exactly as validation does; asserting a name here would
    // be the hardcoding AD-1 exists to prevent (this gate caught that mistake).
    if (!stubFlags.some((sf) => (sf.aliases || []).includes('--model-draft'))) {
      stubFlags.push({ name: '--model-draft', aliases: ['--spec-draft-model', '-md', '--model-draft'],
        valueType: 'path', helpText: '' });
    }
    const draftFlag = stubFlags.find((sf) => (sf.aliases || []).includes('--model-draft')).name;
    const runSpec = (args, m) => validate({
      args: { '--model': densePath, ...args }, meta: m, registryFlags: stubFlags,
      overlay, buildNumber: build.build_number, vramTotalMb: 16302,
    });

    f = runSpec({ '--draft-max': '4' }, dense);
    assert(has(f, 'flag-removed', 'block'), `retired stub not blocked: ${JSON.stringify(f)}`);
    assert(f.some((x) => x.code === 'flag-removed' && x.message.includes('--spec-draft-n-max')),
      'block message does not name the replacement llama.cpp suggests');
    assert(!has(f, 'flag-not-in-build'), 'a retired stub must not also read as missing from the build');
    ok('retired stub blocks, naming its replacement');

    // draft-mtp needs an in-model MTP head; without one llama-server exits at
    // load ("model doesn't contain MTP layers" — verified b10152, 2026-07-27).
    const mtpMeta = { ...dense, hasMtp: true, nextnPredictLayers: 1 };
    f = runSpec({ '--spec-type': 'draft-mtp' }, dense);
    assert(has(f, 'mtp-no-head', 'block'), `draft-mtp with no head anywhere not blocked: ${JSON.stringify(f)}`);
    f = runSpec({ '--spec-type': 'draft-mtp' }, mtpMeta);
    assert(!has(f, 'mtp-no-head'), 'draft-mtp blocked on a model that HAS an MTP head');
    assert(!has(f, 'draft-needs-model'), 'draft-mtp must not demand a separate draft model');
    ok('draft-mtp: blocked without a head, allowed with one, never asks for a draft model');

    // Shape 3 (field-found 2026-07-28): the head lives in the DRAFT file, not the
    // target. Gemma4's `gemma4-assistant` is 4 layers with its own
    // nextn_predict_layers, and target+assistant under draft-mtp measured 0.57
    // acceptance — so blocking on the TARGET's metadata alone forbids a config
    // that demonstrably works. The first version of this rule did exactly that.
    const assistantPath = makeTestGguf(path.join(dir, 'models', 'assistant-draft.gguf'), {
      arch: 'gemma4-assistant', layers: 4, embedding: 1024, nextnPredictLayers: 4,
    });
    const plainDraftPath = makeTestGguf(path.join(dir, 'models', 'plain-draft.gguf'), {
      arch: 'llama', layers: 8, embedding: 1024,
    });
    f = runSpec({ '--spec-type': 'draft-mtp', [draftFlag]: assistantPath }, dense);
    assert(!has(f, 'mtp-no-head'),
      `draft-mtp blocked despite the DRAFT model carrying the MTP head: ${JSON.stringify(f)}`);
    assert(!has(f, 'mtp-draft-no-head'), 'companion drafter wrongly warned about');
    // ...and a plain small model under draft-mtp is the honest warning case.
    f = runSpec({ '--spec-type': 'draft-mtp', [draftFlag]: plainDraftPath }, dense);
    assert(has(f, 'mtp-draft-no-head', 'warn'), 'a headless draft model under draft-mtp should warn');
    ok('draft-mtp accepts a companion drafter that carries the head (shape 3)');

    // Not a model at all (2026-08-22, sweep 318): the quantizer's imatrix
    // calibration file — a valid GGUF with no architecture — picked as the
    // drafter. getModelMeta is null for it, which is exactly why every pairing
    // rule above stayed silent; the file-level rules must speak instead.
    const imatrixPath = makeTestGguf(path.join(dir, 'models', 'finetune.imatrix.gguf'), { arch: null, generalType: 'imatrix' });
    f = runSpec({ '--spec-type': 'draft-mtp', [draftFlag]: imatrixPath }, dense);
    assert(has(f, 'draft-not-a-model', 'block'), `imatrix drafter not blocked: ${JSON.stringify(f)}`);
    assert(f.some((x) => x.code === 'draft-not-a-model' && /imatrix/.test(x.message) && /assistant/.test(x.message)),
      'draft-not-a-model message must say what the file is and what a drafter looks like');
    assert(!has(f, 'path-missing') && !has(f, 'mtp-draft-no-head'), `imatrix drafter: noise findings: ${JSON.stringify(f)}`);
    // llama-server loads the drafter at startup whether or not --spec-type is set.
    f = runSpec({ [draftFlag]: imatrixPath }, dense);
    assert(has(f, 'draft-not-a-model', 'block'), 'imatrix drafter without --spec-type slipped through');
    // A missing drafter is a guaranteed exit, not a path warning.
    f = runSpec({ '--spec-type': 'draft-mtp', [draftFlag]: path.join(dir, 'models', 'nope-draft.gguf') }, dense);
    assert(has(f, 'draft-missing', 'block') && !has(f, 'path-missing'), `missing drafter: ${JSON.stringify(f)}`);
    // The real companion drafter stays clean under the new rules.
    f = runSpec({ '--spec-type': 'draft-mtp', [draftFlag]: assistantPath }, dense);
    assert(!has(f, 'draft-not-a-model') && !has(f, 'draft-missing') && !has(f, 'draft-unreadable'),
      `assistant drafter tripped a file-level rule: ${JSON.stringify(f)}`);
    ok('draft file rules: imatrix file blocks (with or without --spec-type), missing file blocks, real drafter clean');

    // The inverse trap: a companion head driven as draft-simple loads, claims to
    // initialize, then 500s on the first request. Catch it pre-launch.
    f = runSpec({ '--spec-type': 'draft-simple', [draftFlag]: assistantPath }, dense);
    assert(has(f, 'assistant-wrong-mode', 'block'),
      `assistant drafter under draft-simple not blocked: ${JSON.stringify(f)}`);
    assert(f.some((x) => x.code === 'assistant-wrong-mode' && /draft-mtp/.test(x.message)),
      'block does not name draft-mtp as the fix');
    // A plain draft model under draft-simple is the normal case and must be silent.
    f = runSpec({ '--spec-type': 'draft-simple', [draftFlag]: plainDraftPath }, dense);
    assert(!has(f, 'assistant-wrong-mode'), 'ordinary draft-simple pairing wrongly blocked');
    ok('companion head under the wrong mode blocks, ordinary pairing does not');

    // draft-simple/eagle3 are the opposite shape: a separate model is required.
    f = runSpec({ '--spec-type': 'draft-simple' }, mtpMeta);
    assert(has(f, 'draft-needs-model', 'block'), 'draft-simple without a draft model not blocked');
    f = runSpec({ '--spec-type': 'draft-simple', [draftFlag]: densePath }, mtpMeta);
    assert(!has(f, 'draft-needs-model'), 'draft-simple still blocked with a draft model set');
    f = runSpec({ '--spec-type': 'draft-eagle3', [draftFlag]: densePath }, mtpMeta);
    assert(!has(f, 'draft-needs-model'), 'draft model not resolved via its alias set');
    ok(`draft-simple/eagle3 require a draft model (resolved by alias to ${draftFlag})`);

    // VRAM warn (huge ctx on a pretend-large model):
    f = validate({
      args: { '--model': densePath, '--ctx-size': '131072', '--parallel': '4' },
      meta: { ...dense, sizeBytes: 14 * 1024 * 1024 * 1024 },
      registryFlags: flags, overlay, buildNumber: build.build_number, vramTotalMb: 16302,
    });
    assert(f.some((x) => x.code.startsWith('vram-')), `VRAM warn missing: ${JSON.stringify(f)}`);
    ok('VRAM estimate warns loudly');

    // Said up front (3.5.3, review B7): a profile that
    // holds a network or device path launches, and its model is one a backup
    // refuses (backup-files.js collectBackupSet). The editor says so while
    // the value is being typed, by the refusal's own walk: every string of
    // the args and of the unrecognized bucket. A warning, never a block.
    //
    // From here to the end of the gate every fs function is guarded:
    // validation asks whether a path flag's file exists, and no run of this
    // leg — red, green or mutated — may look a host up.
    {
      const BS = String.fromCharCode(92);
      const w = (s) => s.split('|').join(BS); // '|' stands for one backslash: the real ones are easy to lose on the way into a file
      const isSep = (c) => c === BS || c === '/';
      const isNetSpelling = (p) => { const t = p.trim(); return (isSep(t[0]) && isSep(t[1])) || t.startsWith(w('|??|')); };
      const share = w('||m6-share.invalid|models|mmproj-M.gguf');
      const shareModel = w('||m6-share.invalid|models|M.gguf');
      const device = w('||.|pipe|m6-device');
      assert([92, 92, 109, 54].every((c, i) => share.charCodeAt(i) === c) && [share, shareModel, device].every(isNetSpelling),
        `the fixtures are not spelled as meant: ${JSON.stringify([share, shareModel, device])}`);
      const net = guardFs(isNetSpelling);
      const runU = (args, unrecognized) => validate({
        args, meta: dense, unrecognized, registryFlags: flags, overlay,
        buildNumber: build.build_number, vramTotalMb: 16302,
      });
      const notesOf = (found) => found.filter((x) => x.code === 'backup-network-path');
      const says = (n, s) => n.severity === 'warn' && n.message.includes(s) && /will not back up/.test(n.message) && /drive letter/.test(n.message);

      // A path flag on a share: said once, by name, and the launch is not stopped for it.
      f = runU({ '--model': densePath, '--mmproj': share });
      let n = notesOf(f);
      assert(n.length === 1 && says(n[0], share), `a projector on a share must warn once, name it and say what to do: ${JSON.stringify(f)}`);
      assert(!f.some((x) => x.severity === 'block'), `a share the user typed is theirs — nothing may block the launch for it: ${JSON.stringify(f)}`);
      assert(net.seen.some((x) => x.path === share), 'validation never asked the disk about the path flag — the guard this leg stands on was not exercised');
      // The model itself.
      f = runU({ '--model': shareModel });
      n = notesOf(f);
      assert(n.length === 1 && says(n[0], shareModel), `a model on a share: ${JSON.stringify(f)}`);
      // In the unrecognized bucket: a backup refuses for it, so the editor says it.
      f = runU({ '--model': densePath }, [{ tokens: ['--totally-future-flag', device], reason: 'unknown flag' }]);
      n = notesOf(f);
      assert(n.length === 1 && says(n[0], device), `a device path in the unrecognized bucket: ${JSON.stringify(f)}`);
      // And attached to its flag, where it is not at the start of the token.
      // The value starts at the FIRST "=": a second one inside the path must
      // not move where the reading begins.
      f = runU({ '--model': densePath }, [{ tokens: ['--totally-future-flag=' + device + '=x'], reason: 'unknown flag' }]);
      n = notesOf(f);
      assert(n.length === 1 && says(n[0], device + '=x'), `a device path attached to an unknown flag with "=": ${JSON.stringify(f)}`);
      // The rule is on the spelling (PRD §4.19): a value that only begins with
      // two slashes is one a backup refuses too, and the note says "begins".
      const rpName = (flags.find((x) => (x.aliases || []).includes('--reverse-prompt')) || { name: '--reverse-prompt' }).name;
      f = runU({ '--model': densePath, [rpName]: ['User:', '// END'] });
      n = notesOf(f);
      assert(n.length === 1 && says(n[0], '// END') && /begins/.test(n[0].message), `a value that begins with two slashes, in a repeated flag: ${JSON.stringify(f)}`);
      // This PC's drives, with or without a bucket: quiet.
      f = runU({ '--model': densePath, '--mmproj': path.join(dir, 'models', 'mmproj-here.gguf'), '--ctx-size': '4096' });
      assert(notesOf(f).length === 0, `a file on this PC must not be warned about: ${JSON.stringify(notesOf(f))}`);
      f = runU({ '--model': densePath }, [{ tokens: ['--totally-future-flag', 'C:/x/y.gguf'], reason: 'unknown flag' }]);
      assert(notesOf(f).length === 0, `an unknown flag with a path on this PC must not be warned about: ${JSON.stringify(notesOf(f))}`);
      assert(net.seen.every((x) => isNetSpelling(x.path)), `the guard answered for a path it was not meant to: ${JSON.stringify(net.seen)}`);
      ok('a profile that holds a network or device path warns that its model will not be backed up — args and bucket, never a block');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
