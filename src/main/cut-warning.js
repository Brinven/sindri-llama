'use strict';
// Somebody is told before, or at least when, a stop cuts an answer off (3.5.4).
// Freeing the GPU may cut a long answer, but not without a word about it.
//
//   a person at the click    asked first, and only while something is being
//                            answered (okToCut; the pages have the same in
//                            renderer/cutWarning.js)
//   another program          told by Windows, never asked: the program that
//                            wants the card is waiting for the reply, and
//                            nobody may be at the PC (forProgram)
//
// What is being answered comes from the proxy's answersOn. Nothing here may
// stand in the way of a stop (hard rule 1): whatever fails while asking or
// telling is logged, and the stop goes ahead.

const { cutLines, waitingNotice, cutNotice } = require('./shared/cut-text.js');

async function answersOn(runIds) {
  try {
    return await require('./proxy').answersOn(runIds);
  } catch (e) {
    console.error('[cut-warning] could not ask what is being answered:', e);
    return [];
  }
}

// `box({ message, okLabel })` -> true to go ahead. runIds null = every server.
async function okToCut(runIds, okLabel, box) {
  const message = cutLines(await answersOn(runIds));
  if (!message) return true;
  try {
    return !!(await box({ message, okLabel }));
  } catch (e) {
    console.error('[cut-warning] could not ask:', e);
    return true;
  }
}

// The same sentences for a box that is shown anyway; '' when there is nothing to say.
async function cutLinesFor(runIds) {
  return cutLines(await answersOn(runIds));
}

function notify(notice) {
  console.log(`[cut-warning] ${notice.title}: ${notice.content}`);
  try { require('./tray').notify(notice); } catch (e) { console.error('[cut-warning] the notice was not shown:', e); }
}

// For an unload and a hold: waiting(all the runs) before the first wait,
// cut(one run) when its time ran out and before it is stopped, done() at the end.
function forProgram({ who, seconds }) {
  const lost = [];
  return {
    waiting: async (runIds) => {
      const answers = await answersOn(runIds);
      if (answers.length && seconds > 0) notify(waitingNotice({ who, answers, seconds }));
    },
    cut: async (runId) => { lost.push(...await answersOn([runId])); },
    done: () => { if (lost.length) notify(cutNotice({ who, answers: lost, seconds })); },
  };
}

// Quitting stops every server. Returns what before-quit asks each time it
// fires: 'go', or 'wait' — hold the quit, the question is being asked, and
// quit() is called when it may go on, stay() when not.
function quitGate({ box, quit, stay }) {
  let agreed = false;
  let asking = false;
  return () => {
    if (agreed) return 'go';
    if (asking) return 'wait';
    if (!require('./supervisor').listResident().length) return 'go';
    asking = true;
    okToCut(null, 'Quit anyway', box).then((ok) => {
      asking = false;
      if (ok) { agreed = true; quit(); } else stay();
    });
    return 'wait';
  };
}

module.exports = { okToCut, cutLinesFor, forProgram, quitGate };
