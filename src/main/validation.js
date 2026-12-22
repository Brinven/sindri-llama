'use strict';
// Validation engine (M6). Cross-field rules evaluated live, before launch.
// Two severities: 'block' and 'warn' (PRD §4.7).
//
// Compiled rules = the stable, physics-level ones. Version-sensitive rules
// (flash-attn × KV-quant) live in the OVERLAY as declarative JSON, never here.
//
// Shape (2026-09-05): `validate` builds one context `v` and runs CHECKS in
// order; each check decides ONE thing and reports through `v.add`. The order
// of the list is the order of the findings, which the renderer relies on.

const fs = require('node:fs');
const path = require('node:path');
const { estimateWithObservations } = require('./kv-observations');
const { findDraftFlag, DRAFT_MODEL_ALIAS } = require('./shared/draft-flag.js');
const { isEmbeddingArgs, isEmbeddingModel, EMBEDDING_FLAGS } = require('./shared/serving.js');
const { SHARD_RE } = require('./shared/model-names.js');
const { networkPathInProfile } = require('./shared/network-path.js');

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Declarative overlay-rule conditions. Unset flags fall back to the build's
// default value from the registry, so "--flash-attn default auto" satisfies
// an {in: ["on","auto"]} requirement without being typed.
function evalCond(cond, args, registryByName) {
  if (!cond || !cond.flag) return false;
  const def = registryByName.get(cond.flag);
  let v = args[cond.flag];
  if (v === undefined && def) v = def.defaultValue == null ? undefined : def.defaultValue;
  if (cond.isSet !== undefined) return cond.isSet ? v !== undefined : v === undefined;
  if (v === undefined) return false;
  const s = String(v).toLowerCase();
  if (cond.equals !== undefined) return s === String(cond.equals).toLowerCase();
  if (cond.in) return cond.in.map((x) => String(x).toLowerCase()).includes(s);
  if (cond.notIn) return !cond.notIn.map((x) => String(x).toLowerCase()).includes(s);
  // Numeric comparisons (overlay v9, 2026-10-07): a value that is not a
  // number satisfies neither.
  if (cond.gte !== undefined) return Number.isFinite(Number(v)) && Number(v) >= Number(cond.gte);
  if (cond.lt !== undefined) return Number.isFinite(Number(v)) && Number(v) < Number(cond.lt);
  return false;
}

// A rule's optional `model` clause (overlay v9): { architecture: [...] } limits
// it to models whose GGUF says so. Unreadable metadata matches nothing — a
// rule about a model family never fires on a model Sindri cannot identify.
function modelMatches(want, meta) {
  if (!want) return true;
  if (!meta) return false;
  if (Array.isArray(want.architecture)) {
    const arch = String(meta.architecture || '').toLowerCase();
    if (!want.architecture.map((a) => String(a).toLowerCase()).includes(arch)) return false;
  }
  return true;
}

// `subject` says what a finding is ABOUT so the renderer can group without
// regexing codes: 'draft-file' = the --model-draft file itself (missing,
// a folder, not a model, unreadable), 'draft-pairing' = mode/model pairing.
function subjectOf(code) {
  if (/^draft-(missing|is-folder|not-a-model|unreadable)$/.test(code)) return 'draft-file';
  if (code.startsWith('draft-') || code.startsWith('mtp-') || code === 'assistant-wrong-mode') return 'draft-pairing';
  return null;
}

// --- the draft flag, resolved once ------------------------------------------
// Canonical name is --model-draft on b10152 AND older builds (Sindri
// canonicalizes to the last long alias); resolve via the registry regardless.
function resolveDraft(args, registryFlags) {
  const draftDef = findDraftFlag(registryFlags);
  const draftPath = draftDef && args[draftDef.name] != null ? String(args[draftDef.name]).trim() : '';
  const draftSet = !!draftPath;
  const draftName = draftDef ? draftDef.name : DRAFT_MODEL_ALIAS;
  let draftMeta = null;
  if (draftSet) {
    try { draftMeta = require('./gguf-meta').getModelMeta(draftPath); } catch { /* unreadable: the rules below say so */ }
  }
  return { draftDef, draftPath, draftSet, draftName, draftMeta };
}

