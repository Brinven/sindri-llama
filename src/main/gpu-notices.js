'use strict';
// What Sindri says about the graphics card it finds (3.5.5, PRD §4.22). It is
// made for one NVIDIA card. Decided 2026-12-15: a PC with none, or with two, is
// told so rather than supported, and the updater keeps to CUDA 13 builds and
// says when they will not run here.
//
// Three places, one reading (hardware.js gpuSurvey):
//   strip    under the header on every page: no card, or more than one. Dismiss
//            is remembered for the cards it was pressed for.
//   line     on the Setup page, always: the cards and the driver.
//   updater  beside Check for llama.cpp update: what the builds it downloads
//            need and this PC lacks. A warning, never a refusal.
//
// The rule for every sentence here: it is said only when what it rests on was
// read. A driver that did not answer, a generation or a version that cannot be
// read, means silence, not a guess.
const { getSetting, setSetting } = require('./db');
const { SETTINGS } = require('./shared/settings-keys.js');
const hardware = require('./hardware');

// What a PC without a card to read loses. It holds for a missing nvidia-smi
// too: the readers behind every number ask the same tool.
const WITHOUT_A_CARD = ' Sindri is made for an NVIDIA card: without one the memory bar has no limit to show, and sweeps and tests do not start. '
  + 'The llama.cpp builds Sindri downloads are for NVIDIA cards too; without one they run a model on the processor.';

// { id, text } or null. The id names the cards, so that other cards are news.
function stripFor(gpu) {
  if (gpu.status === 'none') return { id: 'none', text: 'No NVIDIA graphics card was found.' + WITHOUT_A_CARD };
  if (gpu.status === 'no-tool') {
    return {
      id: 'no-tool',
      text: 'No NVIDIA graphics card was found: Sindri asks nvidia-smi, the tool that comes with NVIDIA\'s driver, and could not find it. '
        + 'If this PC has such a card, install the newest driver from NVIDIA.' + WITHOUT_A_CARD,
    };
  }
  if (gpu.status === 'ok' && gpu.cards.length > 1) {
    const labels = gpu.cards.map(hardware.cardLabel);
    return {
      id: `cards:${labels.join('+')}`,
      // llama.cpp's default, seen on b13359 with its own two-card emulation.
      text: `This PC has ${gpu.cards.length} NVIDIA cards, and Sindri reads only the first: ${labels[0]}. llama.cpp spreads a model over all of them, `
        + 'so the memory bar and a sweep count one card where the model uses more. To keep a model on that card, set --device in its profile '
        + '(llama-server --list-devices prints the names).',
    };
  }
  return null;
}

function lineFor(gpu) {
  if (gpu.status === 'none') return 'No NVIDIA card found';
  if (gpu.status === 'no-tool') return 'No NVIDIA card found (there was no nvidia-smi to ask, the tool that comes with NVIDIA\'s driver)';
  if (gpu.status !== 'ok') return `The NVIDIA driver did not answer, so the card is not known (${gpu.detail})`;
  const cards = gpu.cards.map(hardware.cardLabel).join(' and ') + (gpu.cards.length > 1 ? ' (Sindri reads the first)' : '');
  const driver = gpu.driver ? ` · driver ${gpu.driver}${gpu.driverCuda ? `, CUDA ${gpu.driverCuda}` : ''}` : '';
  return cards + driver;
}

// "cuda-13" (the setting) or "…-cuda-13.5-x64.zip" (a release's zip) ->
// { major, minor }, minor null when it is not named. null: not a CUDA build.
function cudaBuildOf(name) {
  const m = /\bcuda-(\d+)(?:\.(\d+))?/.exec(String(name || ''));
  return m ? { major: Number(m[1]), minor: m[2] === undefined ? null : Number(m[2]) } : null;
}

