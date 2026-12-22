// The draft-model flag's spellings, owned once (hygiene session 3,
// 2026-09-05). llama-server has carried both long aliases on every build seen
// (`--model-draft`, `--spec-draft-model`, plus `-md`); Sindri canonicalizes to
// the last long alias, which has been `--model-draft` so far — but a profile
// authored on an odd build may hold the other spelling, and the REGISTRY, not
// this file, decides which is canonical on a given build (CLAUDE.md §8).
//
//   DRAFT_MODEL_FLAGS       both stored spellings — for readers of a saved
//                           args object that have no registry in hand
//   draftModelPathOf(args)  the draft model path an args object names, or null
//   findDraftFlag(flags)    the registry entry for the drafting flag on THIS
//                           build (null when the build lacks or retired it)
export const DRAFT_MODEL_ALIAS = '--model-draft';
export const DRAFT_MODEL_FLAGS = Object.freeze(['--model-draft', '--spec-draft-model']);

export function draftModelPathOf(args) {
  if (!args) return null;
  for (const name of DRAFT_MODEL_FLAGS) {
    const v = args[name];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

export function findDraftFlag(registryFlags) {
  return (registryFlags || []).find((f) => !f.removed && (f.aliases || []).includes(DRAFT_MODEL_ALIAS)) || null;
}
