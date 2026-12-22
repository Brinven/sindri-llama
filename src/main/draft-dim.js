'use strict';
// v3.1 — speculative decoding as a sweep dimension (PRD §9.5). PURE functions
// only: no fs, no Electron, no DB. The caller (sweep.js / the d1 smoke) supplies
// target metadata, sibling drafter files WITH their metadata, and the build's
// registry flags. Everything here is SD-1: a tiny prerequisite-gated candidate
// set, with absence recorded as a reason — never silently skipped.
//
// The three pairing shapes (lesson #17 — enumerated from llama.cpp's own
// dispatch surface, not from what happened to be on disk):
//   1. in-model MTP head          --spec-type draft-mtp, no draft model
//   2. companion head in a file   --spec-type draft-mtp + --model-draft
//   3. standalone small LM        --spec-type draft-simple + --model-draft
// A companion head under draft-simple/eagle3/dflash fails three different ways
// and only one looks like a failure — the DRAFTER's metadata decides the mode.

const { findDraftFlag } = require('./shared/draft-flag.js');

// Modes Sindri knows how to drive. draft-eagle3 / draft-dflash need artifacts
// (eagle heads, dflash models) Sindri has no applicability test for — they are
// deliberately NOT enumerated, and skipReason says so when they're all a build
// offers.
const DRIVABLE_MODES = ['draft-mtp', 'draft-simple'];

// At most this many draft-on variants per sweep (the backoff in sweep.js adds
// its own bounded retries on top). Post-winner phase, ~20s each on warm cache.
const MAX_DRAFT_VARIANTS = 3;

// SD-6: the draft-depth ladder — --spec-draft-n-max values worth measuring.
// "MTP2/MTP3" in community parlance is exactly this knob (verified against
// b10502: no such --spec-type modes exist; the build default is 3). Deeper
// drafting pays only at high acceptance, so the value already measured is
// skipped and the rest are measured, not reasoned about.
const DEPTH_LADDER = [2, 3, 4];

// Resolve the canonical flag names for the drafting surface via the registry's
// alias sets — canonical names differ across builds and are NEVER assumed
// (lesson #15: assertions and code must discover names the same way).
function draftFlagNames(registryFlags) {
  const byAlias = (alias) =>
    (registryFlags || []).find((f) => !f.removed && (f.aliases || []).includes(alias)) || null;
  const specDef = byAlias('--spec-type');
  const draftDef = findDraftFlag(registryFlags);
  const nMaxDef = byAlias('--spec-draft-n-max');
  return {
    spec: specDef ? specDef.name : null,
    draft: draftDef ? draftDef.name : null,
    specEnum: specDef && Array.isArray(specDef.enumValues) ? specDef.enumValues : null,
    nMax: nMaxDef ? nMaxDef.name : null,
    nMaxDefault: nMaxDef && nMaxDef.defaultValue != null ? nMaxDef.defaultValue : null,
  };
}

// Does this args object already draft? Mirrors queue.speculationOf's reading:
// a draft model with no --spec-type still drafts (llama.cpp infers it).
function argsDraft(args, names) {
  const raw = names.spec ? args[names.spec] : undefined;
  const modes = raw == null ? [] : String(raw).split(',').map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'none');
  const draftPath = names.draft ? args[names.draft] : undefined;
  return modes.length > 0 || (draftPath != null && String(draftPath).trim() !== '');
}