// What llama.cpp's CUDA 13 builds need. Two sources, read 2026-12-17:
//   - NVIDIA's CUDA release notes, table 3: any 13.x runs on driver 580 or
//     newer. And its compatibility guide: code shipped as PTX, which the
//     driver itself must finish, does not work on a driver older than the
//     toolkit it was made with.
//   - the fat binaries inside b13359's ggml-cuda.dll, which agree with
//     llama.cpp's ggml-cuda/CMakeLists.txt: finished code for compute
//     capability 8.6, 8.9, 10.3, 12.0 and 12.1 (RTX 30, 40, 50); PTX alone for
//     7.5, 8.0 and 9.0 (RTX 20 and GTX 16 are 7.5); nothing below 7.5. The
//     same build's cuda-12.4 DLL, read too, goes down to 5.0 (GTX 900).
// No card that fails has been in front of Sindri: what happens on one is
// NVIDIA's and llama.cpp's word. That is why this warns and refuses nothing.
const CUDA_13_DRIVER = 580;
const CUDA_13_OLDEST_CARD = 7.5;
const CUDA_12_OLDEST_CARD = 5;
const FINISHED_BY_THE_DRIVER = [7.5, 8, 9];

// Sentences for what keeps `build` from running on this PC; [] when nothing
// is known to. The card comes first: a driver cannot cure it.
function buildWarnings(gpu, build) {
  if (gpu.status !== 'ok' || !build || build.major !== 13) return [];
  const out = [];
  // Two of the same card are one thing to say.
  const cards = gpu.cards.filter((c, i) => gpu.cards.findIndex((o) => o.name === c.name && o.computeCap === c.computeCap) === i);
  const tooOld = cards.filter((c) => c.computeCap != null && c.computeCap < CUDA_13_OLDEST_CARD);
  for (const c of tooOld) {
    out.push(`${c.name} is too old for the builds Sindri downloads: they are made for CUDA 13, which left out every card before the GTX 16 and RTX 20 series, and no driver changes that.`
      + (c.computeCap >= CUDA_12_OLDEST_CARD ? ' llama.cpp also publishes CUDA 12 builds, which still cover this card: download one from its GitHub releases and register it above.' : ''));
  }
  const rest = cards.filter((c) => !tooOld.includes(c));
  if (!rest.length || !gpu.driver) return out;
  if (Number.parseInt(gpu.driver, 10) < CUDA_13_DRIVER) {
    out.push(`The NVIDIA driver here is ${gpu.driver}, and the builds Sindri downloads need ${CUDA_13_DRIVER} or newer (they are made for CUDA 13). With this driver a model would run on the processor, not on the card. Install the newest driver from NVIDIA first.`);
    return out;
  }
  const driverCuda = cudaBuildOf(gpu.driverCuda && `cuda-${gpu.driverCuda}`);
  const older = build.minor != null && driverCuda
    && (driverCuda.major < build.major || (driverCuda.major === build.major && driverCuda.minor < build.minor));
  const waiting = older ? rest.filter((c) => FINISHED_BY_THE_DRIVER.includes(c.computeCap)) : [];
  if (waiting.length) {
    out.push(`This build is made for CUDA ${build.major}.${build.minor}, and for ${waiting.map((c) => c.name).join(' and ')} the driver has to be at least as new. The one here, ${gpu.driver}, stops at CUDA ${gpu.driverCuda}, so a model would probably fail on the card. Install the newest driver from NVIDIA first.`);
  }
  return out;
}

// What the pages show. `updater` is what is known before a check, from the
// setting; a check's own answer carries the sentences for the build it offers.
async function currentState() {
  const gpu = await hardware.gpuSurvey();
  const strip = stripFor(gpu);
  const dismissed = getSetting(SETTINGS.gpuNoticeDismissed, '');
  return {
    strip: strip && strip.id !== dismissed ? strip : null,
    line: lineFor(gpu),
    updater: buildWarnings(gpu, cudaBuildOf(getSetting('llama_update_variant', 'cuda-13'))),
  };
}

function dismissStrip(id) { setSetting(SETTINGS.gpuNoticeDismissed, String(id)); }

function registerGpuNotices() {
  const { handle } = require('./ipc-handle');
  handle('gpu-notices:state:get', () => currentState());
  handle('gpu-notices:strip:dismiss', (e, id) => dismissStrip(id));
}

module.exports = { registerGpuNotices, currentState, dismissStrip, stripFor, lineFor, buildWarnings, cudaBuildOf };
