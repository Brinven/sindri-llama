'use strict';
// The taskbar button's overlay dot (2026-10-07): whether Sindri holds a model
// ON THE CARD is visible without opening the window. Green once a llama-server
// is 'running' — past /health, hard rule 2 — amber while one is spawning or
// loading, nothing otherwise. A CPU-only run (`--device none`) never lights it
// (2026-10-18): it holds no VRAM, and the CPU embedder is loaded all day, so
// counting it kept the dot green from boot to quit. The supervisor calls
// update() from the one place a run's status is pushed; the icon is only
// touched when the answer changes.

const COLORS = { running: [0x6f, 0xbf, 0x73], loading: [0xe0, 0xb3, 0x4c] }; // index.css --color-ok / --color-warn
const DESCRIPTIONS = { running: 'A model is loaded', loading: 'A model is loading' };
const SIZE = 32; // Windows shows the overlay at 16 px and scales this down on a 100% display

let getWindow = () => null;
let shown = null; // the badge on the taskbar now: 'running' | 'loading' | null
const images = {};

function init(windowGetter) {
  if (typeof windowGetter === 'function') getWindow = windowGetter;
}

// What the badge should say for a set of runs ({ state, cpuOnly }).
function badgeFor(runs) {
  const states = runs.filter((r) => !r.cpuOnly).map((r) => r.state);
  if (states.includes('running')) return 'running';
  if (states.includes('spawning') || states.includes('loading')) return 'loading';
  return null;
}

// A filled, anti-aliased circle as a raw BGRA bitmap (premultiplied alpha).
function dotImage(kind) {
  if (images[kind]) return images[kind];
  const { nativeImage } = require('electron');
  const [r, g, b] = COLORS[kind];
  const buf = Buffer.alloc(SIZE * SIZE * 4);
  const c = (SIZE - 1) / 2;
  const radius = SIZE / 2 - 1;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const a = Math.max(0, Math.min(1, radius - Math.hypot(x - c, y - c) + 0.5));
      const i = (y * SIZE + x) * 4;
      buf[i] = Math.round(b * a);
      buf[i + 1] = Math.round(g * a);
      buf[i + 2] = Math.round(r * a);
      buf[i + 3] = Math.round(255 * a);
    }
  }
  images[kind] = nativeImage.createFromBitmap(buf, { width: SIZE, height: SIZE });
  return images[kind];
}

function update(runs) {
  const want = badgeFor(runs);
  if (want === shown) return;
  const win = getWindow();
  if (!win || win.isDestroyed() || typeof win.setOverlayIcon !== 'function') return;
  try {
    win.setOverlayIcon(want ? dotImage(want) : null, want ? DESCRIPTIONS[want] : '');
    shown = want;
  } catch (e) {
    console.error('[taskbar-badge] overlay icon failed:', e);
  }
}

module.exports = { init, update, badgeFor, dotImage, COLORS };
