'use strict';
// H0 gate — chat template as an inspectable, overridable surface.
//
// What this proves, in the order the bug actually bit (tasks/lessons.md #18):
//   1. the template can be READ out of a GGUF at all — past the tokenizer
//      tables that parseGgufMeta's early exit stops before;
//   2. the DEAD-KNOB detector fires on a real merge's shape and stays quiet on
//      the real official shape (both templates are fixtures captured live, not
//      hand-written approximations — a simplified fixture is what let the first
//      probe of this bug "pass");
//   3. validation WARNS before launch, and goes quiet once an override is set;
//   4. the log patterns turn llama.cpp's own two-week-old warning into panel rows;
//   5. Sindri ships no template (3.5.5); one the user keeps in their own folder
//      is offered for its architecture, and the override round-trips to a path
//      that --chat-template-file can consume.

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf } = require('./_smoke-helpers');

setupSmokeEnv('H0');

// The two shapes that matter, reduced to their load-bearing lines. The full
// originals are inside the model files themselves (outdated) and in Google's
// Gemma 4 repositories (chat_template.jinja, obedient: rendered by llama-server
// with --reasoning off on 2026-12-16, no `<|think|>`).
const OUTDATED = [
  '{%- set enable_thinking = true -%}',
  '{%- if (enable_thinking is defined and enable_thinking) or messages[0][\'role\'] in [\'system\'] -%}',
  '    {{- \'<|turn>system\\n\' -}}',
  '    {%- if enable_thinking is defined and enable_thinking -%}',
  '        {{- \'<|think|>\' -}}',
  '    {%- endif -%}',
  '{%- endif -%}',
].join('\n');

const OBEDIENT = [
  '{%- if (enable_thinking is defined and enable_thinking) -%}',
  '    {{- \'<|turn>system\\n\' -}}',
  '    {%- if enable_thinking is defined and enable_thinking -%}',
  '        {{- \'<|think|>\\n\' -}}',
  '    {%- endif -%}',
  '{%- endif -%}',
].join('\n');