// --- checks, in the order they run -------------------------------------------

// -ub > -b  → block
function checkBatchSizes(v) {
  const b = num(v.args['--batch-size']);
  const ub = num(v.args['--ubatch-size']);
  if (b != null && ub != null && ub > b) {
    v.add('block', 'ub-gt-b', `-ub ${ub} exceeds -b ${b}: physical batch cannot exceed logical batch.`);
  }
}

// Model file present → block if missing
function checkModelFile(v) {
  if (!v.modelPath) {
    v.add('block', 'no-model', 'No model file set (-m).');
  } else if (!fs.existsSync(String(v.modelPath))) {
    v.add('block', 'model-missing', `Model file not found: ${v.modelPath}`);
  } else if (v.meta && Array.isArray(v.meta.missingParts) && v.meta.missingParts.length) {
    // A split model with a part not beside it (3.3.2): llama-server exits with
    // "failed to load GGUF split from …" (b13042, 2026-12-07). Qwen4's part 2
    // is its n-gram table, which some repos ship once in ngram/.
    const ks = v.meta.missingParts;
    const m = String(v.modelPath).match(SHARD_RE);
    const nameOf = (k) => (m ? path.basename(String(v.modelPath).replace(SHARD_RE, `-${String(k).padStart(5, '0')}-of-${m[2]}$3`)) : `part ${k}`);
    const n = v.meta.splitCount || (m ? parseInt(m[2], 10) : ks.length + 1);
    v.add('block', 'model-part-missing', ks.length === 1
      ? `This model is split into ${n} parts and part ${ks[0]} (${nameOf(ks[0])}) is not beside it. If part ${ks[0]} is an n-gram table, pair one on the Models page.`
      : `This model is split into ${n} parts and parts ${ks.join(', ')} (${ks.map(nameOf).join(', ')}) are not beside it.`);
  }
}

// Knobs judged against the model's own geometry: all warnings, never blocks.
function checkModelGeometry(v) {
  const { args, meta } = v;
  if (!meta) return;
  const layers = num(meta.numLayers);
  // -ngl > block_count + 1 → warn (meaningless, not fatal)
  const ngl = num(args['--n-gpu-layers']);
  if (ngl != null && layers != null && ngl > layers + 1) {
    v.add('warn', 'ngl-over', `-ngl ${ngl} exceeds this model's ${layers + 1} offloadable units; llama.cpp clamps it (99 as "all" is idiomatic and fine).`);
  }
  // --n-cpu-moe checks
  const ncmoe = num(args['--n-cpu-moe']);
  const isMoE = meta.expertCount != null && meta.expertCount > 1;
  if (ncmoe != null && !isMoE) {
    v.add('warn', 'ncmoe-dense', `--n-cpu-moe is set but this model has no MoE experts — the flag does nothing here.`);
  }
  if (ncmoe != null && isMoE && layers != null && ncmoe > layers) {
    v.add('warn', 'ncmoe-over', `--n-cpu-moe ${ncmoe} exceeds the model's ${layers} layers; llama.cpp clamps it.`);
  }
  // -c > trained context → warn, never block (RoPE scaling is legitimate)
  const ctx = num(args['--ctx-size']);
  if (ctx != null && meta.trainedCtx && ctx > meta.trainedCtx) {
    v.add('warn', 'ctx-over-trained', `-c ${ctx} exceeds the model's trained context (${meta.trainedCtx}). Legitimate with RoPE scaling; quality beyond trained length is model-dependent.`);
  }
}

