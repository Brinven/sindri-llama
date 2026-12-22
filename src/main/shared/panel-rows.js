// The requested-vs-actual panel's rows (PRD §4.9), in display order, named
// once: the renderer renders exactly these, the supervisor's recordActual
// stores exactly these ids from the parser's events, and the m8 gate holds
// every id here to a captured log line that produces it and reaches storage.
// Before 2026-09-07 the panel's list, the storage allowlist and the parser's
// table were three lists with no check between them, and six rows were dead
// in one of the three ways (never emitted, never stored, never listed).
//
// `id` is the log-parser pattern id. A row whose pattern has a `key` shows
// the profile's requested value beside the actual; keyless rows are
// informational (device, endpoint, the drafter's acceptance, warns).
export const PANEL_ROWS = Object.freeze([
  { id: 'gpu_offload', label: 'GPU layers' },
  { id: 'moe_repeat', label: 'MoE offload' },
  { id: 'n_ctx', label: 'Context' },
  { id: 'n_ctx_seq', label: 'Context / seq' },
  { id: 'kv_types', label: 'KV cache' },
  { id: 'flash_attn', label: 'Flash attention' },
  { id: 'n_batch', label: 'Batch' },
  { id: 'n_ubatch', label: 'µBatch' },
  { id: 'slots', label: 'Slots' },
  { id: 'load_mode', label: 'Load mode' },
  { id: 'deprecated_flag', label: 'Deprecated' },
  { id: 'dry', label: 'DRY sampling' },
  // The chat-template rows (H0, 2026-08-02): what llama-server resolved from
  // the template it actually loaded. Parsed and stored since August; listed
  // here — and so rendered — since 2026-09-07.
  { id: 'tmpl_outdated', label: 'Chat template' },
  { id: 'tmpl_thinking', label: 'Thinking' },
  { id: 'tmpl_think_open', label: 'Rendered prompt' },
  { id: 'clip_backend', label: 'Vision encoder' },
  { id: 'mmproj_mem', label: 'mmproj memory' },
  { id: 'spec_mode', label: 'Speculation' },
  { id: 'spec_accept', label: 'Draft accepted' },
  { id: 'device', label: 'Device' },
  { id: 'listening', label: 'Endpoint' },
].map((r) => Object.freeze(r)));

export const PANEL_ROW_IDS = new Set(PANEL_ROWS.map((r) => r.id));
