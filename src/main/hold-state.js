'use strict';
// The held-card state (2026-10-18), alone so the
// supervisor can read it without loading the orchestration in hold.js — the
// supervisor is what refuses a GPU launch while the card is held.
//
// Stored as one settings row, so a hold SURVIVES a Sindri restart: the
// holder (a voice program, say) may still be running when Sindri comes back,
// and a boot that quietly reloaded the chat model into its VRAM is the
// failure this exists to prevent. A holder that died without releasing is
// visible on the Servers page with a Release button, never silent.
//
// Shape: { at, by, reason, prior: { residentProfileIds, companionProfileIds } }
//   by     who asked (the proxy's caller label), or 'Sindri' from the UI
//   reason the holder's own word ("Voice app"), or null
//   prior  what the hold stopped — release brings it back

const { getSetting, setSetting, safeJsonParse } = require('./db');

const HOLD_KEY = 'proxy_hold';

function readHold() {
  const raw = getSetting(HOLD_KEY, '');
  if (!raw) return null;
  return safeJsonParse(raw, null, HOLD_KEY);
}

function writeHold(state) { setSetting(HOLD_KEY, JSON.stringify(state)); }

function clearHold() { setSetting(HOLD_KEY, ''); }

// One wording everywhere a hold refuses something: the supervisor's reason
// detail, the proxy's 503, the sweep's refusal.
function heldMessage(h) {
  const who = h.reason ? `for ${h.reason}` : `by ${h.by || 'an unnamed caller'}`;
  return `the GPU is held ${who} since ${h.at} — nothing that uses the card starts until it is released `
    + '(POST /api/v0/release, or Release on the Servers page)';
}

module.exports = { readHold, writeHold, clearHold, heldMessage, HOLD_KEY };