// Embedding models and the embedding flag (2026-10-07, live on b11482).
// Both findings are warnings: the server starts either way.
function checkEmbedding(v) {
  const { args, meta } = v;
  const def = v.registryFlags.find((f) => !f.removed && (f.aliases || []).some((a) => EMBEDDING_FLAGS.includes(a)));
  const flagName = def ? def.name : EMBEDDING_FLAGS[0];
  const on = isEmbeddingArgs(args);
  // The model is an embedder and the flag is off: llama-server comes up
  // healthy and can do nothing — /v1/embeddings is HTTP 501 "This server does
  // not support embeddings", and chat is HTTP 500 because the model cannot
  // generate.
  if (isEmbeddingModel(meta) && !on) {
    v.add('warn', 'embedding-model-no-flag', `This is an embedding model, but ${flagName} is not set. llama-server will start and then refuse every request: embeddings with HTTP 501, chat with HTTP 500. Turn on "Embedding server".`);
  }
  // The input limit is the micro-batch, not the context: the whole text is
  // processed in one ubatch, so a text longer than -ub is HTTP 500 "input is
  // too large to process" whatever -c says.
  if (on || isEmbeddingModel(meta)) {
    const ubDef = v.registryByName.get('--ubatch-size');
    const ub = num(args['--ubatch-size']) != null ? num(args['--ubatch-size']) : (ubDef && num(ubDef.defaultValue) != null ? num(ubDef.defaultValue) : 512);
    const ctx = num(args['--ctx-size']);
    if (ctx != null && ctx > ub) {
      v.add('warn', 'embedding-input-cap', `An embedding input can be at most --ubatch-size tokens (${ub} here), not -c ${ctx}: a longer text is refused with HTTP 500 "input is too large to process". Context costs an embedding model nothing and buys nothing; to accept longer texts raise --ubatch-size and --batch-size together, which does cost VRAM.`);
    }
  }
}

// Flags not present in the selected build → block
function checkFlagsInBuild(v) {
  for (const name of Object.keys(v.args)) {
    if (!v.registryByName.has(name)) {
      v.add('block', 'flag-not-in-build', `${name} is not a flag in the selected llama.cpp build (b${v.buildNumber ?? '?'}).`);
    }
  }
}

// A number with something stuck to it → block (3.5.6). llama-server reads the
// front of it and drops the rest without a word: `-c 316,416` came up healthy
// with 512 tokens, and sweep 924 measured that (2026-12-17). Asked of b13359:
// `64k`, `12x` and `--temp 0,8` start the same way. A value that is no number at
// all is left alone: `auto` and `all` are values of -ngl, and `abc` ends at arg
// parse with a message of its own. The registry goes by the help text, and calls
// a flag `int` when help gives no default: --rope-freq-scale is one, and takes
// 1e-1. Those are read as a float here, and a point passes on any of them.
const NUMBER = { int: /^[+-]?(\d+\.?\d*|\.\d+)/, float: /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i };
function checkCutNumbers(v) {
  for (const [name, value] of Object.entries(v.args)) {
    const def = v.registryByName.get(name);
    if (!def || !NUMBER[def.valueType]) continue;
    const type = def.defaultValue == null ? 'float' : def.valueType;
    for (const one of [value].flat(Infinity)) {
      const text = String(one).trim();
      const read = text.match(NUMBER[type]);
      if (!read || read[0] === text) continue;
      const write = /^\d{1,3}(,\d{3})+$/.test(text) && type === 'int' ? `Write ${text.replaceAll(',', '')}.`
        : /^[+-]?\d+,\d+$/.test(text) && type === 'float' ? `Write ${text.replace(',', '.')}.`
          : 'Write the whole number, digits only.';
      v.add('block', 'number-cut-short', `${name} is "${text}", which llama-server would read as ${read[0]} and start, dropping the rest without a word. ${write}`);
    }
  }
}

// Present in --help but retired: llama.cpp keeps a stub whose help text says
// "the argument has been removed", then exits at ARG PARSE if you pass it.
// The rule above cannot catch these — they ARE in the build. Found 2026-07-27
// when b10152 retired --draft-max while Sindri's overlay still rendered it as
// a control, i.e. a curated knob that guaranteed a launch failure.
function checkRemovedFlags(v) {
  for (const name of Object.keys(v.args)) {
    const def = v.registryByName.get(name);
    if (!def || !def.removed) continue;
    v.add('block', 'flag-removed',
      `${name} still appears in b${v.buildNumber ?? '?'}'s --help but has been REMOVED — llama-server exits immediately when it is passed.` +
      (def.removedUse ? ` Use ${def.removedUse} instead.` : ''));
  }
}

