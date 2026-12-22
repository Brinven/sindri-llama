// The overnight context-tier ladder (PRD §9.4 FD-2), owned once.
//
// Re-cut 2026-08-26: 8k and 16k are gone — a thinking model spends 8k before it
// answers, and a model whose trained context cannot reach 32k is marked as not
// fitting rather than earning a row. The gap between 64k and trained max
// is where the real tuning happens, so it gets two rungs. 100k is 102400 so
// every rung is a multiple of 1024 and the label matches what -c receives.
export const DEFAULT_TIERS = [32768, 65536, 102400, 131072]; // trained max appended per model
export const DEFAULT_MIN_TIER = 32768;                        // below this a model is not worth a row

// A context a sweep can be given (3.5.5): what the Sweep page lets through and
// what main accepts. 256 is the step llama.cpp rounds a context to; the top is
// what its 32-bit count holds. Takes the page's text or a number.
export const isSweepContext = (v) => v !== '' && Number.isInteger(Number(v)) && Number(v) >= 256 && Number(v) <= 2147483647;

// "max" in the UI: a sentinel that resolveTiers clamps to the model's trained
// context. It must never reach llama-server as a literal (see queue.js
// resolveTiers for the unknown-trained-context case).
export const MAX_TIER = 999999999;

export const TIER_CHOICES = [
  { value: 32768, label: '32k' },
  { value: 65536, label: '64k' },
  { value: 102400, label: '100k' },
  { value: 131072, label: '128k' },
  { value: MAX_TIER, label: 'max' },
];

export function tierLabel(tier) {
  if (tier == null) return 'profile ctx';
  if (tier === MAX_TIER) return 'max';
  return tier % 1024 === 0 ? `${tier / 1024}k` : String(tier);
}
