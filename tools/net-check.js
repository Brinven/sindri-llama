'use strict';
// Which addresses does the built app ask for when nobody clicks anything? The
// README says none. Not a gate: it needs a packaged build, and a minute and a
// half. Run it on every build that is to be published, and after every Electron
// update, since what reaches out by itself is Electron (2026-12-17: its spell
// checker fetched a dictionary from Google on a PC set to another language,
// with every gate green).
//
//   npm run build:dir
//   npm run net:check                        dist\win-unpacked\Sindri.exe
//   npm run net:check -- <Sindri.exe>        another one
//
// It starts the app twice on an empty data folder of its own, as this PC is and
// as a PC set to Bulgarian, types into a text field, waits, quits, and reads
// Chromium's own network log. What Sindri asks for itself goes through Node's
// fetch and is not in that log: those calls are in model-download.js and
// llama-update.js, behind a click each, and `grep fetch( src/main` finds them.
// Exit code: 0 no address asked for, 1 at least one, or it could not be looked.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const exe = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist', 'win-unpacked', 'Sindri.exe'));
const WAIT_MS = 30_000;
const PORT = 9342;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ELECTRON = "process.getBuiltinModule('module').createRequire(process.execPath)('electron')";

// The app's main process, through the inspector.
async function attach(child) {
  for (let i = 0; i < 60 && child.exitCode === null; i++) {
    await sleep(500);
    let url;
    try { url = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json())[0].webSocketDebuggerUrl; } catch { continue; }
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('the inspector did not answer')); });
    let last = 0;
    const run = (expression) => new Promise((resolve, reject) => {
      const id = ++last;
      const on = (m) => {
        const reply = JSON.parse(m.data);
        if (reply.id !== id) return;
        ws.removeEventListener('message', on);
        const r = reply.result;
        if (!r || r.exceptionDetails) reject(new Error(`in the app: ${JSON.stringify((r && r.exceptionDetails) || reply.error)}`));
        else resolve(r.result.value);
      };
      ws.addEventListener('message', on);
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    return { run, close: () => ws.close() };
  }
  throw new Error('the app did not start');
}

async function addressesOf(work, extra) {
  fs.mkdirSync(work, { recursive: true });
  const log = path.join(work, 'net.json');
  const child = spawn(exe, [`--user-data-dir=${path.join(work, 'data')}`, `--log-net-log=${log}`, `--inspect=${PORT}`, ...extra], { stdio: 'ignore' });
  try {
    const main = await attach(child);
    await sleep(4000);
    const locale = await main.run(`${ELECTRON}.app.getLocale()`);
    const typed = await main.run(`(async () => {
      const w = ${ELECTRON}.BrowserWindow.getAllWindows()[0];
      w.focus();
      await w.webContents.executeJavaScript("window.netCheck = document.body.appendChild(document.createElement('textarea')); netCheck.focus()");
      for (const keyCode of 'helo wrld ') w.webContents.sendInputEvent({ type: 'char', keyCode });
      await new Promise((r) => setTimeout(r, 500));
      return w.webContents.executeJavaScript('netCheck.value');
    })()`);
    if (typed !== 'helo wrld ') throw new Error(`nothing was typed into the field: ${JSON.stringify(typed)}`);
    await sleep(WAIT_MS);
    await main.run(`setTimeout(() => ${ELECTRON}.app.quit(), 500); 1`);
    main.close(); // with the inspector attached the app waits for it to let go
    for (let i = 0; i < 30 && child.exitCode === null; i++) await sleep(500);
    if (child.exitCode !== 0) throw new Error(`the app did not quit by itself (exit ${child.exitCode})`);
    const text = fs.readFileSync(log, 'utf8');
    if (!/"constants":/.test(text) || !/"events":/.test(text)) throw new Error('the network log is not whole');
    // Without what follows the "?": a server writes this PC's address in there.
    const asked = [...text.matchAll(/"url":"((?:https?|wss?):\/\/[^"?]+)/g)].map((m) => m[1]);
    return { locale, asked: [...new Set(asked)] };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

(async () => {
  if (!fs.existsSync(exe)) throw new Error(`no build at ${exe}: npm run build:dir`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sindri-net-'));
  let found = 0;
  try {
    for (const [name, extra] of [['as this PC is', []], ['as a PC set to Bulgarian', ['--lang=bg']]]) {
      const { locale, asked } = await addressesOf(path.join(root, String(extra.length)), extra);
      console.log(`${name} (${locale}): ${asked.length ? `${asked.length} address(es) asked for\n  ${asked.join('\n  ')}` : 'no address asked for'}`);
      found += asked.length;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  process.exitCode = found ? 1 : 0;
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