// Present in --help and still working, but marked DEPRECATED there ("in favor
// of `--load-mode`" — the registry reads the note the way it reads removed
// stubs). llama-server honours the flag and logs "W DEPRECATED:" at startup,
// so this warns and names the replacement. One finding for all of them: a
// profile with --mmap AND --mlock gets one line, not two (2026-09-06, when 57
// of 82 profiles carried that pair).
function checkDeprecatedFlags(v) {
  const hits = [];
  for (const name of Object.keys(v.args)) {
    const def = v.registryByName.get(name);
    if (!def || !def.deprecated || v.args[name] === undefined) continue;
    // A `flag`-type toggle stored false emits nothing (generateArgs): not passed.
    if (def.valueType === 'flag' && !v.args[name]) continue;
    hits.push(def.deprecatedFor ? `${name} → ${def.deprecatedFor}` : name);
  }
  if (!hits.length) return;
  v.add('warn', 'flag-deprecated',
    `Deprecated in b${v.buildNumber ?? '?'}'s --help (still accepted, warned about at startup): ${hits.join(', ')}. ` +
    'The Profiles list has a one-click convert for every profile that still passes them.');
}

// --- speculative decoding (all verified live against b10152, 2026-07-27/28) -
// THREE working shapes, not two — the third cost a field report:
//   1. in-model MTP head      draft-mtp, no draft model   (Qwen3.5/3.6 MTP builds)
//   2. separate standalone LM draft-simple + draft model  (ordinary small sibling)
//   3. companion MTP/assistant head  draft-mtp + draft model
//      (Gemma4's `gemma4-assistant`: 4 layers, 0.33 GB, its OWN
//       nextn_predict_layers — the head lives in the DRAFT file, not the target)
// So "draft-mtp" does not imply "the target must have the head"; it means an
// MTP head has to exist SOMEWHERE. Reading only the target's metadata blocked
// a configuration that measurably works (0.57 acceptance).

// The draft file itself, whatever --spec-type says: llama-server loads it at
// startup whenever it is set and exits if it cannot. Two guaranteed failures
// the pairing rules below cannot see, because they test `draftMeta && …` and
// a file that is not a model has no meta (2026-08-22, sweep 318: an imatrix
// calibration file — a valid GGUF with no architecture and no weights —
// picked as the drafter; llama-server: `unknown model architecture: ''`).
function checkDraftFile(v) {
  const { draftSet, draftPath, draftName, draftMeta } = v.draft;
  if (!draftSet) return;
  const ggufMeta = require('./gguf-meta');
  const draftFile = draftPath.split(/[\\/]/).pop();
  if (!fs.existsSync(draftPath)) {
    v.add('block', 'draft-missing', `Draft model file not found: ${draftPath} — llama-server loads the drafter at startup and exits when it cannot.`);
  } else if (fs.statSync(draftPath).isDirectory()) {
    v.add('block', 'draft-is-folder', `${draftName} points at a FOLDER — llama-server needs the drafter .gguf file itself.`);
  } else if (!draftMeta) {
    const probe = ggufMeta.probeGgufKind(draftPath);
    if (probe.readable && !probe.isModel) {
      v.add('block', 'draft-not-a-model',
        `${ggufMeta.describeNonModel(probe, draftFile)} Speculative decoding needs a real draft MODEL — for Gemma4 that is the *-assistant GGUF (architecture gemma4-assistant, ~4 layers, its own MTP head); Qwen MTP builds carry the head inside the target and need no ${draftName} at all.`);
    } else {
      v.add('warn', 'draft-unreadable',
        `${draftName}: Sindri could not read ${draftFile} as a model GGUF${probe.error ? ` (${probe.error})` : ''} — llama-server will most likely refuse it at load.`);
    }
  }
}

