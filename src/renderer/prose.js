// User-facing sentences that several pages repeat. One wording, one place.
import { OTHER_GPU_APPS } from '../main/shared/prose.js';

// The foreign-VRAM-tenant warning (PRD §9.2, amended 2026-08-28): the gate is
// a warning with an override, and every surface that offers the override says
// the same thing. `subject` names what will run beside the tenant.
export function foreignVramWarning({ foreignMb, thresholdMb, effectiveBudgetMb = null, subject = 'The sweep' }) {
  const mb = (n) => Number(n || 0).toLocaleString();
  const budget = effectiveBudgetMb != null ? ` so the effective budget is ${mb(effectiveBudgetMb)} MB` : '';
  return `~${mb(foreignMb)} MB of VRAM is held outside Sindri (threshold ${mb(thresholdMb)} MB) — another app (${OTHER_GPU_APPS}).\n`
    + `${subject} will run BESIDE it: the wall already prices it${budget}, `
    + 'and the winner is the fastest config that fits with that app loaded. If it is actively using the GPU, the numbers will be noisy.';
}
