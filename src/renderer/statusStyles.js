// Colour classes for the sweep / queue / candidate states, in one place.
// The sweep page had the same ternary twice and the overnight page a third
// variant of it.

// A finished sweep or test row.
export function sweepStatusClass(status) {
  if (status === 'done') return 'text-ok';
  if (status === 'cancelled') return 'text-text-muted';
  return 'text-fail';
}
export function sweepStatusIcon(status) {
  if (status === 'done') return '✓';
  if (status === 'cancelled') return '◦';
  return '✕';
}

// The live header of a sweep or queue: running, done, or anything else.
export function liveStatusClass(running, state) {
  if (running) return 'text-accent';
  return state === 'done' ? 'text-ok' : 'text-fail';
}
export function liveStatusIcon(running, state) {
  if (running) return '⚙';
  return state === 'done' ? '✓' : '✕';
}

// A finished queue row.
export function queueStatusClass(status) {
  if (status === 'done') return 'text-ok';
  if (status === 'interrupted') return 'text-warn';
  return 'text-text-muted';
}

// A measured candidate's verdict.
export function verdictClass(verdict) {
  if (verdict === 'ok') return 'text-ok';
  if (verdict === 'over-wall') return 'text-warn';
  return 'text-fail';
}