// The mode/model pairing: what --spec-type asks for versus what the target and
// the drafter can provide.
function checkSpecType(v) {
  const { args, meta } = v;
  const { draftSet, draftName, draftMeta } = v.draft;
  const specDef = v.registryByName.get('--spec-type');
  if (!specDef || args['--spec-type'] === undefined) return;
  const modes = String(args['--spec-type']).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  if (modes.includes('draft-mtp')) {
    const targetHead = !!(meta && meta.hasMtp);
    const draftHead = !!(draftMeta && draftMeta.hasMtp);
    if (!targetHead && !draftSet && meta) {
      v.add('block', 'mtp-no-head',
        `draft-mtp drafts from a multi-token-prediction head, and neither this model nor a draft model provides one — llama-server exits at load with "model doesn't contain MTP layers". Either use a model whose GGUF carries an MTP head (Qwen3.5/3.6 MTP builds), or set ${draftName} to a companion assistant/MTP drafter.`);
    } else if (!targetHead && draftSet && draftMeta && !draftHead) {
      v.add('warn', 'mtp-draft-no-head',
        `draft-mtp is set, but neither this model nor the draft model carries an MTP head — llama-server will most likely fail to create the MTP context. A companion drafter (e.g. Gemma4's *-assistant) has its own nextn_predict_layers; a plain small model does not, and wants draft-simple instead.`);
    }
  }

  for (const m of modes) {
    if ((m === 'draft-simple' || m === 'draft-eagle3' || m === 'draft-dflash') && !draftSet) {
      v.add('block', 'draft-needs-model',
        `--spec-type ${m} drafts with a SEPARATE model, but no draft model is set. Point ${draftName} at a small model from the same family, or use draft-mtp if an MTP head is available.`);
    }
  }

  // A companion head driven in the wrong mode. Observed live: Gemma4's
  // assistant drafter under draft-simple LOADS, reports "speculative decoding
  // context initialized", then 500s on the FIRST request with "failed to
  // process speculative batch". Under draft-eagle3 it is worse — llama.cpp
  // logs "draft model is not eagle3", silently DISABLES speculation, and
  // serves normally, so it looks like it worked. draft-dflash aborts on a
  // GGML_ASSERT. Catch it before launch instead.
  if (draftMeta && draftMeta.hasMtp && !modes.includes('draft-mtp') && modes.some((m) => m !== 'none')) {
    v.add('block', 'assistant-wrong-mode',
      `The draft model has its own MTP head (${draftMeta.architecture || 'companion drafter'}, nextn_predict_layers=${draftMeta.nextnPredictLayers}), which means it must be driven as --spec-type draft-mtp. Under ${modes.join(',')} llama-server either fails on the first request or silently runs with speculation disabled.`);
  }
}

// --- chat template ------------------------------------------------------------
// Three checks share one template context and ONE try/catch: the advisor must
// never block a launch, so an unreadable template skips all of them, and an
// exception in the dead-knob analysis skips the reasoning-effort check exactly
// as it did when the three sat in one block.

// Which template llama-server will render with, and whether the user has
// already overridden the model's own.
function templateContext(v, chatTemplate) {
  const { args, modelPath } = v;
  chatTemplate.setGatesFromOverlay(v.overlay);
  const tmplFileFlag = v.registryFlags.find((f) => (f.aliases || []).includes('--chat-template-file'));
  const tmplFileName = tmplFileFlag ? tmplFileFlag.name : '--chat-template-file';
  const overrideSet = args[tmplFileName] !== undefined && String(args[tmplFileName] || '').trim() !== '';
  const embedded = modelPath && fs.existsSync(String(modelPath))
    ? require('./gguf-meta').readChatTemplate(String(modelPath)) : null;
  return { tmplFileName, overrideSet, embedded };
}

function checkTemplateOverrideFile(v, t) {
  if (t.overrideSet && !fs.existsSync(String(v.args[t.tmplFileName]))) {
    v.add('block', 'chat-template-missing',
      `${t.tmplFileName} points at a file that does not exist: ${v.args[t.tmplFileName]} — llama-server exits at startup.`);
  }
}

