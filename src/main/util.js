'use strict';
// Tiny pure helpers with more than one main-process consumer (hygiene
// session 3, 2026-09-05). Anything with a domain belongs in its own module;
// this file holds the one-liners that sweep / queue / supervisor / profiles /
// proxy / llama-update had each retyped.

function nowIso() { return new Date().toISOString(); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Append a fact to a sweep/queue note ("a; b; c"), skipping empties. Notes
// are stored on the row and parsed by the pages, so the separator is a
// contract — one place writes it.
function appendNote(note, text) {
  return [note, text].filter(Boolean).join('; ');
}

module.exports = { nowIso, sleep, appendNote };
