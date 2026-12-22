# Developing Sindri

How to run Sindri from source, test a change, and which rules a change has to
keep. What Sindri does and how to install it is in [README.md](README.md).

## Set up

You need Windows, Node 22.12 or newer with the npm that comes with it, and, for
more than half of the tests, a llama.cpp build with `llama-server.exe`. No
compiler: both native modules ship their binaries.

```
npm ci
npm run dev
```

The first `npm run dev` downloads Electron (about 150 MB). `start.bat`,
`stop.bat` and `restart.bat` do the same from Explorer; `stop.bat` ends only
what runs from this folder.

| Command | What it does |
|---|---|
| `npm run dev` | the app with live reload of the pages; a change in `src/main` needs a restart |
| `npm run lint` | ESLint; keep it at zero problems |
| `npm test` | every gate, one after the other |
| `npm run build:dir` | an unpacked app in `dist\win-unpacked` |
| `npm run build` | the installer, `dist\Sindri-Setup-<version>.exe`, unsigned |

**`npm run dev` opens your real data.** It shares `%APPDATA%\Sindri` with an
installed Sindri, and only one of the two runs at a time. If your change adds a
database step (see below), running it upgrades that database, and the installed
app will then refuse to open it. To stay away from your own data, build with
`npm run build:dir` and give it a folder:

```
dist\win-unpacked\Sindri.exe --user-data-dir=C:\some\empty\folder
```

## Where the code is

| Path | Contents |
|---|---|
| `src/main/` | Electron's main process, CommonJS, one file per concern: processes, database, files, the proxy |
| `src/main/shared/` | pure functions and constants used by both sides, ES modules; nothing in here imports from `src/main` |
| `src/renderer/` | the pages, React and Tailwind |
| `resources/flag-overlay.json` | how known flags are shown: label, widget, range, help text, warnings |
| `tools/` | the gates (`*-smoke-electron.js`), the page proofs, the calibration scripts |
| `assets/icon/`, `build/` | the icon's sources and what the installer is built from |

The overlay is copied to `%APPDATA%\Sindri` the first time it is needed, and that
copy is the one the app reads. New entries reach an existing copy by themselves. A
*changed* entry does not, unless its old shape is listed in `SUPERSEDED` in
`src/main/overlay.js`.

Comments cite documents that are not in this repository: `PRD §4.11`,
`CLAUDE.md`, `lesson #12`, `review B14`, `AD-4`. They are the maintainer's
working notes, and no code reads them.

## Tests

A gate is a script that runs the real main-process code in Electron without a
window and prints `PASS` or `FAIL`. They run one at a time, because they share
one data folder, `%APPDATA%\Sindri-smoke`, which is emptied each time. Your own
Sindri's data is not touched.

```
npm test                       stops at the first failure
npm test -- --continue         keeps going after one
npm test -- --only=m4,m9       only these
npm test -- --verbose          prints each gate's full output
npm test -- --timeout=900      seconds one gate may take (600, or 1800 with a
                               real model or downloads switched on)
npm test -- --anyway           runs although Sindri is measuring
```

The full run takes about twelve minutes. Some gates need things from your PC:

- **a llama.cpp build**: the newest one Sindri has installed is used;
- **a small chat model**, about 1.3 GB, for the gates that talk to a real
  server on the CPU.

Copy `tools/smoke.example.env` to `tools/smoke.local.env` and fill in what you
have. That file lists every variable, including the ones that switch on the
parts left out by default: a real model on the graphics card, and real downloads
from GitHub and Hugging Face.

| A gate ends as | Meaning |
|---|---|
| `PASS` | it ran; parts it left out are listed at the end with the variable for each |
| `FAIL` | the last 40 lines of its output follow |
| `TIMED OUT` | it passed its limit and was ended with everything it had started |
| `COULD NOT RUN` | this PC lacks something it needs; the summary says what to set |
| `SKIPPED` | the whole gate is a part nobody switched on |