// A control that cannot take effect (H0, 2026-08-02). Some Gemma 4 merges
// hardcode `{%- set enable_thinking = true -%}` on line 1 and then branch on
// it, so llama.cpp resolves `thinking = 0` from --reasoning and renders
// `<|think|>` anyway. The model thinks in-band forever and never ends its
// turn: 597 lines against a 225-word ceiling. Catch it before launch, because
// after launch it looks like a model-quality problem, not a config one.
// (tasks/lessons.md #18 — a knob that does nothing, because of the data.)
// Only judge the EMBEDDED template when nothing overrides it: an override is
// the user having already answered this.
function checkTemplateDeadKnob(v, t, chatTemplate) {
  if (t.overrideSet || !t.embedded) return;
  const a = chatTemplate.analyze(t.embedded);
  if (!(a && a.deadKnob)) return;
  const reasoningSet = ['--reasoning', '--reasoning-budget']
    .filter((n) => v.args[n] !== undefined)
    .map((n) => `${n} ${v.args[n]}`);
  const asks = reasoningSet.length ? reasoningSet.join(' / ') : '--reasoning';
  // What it looks like and what cures it was measured on Gemma 4 merges. Said
  // of another family it is wrong advice (3.5.5: it was said of Qwen4 merges).
  const gemma4 = !!v.meta && v.meta.architecture === 'gemma4';
  let cure = '— one written for this model, never another family\'s: the model this one was made from usually has it.';
  if (gemma4) {
    cure = chatTemplate.templateFor('gemma4')
      ? '— you have one under Chat Template.'
      : '— Google publishes a current one as chat_template.jinja (huggingface.co/google/gemma-4-26B-A4B-it). Save the file and pick it there.';
  }
  v.add('warn', 'template-overrides-reasoning',
    `This model's embedded chat template sets \`${a.deadKnob.name} = ${a.deadKnob.value}\` as a constant (line ${a.deadKnob.line}) and then branches on it, so ${asks} CANNOT take effect — llama-server will report the state you asked for and render the opposite. ` +
    (gemma4 ? 'On the gemma-4 thinking merges this makes the model reason in-band without ever ending its turn, so generation runs to max_tokens (measured: 597 script lines against a 225-word budget). ' : '') +
    `Fix: set ${t.tmplFileName} to a template that respects the flag ${cure}`);
}

// Thinking level outside the template's whitelist (2026-09-02). Qwen 3.8's
// template accepts exactly xhigh / medium / low and raise_exception()s on
// anything else, so `--reasoning-effort high` (one of llama-server's own
// listed levels, and Claude Code's default) is a server that starts, reports
// healthy, and answers EVERY chat request with HTTP 500 — live-verified on
// b10642. The flag is a per-client default (a request's own reasoning_effort
// wins), so what is judged is what SINDRI would send: the flag, or the same
// key inside --chat-template-kwargs. Judged against the template llama-server
// will actually render with — the override when one is set — and only where
// the template PROVABLY rejects (a template with no whitelist yields no levels
// and no block).
function checkReasoningEffort(v, t, chatTemplate) {
  const { args } = v;
  const effectiveText = t.overrideSet
    ? (fs.existsSync(String(args[t.tmplFileName])) ? fs.readFileSync(String(args[t.tmplFileName]), 'utf8') : null)
    : t.embedded;
  const eff = effectiveText ? chatTemplate.analyze(effectiveText) : null;
  if (!(eff && Array.isArray(eff.effortLevels) && eff.effortLevels.length)) return;
  const asks = [];
  const flagVal = args['--reasoning-effort'];
  if (flagVal !== undefined && String(flagVal).trim() !== '' && String(flagVal).trim().toLowerCase() !== 'default') {
    asks.push({ where: '--reasoning-effort', value: String(flagVal).trim() });
  }
  const kw = args['--chat-template-kwargs'];
  if (typeof kw === 'string' && kw.trim()) {
    try {
      const obj = JSON.parse(kw);
      if (obj && typeof obj === 'object' && obj.reasoning_effort != null) {
        asks.push({ where: 'reasoning_effort inside --chat-template-kwargs', value: String(obj.reasoning_effort) });
      }
    } catch { /* checkTemplateKwargsJson owns that */ }
  }
  const accepted = eff.effortLevels.map((l) => String(l).toLowerCase());
  for (const ask of asks) {
    if (accepted.includes(ask.value.toLowerCase())) continue;
    v.add('block', 'reasoning-effort-unsupported',
      `${ask.where} "${ask.value}" is not a level this model's chat template accepts (${eff.effortLevels.join(' / ')}${eff.effortDefault ? `, template default ${eff.effortDefault}` : ''}). ` +
      `llama-server would start, report healthy, and then answer EVERY chat request with HTTP 500 "Unexpected reasoning effort ${ask.value}" (live-verified 2026-09-02). ` +
      `Pick one of the template's levels, or "default" to leave it to the template.`);
  }
}