// The dimension's candidate set for one sweep.
//   meta          — target model's gguf-meta (may be null)
//   args          — the profile's canonical args (the sweep's base config)
//   registryFlags — the ACTIVE build's registry (AD-1: the mode list is the
//                   build's enum, not a hardcoded list)
//   siblings      — [{path, name, sizeBytes, meta}] from findDraftSiblings,
//                   each with its OWN gguf-meta attached by the caller
// Returns { variants: [...], skipReason: string|null }. variants entries:
//   { label, patch: {flag: value}, drop: [flag], kind }
// patch/drop are applied ON TOP of the winner's args; drop removes flags (the
// draft-off variant for a profile that already drafts).
function enumerateDraftVariants({ meta, args, registryFlags, siblings }) {
  const names = draftFlagNames(registryFlags);
  if (!names.spec) {
    return { variants: [], skipReason: 'build-lacks-spec-type', names };
  }
  const enumModes = names.specEnum ? names.specEnum.map((v) => String(v).toLowerCase()) : null;
  const canDrive = (m) => enumModes == null || enumModes.includes(m);
  const drivable = DRIVABLE_MODES.filter(canDrive);
  if (!drivable.length) {
    return { variants: [], skipReason: 'no-drivable-spec-mode', names };
  }

  // Already drafting: the 1-D walk measured WITH drafting, so the honest
  // variant is the comparison from the other side — draft OFF.
  if (argsDraft(args || {}, names)) {
    // The depth flag goes with them: without speculation it does nothing, and
    // an applied draft-off winner used to leave it sitting in the profile.
    const drop = [names.spec, names.draft, names.nMax].filter((n) => n && (args || {})[n] !== undefined);
    return {
      variants: [{ label: 'draft off', kind: 'draft-off', patch: {}, drop }],
      skipReason: null, names,
    };
  }

  const variants = [];
  if (meta && meta.hasMtp && canDrive('draft-mtp')) {
    variants.push({
      label: 'draft-mtp (in-model head)', kind: 'draft-mtp-self',
      patch: { [names.spec]: 'draft-mtp' }, drop: [],
    });
  }
  if (names.draft) {
    for (const s of siblings || []) {
      if (variants.length >= MAX_DRAFT_VARIANTS) break;
      if (!s || !s.path) continue;
      const head = !!(s.meta && s.meta.hasMtp);
      const mode = head ? 'draft-mtp' : 'draft-simple';
      if (!canDrive(mode)) continue;
      // A sibling whose metadata is unreadable gets no variant: without hasMtp
      // the mode is a guess, and a wrong pairing has a failure mode that looks
      // like success (lesson #17). Absence of evidence stays absence.
      if (!s.meta) continue;
      variants.push({
        label: `${mode} + ${s.name}`, kind: head ? 'draft-mtp-companion' : 'draft-simple-sibling',
        patch: { [names.spec]: mode, [names.draft]: s.path }, drop: [],
      });
    }
  }

  if (!variants.length) {
    return { variants: [], skipReason: 'no-prerequisites', names };
  }
  return { variants: variants.slice(0, MAX_DRAFT_VARIANTS), skipReason: null, names };
}

// SD-6: the depth ladder for one drafting base config. `basePatch`/`baseDrop`
// are the winning drafting candidate's flag delta ({}/[] when the PROFILE
// itself drafts and the base is its own config); `args` is the full args that
// base measured with, so the depth it already ran at is skipped rather than
// re-measured. Depth candidates carry the WHOLE delta (base + depth) in patch,
// so applySweep replays them with no new machinery (SD-5).
function enumerateDepthVariants({ baseLabel, basePatch, baseDrop, args, registryFlags }) {
  const names = draftFlagNames(registryFlags);
  if (!names.nMax) {
    return { variants: [], skipReason: 'build-lacks-draft-depth', names };
  }
  // The depth the base already measured at: explicit in its args, else the
  // build's own default (from the registry, never assumed — b10502 says 3,
  // but that is b10502's business).
  const raw = (args || {})[names.nMax] != null ? (args || {})[names.nMax] : names.nMaxDefault;
  const currentDepth = Number.parseInt(raw, 10);
  const variants = DEPTH_LADDER
    .filter((n) => n !== currentDepth)
    .map((n) => ({
      label: `${baseLabel || 'drafting'} · depth ${n}`,
      kind: 'draft-depth',
      patch: { ...(basePatch || {}), [names.nMax]: String(n) },
      drop: [...(baseDrop || [])],
    }));
  return { variants, skipReason: null, names };
}

// Human-readable reason strings for the plan preview and the report — one
// place, so the not-run reason reads the same everywhere (F3 convention).
const SKIP_REASON_TEXT = {
  'build-lacks-spec-type': 'this llama.cpp build has no --spec-type — drafting cannot be driven',
  'no-drivable-spec-mode': "the build's --spec-type modes include none Sindri can gate on prerequisites (draft-mtp / draft-simple missing)",
  'no-prerequisites': 'no MTP head in the model and no drafter sibling next to it — nothing to draft with',
  'disabled': 'drafting variants disabled for this sweep',
  'build-lacks-draft-depth': 'this llama.cpp build has no --spec-draft-n-max — draft depth cannot be driven',
  'no-draft-base': 'no drafting config with acceptance evidence to measure depths on',
};

module.exports = {
  enumerateDraftVariants, enumerateDepthVariants, draftFlagNames, argsDraft,
  MAX_DRAFT_VARIANTS, DEPTH_LADDER, SKIP_REASON_TEXT,
};
