import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Sindri's own version, shown in the header (3.5.4). It is written into the
// renderer when the bundle is built, not asked of Electron when it runs:
// app.getVersion() is this number in the installed app, and Electron's own
// (44.5.0, measured 2026-12-15) whenever Electron is started on a script —
// every gate, ui-shot — so a page proof could not have shown the real one.
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8'));

// src/main is CommonJS on purpose: the smoke tests (tools/mN-smoke-electron.js)
// require() these modules directly under plain Electron.
// Rollup does not follow require() calls between CJS modules, so instead of one
// bundle, every main module is emitted 1:1 into out/main where the runtime
// require('./x') calls resolve naturally.
const mainInputs = Object.fromEntries(
  readdirSync(resolve(import.meta.dirname, 'src/main'))
    .filter((f) => f.endsWith('.js') && f !== 'preload.js')
    .map((f) => [f.replace(/\.js$/, ''), resolve(import.meta.dirname, 'src/main', f)])
);
// src/main/shared is ESM (its package.json says so) and is consumed by BOTH
// targets: the renderer imports it, and main `require()`s it — Electron 43 is
// Node 24, where require(esm) is native, which is how the smokes run it from
// source. For the built app the same files are emitted as CJS into
// out/main/shared so main's runtime require('./shared/x.js') resolves 1:1.
const sharedInputs = Object.fromEntries(
  readdirSync(resolve(import.meta.dirname, 'src/main/shared'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => ['shared/' + f.replace(/\.js$/, ''), resolve(import.meta.dirname, 'src/main/shared', f)])
);
Object.assign(mainInputs, sharedInputs);

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: mainInputs,
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { lib: { entry: 'src/main/preload.js' } }
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    define: { __SINDRI_VERSION__: JSON.stringify(version) },
    // Port 5186 live-verified free 2026-07-18. strictPort so a squatter fails loudly
    // instead of silently shifting the port (the 4585 lesson).
    server: { port: 5186, strictPort: true }
  }
});