| Exit code | Meaning |
|---|---|
| 0 | everything this PC was asked to run passed |
| 1 | a gate failed or timed out |
| 2 | bad arguments |
| 3 | stopped: Sindri is running a sweep, and the gates would skew its numbers |
| 4 | nothing failed, but some gates could not run here |

### What each gate covers

| Gate | Covers |
|---|---|
| `runner` | the test runner itself |
| `m0` | the database, the bridge between pages and main process, no native `alert()`, licences, no spell checker |
| `migrate` | upgrading an older database without losing anything |
| `m1` | registering llama.cpp builds and reading their version |
| `m2` | reading `--help` into the flag list, and what changed between two builds |
| `m3` | turning the flag list into a form |
| `m4` | reading and writing command lines, quoting by the Windows rules |
| `m5` | GGUF headers, hostile ones included, and the VRAM estimate |
| `m6` | the warnings and blocks before a launch |
| `m7` | the server dies when Sindri is killed |
| `m8` | reading the server's log: what was asked for against what it did |
| `m9` | crash reports, restarts, leftover servers, how long a load may take, one launch at a time |
| `m10` | profiles and run history |
| `m11` | llama-swap import and export |
| `m12` | scanning model folders |
| `h0` | chat templates |
| `h2` | the proxy's unload, hold and release calls |
| `p0` | the proxy's port and route list, who may call it, the request log |
| `p1` | requests passed through unchanged, streaming |
| `p2` | loading and swapping models on demand |
| `p3` | idle unload, pinned models, a server that dies |
| `p5` | slow, failing and endless loads; clients that leave or stop reading |
| `cut` | a stop that would cut off an answer asks or tells first |
| `x0` `x1` `x2` | routes to other servers; `x2` needs a running FreeToken |
| `s1` to `s5` | the sweep, which looks for the fastest offload setting |
| `f1` to `f4` | the overnight queue of sweeps |
| `d1` to `d4` | draft models (speculative decoding) in a sweep |
| `gpu` | which graphics card there is, and what is said about it |
| `update` | downloading and installing llama.cpp builds |
| `models` | downloading, deleting and pairing model files |
| `backup` | backing up and restoring models |
| `list` | exporting the model list |
| `tray` | the tray icon, notices, Start menu entries |

### The pages

No gate shows a page. Three scripts drive the real pages instead; run the one
that covers what you changed:

| Script | Run it after a change to |
|---|---|
| `npm run ui:proof` | the profile editor, the Profiles page, the app shell |
| `npm run ui:proof:cut` | any button that stops or starts a server, the Sweep page's context box |
| `npm run ui:proof:notices` | the Models page, the Setup page's update panel, the import and export on Profiles, the graphics card notices |

For anything else, `tools/ui-shot.js` opens one page, clicks, types, checks for
text and saves a screenshot. Its options are at the top of the file. It shows
the last build, so run `npx electron-vite build` first.

These use the gates' data folder: never run them beside `npm test`. Unlike
`npm test`, they do not check whether Sindri is sweeping.

### What the built app sends

`npm run net:check` starts the app in `dist\win-unpacked` twice, clicks nothing,
and lists every address it asked for. There must be none. Run it on a build that
is to be published and after an Electron update.

### Calibration

These compare the code with your own servers' logs and model files. They are not
gates: they print, and you judge. Run like this, all four only read your
Sindri's data, and Sindri may be open.

| Script | Run it |
|---|---|
| `npm run kv:validate` | before and after a change to the memory estimate (context cache) |
| `npm run vram:validate` | before and after a change to how used memory is added up |
| `npm run gguf:golden -- <out.json>` | before and after a change to the GGUF reader, then compare the two files |
| `npm run log:liveness` | after llama.cpp updates: names log lines Sindri used to recognise and no longer does |

## What a change has to keep

Write the test first and see it fail. For a gate that was green from the start,
`tools/mutate.js` breaks the code on purpose and shows whether the gate notices.

