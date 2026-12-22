// The overlay's `maxFrom` contract: how a model-bounded slider gets its
// ceiling from GGUF metadata (PRD §4.3). One reading, used by the form
// renderer and readable by main (the m3 gate asserts it) — before 2026-09-05
// it was interpreted in JSX only.
//
//   layersPlusOne -> block_count + 1  (the -ngl idiom: "all" is layers + output)
//   layers        -> block_count      (--n-cpu-moe)
//   trainedCtx    -> the model's trained context (-c soft ceiling)
//   (none)        -> the entry's literal `max`, if any
export function resolveMax(entry, meta) {
  if (!entry) return null;
  if (entry.maxFrom) {
    if (!meta) return null;
    if (entry.maxFrom === 'layersPlusOne') return meta.numLayers != null ? meta.numLayers + 1 : null;
    if (entry.maxFrom === 'layers') return meta.numLayers != null ? meta.numLayers : null;
    if (entry.maxFrom === 'trainedCtx') return meta.trainedCtx != null ? meta.trainedCtx : null;
    return null;
  }
  return entry.max != null ? entry.max : null;
}