app.whenReady().then(async () => {
  const chatTemplate = require('../src/main/chat-template');
  const gguf = require('../src/main/gguf-meta');
  const { validate } = require('../src/main/validation');
  const { createLogParser } = require('../src/main/log-parser');

  const dir = path.join(app.getPath('userData'), 'models');

  // --- 1. read the template out of a GGUF, past the tokenizer tables ----------
  const badModel = makeTestGguf(path.join(dir, 'broken-ish.gguf'), {
    arch: 'gemma4', layers: 30, expertCount: 8, chatTemplate: OUTDATED,
  });
  const goodModel = makeTestGguf(path.join(dir, 'official-ish.gguf'), {
    arch: 'gemma4', layers: 30, expertCount: 8, chatTemplate: OBEDIENT,
  });
  assert(gguf.readChatTemplate(badModel) === OUTDATED, 'readChatTemplate did not return the embedded template');
  assert(gguf.readChatTemplate(goodModel) === OBEDIENT, 'readChatTemplate wrong on the obedient fixture');
  // The point of the separate walk: getModelMeta still works and still does NOT
  // carry the template into its cached blob (lessons #11/#16 — no stored
  // derivation to go stale).
  const meta = gguf.getModelMeta(badModel);
  assert(meta && meta.numLayers === 30, 'getModelMeta broke after the string-KV addition');
  assert(!('chatTemplate' in meta) && !JSON.stringify(meta).includes('enable_thinking'),
    'the chat template leaked into the CACHED metadata blob — that is the staleness trap');
  ok('1. template read from GGUF, absent from cached meta');

  // --- 2. the dead-knob detector ----------------------------------------------
  const bad = chatTemplate.analyze(OUTDATED);
  assert(bad.deadKnob, 'detector missed a constant-assigned gate that the template branches on');
  assert(bad.deadKnob.name === 'enable_thinking' && bad.deadKnob.value === true,
    `detector named the wrong gate: ${JSON.stringify(bad.deadKnob)}`);
  assert(bad.deadKnob.line === 1, `dead knob should be line 1, got ${bad.deadKnob.line}`);
  assert(bad.thinkMarkers.some((m) => m.includes('think')), 'think markers not captured');

  const good = chatTemplate.analyze(OBEDIENT);
  assert(!good.deadKnob, 'FALSE POSITIVE: the obedient template was flagged as a dead knob');
  assert(good.branchesOn.includes('enable_thinking'), 'obedient template should still branch on the gate');

  // A commented-out assignment is not an assignment.
  const commented = chatTemplate.analyze(`{# {%- set enable_thinking = true -%} #}\n${OBEDIENT}`);
  assert(!commented.deadKnob, 'a jinja-commented assignment was read as live');

  // A gate set inside an `if` is a choice the template makes, not a constant:
  // the flag still rules whenever the condition does not hold. The Qwen4
  // merges (2026-12) turn thinking off for one of their own message tags this
  // way, at line 3440; read as a constant, the page warned of a fault that was
  // not there and offered the cure for it (3.5.5).
  const CONDITIONAL = [
    '{#- a comment',
    '    of two lines -#}',
    '{%- if store.mode != "" -%}',
    '{%- set label %}a block set, closed by endset{% endset %}',
    '{%- if store.mode == "off" -%}',
    '{%- set enable_thinking=false -%}',
    '{%- endif %}',
    '{%- endif %}',
    '{%- if enable_thinking -%}<think>{%- endif -%}',
  ];
  assert(!chatTemplate.analyze(CONDITIONAL.join('\n')).deadKnob,
    'FALSE POSITIVE: a gate assigned inside an if was read as a constant');
  // The same line after the blocks have closed is the fault again, and the
  // number in the warning is the line in the file, comments counted.
  const after = chatTemplate.analyze([...CONDITIONAL.slice(0, 8), '{%- set enable_thinking=false -%}', CONDITIONAL[8]].join('\n')).deadKnob;
  assert(after && after.value === false && after.line === 9, `a constant after a closed if: ${JSON.stringify(after)}`);

  ok('2. dead-knob detector fires on the broken shape, silent on the obedient and the conditional one');

  // Sindri ships no template (2026-12-15, review C13). A fresh install is offered
  // none, whatever the model.
  const repo = path.join(__dirname, '..');
  assert(!fs.existsSync(path.join(repo, 'resources', 'chat-templates')), 'resources/chat-templates is back in the repository');
  assert(!/chat-templates/.test(fs.readFileSync(path.join(repo, 'electron-builder.yml'), 'utf8')), 'the installer ships chat-templates');
  assert(chatTemplate.listTemplates().length === 0, 'a fresh install lists a template it does not have');
  const fresh = chatTemplate.describe({ profileId: 1, modelPath: badModel, args: {} });
  assert(fresh.embeddedAnalysis.deadKnob && fresh.preset.template === null, `a fresh install offers a template: ${JSON.stringify(fresh.preset.template)}`);
  ok('2b. no template ships, and none is offered on a fresh install');

  // --- 3. validation warns before launch, and stops once overridden -----------
  const registryFlags = [
    { name: '--model', aliases: ['-m', '--model'], valueType: 'path' },
    { name: '--reasoning', aliases: ['-rea', '--reasoning'], valueType: 'enum' },
    { name: '--chat-template-file', aliases: ['--chat-template-file'], valueType: 'path' },
    { name: '--skip-chat-parsing', aliases: ['--skip-chat-parsing'], valueType: 'bool' },
  ];
  const findingsFor = (args) => validate({
    args, meta, registryFlags, overlay: { rules: [] }, buildNumber: 10223, vramTotalMb: null,
  });

  const warned = findingsFor({ '--model': badModel, '--reasoning': 'off' });
  const hit = warned.find((f) => f.code === 'template-overrides-reasoning');
  assert(hit, 'validation did not warn that --reasoning cannot take effect');
  assert(hit.severity === 'warn', 'the dead-knob finding must warn, never block — the config still runs');
  assert(hit.message.includes('--reasoning off'), 'the warning should quote what the user actually asked for');

  // With no template of the user's own, the cure is where Google publishes it.
  assert(/google\/gemma-4-26B-A4B-it/.test(hit.message) && /chat_template\.jinja/.test(hit.message) && !/under Chat Template/.test(hit.message),
    `a fresh install is pointed at a template Sindri does not have, or at none: ${hit.message}`);
  // One the user keeps in %APPDATA%\Sindri\chat-templates, named by its
  // index.json, is offered from there on. An entry without its file is not.
  const library = path.join(app.getPath('userData'), 'chat-templates');
  fs.mkdirSync(library, { recursive: true });
  const g4 = { path: path.join(library, 'gemma4-official.jinja') };
  fs.writeFileSync(g4.path, OBEDIENT);
  fs.writeFileSync(path.join(library, 'index.json'), JSON.stringify([
    { id: 'gone', file: 'gone.jinja', name: 'Gone', appliesTo: 'gemma4' },
    { id: 'gemma4-official', file: 'gemma4-official.jinja', name: 'Gemma 4', appliesTo: 'gemma4' },
  ]));
  assert(JSON.stringify(chatTemplate.listTemplates().map((t) => [t.id, t.path])) === JSON.stringify([['gemma4-official', g4.path]]), `the user's own folder: ${JSON.stringify(chatTemplate.listTemplates())}`);

  // What it says is about this model family (2026-12-16). The same fault in
  // another family's template gets no word of Gemma: not its symptom, and not
  // its template for a cure.
  const own = findingsFor({ '--model': badModel, '--reasoning': 'off' }).find((f) => f.code === 'template-overrides-reasoning');
  assert(/gemma-4/.test(own.message) && /under Chat Template/.test(own.message), `a gemma4 model is told what it does there and where the cure is: ${own.message}`);
  const hardQwen = makeTestGguf(path.join(dir, 'qwen-hardcoded.gguf'), {
    arch: 'qwen3', layers: 30, chatTemplate: '{%- set enable_thinking = true -%}\n{%- if enable_thinking -%}<think>{%- endif -%}',
  });
  const forQwen = validate({
    args: { '--model': hardQwen, '--reasoning': 'off' }, meta: gguf.getModelMeta(hardQwen), registryFlags, overlay: { rules: [] }, buildNumber: 10223, vramTotalMb: null,
  }).find((f) => f.code === 'template-overrides-reasoning');
  assert(forQwen && /--reasoning off/.test(forQwen.message) && /Fix: /.test(forQwen.message), `the fault itself is named for any model: ${forQwen && forQwen.message}`);
  assert(!/gemma|you have one/i.test(forQwen.message), `a qwen3 model is told about Gemma: ${forQwen.message}`);

  const quiet = findingsFor({ '--model': goodModel, '--reasoning': 'off' });
  assert(!quiet.find((f) => f.code === 'template-overrides-reasoning'),
    'FALSE POSITIVE: warned about a template that respects the flag');

  const overridden = findingsFor({
    '--model': badModel, '--reasoning': 'off', '--chat-template-file': g4.path,
  });
  assert(!overridden.find((f) => f.code === 'template-overrides-reasoning'),
    'still warned after an override was set — the user already answered this');

  const missing = findingsFor({
    '--model': badModel, '--chat-template-file': path.join(dir, 'nope.jinja'),
  });
  const miss = missing.find((f) => f.code === 'chat-template-missing');
  assert(miss && miss.severity === 'block', 'a missing --chat-template-file must BLOCK (llama-server exits)');
  ok('3. validation warns, stays quiet when correct, blocks a missing override');

  // --- 3b. thinking levels: block what the template PROVABLY rejects (2026-09-02)
  // The Qwen 3.8 shape, reduced to its load-bearing lines (captured live from
  // every Qwen 3.8 GGUF on the machine): a whitelist, a default, and a
  // raise_exception. On b10642, `--reasoning-effort high` against it starts a
  // healthy server that answers every chat request with HTTP 500.
  const QWEN38 = [
    '{%- if enable_thinking is undefined or enable_thinking is true %}',
    '    {%- set resolved_reasoning_effort = reasoning_effort|default(\'xhigh\') %}',
    '    {%- if resolved_reasoning_effort not in (\'xhigh\', \'medium\', \'low\') %}',
    '        {{- raise_exception(\'Unexpected reasoning effort \' ~ reasoning_effort ~ \'. Supported types are xhigh (default), medium, and low.\') }}',
    '    {%- endif %}',
    '{%- endif %}',
    '{{- \'<think>\\n\' }}',
  ].join('\n');
  const qa = chatTemplate.analyze(QWEN38);
  assert(qa.usesEffort && Array.isArray(qa.effortLevels) && qa.effortLevels.join(',') === 'xhigh,medium,low',
    `analyze did not extract the effort whitelist: ${JSON.stringify(qa.effortLevels)}`);
  assert(qa.effortDefault === 'xhigh', `analyze did not extract the effort default: ${qa.effortDefault}`);
  const oa = chatTemplate.analyze(OBEDIENT);
  assert(!oa.usesEffort && oa.effortLevels === null && oa.effortDefault === null,
    'a template that never reads reasoning_effort must yield no whitelist (nothing to block on)');

  const qwenModel = makeTestGguf(path.join(dir, 'qwen38-ish.gguf'), {
    arch: 'qwen3', layers: 30, chatTemplate: QWEN38,
  });
  const qwenMeta = gguf.getModelMeta(qwenModel);
  const effortRegistry = [
    ...registryFlags,
    { name: '--reasoning-effort', aliases: ['--reasoning-effort'], valueType: 'string', metavar: 'LEVEL', defaultValue: 'default' },
    { name: '--chat-template-kwargs', aliases: ['--chat-template-kwargs'], valueType: 'string', metavar: 'STRING' },
  ];
  const effortFindings = (args) => validate({
    args, meta: qwenMeta, registryFlags: effortRegistry, overlay: { rules: [] }, buildNumber: 10642, vramTotalMb: null,
  });
  const blocked = effortFindings({ '--model': qwenModel, '--reasoning-effort': 'high' });
  const eb = blocked.find((f) => f.code === 'reasoning-effort-unsupported');
  assert(eb && eb.severity === 'block', 'a level the template rejects must BLOCK (healthy server, every request 500s)');
  assert(/xhigh \/ medium \/ low/.test(eb.message) && /"high"/.test(eb.message),
    `the block must name the accepted levels and the offending value: ${eb.message}`);
  for (const okLevel of ['medium', 'low', 'xhigh', 'default', 'MEDIUM']) {
    const f = effortFindings({ '--model': qwenModel, '--reasoning-effort': okLevel });
    assert(!f.find((x) => x.code === 'reasoning-effort-unsupported'), `FALSE POSITIVE: blocked an accepted level "${okLevel}"`);
  }
  const viaKwargs = effortFindings({ '--model': qwenModel, '--chat-template-kwargs': '{"reasoning_effort":"max"}' });
  assert(viaKwargs.find((f) => f.code === 'reasoning-effort-unsupported' && /--chat-template-kwargs/.test(f.message)),
    'the same level smuggled in through --chat-template-kwargs must be caught too');
  const okKwargs = effortFindings({ '--model': qwenModel, '--chat-template-kwargs': '{"reasoning_effort":"low","enable_thinking":true}' });
  assert(!okKwargs.find((f) => f.code === 'reasoning-effort-unsupported' || f.code === 'bad-json'),
    'valid kwargs with an accepted level must pass');
  const badKwargs = effortFindings({ '--model': qwenModel, '--chat-template-kwargs': '{bad json' });
  assert(badKwargs.find((f) => f.code === 'bad-json' && f.severity === 'block' && /--chat-template-kwargs/.test(f.message)),
    'unparseable --chat-template-kwargs must BLOCK (llama-server exits while parsing args)');
  const arrKwargs = effortFindings({ '--model': qwenModel, '--chat-template-kwargs': '[1,2]' });
  assert(arrKwargs.find((f) => f.code === 'bad-json'), 'a JSON array is not a kwargs object');
  // The override template is what llama-server renders with: an override that
  // carries no whitelist takes the block away, and one that carries the Qwen
  // whitelist keeps it even on a model whose embedded template has none.
  const noWhitelist = path.join(dir, 'no-whitelist.jinja');
  fs.writeFileSync(noWhitelist, OBEDIENT + '\n{{ reasoning_effort }}', 'utf8');
  const overriddenAway = effortFindings({ '--model': qwenModel, '--reasoning-effort': 'high', '--chat-template-file': noWhitelist });
  assert(!overriddenAway.find((f) => f.code === 'reasoning-effort-unsupported'),
    'still blocked after an override with no whitelist — the override is what renders');
  const qwenOverride = path.join(dir, 'qwen-whitelist.jinja');
  fs.writeFileSync(qwenOverride, QWEN38, 'utf8');
  const overriddenIn = effortFindings({ '--model': goodModel, '--reasoning-effort': 'high', '--chat-template-file': qwenOverride });
  assert(overriddenIn.find((f) => f.code === 'reasoning-effort-unsupported'),
    'an override template WITH a whitelist must be judged, whatever the model embeds');
  const plainModel = effortFindings({ '--model': goodModel, '--reasoning-effort': 'high' });
  assert(!plainModel.find((f) => f.code === 'reasoning-effort-unsupported'),
    'a template with no whitelist must never block — only what it provably rejects');
  ok('3b. thinking level: whitelist + default extracted; rejected levels block (flag and kwargs), accepted pass, bad kwargs JSON blocks, override decides');

  // --- 4. the log lines become panel rows -------------------------------------
  // Real captured lines from run-886.log / run-888.log.
  const events = [];
  const parser = createLogParser({ onEvent: (ev) => events.push(ev) });
  parser.push([
    '0.11.306.317 W common_chat_try_specialized_template: detected an outdated gemma4 chat template, applying compatibility workarounds. Consider updating to the official template.',
    "0.11.311.799 I srv          init: init: chat template, example_format: '<|turn>system",
    '<|think|>You are a helpful assistant<turn|>',
    '0.03.518.305 I srv          init: init: chat template, thinking = 0',
    '',
  ].join('\n'), 'stderr');
  parser.flush();

  const outdated = events.find((e) => e.id === 'tmpl_outdated');
  assert(outdated, 'the outdated-template warning produced no panel row');
  assert(outdated.family === 'gemma4' && outdated.warn === true, 'outdated row lost its family/warn flag');
  const thinking = events.find((e) => e.id === 'tmpl_thinking');
  assert(thinking && thinking.thinking === 0, 'the resolved thinking state produced no row');
  const opened = events.find((e) => e.id === 'tmpl_think_open');
  assert(opened && opened.warn === true, 'the rendered think-channel opener produced no row');
  // The whole point: these two rows disagree, and that disagreement IS the bug.
  assert(thinking.thinking === 0 && !!opened,
    'panel must be able to show "thinking OFF" next to a prompt that opens a think channel');
  ok('4. llama.cpp\'s own warning, the resolved state, and the contradiction all become rows');

  // --- 5. override round-trip --------------------------------------------------
  const savedPath = chatTemplate.saveOverride(4242, OBEDIENT);
  assert(fs.existsSync(savedPath), 'saveOverride wrote nothing');
  assert(fs.readFileSync(savedPath, 'utf8') === OBEDIENT, 'override round-trip lost content');
  const d = chatTemplate.describe({
    profileId: 4242, modelPath: badModel, args: { '--chat-template-file': savedPath },
  });
  assert(d.isOverridden && d.overrideText === OBEDIENT, 'describe did not report the override in force');
  assert(d.embeddedAnalysis.deadKnob, 'describe lost the embedded template diagnosis');
  assert(!d.effectiveAnalysis.deadKnob, 'describe judged the EMBEDDED template as effective — wrong one');
  assert(chatTemplate.deleteOverride(4242) && !fs.existsSync(savedPath), 'deleteOverride left the file behind');

  const d2 = chatTemplate.describe({ profileId: 1, modelPath: badModel, args: { '--chat-template-file': path.join(dir, 'gone.jinja') } });
  assert(d2.overrideMissing === true, 'describe did not flag a missing override file');
  ok('5. override saves, describes, and clears');

  // The template on offer is one for this model's architecture, or none. Until
  // 3.5.5 the page offered the Gemma 4 one whatever the model was, and three
  // Qwen4 profiles were run for days with Gemma's turn markers.
  assert(d.preset.template && d.preset.template.appliesTo === 'gemma4', `a gemma4 model is offered the gemma4 template: ${JSON.stringify(d.preset.template)}`);
  const other = chatTemplate.describe({ profileId: 1, modelPath: qwenModel, args: {} });
  assert(other.architecture === 'qwen3' && d.architecture === 'gemma4', `the page is told which family it is speaking of: ${other.architecture}, ${d.architecture}`);
  assert(other.preset.template === null, `a qwen3 model was offered "${other.preset.template && other.preset.template.name}"`);
  ok('5b. a template is offered only to the architecture it is for');

  // --- 6. the flags actually reach the process --------------------------------
  // "A visible control needs one test that FLIPS it and asserts the emitted
  //  output changed" (lessons #9). A template override that never makes it into
  //  argv is precisely the class of bug this whole milestone exists to fix.
  const { buildArgv } = require('../src/main/supervisor');
  const preset = {
    args_json: JSON.stringify({
      '--model': badModel, '--chat-template-file': g4.path,
      '--reasoning': 'off', '--skip-chat-parsing': true,
    }),
    order_json: null, unrecognized_json: '[]',
  };
  const argv = buildArgv(preset, registryFlags.map(
    (f) => ({ ...f, valueType: f.valueType === 'bool' ? 'flag' : f.valueType, negativeAliases: [] })), 51000);
  const at = (flag) => argv.indexOf(flag);
  assert(at('--chat-template-file') >= 0, '--chat-template-file never reached the spawn argv');
  assert(argv[at('--chat-template-file') + 1] === g4.path, 'the override path was not passed as its value');
  assert(argv[at('--reasoning') + 1] === 'off', '--reasoning off did not reach the argv');
  assert(at('--skip-chat-parsing') >= 0, '--skip-chat-parsing did not reach the argv');

  // And the negative: drop the override, the flag disappears. (A test that only
  // ever sees the flag present cannot tell "emitted" from "hardcoded".)
  const bare = buildArgv({ args_json: JSON.stringify({ '--model': badModel }), order_json: null, unrecognized_json: '[]' },
    registryFlags, 51000);
  assert(bare.indexOf('--chat-template-file') === -1, 'the template flag is emitted even when unset');
  ok('6. the three preset flags reach the spawn argv, and vanish when unset');

  // Repeated flags (2026-09-02): one `name value` per occurrence, in order, and
  // a real newline character passes through the argv untouched.
  const repFlags = [
    { name: '--model', aliases: ['--model'], valueType: 'path', nValues: 1, negativeAliases: [] },
    { name: '--dry-sequence-breaker', aliases: ['--dry-sequence-breaker'], valueType: 'string', nValues: 1, negativeAliases: [] },
  ];
  const repArgv = buildArgv({ args_json: JSON.stringify({ '--model': badModel, '--dry-sequence-breaker': ['\n', ':', 'a b'] }),
    order_json: null, unrecognized_json: '[]' }, repFlags, 51000);
  const b0 = repArgv.indexOf('--dry-sequence-breaker');
  assert(b0 >= 0 && repArgv[b0 + 1] === '\n' && repArgv[b0 + 2] === '--dry-sequence-breaker' && repArgv[b0 + 3] === ':'
    && repArgv[b0 + 4] === '--dry-sequence-breaker' && repArgv[b0 + 5] === 'a b',
    `repeated flag did not reach the argv per occurrence: ${JSON.stringify(repArgv)}`);
  ok('7. a repeated flag reaches the spawn argv once per occurrence (newline intact)');

  pass();
}).catch((e) => fail((e && e.stack) || String(e)));
