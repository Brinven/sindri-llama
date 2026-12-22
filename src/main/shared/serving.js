// What a profile serves, read from a saved args object with no registry in
// hand (2026-10-07). llama-server's `--embedding` restricts the server to the
// embedding use case — a chat request to it is an HTTP 500 ("the current
// context does not support logits computation", live on b11482) — so the
// proxy's model list, the sweep and the test all need to know before they
// treat the profile as something that generates text.
//
// Both spellings are checked because the REGISTRY decides which one is
// canonical on a given build (help reads `--embedding, --embeddings`), and a
// profile authored on another build may hold the other (CLAUDE.md §8).
export const EMBEDDING_FLAGS = Object.freeze(['--embedding', '--embeddings']);

const isOn = (v) => v !== undefined && v !== null && v !== false && v !== 'false' && v !== 'off';

// The model's own word for it: an embedding GGUF declares a pooling type, a
// generative one does not (gguf-meta reads `<arch>.pooling_type`). Null meta
// — a file Sindri cannot read — is not an embedding model.
export function isEmbeddingModel(meta) {
  return !!meta && meta.poolingType !== null && meta.poolingType !== undefined;
}

export function isEmbeddingArgs(args) {
  if (!args) return false;
  return EMBEDDING_FLAGS.some((name) => isOn(args[name]));
}

// A profile that keeps everything off the card (2026-10-17, the embedder on
// b11715): `--device none` means no offload device at all, whatever -ngl
// says. Help spells it `-dev, --device`; the canonical name is checked first,
// the short one in case a build ever makes it canonical.
export const DEVICE_FLAGS = Object.freeze(['--device', '-dev']);

export function isCpuOnlyArgs(args) {
  if (!args) return false;
  return DEVICE_FLAGS.some((name) => typeof args[name] === 'string' && args[name].trim().toLowerCase() === 'none');
}
