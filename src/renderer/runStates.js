// Run / sweep state lists — the renderer's ONE copy.
//
// The owners are main-process modules (src/main/supervisor.js LIVE_STATES and
// TERMINAL_STATES; src/main/sweep.js SWEEP_TERMINAL_STATES), which are CommonJS
// and not importable from the Vite renderer bundle. Keep these in step with
// them by hand; before 2026-09-05 five pages each carried their own literal.
export const LIVE_STATES = ['spawning', 'loading', 'running'];
export const TERMINAL_STATES = ['stopped', 'crashed', 'failed'];
// Mid-sweep states (progress payload); anything here must not be disturbed.
export const SWEEP_RUNNING_STATES = ['gating', 'snapshotting', 'planning', 'measuring', 'selecting', 'restoring'];
// Shared by the sweep and the overnight queue: the job is over.
export const SWEEP_TERMINAL_STATES = ['done', 'cancelled', 'failed'];
