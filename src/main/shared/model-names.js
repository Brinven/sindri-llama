// Model file naming, owned once: the sharded-GGUF suffix and the path helpers
// the renderer needs without Node's `path`. Before 2026-09-05 the shard regex
// was retyped in gguf-meta.js, models.js and ProfilesPage, and basename /
// dirname regexes lived in four renderer files.

// "model-00003-of-00007.gguf": shard index, shard count, extension.
// The count is 1 to 999 (3.5.3). It is read from a NAME, which whoever
// published the file chose, and it drives one disk check per part on every
// read of the model: "-00001-of-99999.gguf" cost 1.3 s each time. No real
// model comes near 999 parts; a name that claims more, or none, is one
// file's name and is treated as that everywhere this regex is used.
export const SHARD_RE = /-(\d{5})-of-(00(?!000)\d{3})(\.gguf)$/i;

// The last path segment (either separator — paths arrive from Windows dialogs
// and from hand-typed forward slashes alike).
export function baseName(p) {
  if (!p) return '';
  return String(p).replace(/^.*[\\/]/, '');
}

// Everything before the last separator; '' when there is none.
export function dirName(p) {
  if (!p) return '';
  const s = String(p);
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i < 0 ? '' : s.slice(0, i);
}

// "model-00003-of-00007.gguf" -> "model.gguf"; non-shards are returned as-is.
export function stripShardSuffix(name) {
  return String(name || '').replace(SHARD_RE, '$3');
}

// The quant tag in a GGUF's FILE NAME, and the name without it (3.5.0):
// "medgemma-2-26B-A4B-it-UD-Q4_K_XL.gguf" -> { model: "medgemma-2-26B-A4B-it",
// quant: "UD-Q4_K_XL" }. The header's own file type is coarser and sometimes
// plain wrong for a hand-mixed quant (9 of 89 profiles, 2026-12-13: an IQ4_XS
// whose header says BF16), and the file name is what a repo's file list shows.
// The last tag wins; one that is not at the end ("…-Q4_K_M-imat") names the
// quant and stays in the name. quant is null when there is no tag.
const QUANT_TAG_RE = /(^|[-._ ])((?:(?:UD|AD)-)?(?:IQ\d\w*|TQ\d\w*|Q\d\w*|BF16|F16|F32|MXFP4))(?=[-. ]|$)/gi;
export function splitQuant(fileName) {
  const name = nameFromModelPath(fileName);
  const last = [...name.matchAll(QUANT_TAG_RE)].pop();
  if (!last) return { model: name, quant: null };
  const atEnd = last.index + last[0].length === name.length;
  return { model: (atEnd && name.slice(0, last.index)) || name, quant: last[2].toUpperCase() };
}

// Profile name suggested from a model file: drop the extension and the shard
// suffix, keep everything else — including the quant tag, which is what tells
// two profiles for the same model apart.
export function nameFromModelPath(modelPath) {
  if (!modelPath) return '';
  return stripShardSuffix(baseName(modelPath)).replace(/\.gguf$/i, '').trim();
}
