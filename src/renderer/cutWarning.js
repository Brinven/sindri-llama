// Before a page stops a server: is it in the middle of an answer? (3.5.4; the
// tray and the quit have the same in src/main/cut-warning.js.) A question that
// cannot be asked never stands in the way of a stop (hard rule 1).
import { cutLines } from '../main/shared/cut-text.js';

const api = window.sindri;

// The sentences for a confirm that is shown anyway; '' when nothing is being
// answered. runIds: the servers about to be stopped.
export async function cutLinesFor(runIds) {
  if (!runIds.length) return '';
  try {
    return cutLines(await api.proxy.answers(runIds));
  } catch (e) {
    console.warn('could not ask what is being answered:', e);
    return '';
  }
}

// A stop that has no confirm of its own gets one, only during an answer.
export async function okToCut(runIds, okLabel) {
  const message = await cutLinesFor(runIds);
  if (!message) return true;
  return (await api.app.confirmOption({ message, okLabel })).ok;
}
