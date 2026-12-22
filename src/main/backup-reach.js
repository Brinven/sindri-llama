'use strict';
// Whether a place on the backup side answers (3.5.10).
//
// A share whose host is switched off holds a file call for 21 seconds
// (measured 2026-12-21, on an address nothing answers at), and the backup's
// file calls are made on the main thread: the window, the tray and the proxy
// on 4610 all stand still for as long. So before the backup folder, or a
// settings file the index names, is handed to the disk, this module is asked
// whether the place answers at all, off the main thread, and for a bounded
// time.
//
// What is asked is the ROOT of a path (`\\host\share\`, `S:\`), never the path
// itself, and one root is asked by one call at a time: libuv has four threads
// for file calls and a dead host holds one for the whole 21 s, so a call per
// settings file would leave nothing for a copy or a hash.
//
// A root has two answers. It answers when the call came back, or was refused
// (EPERM, EACCES, EBUSY): a refusal is an answer, and a share whose root may
// not be read can still hold a backup folder. It does not answer on any other
// error, or when the call is still out after `patienceMs`. Whether a FILE is
// there is then the caller's own question, asked as before, of a root that
// answers: there, not there, or no answer. "No answer" is never "gone": the
// call to a dead host does come back in the end, with an error (UNKNOWN, as
// Node reads it; and at once, for the next half minute), and a caller who
// took that for "deleted by hand" would drop a backup's mark for a NAS that
// was only switched off.
//
// Nor is it for good. A NAS waking its disks answers after the patience, and
// a USB drive is plugged in again: whoever had to leave something undone can
// ask to be told when a place answers again (`onBack`).
const fs = require('node:fs');
const path = require('node:path');

// The gate's seams. Production never calls configure().
const defaults = {
  // Through `fs.promises` at call time, never a reference taken at load: the
  // gates put a guard on that object later.
  stat: (root) => fs.promises.stat(root),
  patienceMs: 2500,
  believeMs: 5000,
};
const config = { ...defaults };
function configure(overrides) {
  for (const [k, v] of Object.entries(overrides || {})) config[k] = v == null ? defaults[k] : v;
}

// A refusal comes from the place itself: something there read the request.
const REFUSALS = new Set(['EPERM', 'EACCES', 'EBUSY']);

// lowercased root -> { answers, at, call, startedAt, outwaited }
//   answers    true / false as last learnt, null before the first call ends
//   at         when that was learnt
//   call       the call that is out now, or null
//   outwaited  an asker gave up on that call and was told "no answer"
const roots = new Map();

// Told, with the root, each time a place that did not answer answers again.
// Kept across `reset`: a module asks once, when it loads.
const listeners = new Set();
function onBack(fn) {
  listeners.add(fn);
}

function rootOf(p) {
  const abs = path.resolve(String(p));
  return path.parse(abs).root || abs;
}

// Forget every answer and go back to the real call (the gate, between legs).
function reset() {
  roots.clear();
  Object.assign(config, defaults);
}

function startCall(root, s) {
  s.startedAt = Date.now();
  s.outwaited = false;
  const call = Promise.resolve()
    .then(() => config.stat(root))
    .then(() => true, (e) => REFUSALS.has(e && e.code))
    .then((came) => {
      // An answer that comes after somebody was told "no answer" counts only
      // when it is a real one. The error a dead host gives in the end is the
      // error of a file that is not there, and is left as the silence it was.
      const late = s.outwaited;
      const wasSilent = s.answers === false;
      if (s.call === call) { s.call = null; s.outwaited = false; }
      s.answers = came;
      s.at = Date.now();
      if (came && wasSilent) {
        for (const fn of listeners) {
          try { fn(root); } catch (e) { console.error('[backup] a listener for', root, 'answering again failed:', e.message); }
        }
      }
      if (came && late) {
        // The page was told "not reachable" and does not ask again by itself
        // (a NAS waking from sleep can take longer than the patience).
        try { require('./ipc-send').send('model-backup:changed', { reason: 'reachable', root }); } catch (e) { console.error('[backup] could not tell the page that', root, 'answers again:', e.message); }
      }
      return came;
    });
  s.call = call;
  return call;
}

async function askRoot(root) {
  const key = root.toLowerCase();
  let s = roots.get(key);
  if (!s) { s = { answers: null, at: 0, call: null, startedAt: 0, outwaited: false }; roots.set(key, s); }
  if (!s.call) {
    if (s.answers !== null && Date.now() - s.at < config.believeMs) return s.answers;
    startCall(root, s);
  }
  // The patience is counted from the start of the call, so everyone who waits
  // on one call is let go at the same moment, and whoever asks after that is
  // not kept at all.
  const call = s.call;
  const left = Math.max(0, s.startedAt + config.patienceMs - Date.now());
  let timer = null;
  const gaveUp = new Promise((resolve) => { timer = setTimeout(() => resolve(null), left); });
  const came = await Promise.race([call, gaveUp]);
  clearTimeout(timer);
  if (came !== null) return came;
  if (s.call === call) { s.outwaited = true; s.answers = false; s.at = Date.now(); }
  return false;
}

// Ask whether the drives and shares these paths are on answer, and wait for
// it: `patienceMs` at most, and not at all for one that answered a moment ago
// or whose call is already known to be out too long. Resolves true when every
// one answers. Never rejects.
async function ask(paths) {
  const seen = new Map();
  for (const p of Array.isArray(paths) ? paths : [paths]) {
    if (typeof p !== 'string' || !p) continue;
    const root = rootOf(p);
    seen.set(root.toLowerCase(), root);
  }
  const got = await Promise.all([...seen.values()].map(askRoot));
  return got.every(Boolean);
}

// What is known of the place a path is on, without touching the disk:
//   false  it did not answer when last asked. This holds until it has
//          answered again: a place that was silent is not handed to the main
//          thread on the strength of time having passed.
//   true   it answered within the last `believeMs`.
//   null   nobody asked, or the answer is old: the caller looks for itself.
function known(p) {
  const s = roots.get(rootOf(p).toLowerCase());
  if (!s || s.answers === null) return null;
  if (s.answers === false) return false;
  return Date.now() - s.at < config.believeMs ? true : null;
}

module.exports = { ask, known, rootOf, onBack, configure, reset };
