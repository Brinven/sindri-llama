// What a run was expected to take on the card and what it took, for the Servers
// page (3.5.7). The History page shows both numbers too, but few people would
// look there for a model that is running. Pure; `run` is the supervisor's
// status payload. Null when nothing is known.
//
// `vramActualMb` is added up from llama-server's log as the model loads, so it
// is not shown before the run was ready: half a model is not a figure.
const mb = (n) => `${Math.round(n).toLocaleString('en-US')} MB`;

export function vramLine({ vramEstimateMb: estimate, vramActualMb: actual, loadTimeMs, state }) {
  if (estimate === 0 && !actual) return { text: 'none: this model runs on the CPU' };
  const expected = estimate == null ? '' : `${mb(estimate)} estimated`;
  if (loadTimeMs != null) {
    if (actual) return { text: `${expected}${expected && ' → '}${mb(actual)} actual` };
    return expected ? { text: `${expected} → its log does not say` } : null;
  }
  if (!expected) return null;
  return { text: ['spawning', 'loading'].includes(state) ? `${expected} → measured once it is loaded` : expected };
}
