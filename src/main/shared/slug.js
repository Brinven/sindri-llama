// Route names are the proxy's human-facing contract (PRD §9.1 PD-3): a
// profile without an explicit route is reachable by the slug of its name.
// One function, one fallback — the editor's placeholder shows exactly the
// route main will store (before 2026-09-05 the renderer retyped the regex
// with a different fallback).
export function routeSlug(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'profile';
}
