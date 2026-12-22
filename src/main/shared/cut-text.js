// What a stop would cut off, in words (3.5.4): the question a person is asked
// before it and the notices Windows shows when another program wants the card.
// Pure, and shared with the pages. `answers` is what proxy.answersOn gives:
//   [{ runId, profileName, count, callers: [label, …], direct }]
// callers came through the proxy and are known by name; `direct` is how many
// reached the server on its own port — its chat page, as a rule, but Sindri
// cannot tell that from a program, and says so.

const NAMES_MAX = 3;
const NOTICE_NAME_MAX = 40; // a notification shows a few lines, not a paragraph

const listed = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const total = (answers) => answers.reduce((n, a) => n + a.count, 0);
const shortened = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function forWhom(a) {
  const names = a.callers.length > NAMES_MAX
    ? [...a.callers.slice(0, NAMES_MAX), `${a.callers.length - NAMES_MAX} more`]
    : a.callers;
  if (!a.direct) return `for ${listed(names)}`;
  return names.length
    ? `for ${listed(names)} and on its own chat page`
    : 'on its own chat page (or for an app that calls it directly)';
}

function line(a, { verb = 'is', nameMax = Infinity } = {}) {
  return `"${shortened(String(a.profileName), nameMax)}" ${verb} in the middle of ${a.count === 1 ? 'an answer' : `${a.count} answers`} ${forWhom(a)}`;
}

// The sentences a confirm needs, on their own so that one which is shown
// anyway can carry them too. '' when nothing is being answered.
export function cutLines(answers) {
  if (!answers || !answers.length) return '';
  return `${answers.map((a) => `${line(a)}.`).join('\n')}\n${total(answers) === 1 ? 'Stopping it now cuts that answer off.' : 'Stopping now cuts those answers off.'}`;
}

// Another program wants the card, and answers are under way: they have
// `seconds` to end.
export function waitingNotice({ who, answers, seconds }) {
  const one = total(answers) === 1;
  return {
    title: `${who || 'Another program'} needs the GPU`,
    content: `${answers.map((a) => `${line(a, { nameMax: NOTICE_NAME_MAX })}.`).join(' ')} ${one ? 'It has' : 'They have'} ${seconds} s to finish, then ${one ? 'it is' : 'they are'} cut off.`,
  };
}

// ... and did not.
export function cutNotice({ who, answers, seconds }) {
  const one = total(answers) === 1;
  return {
    title: one ? 'An answer was cut off' : `${total(answers)} answers were cut off`,
    content: `${who || 'Another program'} needed the GPU${seconds > 0 ? `, and ${seconds} s were not enough` : ''}. ${answers.map((a) => `${line(a, { verb: 'was', nameMax: NOTICE_NAME_MAX })}.`).join(' ')}`,
  };
}
