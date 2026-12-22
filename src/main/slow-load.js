'use strict';
// What is going on, when an app's request ran out of time and was answered
// with an error while nothing had failed (3.5.4): the error says so, and so
// does a Windows notice.
//
// The proxy holds a request for two minutes (proxy_queue_max_s); a load may
// take longer than that and goes on without it (health.js loadLimit). The app
// shows whatever it makes of a 503, and the person in front of it cannot see
// that the model is on its way. So the 503 says so in its own words, for an
// app that shows them, and Windows shows a notice, for one that does not:
//
//   when the first request gives up on a load    still loading, for how long
//                                                it may, try again later
//   when that load ends                          ready, or why it did not
//                                                load, or which program had it
//                                                stopped (3.5.5)
//
// One of each per load, however many requests gave up on it. Nothing is said
// of a load that a person stopped: they know. And nothing here may stand in
// the way of an answer.
const { span } = require('./health');

const NAME_MAX = 40; // a notification shows a few lines, not a paragraph
const quoted = (name) => `"${String(name).length > NAME_MAX ? `${String(name).slice(0, NAME_MAX - 1)}…` : name}"`;
const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// How long this request waited (proxy.js waitOf), and the limit it ran into.
// The two are not the same when it first waited out somebody's answer: that
// time is not counted against it.
function waitedText({ waitedMs, boundMs }) {
  const ms = waitedMs();
  return ms < boundMs * 1.5
    ? `waited ${span(ms)}, the longest Sindri holds one`
    : `waited ${span(ms)}; Sindri holds one for ${span(boundMs)}, not counting the time other answers take to end`;
}

// The 503's own words. `rt` is the loading run as listResident gives it, or
// null when it is off the board.
function stillLoadingText(rt, wait) {
  const load = rt
    ? `it is still loading, ${span(rt.elapsedMs)} so far, and Sindri gives it up to ${span(rt.loadLimitMs)}`
    : 'it was still loading';
  return `timed out waiting for the model to load: ${load}. This request ${waitedText(wait)}. Ask again when the model is ready.`;
}

function noTurnText(wait) {
  return `timed out waiting for its turn to swap: other models were being loaded first, and nothing was loaded for this request. It ${waitedText(wait)}. Ask again.`;
}

function notify(notice) {
  console.log(`[slow-load] ${notice.title}: ${notice.content}`);
  try { require('./tray').notify(notice); } catch (e) { console.error('[slow-load] the notice was not shown:', e); }
}

// Why a program had the load stopped (supervisor.js stopRun, `stoppedFor`).
// Under a hold and during a sweep a request is turned away, so "can ask for it
// again" is said of the time after.
const NOT_YET = ['hold', 'sweep'];
const STOPPED_FOR = {
  swap: ({ who, profileName }) => `${who} asked for ${quoted(profileName)}, and the GPU holds one chat model at a time.`,
  unload: ({ who }) => `${who || 'An app'} asked Sindri to unload it.`,
  hold: ({ who }) => `The GPU is held for ${who || 'another program'}, and nothing that uses it loads until it is released.`,
  sweep: () => 'A sweep needed the GPU, and apps are not served until it ends.',
};

const followed = new Map(); // runId -> the names of the apps that gave up on it

// An app's request gave up on a load that goes on.
function gaveUpOnLoad({ rt, who, waitedMs }) {
  const app = who || 'An app';
  const names = followed.get(rt.runId);
  if (names) { names.add(app); return; }
  followed.set(rt.runId, new Set([app]));
  const name = quoted(rt.profileName);
  notify({
    title: `${name} is still loading`,
    content: `${app} waited ${span(waitedMs)} for it and got an error. Nothing has failed: the load goes on, ${span(rt.elapsedMs)} so far, and may take up to ${span(rt.loadLimitMs)}. Try again when it is ready.`,
  });
  require('./supervisor').waitForRun(rt.runId).then(
    (ready) => notify({
      title: `${name} is ready`,
      content: `It took ${span(ready.loadTimeMs)} to load. ${listed([...followed.get(rt.runId)])} can ask again now.`,
    }),
    (e) => {
      if (e.stoppedFor) {
        notify({
          title: `${name} was stopped before it was ready`,
          content: `${STOPPED_FOR[e.stoppedFor.by](e.stoppedFor)} Nothing has failed: ${listed([...followed.get(rt.runId)])} can ask for it again${NOT_YET.includes(e.stoppedFor.by) ? ' after that' : ''}.`,
        });
        return;
      }
      if (e.state === 'stopped' || e.gone) return;
      notify({
        title: `${name} did not load`,
        content: `${e.card ? e.card.title : e.message}. ${listed([...followed.get(rt.runId)])} asked for it. The Servers page says more.`,
      });
    },
  ).catch((e) => console.error('[slow-load] the end of the load was not told:', e))
    .finally(() => followed.delete(rt.runId));
}

// An app's request ran out of time before its turn came. The requests of one
// burst run out together: one notice a minute for a model.
const NO_TURN_QUIET_MS = 60_000;
const noTurnAt = new Map(); // profileId -> when it was last said
function gaveUpOnTurn({ profileId, profileName, who, waitedMs }) {
  const now = Date.now();
  if (now - (noTurnAt.get(profileId) || 0) < NO_TURN_QUIET_MS) return;
  noTurnAt.set(profileId, now);
  notify({
    title: `${quoted(profileName)} was not loaded`,
    content: `${who || 'An app'} waited ${span(waitedMs)} for it while other models were loaded first, and got an error. Nothing has failed: try again.`,
  });
}

module.exports = { stillLoadingText, noTurnText, gaveUpOnLoad, gaveUpOnTurn };