function checkChatTemplate(v) {
  try {
    const chatTemplate = require('./chat-template');
    const t = templateContext(v, chatTemplate);
    checkTemplateOverrideFile(v, t);
    checkTemplateDeadKnob(v, t, chatTemplate);
    checkReasoningEffort(v, t, chatTemplate);
  } catch { /* template unreadable: never block a launch on the advisor */ }
}

// --chat-template-kwargs must parse as JSON: llama-server exits during arg
// parsing on anything else ("error while handling argument
// --chat-template-kwargs: ... syntax error while parsing object key",
// live-verified 2026-09-02 on b10642). Its metavar is STRING, so the generic
// JSON rule below does not see it.
function checkTemplateKwargsJson(v) {
  const kw = v.args['--chat-template-kwargs'];
  if (!(typeof kw === 'string' && kw.trim())) return;
  let parsed;
  try { parsed = JSON.parse(kw); } catch (e) {
    v.add('block', 'bad-json', `--chat-template-kwargs is not valid JSON (${e.message}) — llama-server exits at startup on this.`);
  }
  if (parsed !== undefined && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) {
    v.add('block', 'bad-json', '--chat-template-kwargs must be a JSON OBJECT ({"key":"value"}), not a bare value or array.');
  }
}

// Path-type flags: catch bad paths BEFORE launch (--model has its own block
// rules above; everything else warns). A folder where a file belongs is the
// classic --mmproj mistake.
function checkPathFlags(v) {
  const { draftDef } = v.draft;
  for (const [name, value] of Object.entries(v.args)) {
    if (name === '--model') continue;
    if (draftDef && name === draftDef.name) continue; // has its own BLOCK rules above
    const def = v.registryByName.get(name);
    if (!def || def.valueType !== 'path') continue;
    // A repeatable path flag (--lora, --control-vector) carries one path per
    // occurrence; every one of them is checked (2026-09-02).
    const paths = (Array.isArray(value) ? value.flat() : [value]).filter((p) => typeof p === 'string' && p);
    for (const p of paths) {
      // No Windows path holds a double quote. One that does came from a line
      // like --slot-save-path "C:\slots\" --port 8080: a backslash before a
      // quote keeps the quote open — the Windows rule, which llama-server is
      // read by and the paste box follows (3.5.4, review B8) — so the value
      // ran on through whatever came after it. Said here, on the value.
      if (p.includes('"')) {
        v.add('warn', 'path-has-quote', `${name}: this path has a double quote in it, which no Windows path can: ${p} — if it was pasted as "C:\\folder\\", the backslash before the closing quote made that quote part of the value (the Windows command-line rule; llama-server reads it the same way), and what followed came with it. Write it "C:\\folder\\\\", or leave the last backslash out.`);
        continue;
      }
      try {
        if (!fs.existsSync(p)) {
          v.add('warn', 'path-missing', `${name}: path does not exist: ${p}`);
        } else if (fs.statSync(p).isDirectory()) {
          v.add('warn', 'path-is-folder', `${name} points at a FOLDER — llama-server needs the file itself (e.g. the mmproj-*.gguf inside).`);
        }
      } catch { /* unreadable path: leave it to launch */ }
    }
  }
}

// JSON-valued flags (metavar JSON, e.g. --webui-config): llama-server exits at
// init on unparseable JSON (verified live against b10068, 2026-07-19). Driven by
// the registry's metavar, not a flag list — new JSON flags get this for free.
function checkJsonFlags(v) {
  for (const [name, value] of Object.entries(v.args)) {
    const def = v.registryByName.get(name);
    if (!def || def.metavar !== 'JSON' || typeof value !== 'string') continue;
    try { JSON.parse(value); } catch (e) {
      v.add('block', 'bad-json', `${name} is not valid JSON (${e.message}) — llama-server exits at startup on this.`);
    }
  }
}