**Flags**
- Flags are read from the installed build's `--help`. There is no flag list in
  the code. A flag the overlay does not know still appears, under Advanced.
- A part of a pasted command line that Sindri does not understand is kept,
  shown, and given a reason. It is never dropped.

**Servers**
- A `llama-server` never outlives Sindri (a Windows Job Object ends it), and is
  never called running before its `/health` says so.
- Launches go through `startProfile` in `supervisor.js`, which does one at a
  time. A new way to stop a server asks or tells first (`cut-warning.js`).
- An unknown flag is a mistake in the settings: never restart on it.

**Network**
- No telemetry. Sindri contacts Hugging Face and GitHub, each only after a click,
  and sends no token. Any other server is one the user added as a route.
- A download gets its real name only after its SHA-256 matched the one the site
  lists. A llama.cpp build is not unpacked or run before that.
- The proxy answers only programs and pages of this PC. A new endpoint goes in
  `ENDPOINTS` in `proxy.js`, so that check runs before it.

**Files from elsewhere**
- A GGUF header, a backup's settings file and a llama-swap config are untrusted.
  Sizes and counts have limits (`gguf-meta.js`), and a network or device path in
  the last two is refused before anything touches it (`shared/network-path.js`).
- A backup's settings file counts only beside its model's copy
  (`settingsInPlace` in `backup-files.js`): a NAS or a drive may keep deleted
  folders inside the backup folder, names and all. Read the backup folder
  through `readAll` or `restoreList`, never `listSettingsFiles` alone.
- A share whose host is switched off holds a file call for about 21 seconds,
  and the backup's file calls run on the main thread. So whatever reaches the
  backup folder asks first whether its drive or share answers
  (`backup-reach.js`, 2.5 s at most, off the main thread): a new handler goes
  through a door (`door` in `model-backup.js`, `planRemoveAsked` and
  `applyRemoveAsked` in `models.js`, the `…Asked` functions in `profiles.js`)
  or awaits `settle()` itself. "No answer" is never "gone": nothing is dropped
  from the backup index for a share that was only silent, and a profile write
  that was left undone is made when the share answers again. Gate `backup`,
  legs `net 2a` to `2g`, calls each door cold against a share that never
  answers.

**Data**
- A database change is a new `step(N, …)` at the end of `migrate()` in `db.js`,
  with `LATEST = N`, safe to run twice. Gates `m0` and `migrate` hold the number.
- The VRAM figure is an estimate and is labelled as one wherever it is shown.

**Style**
- Function components and hooks, no state library, Tailwind classes, no CSS-in-JS.
- A page talks to the main process only through `src/main/preload.js`. Channels
  are named `<module>:<thing>:<action>`, and gate `m0` checks both ends.
- Messages to the user go through `api.app.alert` and `api.app.confirm`: the
  native ones leave text fields dead on Windows.
- `.bat` files need CRLF line ends; `.gitattributes` sees to it.

## Dependencies

- Versions are exact, and a release younger than seven days is not installed.
  That needs npm 11.10 or newer: `npm config get min-release-age` must print
  `7`. Older ones ignore the setting without a word. `npm ci` works with any.
- A package that ends up in the app ships with its licence: add its file under
  `extraFiles` in `electron-builder.yml`. Gate `m0` names one that is missing.
- No package runs a script when it is installed (`ignore-scripts` in `.npmrc`).
  That switches off this project's own `pre…` and `post…` scripts too.
- Vite stays on 7 and `@vitejs/plugin-react` on 5: electron-vite 5 does not
  accept Vite 8, and plugin-react 6 needs it.
- `npm audit` reports 13 problems, all in the tool that builds the installer. Nothing
  that ships is among them: `npm audit --omit=dev` reports none. Electron does
  ship but is listed as a development package, so look for it in the full list.
  Do not run `npm audit fix --force`: it installs an older electron-builder.

## Licence

Sindri is under the [MIT licence](LICENSE).
