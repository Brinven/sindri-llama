// The built-in web UI's config flag and its `systemMessage` key — and, since
// 3.3.1, the proxy's use of the same text for API requests that send none.
//
// llama-server has no server-side system prompt flag (verified b10068 +
// b8508, 2026-07-19); the web UI's system message is client-side and, with
// ephemeral ports, resets every launch. The supported seed is
// `--webui-config '{"systemMessage":"…"}'` (canonical `--ui-config` on newer
// builds), served at /props as ui_settings. Invalid JSON = instant exit at
// init, so the surgery here always re-emits valid JSON and preserves any
// other keys the user put in.
export const UI_CONFIG_ALIASES = ['--webui-config', '--ui-config'];

// The registry entry for the flag, whatever this build calls it (null if the
// build predates it — the field then does not render).
export function findUiConfigDef(flags) {
  return (flags || []).find((f) => (f.aliases || []).some((a) => UI_CONFIG_ALIASES.includes(a))) || null;
}

// { text, invalid, obj }: the current system message (''), whether the stored
// value is not a JSON object, and the parsed object (for re-emission).
export function readSystemMessage(raw) {
  let obj = {};
  let invalid = false;
  if (raw !== undefined && raw !== null) {
    try {
      const p = JSON.parse(String(raw));
      if (p && typeof p === 'object' && !Array.isArray(p)) obj = p; else invalid = true;
    } catch { invalid = true; }
  }
  return { text: typeof obj.systemMessage === 'string' ? obj.systemMessage : '', invalid, obj };
}

// The flag's new value with `systemMessage` set to `text` (or removed when
// empty), other keys intact; undefined when nothing is left to pass.
export function withSystemMessage(raw, text) {
  const { obj } = readSystemMessage(raw);
  const next = { ...obj };
  if (text) next.systemMessage = text; else delete next.systemMessage;
  return Object.keys(next).length ? JSON.stringify(next) : undefined;
}

// The system prompt a saved profile carries, read without a registry: a
// profile's args are keyed by the canonical name of the build it was authored
// on, which is --webui-config on older builds and --ui-config on newer ones.
// '' when there is none.
export function systemMessageOfArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const name of UI_CONFIG_ALIASES) {
    if (args[name] === undefined || args[name] === null) continue;
    const { text } = readSystemMessage(args[name]);
    if (text) return text;
  }
  return '';
}

// A role a chat client uses to set the model's instructions. OpenAI's newer
// models call it `developer`; a request carrying either has its own.
const INSTRUCTION_ROLES = new Set(['system', 'developer']);

function hasOwnSystem(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

// The proxy's half (3.3.1): an API request that
// brings no system message of its own gets the profile's, so the box in the
// profile editor speaks to apps as well as to the web UI. A request that has
// one keeps it, untouched. Two request shapes, both live-verified on b12887
// (2026-12-02): OpenAI's /v1/chat/completions (a `system` message first in
// `messages`) and Anthropic's /v1/messages (the top-level `system` field).
// Returns the new body object, or null when nothing applies.
export function withDefaultSystemMessage(urlPath, body, text) {
  if (!text || !body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!Array.isArray(body.messages)) return null;
  const route = String(urlPath || '').split('?')[0].replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(route)) {
    if (body.messages.some((m) => m && INSTRUCTION_ROLES.has(m.role))) return null;
    return { ...body, messages: [{ role: 'system', content: text }, ...body.messages] };
  }
  if (/\/v1\/messages$/.test(route)) {
    if (hasOwnSystem(body.system)) return null;
    return { ...body, system: text };
  }
  return null;
}