// Overlay-defined versioned rules (never compiled — PRD §4.7)
function checkOverlayRules(v) {
  const { args, registryByName, buildNumber } = v;
  for (const rule of (v.overlay && v.overlay.rules) || []) {
    const min = rule.builds && rule.builds.min;
    const max = rule.builds && rule.builds.max;
    if (min != null && buildNumber != null && buildNumber < min) continue;
    if (max != null && buildNumber != null && buildNumber > max) continue;
    if (!modelMatches(rule.model, v.meta)) continue;
    // `requiresAny` (overlay v9): the rule is satisfied by any one of several
    // conditions — two different flags can each make a config safe.
    const satisfied = Array.isArray(rule.requiresAny)
      ? rule.requiresAny.some((c) => evalCond(c, args, registryByName))
      : evalCond(rule.requires, args, registryByName);
    if (evalCond(rule.if, args, registryByName) && !satisfied) {
      v.add(rule.severity === 'block' ? 'block' : 'warn', rule.id || 'overlay-rule', rule.message || 'Overlay rule fired.');
    }
  }
}

// VRAM estimate > detected VRAM → warn, loudly
function checkVramEstimate(v) {
  const { meta, args, vramTotalMb } = v;
  if (!(meta && vramTotalMb)) return;
  const est = estimateWithObservations({ meta, args, vramTotalMb });
  if (est.ok && (est.verdict === 'over' || est.verdict === 'tight')) {
    v.add('warn', 'vram-' + est.verdict, est.warning);
  }
}

// A value that begins like a network or device path (shared/network-path.js)
// → warn, never block. The profile is the user's and launches as it is; what
// changes is the backup, which refuses a model while one of its profiles holds
// such a value (backup-files.js collectBackupSet, review B7). Said here, where
// the value is typed, so nobody first hears of it from a refused backup. It is
// the refusal's own walk — every string of the args and of the unrecognized
// bucket — and it is text only: nothing is asked of the path.
function checkBackupReach(v) {
  const net = networkPathInProfile({ args: v.args, unrecognized: v.unrecognized });
  if (!net) return;
  v.add('warn', 'backup-network-path',
    `A value in this profile begins like a network or device path (${String(net).trim().slice(0, 160)}). The profile launches as it is, but Sindri will not back up this model while one of its profiles holds such a value: a backup's settings file may not name one. A share mapped to a drive letter is a drive, and works.`);
}

const CHECKS = [
  checkBatchSizes,
  checkModelFile,
  checkModelGeometry,
  checkEmbedding,
  checkFlagsInBuild,
  checkCutNumbers,
  checkRemovedFlags,
  checkDeprecatedFlags,
  checkDraftFile,
  checkSpecType,
  checkChatTemplate,
  checkTemplateKwargsJson,
  checkPathFlags,
  checkJsonFlags,
  checkOverlayRules,
  checkVramEstimate,
  checkBackupReach,
];

// args: canonical args object. meta: gguf meta (nullable). registryFlags: this
// build's registry. overlay: loaded overlay object. buildNumber: for versioned
// overlay rules. vramTotalMb: detected VRAM (nullable). unrecognized: the
// profile's unrecognized bucket (optional; read by checkBackupReach alone).
// Returns [{ severity: 'block'|'warn', code, subject, message }]
function validate({ args, meta, registryFlags, overlay, buildNumber, vramTotalMb, unrecognized = null }) {
  const findings = [];
  const v = {
    args, meta, registryFlags, overlay, buildNumber, vramTotalMb, unrecognized,
    registryByName: new Map(registryFlags.map((f) => [f.name, f])),
    modelPath: args['--model'],
    draft: resolveDraft(args, registryFlags),
    add: (severity, code, message) => findings.push({ severity, code, subject: subjectOf(code), message }),
  };
  for (const check of CHECKS) check(v);
  return findings;
}

module.exports = { validate };
