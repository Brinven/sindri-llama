'use strict';
// Model backup and restore gate (PRD §4.19, 3.4.0).
//
// Everything runs in the Sindri-smoke userData: a `lib` model folder and a
// `bak` backup folder under it, small synthetic GGUFs with random padding (so
// a spliced or repeated range cannot pass for the right bytes), and profiles
// saved through profiles.js. Nothing touches a real library, a real backup or the
// real %APPDATA%\Sindri. No network.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, guardFs, requireBuild } = require('./_smoke-helpers');

const dir = setupSmokeEnv('BACKUP');
const exists = (p) => fs.existsSync(p);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// Remove a folder the gate itself filled a moment ago. A scanner (antivirus, an
// indexer, a backup program) may still have one of those files open, and
// Windows then leaves the folder non-empty for a beat: ENOTEMPTY, which once
// read as a caught mutation 600 lines before the leg under test (2026-12-15).
// Node retries those errors itself when told to.
const wipe = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

// A GGUF at `p` with `bytes` of random padding after a real header.
function mkGguf(p, bytes = 4096, opts = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  makeTestGguf(p, { padBytes: bytes, ...opts });
  const buf = fs.readFileSync(p);
  crypto.randomFillSync(buf, buf.length - bytes);
  fs.writeFileSync(p, buf);
  return p;
}

// A PowerShell child that opens `p` the way a scanner or backup program does
// (read, no delete sharing — so Windows will not rename over it), holds it for
// `ms`, then lets go. Resolves once the file is held; `done` once released.
function holdFile(p, ms) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = [System.IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${ms}; $f.Close()`],
  { env: { ...process.env, HOLD_PATH: p }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const done = new Promise((r) => child.once('exit', r));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('the holder child never opened the file')), 20_000);
    child.stdout.on('data', (c) => { if (String(c).includes('HELD')) { clearTimeout(t); resolve({ child, done }); } });
    child.once('exit', (code) => { clearTimeout(t); reject(new Error(`the holder child exited ${code} before holding the file`)); });
  });
}

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const models = require('../src/main/models');
    const lib = path.join(dir, 'lib');
    const bak = path.join(dir, 'bak');
    fs.mkdirSync(lib, { recursive: true });
    fs.mkdirSync(bak, { recursive: true });
    models.setModelDirs([lib]);

    // ------------------------------------------------------------ leg 0
    // The shared disk helpers (disk-utils.js): the downloader, split-parts and
    // the backup all hash, compare files and keep the free-space rule there.
    {
      const du = require('../src/main/disk-utils');
      const f = path.join(dir, 'abc.txt');
      const fLink = path.join(dir, 'abc-link.txt');
      const fCopy = path.join(dir, 'abc-copy.txt');
      fs.writeFileSync(f, 'abc');
      assert(await du.sha256Of(f) === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'sha256 of abc');
      let seen = 0;
      const ac = new AbortController();
      assert(await du.sha256Of(f, ac.signal, (n) => { seen += n; }) === sha256(Buffer.from('abc')), 'sha256Of with a signal and a byte counter');
      assert(seen === 3, `onBytes counted ${seen} bytes, expected 3`);
      fs.linkSync(f, fLink);
      fs.copyFileSync(f, fCopy);
      assert(du.sameFile(f, fLink), 'a hard link is the same file');
      assert(!du.sameFile(f, fCopy), 'a copy is not the same file');
      assert(!du.sameFile(f, path.join(dir, 'nope')), 'a missing file is never the same file');
      assert(typeof du.fileKey(f) === 'string' && du.fileKey(path.join(dir, 'nope')) === null, 'fileKey');
      // The free-space rule (3.5.5, C7): an eighth of the system drive, 100 GB
      // at most and 5 at least; 5 on any other drive, whatever its size. Sizes
      // in GB as Windows counts them, each expectation worked by hand.
      for (const [system, size, keeps, what] of [
        [true, 929.7, 100, 'a 1 TB drive: an eighth would be 116'],
        [true, 800, 100, 'where the cap begins'],
        [true, 476, 59.5, 'a 512 GB drive'],
        [true, 238, 29.75, 'a 256 GB drive'],
        [true, 119, 14.875, 'a 128 GB drive'],
        [true, 32, 5, 'a tiny one: an eighth would be 4'],
        [false, 5589, 5, 'a 6 TB data drive'],
        [false, 238, 5, 'a small data drive'],
      ]) {
        assert(du.floorFor(system, size * du.GB) === keeps * du.GB, `${what}: keeps ${keeps} GB, not ${du.floorFor(system, size * du.GB) / du.GB}`);
      }
      const sysDrive = process.env.SystemDrive || 'C:';
      const dataDrive = sysDrive.toUpperCase() === 'O:' ? 'P:' : 'O:'; // need not exist: its size is not asked
      assert(du.isSystemDrive(sysDrive + '\\x') && !du.isSystemDrive(dataDrive + '\\x'), 'isSystemDrive');
      const here = fs.statfsSync(sysDrive + '\\');
      assert(du.minFreeBytes(sysDrive + '\\no\\such\\folder') === du.floorFor(true, Number(here.blocks) * Number(here.bsize)), 'the system drive is held to its own size, asked of the drive and not of the folder');
      assert(du.minFreeBytes(dataDrive + '\\x') === 5 * du.GB, 'another drive keeps 5 GB');
      // The refusal says whose rule it is, the number, and what to do.
      const sysNote = du.floorNote(sysDrive + '\\x', '59.5 GB');
      assert(/Sindri's own rule/.test(sysNote) && sysNote.includes('59.5 GB') && /another drive/.test(sysNote) && /an eighth/.test(sysNote), `the system drive's sentence: ${sysNote}`);
      const dataNote = du.floorNote(dataDrive + '\\x', '5.0 GB');
      assert(/Sindri's own rule/.test(dataNote) && dataNote.includes('5.0 GB') && !/an eighth|Windows/.test(dataNote), `another drive's sentence: ${dataNote}`);
      assert(du.freeBytes(dir) > 0, 'freeBytes reads the drive');
      ok('leg 0: disk helpers');
    }

    // A real build for the command line's registry (AD-4 parse-back).
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const { setSetting } = require('../src/main/db');
    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    const regFlags = (await reg.ensureRegistry(build.id)).flags;
    setSetting('active_build_id', String(build.id));

    // The leg-14 fixture, reused by later legs: a model with an mmproj beside
    // it, a drafter in another repo folder, a chat template outside every
    // model folder, and a profile pointing at all of them plus a folder.
    const m = mkGguf(path.join(lib, 'pubA', 'repoA', 'M-Q4_K_M.gguf'), 64 * 1024);
    const inLine = /[\s']/.test(m) ? `"${m}"` : m; // on a command line: the path has this PC's user folder in it, John Smith's too
    const mm = mkGguf(path.join(lib, 'pubA', 'repoA', 'mmproj-M-F16.gguf'), 16 * 1024);
    const d = mkGguf(path.join(lib, 'pubB', 'repoB', 'd-assistant.gguf'), 8 * 1024);
    const tplDir = path.join(dir, 'Tpl');
    fs.mkdirSync(tplDir, { recursive: true });
    const tpl = path.join(tplDir, 'X.jinja');
    fs.writeFileSync(tpl, '{{ messages }}');
    const loraDir = path.join(dir, 'lora-folder');
    fs.mkdirSync(loraDir, { recursive: true });
    models.scanModels();
    const p1 = await profiles.saveProfile({
      name: 'P1', buildId: build.id,
      args: { '--model': m, '--model-draft': d, '--chat-template-file': tpl, '--lora': loraDir, '--ctx-size': '8192' },
    });
    assert(p1.ok, `saving P1: ${p1.message || p1.reason}`);
    const p1Shape = () => profiles.getProfile(p1.id);

    // ------------------------------------------------------------ leg 14
    // What a backup holds (backup-files.js).
    const bf = require('../src/main/backup-files');
    {
      const s = bf.collectBackupSet(m);
      assert(s.ok, `collectBackupSet: ${s.detail || s.reason}`);
      assert(s.model.hfRepo === 'pubA/repoA', `hfRepo from the path, got ${s.model.hfRepo}`);
      const roles = Object.fromEntries(s.files.map((f) => [f.relPath, f.role]));
      assert(roles['pubA\\repoA\\M-Q4_K_M.gguf'] === 'model', 'the model itself');
      assert(roles['pubA\\repoA\\mmproj-M-F16.gguf'] === 'mmproj', 'the mmproj beside it');
      assert(roles['pubB\\repoB\\d-assistant.gguf'] === 'drafter', 'the drafter from another repo folder');
      assert(roles['_outside\\Tpl\\X.jinja'] === 'file', `the template outside the library: ${JSON.stringify(roles)}`);
      assert(s.files.length === 4, `four files, got ${s.files.length}`);
      assert(s.skipped.some((x) => x.path === loraDir && /folder/.test(x.why)), 'a folder arg is named, not copied');
      assert(s.files.some((f) => f.path === tpl), 'a path keeps its case');
      assert(s.profiles.length === 1 && s.profiles[0].name === 'P1', 'the profile travels');
      void mm;

      // An _outside clash: another X.jinja in another "Tpl" folder.
      const tpl2Dir = path.join(dir, 'other', 'Tpl');
      fs.mkdirSync(tpl2Dir, { recursive: true });
      const tpl2 = path.join(tpl2Dir, 'X.jinja');
      fs.writeFileSync(tpl2, 'other');
      const taken = new Map();
      const r1 = bf.relPathFor(tpl, [lib], taken);
      const r2 = bf.relPathFor(tpl2, [lib], taken);
      const r1again = bf.relPathFor(tpl, [lib], taken);
      assert(r1.relPath === '_outside\\Tpl\\X.jinja' && r1.root === null, 'outside file relPath');
      assert(/^_outside\\Tpl\\X-[0-9a-f]{8}\.jinja$/.test(r2.relPath), `a clash gets a hash suffix, got ${r2.relPath}`);
      assert(r1again.relPath === r1.relPath, 'the same file keeps its relPath');
      assert(bf.relPathFor(m, [lib], new Map()).relPath === 'pubA\\repoA\\M-Q4_K_M.gguf', 'library relPath');

      // The command line parses back to the same args (AD-4).
      const line = bf.commandLineFor(p1Shape());
      assert(line.startsWith('llama-server '), `command line: ${line}`);
      const reparsed = require('../src/main/arg-parser').parseString(line.replace(/^llama-server /, ''), regFlags, {});
      assert(reparsed.args['--model'] === m, `--model parses back: ${reparsed.args['--model']}`);
      assert(String(reparsed.args['--ctx-size']) === '8192', '--ctx-size parses back');
      assert(reparsed.args['--chat-template-file'] === tpl && reparsed.args['--model-draft'] === d, 'file args parse back');
      // An arg the registry lacks is written out, never dropped.
      const odd = bf.commandLineFor({ ...p1Shape(), args: { ...p1Shape().args, '--not-a-real-flag': 'v 1' } });
      assert(odd.includes('--not-a-real-flag "v 1"'), `an unknown arg is kept: ${odd}`);
      // Written with the one quoting function (3.5.4, review B8). A folder
      // with a space that ends in a backslash used to be written "C:\my dir\",
      // whose closing quote Windows — and Sindri — read as part of the value,
      // with every flag after it; and a value with a single quote was written
      // bare, which opens a quote for Sindri's reader.
      const dirArg = 'C:\\my dir\\';
      const oddLine = bf.commandLineFor({ ...p1Shape(), args: { ...p1Shape().args, '--not-a-real-flag': dirArg, '--another-unknown': "it's" } });
      const oddBack = require('../src/main/arg-parser').parseString(oddLine.replace(/^llama-server /, ''), regFlags, {});
      assert(JSON.stringify(oddBack.unrecognized.map((u) => u.tokens)) === JSON.stringify([['--not-a-real-flag', dirArg], ['--another-unknown', "it's"]]),
        `two unknown args parse back as themselves: ${JSON.stringify(oddBack.unrecognized.map((u) => u.tokens))} from ${oddLine}`);
      assert(oddBack.args['--model'] === m && String(oddBack.args['--ctx-size']) === '8192', `the known args beside them parse back: ${oddLine}`);
      const entry = bf.profileEntry(p1Shape());
      assert(entry.sindriProfileId === p1.id && entry.deletedInSindriAt === null && entry.buildVersionAuthored === build.version
        && entry.commandLine === line && entry.args['--ctx-size'] === '8192', 'profileEntry shape');
      assert(bf.settingsPathFor(bak, { name: 'M-Q4_K_M', relPath: 'pubA\\repoA\\M-Q4_K_M.gguf' })
        === path.join(bak, 'pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json'), 'settingsPathFor');
      ok('leg 14: backup set, relPaths, command line');
    }

    // ------------------------------------------------------------ leg 12
    // Paths read from a settings file are untrusted.
    {
      const good = { relPath: 'pubA\\repoA\\M.gguf', role: 'model', size: 1, mtimeMs: 1, sha256: 'a'.repeat(64) };
      const docWith = (files) => ({ sindriBackup: 1, model: 'M', files, profiles: [] });
      const f = path.join(dir, 'leg12.sindri-backup.json');
      bf.writeSettings(f, docWith([good]));
      assert(bf.readSettings(f).ok, `a good file reads: ${JSON.stringify(bf.readSettings(f))}`);
      for (const bad of ['..\\x.gguf', 'C:\\x.gguf', '\\\\srv\\s\\x.gguf', 'a\\..\\..\\x.gguf', 'a\\con\\x.gguf', '\\x.gguf', 'a\\b:c.gguf']) {
        bf.writeSettings(f, docWith([{ ...good, relPath: bad }]));
        assert(bf.readSettings(f).reason === 'unsafe-path', `relPath ${bad} must be refused`);
        bf.writeSettings(f, docWith([good, { ...good, relPath: 'pubA\\repoA\\L.gguf', linkOf: bad }]));
        assert(bf.readSettings(f).reason === 'unsafe-path', `linkOf ${bad} must be refused`);
      }
      bf.writeSettings(f, { ...docWith([good]), sindriBackup: 2 });
      assert(bf.readSettings(f).reason === 'newer-format', 'a newer format is not read');
      fs.writeFileSync(f, '{');
      assert(bf.readSettings(f).reason === 'unreadable', 'broken JSON is unreadable');
      assert(bf.readSettings(path.join(dir, 'none.json')).reason === 'unreadable', 'a missing file is unreadable');
      assert(bf.safeBackupRel('pubA\\repoA\\v1..5-Q4.gguf'), 'a name with .. inside it is a name, not a step up');
      assert(!exists(f + '.tmp'), 'writeSettings leaves no .tmp');
      ok('leg 12: untrusted settings files');

      // leg 12b: a scanner (antivirus, indexer, a backup program) holds a file
      // it just saw written for a moment, and Windows refuses to replace it
      // (EPERM) — hit on this gate's own second run, 2026-12-08. The write
      // waits it out instead of failing.
      if (process.platform === 'win32') {
        bf.writeSettings(f, docWith([good]));
        const held = await holdFile(f, 800);
        try {
          bf.writeSettings(f, { ...docWith([good]), model: 'after-hold' });
          assert(JSON.parse(fs.readFileSync(f, 'utf8')).model === 'after-hold', 'the new settings landed');
          assert(!exists(f + '.tmp'), 'no .tmp left behind');
        } finally {
          await held.done;
        }
        ok('leg 12b: a settings file held open for a moment is replaced once it is let go');
      }
    }

    // ------------------------------------------------- legs 4, 5, 5b, 6, 15
    // The copy engine (backup-jobs.js): every copy is read back and checked
    // before it takes its name; cancel and failure leave nothing behind.
    const bj = require('../src/main/backup-jobs');
    // Room enough on any PC: the gate's folders are on the system drive, where
    // Sindri keeps 100 GB free, and on 2026-12-16 C: had 98 for a moment. The
    // rule itself is asked below (leg 6, and disk-utils' own).
    const ROOM = { freeBytes: () => 500 * du.GB, minFreeBytes: () => 0 };
    bj.configure(ROOM);
    const du = require('../src/main/disk-utils');
    {
      const src = path.join(dir, 'eng', 'src.bin');
      fs.mkdirSync(path.dirname(src), { recursive: true });
      fs.writeFileSync(src, crypto.randomBytes(20 * 1024 * 1024));
      const srcSha = await du.sha256Of(src);
      const out = (n) => path.join(dir, 'eng', 'out', `copy-${n}.bin`);
      const ac = () => new AbortController().signal;

      // A good copy: same bytes, the source's mtime, no .part.
      const phases = [];
      const r = await bj.copyVerified(src, out(1), { signal: ac(), onBytes: () => {}, onPhase: (p) => phases.push(p) });
      assert(r.sha256 === srcSha && r.bytes === 20 * 1024 * 1024, 'copyVerified returns the hash and size');
      assert(await du.sha256Of(out(1)) === srcSha && !exists(out(1) + '.part'), 'the copy is whole and named');
      assert(phases.join(',') === 'copying,checking', `phases: ${phases}`);
      assert(Math.abs(fs.statSync(out(1)).mtimeMs - fs.statSync(src).mtimeMs) < 2000, 'the copy keeps the source mtime');
      // It never overwrites.
      await bj.copyVerified(src, out(1), { signal: ac() }).then(
        () => { throw new Error('copyVerified overwrote an existing file'); },
        (e) => assert(/already/.test(e.message), `refuses an existing name: ${e.message}`));
      // A wrong expected hash places nothing.
      await bj.copyVerified(src, out(2), { signal: ac(), expectedSha: 'b'.repeat(64) }).then(
        () => { throw new Error('a copy with the wrong expected hash was placed'); },
        (e) => assert(/SHA-256/.test(e.message) && !exists(out(2)) && !exists(out(2) + '.part'), `expected-hash mismatch: ${e.message}`));

      // leg 4: a byte flipped on the way to the disk is caught by the read-back.
      bj.configure({ corruptAtByte: 1000 });
      await bj.copyVerified(src, out(4), { signal: ac() }).then(
        () => { throw new Error('a corrupted copy was placed'); },
        (e) => assert(e.message.includes('copy-4.bin') && !exists(out(4)) && !exists(out(4) + '.part'), `corruption: ${e.message}`));
      bj.configure({ corruptAtByte: null });
      ok('leg 4: a copy that does not read back the same is not kept');

      // leg 5: cancel mid-copy.
      bj.configure({ chunkDelayMs: 50 });
      let started = false;
      const id5 = bj.enqueue({
        kind: 'backup', model: 'cancel-me',
        run: (ctx) => bj.copyVerified(src, out(5), { signal: ctx.signal, onBytes: () => { started = true; } }),
      });
      for (let i = 0; i < 200 && !started; i++) await new Promise((res) => setTimeout(res, 10));
      assert(started, 'the cancel leg copy started');
      assert(bj.cancel(id5).ok, 'cancel accepted');
      await bj.idle();
      bj.configure({ chunkDelayMs: 0 });
      const j5 = bj.list().find((j) => j.id === id5);
      assert(j5.state === 'cancelled', `cancelled job state: ${j5.state}`);
      assert(!exists(out(5)) && !exists(out(5) + '.part'), 'a cancelled copy leaves nothing');
      ok('leg 5: cancel mid-copy leaves nothing behind');

      // leg 5b: a .part left by an exit is cleared by the next copy.
      fs.mkdirSync(path.dirname(out(6)), { recursive: true });
      fs.writeFileSync(out(6) + '.part', 'stale');
      await bj.copyVerified(src, out(6), { signal: ac() });
      assert(await du.sha256Of(out(6)) === srcSha && !exists(out(6) + '.part'), 'stale .part replaced');
      ok('leg 5b: a stale .part from an earlier exit is cleared');

      // leg 6: the free-space rule, before a byte is written.
      bj.configure({ freeBytes: () => 12 * du.GB, minFreeBytes: () => 5 * du.GB });
      const sp = bj.spaceFor(bak, 10 * du.GB);
      assert(sp.ok === false && sp.reason === 'no-space' && /Sindri's own rule keeps 5\.0 GB/.test(sp.detail), `no room: ${JSON.stringify(sp)}`);
      assert(bj.spaceFor(bak, 6 * du.GB).ok, 'room enough');
      bj.configure(ROOM);
      ok('leg 6: too little free space is refused up front');

      // leg 15: one job at a time, in the order asked.
      const marks = [];
      const slow = (tag) => async () => { marks.push(`${tag}-start`); await new Promise((res) => setTimeout(res, 80)); marks.push(`${tag}-end`); return { tag }; };
      const a = bj.enqueue({ kind: 'backup', model: 'A', run: slow('A') });
      const b = bj.enqueue({ kind: 'restore', model: 'B', run: slow('B') });
      assert(bj.list().find((j) => j.id === b).state === 'queued', 'the second job waits');
      await bj.idle();
      assert(marks.join(',') === 'A-start,A-end,B-start,B-end', `order: ${marks}`);
      const ja = bj.list().find((j) => j.id === a);
      assert(ja.state === 'done' && ja.result.tag === 'A' && ja.kind === 'backup' && ja.model === 'A', 'job shape after done');
      const failing = bj.enqueue({ kind: 'backup', model: 'F', run: async () => { throw new Error('boom'); } });
      await bj.idle();
      const jf = bj.list().find((j) => j.id === failing);
      assert(jf.state === 'failed' && jf.error === 'boom', 'a failed job keeps its message');
      assert(!('controller' in jf) && !('run' in jf), 'list() shapes jobs for IPC');
      ok('leg 15: jobs run one at a time, in order');
    }

    // ------------------------------------------- legs 1, 1b, 2, 2b, 3, 8, 16
    // Backing up a model (model-backup.js), and the list marks.
    const mb = require('../src/main/model-backup');
    const B = (...segs) => path.join(bak, ...segs);
    const lowerP = (p) => path.resolve(p).toLowerCase();
    const runBackup = async (modelPath) => {
      const r = mb.startBackup(modelPath);
      assert(r.ok, `startBackup ${path.basename(modelPath)}: ${r.detail || r.reason}`);
      await bj.idle();
      const job = bj.list().find((j) => j.id === r.jobId);
      assert(job && job.state === 'done', `backup job of ${path.basename(modelPath)}: ${job && job.state} ${job && job.error}`);
      return job.result;
    };
    const sameBytes = async (a, b) => (await du.sha256Of(a)) === (await du.sha256Of(b));
    // A split model: part 1 + a table part (Qwen4's n-gram table shape).
    const p1o = (bytes) => ({
      arch: 'qwen4exp', split: { no: 0, count: 2, tensorsCount: 3 }, pleWidth: 128,
      tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes }, { name: 'output.weight', dims: [64, 64], type: 8, bytes }],
    });
    const tbo = (bytes) => ({
      arch: null, split: { no: 1, count: 2, tensorsCount: 3 }, padBytes: 0,
      tensors: [{ name: 'per_layer_token_embd.weight', dims: [128, 512], type: 8, bytes }],
    });
    const mkSplit = (p, opts) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      makeTestGguf(p, opts);
      const buf = fs.readFileSync(p); // randomise the last tensor's data: no two fixtures share bytes by accident
      crypto.randomFillSync(buf, buf.length - 4096);
      fs.writeFileSync(p, buf);
      return p;
    };
    {
      assert(mb.startBackup(m).reason === 'no-backup-dir', 'no backup folder set: refused with a reason');
      assert(bf.setBackupDir(bak).ok, 'set the backup folder');

      // leg 1: the leg-14 model.
      const r1 = await runBackup(m);
      const settings1 = B('pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json');
      assert(r1.settingsFile === settings1, `settings file path: ${r1.settingsFile}`);
      assert(await sameBytes(m, B('pubA', 'repoA', 'M-Q4_K_M.gguf')), 'the model copied whole');
      assert(await sameBytes(mm, B('pubA', 'repoA', 'mmproj-M-F16.gguf')), 'the mmproj copied');
      assert(await sameBytes(d, B('pubB', 'repoB', 'd-assistant.gguf')), 'the drafter copied');
      assert(await sameBytes(tpl, B('_outside', 'Tpl', 'X.jinja')), 'the outside template copied');
      const s1 = bf.readSettings(settings1);
      assert(s1.ok && s1.doc.files.length === 4, `settings file: ${JSON.stringify(s1).slice(0, 300)}`);
      for (const f of s1.doc.files) {
        assert(f.sha256 === await du.sha256Of(f.originalPath) && f.size === fs.statSync(f.originalPath).size, `recorded hash/size of ${f.relPath}`);
      }
      assert(s1.doc.model === 'M-Q4_K_M' && s1.doc.hfRepo === 'pubA/repoA' && s1.doc.sourceFolder === lib && s1.doc.sindriBackup === 1, 'settings header');
      assert(s1.doc.profiles.length === 1 && s1.doc.profiles[0].commandLine.includes(`--model ${inLine}`), `the profile and its command line: ${s1.doc.profiles[0] && s1.doc.profiles[0].commandLine}`);
      assert(r1.written.length === 4 && r1.bytesWritten === s1.doc.files.reduce((n, f) => n + f.size, 0), 'result counts');
      assert(bf.getIndex().some((e) => lowerP(e.modelPath) === lowerP(m)), 'indexed');
      const st1 = mb.backupStates();
      assert(st1.reachable && st1.states[lowerP(m)] && st1.states[lowerP(m)].state === 'backed-up', `state: ${JSON.stringify(st1)}`);
      assert(!fs.readdirSync(B('pubA', 'repoA')).some((n) => /\.(part|sindri-new|sindri-old|new|old|tmp)$/.test(n)), 'no leftovers');
      ok('leg 1: a model, its mmproj, drafter and template are backed up and proven');

      // leg 1b: paths past 260 characters.
      const longRepo = 'R'.repeat(110);
      const longModel = mkGguf(path.join(lib, 'pubL', longRepo, `${'L'.repeat(110)}-Q4_0.gguf`), 8 * 1024);
      models.scanModels();
      await runBackup(longModel);
      const longDest = B('pubL', longRepo, `${'L'.repeat(110)}-Q4_0.gguf`);
      assert(longDest.length > 260, `the long-path leg needs a long path (${longDest.length})`);
      assert(await sameBytes(longModel, longDest), 'a 260+ character path backs up');
      ok(`leg 1b: a ${longDest.length}-character destination path`);

      // leg 2: a second model whose profile uses the same drafter.
      const n = mkGguf(path.join(lib, 'pubC', 'repoC', 'N-Q4.gguf'), 32 * 1024);
      models.scanModels();
      assert((await profiles.saveProfile({ name: 'P2', buildId: build.id, args: { '--model': n, '--model-draft': d } })).ok, 'P2 saved');
      const r2 = await runBackup(n);
      assert(r2.unchanged.includes('pubB\\repoB\\d-assistant.gguf'), `the shared drafter is not written again: ${JSON.stringify(r2)}`);
      assert(r2.bytesWritten === fs.statSync(n).size, `only N's own bytes were written: ${r2.bytesWritten}`);
      ok('leg 2: a drafter already in the backup is hashed, not written again');

      // leg 2b: two backups started back to back that share a file.
      const shared = mkGguf(path.join(lib, 'pubF', 'repoF', 'shared-assistant.gguf'), 6 * 1024 * 1024);
      const o1 = mkGguf(path.join(lib, 'pubD', 'repoD', 'O1.gguf'), 8 * 1024);
      const o2 = mkGguf(path.join(lib, 'pubE', 'repoE', 'O2.gguf'), 8 * 1024);
      models.scanModels();
      await profiles.saveProfile({ name: 'PO1', args: { '--model': o1, '--model-draft': shared } });
      await profiles.saveProfile({ name: 'PO2', args: { '--model': o2, '--model-draft': shared } });
      const ja = mb.startBackup(o1);
      const jb = mb.startBackup(o2);
      assert(ja.ok && jb.ok, 'both queued');
      await bj.idle();
      const rb = bj.list().find((j) => j.id === jb.jobId);
      assert(rb.state === 'done', `second job: ${rb.state} ${rb.error}`);
      assert(!rb.result.written.includes('pubF\\repoF\\shared-assistant.gguf')
        && (rb.result.unchanged.includes('pubF\\repoF\\shared-assistant.gguf') || rb.result.linked.includes('pubF\\repoF\\shared-assistant.gguf')),
      `the second job sees the first's copy: ${JSON.stringify(rb.result)}`);
      ok('leg 2b: back-to-back backups sharing a file write it once');

      // leg 2c (3.5.4): a model that is waiting or being copied is not queued
      // a second time — the second job read the whole model again to find it
      // unchanged. The job says which model it is by path: two can share a name.
      {
        const count = () => bj.list().length;
        const job = (id) => bj.list().find((j) => j.id === id);
        let release;
        const held = new Promise((res) => { release = res; });
        bj.enqueue({ kind: 'backup', model: 'blocker', run: () => held });
        const n0 = count();
        const c1 = mb.startBackup(o1);
        const c2 = mb.startBackup(o1);
        const c3 = mb.startBackup(o2);
        assert(c1.ok && c2.ok && c2.jobId === c1.jobId && c3.ok && c3.jobId !== c1.jobId && count() === n0 + 2,
          `o1 twice and o2 once while the queue waits: ${count() - n0} new jobs, ${JSON.stringify([c1, c2, c3].map((c) => c.jobId))}`);
        assert(lowerP(job(c1.jobId).path || '-') === lowerP(o1) && lowerP(job(c3.jobId).path || '-') === lowerP(o2), `a job names its model by path: ${job(c1.jobId).path}`);
        release({});
        await bj.idle();
        // The same while it is being copied; and a finished one can be asked for again.
        bj.configure({ chunkDelayMs: 400 });
        try {
          const later = mb.startBackup(o1);
          assert(later.ok && later.jobId !== c1.jobId, 'a backup that has ended was answered with its old job');
          fs.appendFileSync(o2, Buffer.alloc(4096, 1)); // new bytes: a copy to make
          const copying = mb.startBackup(o2);
          for (let i = 0; i < 2000 && job(copying.jobId).phase !== 'copying'; i++) await new Promise((res) => setTimeout(res, 5));
          assert(job(copying.jobId).state === 'running' && job(copying.jobId).phase === 'copying', 'o2 was never seen being copied');
          assert(mb.startBackup(o2).jobId === copying.jobId, 'a model being copied was queued again');
          // Cancelled, and asked for again before the copy has stopped: that is a new backup.
          assert(bj.cancel(copying.jobId).ok, 'cancel');
          const again = mb.startBackup(o2);
          assert(again.ok && again.jobId !== copying.jobId, 'a click after Cancel was answered with the job that is being cancelled');
          await bj.idle();
          assert(job(copying.jobId).state === 'cancelled' && job(again.jobId).state === 'done', `cancelled, then asked again: ${job(copying.jobId).state}, ${job(again.jobId).state} ${job(again.jobId).error}`);
        } finally { bj.configure({ chunkDelayMs: 0 }); }
        ok('leg 2c: a model already waiting or being copied makes no second job and is named by its path; one that ended or was cancelled does');
      }

      // leg 3: split models — a part 2 hard-linked to an n-gram table, then
      // another quant whose part 2 is a separate copy of the same table.
      const q1 = mkSplit(path.join(lib, 'abi', 'q', 'Q-IQ3_S-00001-of-00002.gguf'), p1o(96_000));
      const table = mkSplit(path.join(lib, 'abi', 'q', 'ngram', 't-Q8_0.gguf'), tbo(139_264));
      fs.linkSync(table, path.join(lib, 'abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf'));
      const q2 = mkSplit(path.join(lib, 'uns', 'q2', 'Q2-IQ2_S-00001-of-00002.gguf'), p1o(64_000));
      fs.copyFileSync(table, path.join(lib, 'uns', 'q2', 'Q2-IQ2_S-00002-of-00002.gguf'));
      models.scanModels();
      const r3 = await runBackup(q1);
      assert(du.sameFile(B('abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf'), B('abi', 'q', 'ngram', 't-Q8_0.gguf')), `the two names share one file in the backup: ${JSON.stringify(r3)}`);
      assert(r3.bytesWritten === fs.statSync(q1).size + fs.statSync(table).size, `the table is written once: ${r3.bytesWritten}`);
      const s3 = bf.readSettings(r3.settingsFile).doc;
      assert(s3.files.some((f) => f.linkOf) && s3.files.filter((f) => f.role === 'table').length === 2, `both table names recorded, one as a link: ${JSON.stringify(s3.files.map((f) => [f.relPath, f.role, f.linkOf]))}`);
      const r3b = await runBackup(q2);
      assert(r3b.linked.includes('uns\\q2\\Q2-IQ2_S-00002-of-00002.gguf'), `the unsloth-shape copy becomes a link: ${JSON.stringify(r3b)}`);
      assert(r3b.bytesWritten === fs.statSync(q2).size, `0 table bytes written: ${r3b.bytesWritten}`);
      assert(du.sameFile(B('uns', 'q2', 'Q2-IQ2_S-00002-of-00002.gguf'), B('abi', 'q', 'ngram', 't-Q8_0.gguf')), 'linked across models');
      ok('leg 3: identical bytes are stored once, linked or not on the source');

      // leg 8: the source changes after a backup.
      const t0 = fs.statSync(m);
      fs.utimesSync(m, t0.atime, new Date(t0.mtimeMs + 60_000));
      const st8 = mb.backupStates().states[lowerP(m)];
      assert(st8.state === 'out-of-date' && st8.reasons.some((x) => x.includes('M-Q4_K_M.gguf')), `a touched model reads out of date: ${JSON.stringify(st8)}`);
      const buf = fs.readFileSync(m);
      buf[buf.length - 1] ^= 0xff;
      fs.writeFileSync(m, buf);
      const r8 = await runBackup(m);
      assert(r8.written.includes('pubA\\repoA\\M-Q4_K_M.gguf'), 'the changed model is written again');
      assert(await sameBytes(m, B('pubA', 'repoA', 'M-Q4_K_M.gguf')), 'the backup holds the new bytes');
      assert(!fs.readdirSync(B('pubA', 'repoA')).some((x) => /\.(part|sindri-new|sindri-old|new|old|tmp)$/.test(x)), 'no leftovers after the swap');
      assert(mb.backupStates().states[lowerP(m)].state === 'backed-up', 'backed up again');
      ok('leg 8: a changed source reads out of date, and a new backup replaces the copy once proven');

      // leg 16: the backup folder is not reachable.
      const gone = path.join(dir, 'gone-bak');
      fs.mkdirSync(gone);
      assert(bf.setBackupDir(gone).ok, 'set the soon-gone folder');
      fs.rmSync(gone, { recursive: true });
      const st16 = mb.backupStates();
      assert(st16.reachable === false && Object.keys(st16.states).length === 0, `unreachable: ${JSON.stringify(st16)}`);
      assert(mb.startBackup(m).reason === 'backup-dir-unreachable', 'a backup into a missing folder is refused');
      assert(bf.setBackupDir(bak).ok, 'back to bak');
      ok('leg 16: an unreachable backup folder is reported, not thrown');
    }

    // ------------------------------------------------------------ leg 7
    // The settings file follows the profiles with no click (profile hooks).
    {
      const settings1 = B('pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json');
      const doc = () => bf.readSettings(settings1).doc;
      const entryOf = (id) => doc().profiles.find((p) => p.sindriProfileId === id);

      let r = await profiles.saveProfileFrom(p1Shape(), { args: { ...p1Shape().args, '--ctx-size': '4096' } });
      assert(r.ok && entryOf(p1.id).args['--ctx-size'] === '4096', 'a save rewrites the settings file');
      assert(profiles.renameProfile(p1.id, 'P1-renamed').ok && entryOf(p1.id).name === 'P1-renamed', 'a rename follows');
      const dup = profiles.duplicateProfile(p1.id);
      assert(dup.ok && entryOf(dup.id) && doc().profiles.length === 2, `a duplicate joins: ${doc().profiles.length}`);
      profiles.deleteProfile(dup.id);
      assert(entryOf(dup.id) && entryOf(dup.id).deletedInSindriAt, 'a deleted profile stays, marked deleted');

      // The line also carries what only the parser makes: a flag no build has
      // (a bucket entry) and a flag given twice (a list, or two bucket entries
      // on a build without it). Since 3.5.3 the settings file is held to the
      // shapes Sindri writes, and the legs for that rule wrote theirs by hand —
      // this is the real thing, through the hook, the next backup and the
      // restore (leg 9).
      const yaml = `models:\n  swap-m:\n    cmd: llama-server --port \${PORT} --model ${inLine} --ctx-size 2048 --totally-future-flag 5 --reverse-prompt "User:" --reverse-prompt "###"\n`;
      await require('../src/main/llama-swap').importYaml(yaml, build.id);
      assert(doc().profiles.some((p) => p.args['--model'] === m && p.args['--ctx-size'] === '2048'), `a llama-swap import joins: ${doc().profiles.map((p) => p.name)}`);
      const parserMade = (p) => p && p.unrecognized.some((u) => u.tokens[0] === '--totally-future-flag' && typeof u.reason === 'string')
        && (JSON.stringify(p.args['--reverse-prompt']) === '["User:","###"]' || p.unrecognized.filter((u) => u.tokens[0] === '--reverse-prompt').length === 2);
      assert(parserMade(doc().profiles.find((p) => p.name === 'swap-m')), `a bucket entry and a repeated flag as the parser makes them reach the settings file: ${JSON.stringify(doc().profiles.find((p) => p.name === 'swap-m'))}`);

      const mm2 = mkGguf(path.join(lib, 'pubA', 'repoA', 'other-mmproj-F16.gguf'), 4096);
      r = await profiles.saveProfileFrom(p1Shape(), { args: { ...p1Shape().args, '--mmproj': mm2 } });
      assert(r.ok, 'save with a new mmproj');
      const st7 = mb.backupStates().states[lowerP(m)];
      assert(st7.state === 'out-of-date' && st7.reasons.some((x) => x.includes('other-mmproj-F16.gguf')), `a new file reads out of date: ${JSON.stringify(st7)}`);

      // A settings file that cannot be written never fails the save.
      fs.chmodSync(settings1, 0o444);
      try {
        r = await profiles.saveProfileFrom(p1Shape(), { args: { ...p1Shape().args, '--ctx-size': '1024' } });
        assert(r.ok, 'a read-only settings file does not fail the save');
      } finally {
        fs.chmodSync(settings1, 0o666);
      }
      // Nor does a backup folder that is not there. (The folder is moved aside
      // with the app's own retrying rename: a scanner with one of its files
      // open makes Windows refuse the move for a beat — EPERM, which once read
      // as a caught mutation far from the leg under test, 2026-12-15.)
      const away = `${bak}-away`;
      du.renameRetry(bak, away);
      try {
        r = await profiles.saveProfileFrom(p1Shape(), { args: { ...p1Shape().args, '--ctx-size': '1536' } });
        assert(r.ok, 'an unreachable backup folder does not fail the save');
        assert(mb.backupStates().reachable === false, 'and reads unreachable');
      } finally {
        du.renameRetry(away, bak);
      }

      // A restored profile keeps a build stamp no installed build carries.
      const rModel = mkGguf(path.join(lib, 'pubR', 'repoR', 'R.gguf'), 4096);
      models.scanModels();
      const rr = await profiles.saveProfile({ name: 'R', args: { '--model': rModel }, buildVersionAuthored: 'b99999' });
      assert(rr.ok && profiles.getProfile(rr.id).buildVersion === 'b99999' && profiles.getProfile(rr.id).buildId === null, 'buildVersionAuthored override');
      ok('leg 7: saves, renames, duplicates, deletes and imports reach the settings file; a failing write never fails a save');
    }

    // ------------------------------------------------- legs 9, 10, 11, 11b
    // Restore — first onto a fresh install: no DB, no library, only the backup.
    {
      const q1 = path.join(lib, 'abi', 'q', 'Q-IQ3_S-00001-of-00002.gguf');
      await runBackup(m); // current again: leg 7 gave P1 a new mmproj
      await runBackup(q1);
      const mDoc = bf.readSettings(B('pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json')).doc;
      const stamp = mDoc.profiles.find((p) => p.name === 'P1-renamed').buildVersionAuthored;
      assert(stamp === build.version, `the stamp travels: ${stamp}`);

      const db = require('../src/main/db');
      db.close();
      for (const s of ['', '-wal', '-shm']) fs.rmSync(path.join(dir, `sindri.db${s}`), { force: true });
      wipe(lib);
      require('../src/main/gguf-meta').clearCache();
      db.getDb();
      const lib2 = path.join(dir, 'lib2');
      fs.mkdirSync(lib2, { recursive: true });
      models.setModelDirs([lib2]);
      assert(bf.setBackupDir(bak).ok, 'backup folder set on the fresh install');
      const L = (...segs) => path.join(lib2, ...segs);

      // leg 9
      const list9 = mb.restoreList();
      const itemOf = (lst, rel) => lst.items.find((x) => lowerP(x.settingsFile) === lowerP(B(...rel)));
      const mItem = itemOf(list9, ['pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json']);
      const qItem = itemOf(list9, ['abi', 'q', 'Q-IQ3_S.sindri-backup.json']);
      assert(list9.reachable && mItem && mItem.state === 'missing' && qItem && qItem.state === 'missing', `both missing: ${JSON.stringify(list9.items.map((x) => [x.model, x.state]))}`);
      assert(mItem.profileCount >= 2 && mItem.model === 'M-Q4_K_M' && mItem.hfRepo === 'pubA/repoA', `item shape: ${JSON.stringify(mItem)}`);
      const plan9 = await mb.restorePlan(mItem.settingsFile);
      assert(plan9.ok && plan9.blockedBy.length === 0, `plan: ${JSON.stringify(plan9).slice(0, 400)}`);
      const dupRow = plan9.profiles.find((p) => p.deletedInSindriAt);
      assert(dupRow && dupRow.ticked === false && plan9.profiles.filter((p) => !p.deletedInSindriAt).every((p) => p.ticked && p.action === 'add'), `ticks: ${JSON.stringify(plan9.profiles)}`);
      assert(plan9.files.find((f) => f.relPath === '_outside\\Tpl\\X.jinja').action === 'keep-original', 'a template still at its original place stays there');
      const restore = async (settingsFile, names) => {
        const r = await mb.restoreApply({ settingsFile, profiles: names });
        assert(r.ok, `restoreApply: ${r.detail || r.reason}`);
        await bj.idle();
        const job = bj.list().find((j) => j.id === r.jobId);
        assert(job.state === 'done', `restore job: ${job.state} ${job.error}`);
        return job.result;
      };
      const r9 = await restore(mItem.settingsFile, plan9.profiles.filter((p) => p.ticked).map((p) => p.name));
      const planQ = await mb.restorePlan(qItem.settingsFile);
      await restore(qItem.settingsFile, planQ.profiles.map((p) => p.name));
      assert(await sameBytes(L('pubA', 'repoA', 'M-Q4_K_M.gguf'), B('pubA', 'repoA', 'M-Q4_K_M.gguf')), 'the model is back, byte for byte');
      assert(await sameBytes(L('pubB', 'repoB', 'd-assistant.gguf'), B('pubB', 'repoB', 'd-assistant.gguf')), 'the drafter is back');
      assert(du.sameFile(L('abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf'), L('abi', 'q', 'ngram', 't-Q8_0.gguf')), 'the table link is re-made');
      const restored = profiles.listProfiles().find((p) => p.name === 'P1-renamed');
      assert(restored && lowerP(restored.modelPath) === lowerP(L('pubA', 'repoA', 'M-Q4_K_M.gguf')), `the profile points at lib2: ${restored && restored.modelPath}`);
      assert(restored.args['--chat-template-file'] === tpl, 'the template path is kept (it still exists)');
      assert(lowerP(restored.args['--model-draft']) === lowerP(L('pubB', 'repoB', 'd-assistant.gguf')), 'the drafter path is rewritten');
      assert(restored.buildVersion === stamp && restored.buildId === null, `the build stamp: ${restored.buildVersion} / ${restored.buildId}`);
      assert(!profiles.listProfiles().some((p) => p.name === 'P1-renamed copy'), 'the deleted duplicate stays deleted');
      const swapBack = profiles.listProfiles().find((p) => p.name === 'swap-m');
      assert(swapBack && swapBack.unrecognized.some((u) => u.tokens[0] === '--totally-future-flag')
        && (JSON.stringify(swapBack.args['--reverse-prompt']) === '["User:","###"]' || swapBack.unrecognized.filter((u) => u.tokens[0] === '--reverse-prompt').length === 2),
      `the imported profile comes back with its unknown flag and its repeated flag: ${JSON.stringify(swapBack && { args: swapBack.args, unrecognized: swapBack.unrecognized })}`);
      assert(r9.profilesAdded.length === plan9.profiles.filter((p) => p.ticked).length, 'every ticked profile added');
      assert(bf.getIndex().some((e) => lowerP(e.modelPath) === lowerP(L('pubA', 'repoA', 'M-Q4_K_M.gguf'))), 'the index knows the restored model');
      assert(mb.backupStates().states[lowerP(L('pubA', 'repoA', 'M-Q4_K_M.gguf'))].state === 'backed-up', 'and marks it backed up');
      assert(models.listModels().some((x) => lowerP(x.path) === lowerP(L('pubA', 'repoA', 'M-Q4_K_M.gguf'))), 'the scan lists it');
      ok('leg 9: a fresh install gets its files, links and profiles back');

      // leg 10: what is already on disk is linked or left, not copied.
      fs.rmSync(L('abi', 'q', 'Q-IQ3_S-00001-of-00002.gguf'));
      fs.rmSync(L('abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf'));
      const plan10 = await mb.restorePlan(qItem.settingsFile);
      const act = (rel) => (plan10.files.find((f) => f.relPath === rel) || {}).action;
      assert(act('abi\\q\\ngram\\t-Q8_0.gguf') === 'already-there' && act('abi\\q\\Q-IQ3_S-00002-of-00002.gguf') === 'link' && act('abi\\q\\Q-IQ3_S-00001-of-00002.gguf') === 'copy',
        `actions: ${JSON.stringify(plan10.files.map((f) => [f.relPath, f.action]))}`);
      assert(plan10.bytesToWrite === fs.statSync(B('abi', 'q', 'Q-IQ3_S-00001-of-00002.gguf')).size, `only part 1 is written: ${plan10.bytesToWrite}`);
      await restore(qItem.settingsFile, []);
      assert(du.sameFile(L('abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf'), L('abi', 'q', 'ngram', 't-Q8_0.gguf')), 'part 2 linked to the table on disk');
      // A template whose original place is gone is put beside the model.
      fs.rmSync(tpl);
      profiles.deleteProfile(restored.id);
      const r10 = await restore(mItem.settingsFile, ['P1-renamed']);
      const back = profiles.listProfiles().find((p) => p.name === 'P1-renamed');
      assert(back && lowerP(back.args['--chat-template-file']) === lowerP(L('pubA', 'repoA', 'X.jinja')) && exists(L('pubA', 'repoA', 'X.jinja')), `the template beside the model: ${back && back.args['--chat-template-file']}`);
      assert(r10.profilesAdded.length === 1, 'one profile re-created');
      ok('leg 10: files already on disk are linked or left; a lost outside file lands beside the model');

      // leg 11: never overwrite.
      const plan11 = await mb.restorePlan(mItem.settingsFile);
      assert(plan11.files.every((f) => f.action === 'already-there'), `all there: ${JSON.stringify(plan11.files.map((f) => [f.relPath, f.action]))}`);
      assert(plan11.profiles.filter((p) => p.action === 'skip').every((p) => p.differs === false) && plan11.profiles.some((p) => p.name === 'P1-renamed' && p.action === 'skip'), `skips: ${JSON.stringify(plan11.profiles)}`);
      // A profile edited while the backup drive was away: the hook could not
      // write, so the backup still holds the old settings — they differ.
      const awayBak = `${bak}-away`;
      du.renameRetry(bak, awayBak);
      try {
        await profiles.saveProfileFrom(back, { args: { ...back.args, '--ctx-size': '512' } });
      } finally {
        du.renameRetry(awayBak, bak);
      }
      const plan11b = await mb.restorePlan(mItem.settingsFile);
      assert(plan11b.profiles.find((p) => p.name === 'P1-renamed').differs === true, 'a profile changed while the backup was away reads "its settings differ"');
      const mPath = L('pubA', 'repoA', 'M-Q4_K_M.gguf');
      const other = fs.readFileSync(mPath);
      other[other.length - 1] ^= 0xff;
      fs.writeFileSync(mPath, other);
      fs.utimesSync(mPath, new Date(), new Date(Date.now() + 120_000));
      assert(itemOf(mb.restoreList(), ['pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json']).state === 'different', 'the list reads a different file');
      const plan11c = await mb.restorePlan(mItem.settingsFile);
      assert(plan11c.files.find((f) => f.relPath === 'pubA\\repoA\\M-Q4_K_M.gguf').action === 'refused' && plan11c.blockedBy.length > 0, `refused: ${JSON.stringify(plan11c.blockedBy)}`);
      const refusedApply = await mb.restoreApply({ settingsFile: mItem.settingsFile, profiles: [] });
      assert(refusedApply.ok === false, 'a restore over a different file is refused');
      assert(await du.sha256Of(mPath) !== await du.sha256Of(B('pubA', 'repoA', 'M-Q4_K_M.gguf')), 'the different file is left alone');
      ok('leg 11: a restore never overwrites a file or a profile');

      // leg 11b: settings files Sindri cannot read are listed as such.
      fs.writeFileSync(B('pubA', 'repoA', 'broken.sindri-backup.json'), '{"sindriBackup": 1, "files": [');
      fs.writeFileSync(B('pubA', 'repoA', 'future.sindri-backup.json'), JSON.stringify({ sindriBackup: 2, files: [], profiles: [] }));
      const list11 = mb.restoreList();
      const broken = itemOf(list11, ['pubA', 'repoA', 'broken.sindri-backup.json']);
      const future = itemOf(list11, ['pubA', 'repoA', 'future.sindri-backup.json']);
      assert(broken && broken.state === 'unreadable' && /JSON/.test(broken.detail), `broken: ${JSON.stringify(broken)}`);
      assert(future && future.state === 'unreadable' && /newer/.test(future.detail), `future: ${JSON.stringify(future)}`);
      assert((await mb.restorePlan(broken.settingsFile)).ok === false, 'no plan from a broken file');
      ok('leg 11b: unreadable and newer settings files are listed, never used');

      // leg 13b: where the backup folder may be.
      fs.mkdirSync(L('x'), { recursive: true });
      assert(bf.setBackupDir(L('x')).reason === 'inside-model-folder', 'not inside a scanned folder');
      assert(bf.setBackupDir(lib2).reason === 'inside-model-folder', 'not a scanned folder itself');
      assert(bf.setBackupDir(dir).reason === 'contains-model-folder', 'not above a scanned folder');
      assert(bf.setBackupDir(mPath).reason === 'not-a-folder', 'not a file');
      assert(bf.setBackupDir(path.join(dir, 'nowhere')).reason === 'not-a-folder', 'not a missing folder');
      assert(bf.getBackupDir() === bak, 'a refused folder leaves the setting alone');
      ok('leg 13b: the backup folder is never inside, above or equal to a scanned folder');

      // leg 17: the delete confirm knows a model is backed up.
      const plan17 = models.planRemove(L('pubB', 'repoB', 'd-assistant.gguf'));
      assert(plan17.ok && plan17.backup === null, `a model with no backup of its own: ${JSON.stringify(plan17.backup)}`);
      fs.writeFileSync(mPath, fs.readFileSync(B('pubA', 'repoA', 'M-Q4_K_M.gguf'))); // leg 11 made it different; put it back
      models.scanModels();
      const plan17b = models.planRemove(L('pubA', 'repoA', 'M-Q4_K_M.gguf'));
      assert(plan17b.ok && plan17b.backup && lowerP(plan17b.backup.settingsFile) === lowerP(B('pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json')) && plan17b.backup.backedUpAt,
        `the backup is named: ${JSON.stringify(plan17b.backup)}`);
      ok('leg 17: the delete plan names the backup');

      // ------------------------------------------------ the review's fixes
      // (final review 2026-12-08). Each leg runs on its own and every failure
      // is reported, so one run shows them all.
      const fixFails = [];
      const fixLeg = async (name, fn) => {
        try { await fn(); ok(name); } catch (e) { fixFails.push(`${name}: ${e.message}`); }
      };
      const settingsM = B('pubA', 'repoA', 'M-Q4_K_M.sindri-backup.json');
      const docOf = (f) => bf.readSettings(f).doc;

      // I1: a backup folder (or library) at a drive's root.
      await fixLeg('fix I1: a folder at the root of a drive', () => {
        assert(bf.resolveInside('O:\\', 'pub\\r\\x.gguf') === 'O:\\pub\\r\\x.gguf', `root join: ${bf.resolveInside('O:\\', 'pub\\r\\x.gguf')}`);
        assert(bf.resolveInside('O:\\', '..\\x.gguf') === null, 'root containment still holds');
        assert(bf.resolveInside('O:\\Backup', 'a\\b.gguf') === 'O:\\Backup\\a\\b.gguf', 'a folder join');
      });

      // review minor, graded up: a null profile entry must not break the Restore list.
      await fixLeg('fix P: a broken profile entry is a broken file, not a broken list', () => {
        const f = B('pubA', 'repoA', 'nullprof.sindri-backup.json');
        fs.writeFileSync(f, JSON.stringify({ ...docOf(settingsM), profiles: [null] }));
        try {
          assert(bf.readSettings(f).reason === 'bad-shape', `readSettings: ${JSON.stringify(bf.readSettings(f)).slice(0, 120)}`);
          const lst = mb.restoreList();
          const it = lst.items.find((x) => lowerP(x.settingsFile) === lowerP(f));
          assert(it && it.state === 'unreadable', 'listed as unreadable');
        } finally {
          fs.rmSync(f, { force: true });
        }
      });

      // I4: a damaged copy in the backup is not "unchanged".
      await fixLeg('fix I4: a truncated backup copy is written again', async () => {
        const bd = B('pubB', 'repoB', 'd-assistant.gguf');
        fs.truncateSync(bd, 100);
        const r = await runBackup(mPath);
        assert(r.written.includes('pubB\\repoB\\d-assistant.gguf'), `re-written: ${JSON.stringify(r)}`);
        assert(await sameBytes(bd, L('pubB', 'repoB', 'd-assistant.gguf')), 'the copy is whole again');
      });

      // I3: a profile edit while the backup waits in the queue survives it.
      await fixLeg('fix I3: a profile edit during a queued backup is kept', async () => {
        let release;
        const gate = new Promise((res) => { release = res; });
        bj.enqueue({ kind: 'backup', model: 'blocker', run: () => gate });
        const jm = mb.startBackup(mPath);
        assert(jm.ok, `queued: ${jm.detail || jm.reason}`);
        const p = profiles.listProfiles().find((x) => x.name === 'P1-renamed');
        await profiles.saveProfileFrom(p, { args: { ...p.args, '--ctx-size': '3072' } });
        release({});
        await bj.idle();
        const e = docOf(settingsM).profiles.find((x) => x.name === 'P1-renamed' && !x.deletedInSindriAt);
        assert(e && e.args['--ctx-size'] === '3072', `the edit survives the backup: ${e && e.args['--ctx-size']}`);
      });

      // review minor, graded up: a restore does not leave a profile twice in the settings file.
      await fixLeg('fix D: a profile re-created by a restore is one entry', async () => {
        const p = profiles.listProfiles().find((x) => x.name === 'P1-renamed');
        profiles.deleteProfile(p.id);
        const r = await mb.restoreApply({ settingsFile: settingsM, profiles: ['P1-renamed'] });
        assert(r.ok, `restore: ${r.detail || r.reason}`);
        await bj.idle();
        const reborn = profiles.listProfiles().find((x) => x.name === 'P1-renamed');
        const entries = docOf(settingsM).profiles.filter((x) => x.name === 'P1-renamed');
        assert(reborn && entries.length === 1 && entries[0].sindriProfileId === reborn.id && !entries[0].deletedInSindriAt,
          `one live entry with the new id: ${JSON.stringify(entries.map((x) => [x.sindriProfileId, x.deletedInSindriAt]))} (new id ${reborn && reborn.id})`);
      });

      // I2: two backups queued together whose outside files share a name.
      await fixLeg('fix I2: queued backups never share an _outside name', async () => {
        const ta = path.join(dir, 'clashA', 'tpl', 'chat.jinja');
        const tb = path.join(dir, 'clashB', 'tpl', 'chat.jinja');
        fs.mkdirSync(path.dirname(ta), { recursive: true });
        fs.mkdirSync(path.dirname(tb), { recursive: true });
        fs.writeFileSync(ta, 'template A');
        fs.writeFileSync(tb, 'template B — different');
        const x1 = mkGguf(L('pubX', 'rX', 'X1.gguf'), 4096);
        const y1 = mkGguf(L('pubY', 'rY', 'Y1.gguf'), 4096);
        models.scanModels();
        await profiles.saveProfile({ name: 'PX1', args: { '--model': x1, '--chat-template-file': ta } });
        await profiles.saveProfile({ name: 'PY1', args: { '--model': y1, '--chat-template-file': tb } });
        const a = mb.startBackup(x1);
        const b = mb.startBackup(y1);
        assert(a.ok && b.ok, 'both queued');
        await bj.idle();
        const tplOf = (settings) => docOf(settings).files.find((f) => f.relPath.startsWith('_outside'));
        const fa = tplOf(B('pubX', 'rX', 'X1.sindri-backup.json'));
        const fb = tplOf(B('pubY', 'rY', 'Y1.sindri-backup.json'));
        assert(fa && fb && fa.relPath.toLowerCase() !== fb.relPath.toLowerCase(), `different names: ${fa && fa.relPath} / ${fb && fb.relPath}`);
        assert(fs.readFileSync(B(fa.relPath), 'utf8') === 'template A' && fs.readFileSync(B(fb.relPath), 'utf8') === 'template B — different', 'each backup holds its own template');
      });

      // I5: a file two models share (an mmproj beside both) changes.
      await fixLeg('fix I5: a shared file replaced by one model updates the other record; a different source is refused', async () => {
        const s1 = mkGguf(L('pubS', 'rS', 'S1.gguf'), 4096);
        const s2 = mkGguf(L('pubS', 'rS', 'S2.gguf'), 4096);
        const sm = mkGguf(L('pubS', 'rS', 'mmproj-S-F16.gguf'), 8192);
        models.scanModels();
        await runBackup(s1);
        await runBackup(s2);
        const buf = fs.readFileSync(sm);
        buf[buf.length - 1] ^= 0xff;
        fs.writeFileSync(sm, buf);
        await runBackup(s1);
        const newSha = await du.sha256Of(sm);
        const s2File = B('pubS', 'rS', 'S2.sindri-backup.json');
        const rec = docOf(s2File).files.find((f) => f.relPath === 'pubS\\rS\\mmproj-S-F16.gguf');
        assert(rec && rec.sha256 === newSha, `S2's record follows the new bytes: ${rec && rec.sha256.slice(0, 8)} vs ${newSha.slice(0, 8)}`);
        assert(mb.backupStates().states[lowerP(s2)].state === 'backed-up', 'S2 still reads backed up');
        const plan = await mb.restorePlan(s2File);
        assert(plan.ok && plan.files.every((f) => f.action !== 'refused'), 'S2 restores');
        // A record claiming the name for ANOTHER source file that still exists
        // (a second model folder with the same publisher\repo\file): the bytes
        // are not replaced. A record whose source is gone (a moved library) is
        // not a clash — fix I4's leg runs on exactly that and must pass.
        const elsewhere = mkGguf(path.join(dir, 'otherroot', 'pubS', 'rS', 'mmproj-S-F16.gguf'), 8192);
        const d2 = docOf(s2File);
        d2.files.find((f) => f.relPath === 'pubS\\rS\\mmproj-S-F16.gguf').originalPath = elsewhere;
        bf.writeSettings(s2File, d2);
        const before = await du.sha256Of(B('pubS', 'rS', 'mmproj-S-F16.gguf'));
        buf[buf.length - 2] ^= 0xff;
        fs.writeFileSync(sm, buf);
        const r = mb.startBackup(s1);
        assert(r.ok, 'queued');
        await bj.idle();
        const job = bj.list().find((j) => j.id === r.jobId);
        assert(job.state === 'failed' && /another/.test(job.error), `a clash fails the job, naming it: ${job.state} ${job.error}`);
        assert(await du.sha256Of(B('pubS', 'rS', 'mmproj-S-F16.gguf')) === before, 'the other source\'s bytes are untouched');
      });

      // ------------------------------------------- the pre-release review, B4 (3.5.2)
      const jobOf = async (settingsFile, names = []) => {
        const r = await mb.restoreApply({ settingsFile, profiles: names });
        assert(r.ok, `restoreApply: ${r.detail || r.reason}`);
        await bj.idle();
        return bj.list().find((j) => j.id === r.jobId);
      };
      const namesIn = (p) => (exists(p) ? fs.readdirSync(p).sort() : []);
      const sW = B('pubW', 'rW', 'W1.sindri-backup.json');
      const bw = B('pubW', 'rW', 'W1.gguf');
      const bwm = B('pubW', 'rW', 'mmproj-W1-F16.gguf');
      // The names Sindri works under while it replaces a copy in the backup. Literals
      // here on purpose: the gate says what is on disk, not what the code calls it.
      const NEW = '.sindri-new';
      const OLD = '.sindri-old';
      const flipLastByte = (p) => { const buf = fs.readFileSync(p); buf[buf.length - 1] ^= 0xff; fs.writeFileSync(p, buf); };
      // Start a restore with copies slowed down, and act once the job shows `file` being copied.
      const duringCopyOf = async (settingsFile, file, onCopying) => {
        bj.configure({ chunkDelayMs: 150 });
        try {
          const r = await mb.restoreApply({ settingsFile, profiles: [] });
          assert(r.ok, `restoreApply: ${r.detail || r.reason}`);
          let seen = false;
          for (let i = 0; i < 600 && !seen; i++) {
            const j = bj.list().find((x) => x.id === r.jobId);
            seen = j.state === 'running' && j.phase === 'copying' && j.file === file;
            if (!seen) await new Promise((res) => setTimeout(res, 5));
          }
          assert(seen, `the restore was never seen copying ${file}`);
          onCopying(r.jobId);
          await bj.idle();
          return bj.list().find((x) => x.id === r.jobId);
        } finally {
          bj.configure({ chunkDelayMs: 0 });
        }
      };

      await fixLeg('B4: a restore that fails on its second file places nothing', async () => {
        const w1 = mkGguf(L('pubW', 'rW', 'W1.gguf'), 32 * 1024);
        const wm = mkGguf(L('pubW', 'rW', 'mmproj-W1-F16.gguf'), 16 * 1024);
        models.scanModels();
        await profiles.saveProfile({ name: 'PW1', args: { '--model': w1, '--mmproj': wm } });
        await runBackup(w1);
        fs.rmSync(L('pubW'), { recursive: true, force: true }); // the library copy is lost
        flipLastByte(bwm); // and the backup drive returns the projector with one byte wrong
        const plan = await mb.restorePlan(sW);
        const order = plan.files.filter((f) => f.action === 'copy').map((f) => path.basename(f.relPath));
        assert(plan.ok && !plan.blockedBy.length && order.join() === 'W1.gguf,mmproj-W1-F16.gguf', `the model is copied first, the projector second: ${order} ${JSON.stringify(plan.blockedBy)}`);
        const job = await jobOf(sW);
        assert(job.state === 'failed' && /SHA-256/.test(job.error), `the damaged projector fails the restore: ${job.state} ${job.error}`);
        assert(!exists(L('pubW', 'rW', 'W1.gguf')), 'the model took its name although the restore failed');
        assert(namesIn(L('pubW', 'rW')).length === 0 && !exists(L('pubW')), `something was left behind: ${namesIn(L('pubW', 'rW'))}`);
        assert(/nothing was placed/i.test(job.error), `the error says nothing was placed: ${job.error}`);
        flipLastByte(bwm); // the backup is whole again: the same restore places both
        const done = await restore(sW, []);
        assert(done.placed.length === 2 && await sameBytes(L('pubW', 'rW', 'W1.gguf'), bw) && await sameBytes(L('pubW', 'rW', 'mmproj-W1-F16.gguf'), bwm), `with the backup whole, both are placed: ${JSON.stringify(done)}`);
      });

      await fixLeg('B4: what a cut-off replace left in the backup is cleaned up, or put back', async () => {
        const good = await du.sha256Of(bw);
        const tidy = () => !exists(bw + OLD) && !exists(bw + NEW) && !exists(bw + NEW + '.part') && !exists(bw + '.part');
        // The replace finished, but the old copy would not go (a scanner had it open).
        fs.writeFileSync(bw + OLD, 'the copy before this one');
        fs.writeFileSync(bw + NEW, 'never swapped in');
        fs.writeFileSync(bw + NEW + '.part', 'half a copy');
        fs.writeFileSync(bw + '.part', 'half a copy');
        await runBackup(L('pubW', 'rW', 'W1.gguf'));
        assert(tidy() && await du.sha256Of(bw) === good, `a backup clears what an earlier one left beside a good copy: ${namesIn(B('pubW', 'rW'))}`);
        // Cut off between the two renames: the name is empty and the copy sits beside it.
        fs.renameSync(bw, bw + OLD);
        fs.writeFileSync(bw + NEW, 'never swapped in');
        let plan = await mb.restorePlan(sW);
        assert(plan.ok && !plan.blockedBy.length && tidy() && exists(bw) && await du.sha256Of(bw) === good, `the copy takes its name back: ${namesIn(B('pubW', 'rW'))} ${JSON.stringify(plan.blockedBy)}`);
        // Cut off after the second rename: the name holds bytes no settings file records.
        fs.renameSync(bw, bw + OLD);
        fs.writeFileSync(bw, 'bytes nobody recorded');
        plan = await mb.restorePlan(sW);
        assert(plan.ok && !plan.blockedBy.length && tidy() && await du.sha256Of(bw) === good, `the recorded copy is back under its name: ${namesIn(B('pubW', 'rW'))}`);
        // Neither is the recorded file: nothing is guessed, both stay for the next backup to replace.
        fs.renameSync(bw, bw + '.keep');
        fs.writeFileSync(bw, 'not the recorded file');
        fs.writeFileSync(bw + OLD, 'not it either');
        await mb.restorePlan(sW);
        assert(fs.readFileSync(bw, 'utf8') === 'not the recorded file' && fs.readFileSync(bw + OLD, 'utf8') === 'not it either', 'two unknown files were not left as they were');
        fs.rmSync(bw); fs.rmSync(bw + OLD); fs.renameSync(bw + '.keep', bw);
        // While a job runs, nothing is touched: its own working copy is not a leftover.
        let release;
        const hold = new Promise((res) => { release = res; });
        bj.enqueue({ kind: 'backup', model: 'a job in flight', run: () => hold });
        fs.writeFileSync(bw + NEW, 'a copy in flight');
        await mb.restorePlan(sW);
        const untouched = exists(bw + NEW);
        release({});
        await bj.idle();
        fs.rmSync(bw + NEW, { force: true });
        assert(untouched, 'a plan read while a job was running removed that job\'s working copy');
        // A restore queued behind a job that then leaves the name empty is tidied when it starts.
        let release2;
        const hold2 = new Promise((res) => { release2 = res; });
        bj.enqueue({ kind: 'backup', model: 'a job that ends badly', run: () => hold2 });
        fs.rmSync(L('pubW', 'rW', 'W1.gguf')); // so the restore has a file to copy
        const queued = await mb.restoreApply({ settingsFile: sW, profiles: [] });
        assert(queued.ok, `queued: ${queued.detail || queued.reason}`);
        fs.renameSync(bw, bw + OLD);
        release2({});
        await bj.idle();
        const qj = bj.list().find((j) => j.id === queued.jobId);
        assert(qj.state === 'done' && exists(bw) && !exists(bw + OLD) && await sameBytes(L('pubW', 'rW', 'W1.gguf'), bw),
          `a queued restore tidies the backup when it starts: ${qj.state} ${qj.error} ${namesIn(B('pubW', 'rW'))}`);
      });

      await fixLeg('B4: a file that appears while a restore runs stops it with nothing placed', async () => {
        fs.rmSync(L('pubW'), { recursive: true, force: true });
        const job = await duringCopyOf(sW, 'W1.gguf', () => {
          fs.mkdirSync(L('pubW', 'rW'), { recursive: true });
          fs.writeFileSync(L('pubW', 'rW', 'mmproj-W1-F16.gguf'), 'someone else put this here');
        });
        assert(job.state === 'failed' && /never overwrites/.test(job.error) && /nothing was placed/i.test(job.error), `the restore stops and says so: ${job.state} ${job.error}`);
        assert(!exists(L('pubW', 'rW', 'W1.gguf')), 'the model took its name although the restore failed');
        assert(namesIn(L('pubW', 'rW')).join() === 'mmproj-W1-F16.gguf' && fs.readFileSync(L('pubW', 'rW', 'mmproj-W1-F16.gguf'), 'utf8') === 'someone else put this here',
          `only the file that appeared is there, as it was: ${namesIn(L('pubW', 'rW'))}`);
      });

      await fixLeg('B4: a link that cannot be made undoes the copy placed before it', async () => {
        const sQ = B('abi', 'q', 'Q-IQ3_S.sindri-backup.json');
        const q1p = L('abi', 'q', 'Q-IQ3_S-00001-of-00002.gguf');
        const q2p = L('abi', 'q', 'Q-IQ3_S-00002-of-00002.gguf');
        const table = L('abi', 'q', 'ngram', 't-Q8_0.gguf');
        fs.rmSync(q1p);
        fs.rmSync(q2p);
        const planQ2 = await mb.restorePlan(sQ);
        const acts = planQ2.files.map((f) => `${path.basename(f.relPath)}:${f.action}`).sort().join();
        assert(acts === 'Q-IQ3_S-00001-of-00002.gguf:copy,Q-IQ3_S-00002-of-00002.gguf:link,t-Q8_0.gguf:already-there', `part 1 is copied and part 2 linked: ${acts}`);
        const job = await duringCopyOf(sQ, 'Q-IQ3_S-00001-of-00002.gguf', () => fs.writeFileSync(q2p, 'someone else put this here'));
        assert(job.state === 'failed' && /never overwrites/.test(job.error) && /nothing was placed/i.test(job.error), `the restore stops and says so: ${job.state} ${job.error}`);
        assert(!exists(q1p) && !exists(q1p + '.part'), 'part 1 kept its name although part 2 could not be linked');
        assert(fs.readFileSync(q2p, 'utf8') === 'someone else put this here' && exists(table), 'the file that appeared, and the table, are as they were');
        fs.rmSync(q2p);
        await restore(sQ, []);
        assert(exists(q1p) && du.sameFile(q2p, table), 'with the name free again the model is restored whole');
      });

      await fixLeg('B4: a restore cancelled during its second file places nothing', async () => {
        fs.rmSync(L('pubW'), { recursive: true, force: true });
        const job = await duringCopyOf(sW, 'mmproj-W1-F16.gguf', (id) => assert(bj.cancel(id).ok, 'cancel accepted'));
        assert(job.state === 'cancelled', `cancelled: ${job.state} ${job.error}`);
        assert(!exists(L('pubW')), `a cancelled restore left ${namesIn(L('pubW', 'rW'))}`);
      });

      await fixLeg('B4: two lost outside files of one name land beside the model under two names', async () => {
        const ta = path.join(dir, 'tplA', 'chat.jinja');
        const tb = path.join(dir, 'tplB', 'chat.jinja');
        fs.mkdirSync(path.dirname(ta), { recursive: true });
        fs.mkdirSync(path.dirname(tb), { recursive: true });
        fs.writeFileSync(ta, 'template for A');
        fs.writeFileSync(tb, 'template for B, another file');
        const z1 = mkGguf(L('pubZ', 'rZ', 'Z1.gguf'), 4096);
        models.scanModels();
        await profiles.saveProfile({ name: 'PZa', args: { '--model': z1, '--chat-template-file': ta } });
        await profiles.saveProfile({ name: 'PZb', args: { '--model': z1, '--chat-template-file': tb } });
        await runBackup(z1);
        const sZ = B('pubZ', 'rZ', 'Z1.sindri-backup.json');
        fs.rmSync(L('pubZ'), { recursive: true, force: true }); // all of it is lost: the model and both template folders
        fs.rmSync(path.dirname(ta), { recursive: true, force: true });
        fs.rmSync(path.dirname(tb), { recursive: true, force: true });
        for (const n of ['PZa', 'PZb']) profiles.deleteProfile(profiles.listProfiles().find((p) => p.name === n).id);
        const plan = await mb.restorePlan(sZ);
        const dests = plan.files.filter((f) => f.relPath.startsWith('_outside')).map((f) => f.dest.toLowerCase());
        assert(plan.ok && !plan.blockedBy.length && dests.length === 2 && new Set(dests).size === 2, `each template gets a name of its own: ${JSON.stringify(plan.files.map((f) => [f.relPath, f.dest, f.action]))}`);
        await restore(sZ, ['PZa', 'PZb']);
        const a = profiles.listProfiles().find((p) => p.name === 'PZa').args['--chat-template-file'];
        const b = profiles.listProfiles().find((p) => p.name === 'PZb').args['--chat-template-file'];
        assert(fs.readFileSync(a, 'utf8') === 'template for A' && fs.readFileSync(b, 'utf8') === 'template for B, another file', `each profile points at its own template: ${a} / ${b}`);
        assert(lowerP(path.dirname(a)) === lowerP(L('pubZ', 'rZ')) && lowerP(path.dirname(b)) === lowerP(L('pubZ', 'rZ')), 'both beside the model');
        const again = await mb.restorePlan(sZ);
        assert(again.files.every((f) => f.action === 'already-there') && again.bytesToWrite === 0, `a second restore finds both and writes nothing: ${JSON.stringify(again.files.map((f) => [f.relPath, f.action]))}`);
      });

      await fixLeg('B4: two lost outside files of one name and the same bytes are one file', async () => {
        const tc = path.join(dir, 'tplC', 'same.jinja');
        const td = path.join(dir, 'tplD', 'same.jinja');
        fs.mkdirSync(path.dirname(tc), { recursive: true });
        fs.mkdirSync(path.dirname(td), { recursive: true });
        fs.writeFileSync(tc, 'one template, kept in two places');
        fs.writeFileSync(td, 'one template, kept in two places');
        const v1 = mkGguf(L('pubV', 'rV', 'V1.gguf'), 4096);
        models.scanModels();
        await profiles.saveProfile({ name: 'PVc', args: { '--model': v1, '--chat-template-file': tc } });
        await profiles.saveProfile({ name: 'PVd', args: { '--model': v1, '--chat-template-file': td } });
        await runBackup(v1);
        const sV = B('pubV', 'rV', 'V1.sindri-backup.json');
        fs.rmSync(L('pubV'), { recursive: true, force: true });
        fs.rmSync(path.dirname(tc), { recursive: true, force: true });
        fs.rmSync(path.dirname(td), { recursive: true, force: true });
        for (const n of ['PVc', 'PVd']) profiles.deleteProfile(profiles.listProfiles().find((p) => p.name === n).id);
        const job = await jobOf(sV, ['PVc', 'PVd']);
        assert(job.state === 'done', `the restore: ${job.state} ${job.error}`);
        const c = profiles.listProfiles().find((p) => p.name === 'PVc').args['--chat-template-file'];
        const d2 = profiles.listProfiles().find((p) => p.name === 'PVd').args['--chat-template-file'];
        assert(lowerP(c) === lowerP(L('pubV', 'rV', 'same.jinja')) && lowerP(d2) === lowerP(c) && fs.readFileSync(c, 'utf8') === 'one template, kept in two places',
          `both profiles point at the one file: ${c} / ${d2}`);
        assert(namesIn(L('pubV', 'rV')).join() === 'V1.gguf,same.jinja', `one copy beside the model: ${namesIn(L('pubV', 'rV'))}`);
      });

      // A backed-up file is never a leftover (2026-12-15). The
      // clean-up took <name>.new, .old and .part beside a backed-up <name> for its
      // own working copies and removed them — also when they were files the
      // profiles pointed at, and so files the backup held.
      await fixLeg('B4: a backed-up file named like a working copy is kept', async () => {
        const tdir = path.join(dir, 'tplN');
        fs.mkdirSync(tdir, { recursive: true });
        const names = ['chat.jinja', 'chat.jinja.new', 'chat.jinja.old'];
        for (const n of names) fs.writeFileSync(path.join(tdir, n), `the template kept as ${n}`);
        const n1 = mkGguf(L('pubN', 'rN', 'N1.gguf'), 4096);
        models.scanModels();
        for (const [i, n] of names.entries()) {
          const saved = await profiles.saveProfile({ name: `PN${i}`, args: { '--model': n1, '--chat-template-file': path.join(tdir, n) } });
          assert(saved.ok, `saving PN${i}: ${saved.message || saved.reason}`);
        }
        const sN = B('pubN', 'rN', 'N1.sindri-backup.json');
        const inBackup = (list) => list.map((n) => (exists(B('_outside', 'tplN', n)) ? fs.readFileSync(B('_outside', 'tplN', n), 'utf8') : 'GONE')).join(' | ');
        const want = names.map((n) => `the template kept as ${n}`).join(' | ');
        await runBackup(n1);
        assert(inBackup(names) === want, `the backup holds all three templates: ${inBackup(names)}`);
        await mb.restorePlan(sN); // tidies, when no job is running
        assert(inBackup(names) === want, `reading a restore plan removed a backed-up file: ${inBackup(names)}`);
        await runBackup(n1); // tidies when it starts
        assert(inBackup(names) === want, `a second backup removed a backed-up file: ${inBackup(names)}`);
        // A backup made before 3.5.2 may hold a file under one of the names Sindri
        // works under: recorded is recorded, whatever it is called.
        const docN = bf.readSettings(sN).doc;
        const tplRec = docN.files.find((f) => f.relPath === '_outside\\tplN\\chat.jinja');
        const odd = ['chat.jinja.part', `chat.jinja${NEW}`, `chat.jinja${OLD}`];
        for (const n of odd) {
          const text = `held by an older backup as ${n}`;
          fs.writeFileSync(B('_outside', 'tplN', n), text);
          docN.files.push({ ...tplRec, relPath: `_outside\\tplN\\${n}`, size: Buffer.byteLength(text), sha256: sha256(Buffer.from(text)), originalPath: path.join(tdir, n) });
        }
        bf.writeSettings(sN, docN);
        await mb.restorePlan(sN);
        assert(inBackup(odd) === odd.map((n) => `held by an older backup as ${n}`).join(' | '), `a recorded file was removed as a working copy: ${inBackup(odd)}`);
        // The model's own stale record does not stop its next backup: the profiles
        // no longer point at those three, and the settings file is rewritten.
        const again = await runBackup(n1);
        assert(again && inBackup(names) === want && bf.readSettings(sN).doc.files.length === 4, `the next backup of that model: ${JSON.stringify(again)}`);
        // ...and while it ran, a file that was recorded when it started was not
        // cleared away as its working copy (the job could still have failed).
        assert(exists(B('_outside', 'tplN', 'chat.jinja.part')), 'the backup cleared a recorded file as its own working copy');
      });

      await fixLeg('B4: a copy kept by hand beside a backed-up file is not Sindri\'s to remove', async () => {
        const kept = { [bw + '.old']: 'the copy from last month, kept by hand', [bw + '.new']: 'put here by hand' };
        for (const [p, text] of Object.entries(kept)) fs.writeFileSync(p, text);
        try {
          await mb.restorePlan(sW);
          await runBackup(L('pubN', 'rN', 'N1.gguf')); // any job tidies the whole folder when it starts
          for (const [p, text] of Object.entries(kept)) {
            assert(exists(p) && fs.readFileSync(p, 'utf8') === text, `${path.basename(p)}, which Sindri did not make, was removed or changed`);
          }
        } finally {
          for (const p of Object.keys(kept)) fs.rmSync(p, { force: true });
        }
      });

      // Where a name Sindri works under is a file the backup holds, or is about to,
      // the backup does not start: its working copy would overwrite that file.
      await fixLeg('B4: a backup whose working name is a held file is refused, with nothing written', async () => {
        const gdir = path.join(dir, 'tplG');
        fs.mkdirSync(gdir, { recursive: true });
        fs.writeFileSync(path.join(gdir, 'g.jinja'), 'the template');
        fs.writeFileSync(path.join(gdir, 'g.jinja.part'), 'a real file that happens to end in .part');
        const g1 = mkGguf(L('pubG', 'rG', 'G1.gguf'), 4096);
        models.scanModels();
        await profiles.saveProfile({ name: 'PG0', args: { '--model': g1, '--chat-template-file': path.join(gdir, 'g.jinja') } });
        await profiles.saveProfile({ name: 'PG1', args: { '--model': g1, '--chat-template-file': path.join(gdir, 'g.jinja.part') } });
        const failed = async (modelPath) => {
          const r = mb.startBackup(modelPath);
          assert(r.ok, `queued: ${r.detail || r.reason}`);
          await bj.idle();
          return bj.list().find((j) => j.id === r.jobId);
        };
        let job = await failed(g1);
        assert(job.state === 'failed' && job.error.includes('g.jinja.part') && /nothing was written/i.test(job.error), `both in one model's backup: ${job.state} ${job.error}`);
        assert(!exists(B('pubG', 'rG')) && !exists(B('_outside', 'tplG')), `something was written: ${namesIn(B('pubG', 'rG'))} ${namesIn(B('_outside', 'tplG'))}`);
        // One at a time is fine: the odd name alone is just a file.
        profiles.deleteProfile(profiles.listProfiles().find((p) => p.name === 'PG0').id);
        await runBackup(g1);
        assert(fs.readFileSync(B('_outside', 'tplG', 'g.jinja.part'), 'utf8') === 'a real file that happens to end in .part', 'a file ending in .part is backed up like any other');
        // Another model whose template is the plain name: copying it would work
        // under g.jinja.part — the file the first model's backup holds.
        const g2 = mkGguf(L('pubG', 'rG2', 'G2.gguf'), 4096);
        models.scanModels();
        await profiles.saveProfile({ name: 'PG2', args: { '--model': g2, '--chat-template-file': path.join(gdir, 'g.jinja') } });
        job = await failed(g2);
        assert(job.state === 'failed' && job.error.includes('g.jinja.part') && /nothing was written/i.test(job.error), `across two models: ${job.state} ${job.error}`);
        assert(fs.readFileSync(B('_outside', 'tplG', 'g.jinja.part'), 'utf8') === 'a real file that happens to end in .part' && !exists(B('_outside', 'tplG', 'g.jinja')) && !exists(B('pubG', 'rG2')),
          `the held file is as it was and nothing of the second model was written: ${namesIn(B('_outside', 'tplG'))}`);
      });

      // ------------------------------------------- the pre-release review, B7 (3.5.3)
      // A backup's settings file is someone else's file until proven otherwise:
      // copied from another drive, downloaded, edited. A path in it that Windows
      // resolves on another computer (a share, in either slash) or as a device
      // is contacted or opened the moment anything stats it — and opening a
      // restore plan was enough. Judged where it matters, by what reaches fs.
      //
      // From here to the end of the gate every fs function is guarded: a path
      // spelled like one of these is answered "not there" by the guard and never
      // reaches Windows, so no run of these legs — red, green or mutated — looks
      // a host up. The guard reads the rule its own way, without the code's help.
      const BS = String.fromCharCode(92);
      const w = (s) => s.split('|').join(BS); // '|' stands for one backslash: the real ones are easy to lose on the way into a file
      const isSep = (c) => c === BS || c === '/';
      const isNetSpelling = (p) => { const t = p.trim(); return (isSep(t[0]) && isSep(t[1])) || t.startsWith(w('|??|')); };
      const NETS = [
        // what, the string, and its first four characters by number
        ['a share', w('||b7-share.invalid|models|m.gguf'), [92, 92, 98, 55]],
        ['a share in forward slashes', '//b7-fwd.invalid/models/m.gguf', [47, 47, 98, 55]],
        ['a share in mixed slashes', w('|/b7-mixed.invalid/models|m.gguf'), [92, 47, 98, 55]],
        ['a share behind two spaces', '  ' + w('||b7-space.invalid|models|m.gguf'), [32, 32, 92, 92]],
        ['a long-path share', w('||?|UNC|b7-long.invalid|models|m.gguf'), [92, 92, 63, 92]],
        ['a long path on a drive', w('||?|C:|b7-longdrive|m.gguf'), [92, 92, 63, 92]],
        ['a device', w('||.|pipe|b7-device'), [92, 92, 46, 92]],
        ['the NT prefix', w('|??|UNC|b7-nt.invalid|models|m.gguf'), [92, 63, 63, 92]],
      ];
      for (const [what, s, codes] of NETS) {
        assert(codes.every((c, i) => s.charCodeAt(i) === c) && isNetSpelling(s), `the fixture for ${what} is not spelled as meant: ${JSON.stringify(s)}`);
      }
      const netOf = (what) => NETS.find((x) => x[0] === what)[1];
      // Paths and values a settings file may hold: this PC's drives (a share
      // mapped to a letter is one of them), and strings that are not paths.
      const FINE = [
        w('C:|models|m.gguf'), 'C:/models/m.gguf', w('Z:|mapped|m.gguf'), w('|models|m.gguf'), w('models|m.gguf'),
        w('C:|a||b|m.gguf'), 'https://huggingface.co/pub/repo', '"' + netOf('a share') + '"', '8192', '',
      ];
      for (const s of FINE) assert(!isNetSpelling(s), `the fixture ${JSON.stringify(s)} is spelled like a network path`);
      const net = guardFs(isNetSpelling);
      const reached = (since) => net.seen.slice(since).map((x) => `${x.fn}(${x.path})`).join(', ');
      // Not only text names a host. Node's file functions take an object shaped
      // like a URL where a path belongs, and turn it into a path on a share;
      // JSON can carry one, and no check of strings sees it (found by a second
      // reader after the first pass).
      const urlShaped = (host) => ({ href: 'x', protocol: 'file:', hostname: host, pathname: '/models/m.gguf' });
      assert(isNetSpelling(require('node:url').fileURLToPath(urlShaped('b7-url-check.invalid'))), 'the URL-shaped fixture is not one Node reads as a path on a share');

      const recS = { relPath: 'pubH\\rH\\H1.gguf', role: 'model', size: 1, mtimeMs: 1, sha256: 'a'.repeat(64), originalPath: w('C:|lib|pubH|rH|H1.gguf') };
      const recT = { relPath: '_outside\\tplH\\H.jinja', role: 'file', size: 1, mtimeMs: 1, sha256: 'b'.repeat(64), originalPath: w('C:|tplH|H.jinja') };
      const profS = (args, unrecognized = []) => ({ name: 'PH', sindriProfileId: 1, deletedInSindriAt: null, args, unrecognized });
      const docS = (files, profs) => ({ sindriBackup: 1, model: 'H1', files, profiles: profs });
      // Every place in a settings file that something later stats, each holding `s`.
      const placesOf = (s) => [
        ['the original place of its first file', docS([{ ...recS, originalPath: s }, recT], [profS({})])],
        ['the original place of a later file', docS([recS, { ...recT, originalPath: s }], [profS({})])],
        ['a flag of a profile', docS([recS], [profS({ '--model': recS.originalPath, '--mmproj': s })])],
        ['a flag of a later profile', docS([recS], [profS({ '--ctx-size': '4096' }), { ...profS({ '--chat-template-file': s }), name: 'PH2', sindriProfileId: 2 }])],
        ['one occurrence of a repeated flag', docS([recS], [profS({ '--lora': [w('C:|l|a.gguf'), s] })])],
        ['a repeated flag of several values', docS([recS], [profS({ '--lora-scaled': [[w('C:|l|a.gguf'), '0.5'], [s, '0.5']] })])],
        ['a token of the unrecognized bucket', docS([recS], [profS({}, [{ tokens: ['--totally-future-flag', s], reason: 'unknown flag' }])])],
        // Not at the start of any string: a flag the build does not know, kept
        // whole with its value attached, and the value the parser sets aside
        // when a switch was given one (an independent read before 3.5.3).
        ['the value attached to an unknown flag', docS([recS], [profS({}, [{ tokens: ['--totally-future-flag=' + s], reason: 'unknown flag' }])])],
        ['the value a switch was given', docS([recS], [profS({}, [{ tokens: ['=' + s], reason: 'flag --jinja takes no value' }])])],
      ];
      const PLACES = placesOf('').length;

      await fixLeg('B7: a settings file that names a network or device path is not read, and says which', () => {
        const f = path.join(dir, 'b7-read.sindri-backup.json');
        const since = net.seen.length;
        let n = 0;
        for (const [what, s] of NETS) {
          for (const [where, doc] of placesOf(s)) {
            fs.writeFileSync(f, JSON.stringify(doc)); // as a stranger's file arrives: not through Sindri's writer
            const r = bf.readSettings(f);
            assert(r.ok === false && r.reason === 'unsafe-path', `${what} as ${where} was read: ${JSON.stringify(r).slice(0, 200)}`);
            assert(/network or device path/.test(r.detail) && r.detail.includes(s.trim()), `${what} as ${where}: refused, but not for being a network or device path, or without naming it — "${r.detail}"`);
            n++;
          }
        }
        for (const s of FINE) {
          for (const [where, doc] of placesOf(s)) {
            fs.writeFileSync(f, JSON.stringify(doc));
            const r = bf.readSettings(f);
            assert(r.ok === true, `${JSON.stringify(s)} as ${where} is not a network path, and the file was refused: ${r.detail}`);
          }
        }
        // A name is free text, and a command line is a line for a person: neither is a path, and nothing stats one.
        fs.writeFileSync(f, JSON.stringify(docS([recS], [{ ...profS({}), name: '// notes', commandLine: netOf('a share') }])));
        assert(bf.readSettings(f).ok === true, `a profile named like a comment was refused: ${bf.readSettings(f).detail}`);
        // A value nested deeper than any arg is must be answered, not thrown at
        // the list that reads every file in the backup folder.
        const deep = '['.repeat(200000) + JSON.stringify(netOf('a share')) + ']'.repeat(200000);
        fs.writeFileSync(f, `{"sindriBackup":1,"model":"H1","files":[${JSON.stringify(recS)}],"profiles":[{"name":"PH","args":{"--x":${deep}}}]}`);
        const rd = bf.readSettings(f);
        assert(rd.ok === false && rd.reason === 'unsafe-path' && /network or device path/.test(rd.detail), `a path under 200,000 levels of nesting: ${JSON.stringify(rd).slice(0, 200)}`);
        fs.rmSync(f, { force: true });
        assert(PLACES === 9 && n === NETS.length * PLACES, `${n} hostile files were tried; ${NETS.length} spellings in 9 places were meant (${PLACES} places listed)`);
        assert(net.seen.length === since, `reading a settings file touched the disk for a path inside it: ${reached(since)}`);
      });

      // What is not text where a path can be: a broken file, by its shape. The
      // one that matters most is the object Node reads as a path on a share.
      const SHAPES = [
        // what, the document, and what the refusal must say
        ['an original place that is an object shaped like a URL', docS([recS, { ...recT, originalPath: urlShaped('b7-url-place.invalid') }], [profS({})]), /original place of .*H\.jinja is not text/],
        ['an original place that is a list', docS([{ ...recS, originalPath: [netOf('a share')] }], [profS({})]), /original place of .*H1\.gguf is not text/],
        ['an original place that is a number', docS([{ ...recS, originalPath: 7 }], [profS({})]), /is not text/],
        ['a flag whose value is an object shaped like a URL', docS([recS], [profS({ '--mmproj': urlShaped('b7-url-flag.invalid') })]), /"PH" holds a value for --mmproj/],
        ['a repeated flag with such an object among its values', docS([recS], [profS({ '--lora': [w('C:|l|a.gguf'), urlShaped('b7-url-list.invalid')] })]), /"PH" holds a value for --lora/],
        ['a flag whose value is any other object', docS([recS], [profS({ '--x': { a: 'b' } })]), /"PH" holds a value for --x/],
        ['a flag nested deeper than a repeated flag of several values', docS([recS], [profS({ '--x': [[['a']]] })]), /"PH" holds a value for --x/],
        ['a flag of a later profile', docS([recS], [profS({}), { ...profS({ '--x': urlShaped('b7-url-later.invalid') }), name: 'PH2', sindriProfileId: 2 }]), /"PH2" holds a value for --x/],
        ['a bucket token that is an object shaped like a URL', docS([recS], [profS({}, [{ tokens: ['--f', urlShaped('b7-url-token.invalid')], reason: 'unknown flag' }])]), /"PH" has an unrecognized bucket/],
        ['a bucket entry that is bare text', docS([recS], [profS({}, ['--f'])]), /unrecognized bucket/],
        ['a bucket entry whose reason is an object', docS([recS], [profS({}, [{ tokens: ['--f'], reason: urlShaped('b7-url-reason.invalid') }])]), /unrecognized bucket/],
        ['a bucket that is not a list', docS([recS], [profS({}, { tokens: ['--f'] })]), /unrecognized bucket/],
      ];
      const READS = [
        ['numbers, true, false and nothing as flag values', docS([recS], [profS({ '--ctx-size': 4096, '--jinja': true, '--mlock': false, '--x': null })])],
        ['a repeated flag, and one of several values', docS([recS], [profS({ '--lora': ['a', 'b'], '--lora-scaled': [['a', '0.5'], ['b', 1]] })])],
        ['a bucket entry as the parser writes it, with its hint', docS([recS], [profS({}, [{ tokens: ['--f', 'v'], reason: 'unknown flag', hint: 'gone since b10893' }])])],
        ['a file with no original place', docS([{ relPath: recS.relPath, role: 'model', size: 1, mtimeMs: 1, sha256: recS.sha256 }], [profS({})])],
        ['a profile with nothing but a name', docS([recS], [{ name: 'PH' }])],
      ];

      await fixLeg('B7: a value that is not text where a path can be is a broken file — an object shaped like a URL among them', () => {
        const f = path.join(dir, 'b7-shape.sindri-backup.json');
        const since = net.seen.length;
        for (const [what, doc, says] of SHAPES) {
          fs.writeFileSync(f, JSON.stringify(doc));
          const r = bf.readSettings(f);
          assert(r.ok === false && r.reason === 'bad-shape', `${what} was read: ${JSON.stringify(r).slice(0, 200)}`);
          assert(says.test(r.detail), `${what}: refused, but for another reason than ${says} — "${r.detail}"`);
        }
        for (const [what, doc] of READS) {
          fs.writeFileSync(f, JSON.stringify(doc));
          const r = bf.readSettings(f);
          assert(r.ok === true, `${what} is what Sindri writes, and the file was refused: ${r.detail}`);
        }
        fs.rmSync(f, { force: true });
        assert(net.seen.length === since, `reading a settings file touched the disk for a value inside it: ${reached(since)}`);
      });

      // The same, end to end. A real backup first, so every file a restore wants
      // is there; then the settings file is rewritten the way someone else's would be.
      const s1 = mkGguf(L('pubH', 'rH', 'H1.gguf'), 8 * 1024);
      const sMm = mkGguf(L('pubH', 'rH', 'mmproj-H1-F16.gguf'), 4096);
      const sTplDir = path.join(dir, 'tplH');
      fs.mkdirSync(sTplDir, { recursive: true });
      const sTpl = path.join(sTplDir, 'H.jinja');
      fs.writeFileSync(sTpl, '{{ s }}');
      models.scanModels();
      const psSaved = await profiles.saveProfile({ name: 'PH', args: { '--model': s1, '--mmproj': sMm, '--chat-template-file': sTpl, '--ctx-size': '4096' } });
      assert(psSaved.ok, `saving PH: ${psSaved.message || psSaved.reason}`);
      await runBackup(s1);
      const sS = B('pubH', 'rH', 'H1.sindri-backup.json');
      const goodS = fs.readFileSync(sS, 'utf8'); // the file as Sindri wrote it
      const psNow = () => profiles.listProfiles().find((p) => p.name === 'PH');
      const itemS = () => mb.restoreList().items.find((x) => lowerP(x.settingsFile) === lowerP(sS));
      // Everything the app does with a backup folder and its profiles, in one go.
      const everyReader = async (names) => {
        const out = { item: itemS(), plan: await mb.restorePlan(sS), applied: await mb.restoreApply({ settingsFile: sS, profiles: names }) };
        await bj.idle();
        profiles.listProfiles();
        mb.backupStates();
        return out;
      };
      const refusedAsNet = (what, r, s) => {
        assert(r.item && r.item.state === 'unreadable' && /network or device path/.test(r.item.detail || '') && r.item.detail.includes(s.trim()),
          `${what}: the Restore list must show the file as unreadable and say why — ${JSON.stringify(r.item)}`);
        assert(r.plan.ok === false && r.plan.reason === 'unsafe-path' && /network or device path/.test(r.plan.detail), `${what}: a plan was made — ${JSON.stringify(r.plan).slice(0, 200)}`);
        assert(r.applied.ok === false && r.applied.reason === 'unsafe-path', `${what}: a restore was started — ${JSON.stringify(r.applied).slice(0, 200)}`);
      };

      await fixLeg('B7: a file\'s original place on a share is never looked at — the list, the plan, the restore and the profile hook', async () => {
        const s = netOf('a share');
        const doc = JSON.parse(goodS);
        const outside = doc.files.find((f) => f.relPath.toLowerCase().startsWith('_outside'));
        assert(outside, `the backup of H1 holds its template as an outside file: ${doc.files.map((f) => f.relPath)}`);
        outside.originalPath = s;
        fs.writeFileSync(sS, JSON.stringify(doc, null, 2));
        const hostile = fs.readFileSync(sS, 'utf8');
        // The model is on disk and the index has lost it (a fresh install, a
        // reinstall): the list re-makes the mark, and used to ask where every
        // outside file came from to do it.
        const idx = bf.getIndex();
        bf.setIndex(idx.filter((e) => lowerP(e.settingsFile) !== lowerP(sS)));
        const since = net.seen.length;
        const r = await everyReader(['PH']);
        // ...and with the index knowing the model, a save of one of its profiles.
        bf.setIndex(idx);
        const saved = await profiles.saveProfileFrom(psNow(), { args: { ...psNow().args, '--ctx-size': '2048' } });
        assert(net.seen.length === since, `a path from the settings file reached the disk: ${reached(since)}`);
        refusedAsNet('an original place on a share', r, s);
        assert(saved.ok, 'a settings file Sindri will not read must not fail a profile save');
        assert(fs.readFileSync(sS, 'utf8') === hostile, 'the profile hook rewrote a settings file it will not read');
      });

      for (const [what, spelling, tamper] of [
        ['a profile whose projector is on a share', 'a share in forward slashes', (doc, s) => { doc.profiles.find((p) => p.name === 'PH').args['--mmproj'] = s; }],
        ['a profile with an unknown flag that names a share', 'a long-path share', (doc, s) => { doc.profiles.find((p) => p.name === 'PH').unrecognized = [{ tokens: ['--totally-future-flag', s], reason: 'unknown flag' }]; }],
      ]) {
        await fixLeg(`B7: ${what} is not restored, and its path is never looked at`, async () => {
          const s = netOf(spelling);
          // The library copy is lost and so is the profile: a restore has everything to do.
          const cur = psNow();
          if (cur) profiles.deleteProfile(cur.id);
          wipe(L('pubH'));
          models.scanModels();
          const doc = JSON.parse(goodS);
          tamper(doc, s);
          fs.writeFileSync(sS, JSON.stringify(doc, null, 2));
          const since = net.seen.length;
          const r = await everyReader(['PH']);
          assert(net.seen.length === since, `a path from the settings file reached the disk: ${reached(since)}`);
          refusedAsNet(what, r, s);
          assert(!exists(L('pubH')) && !psNow(), `something was restored: ${namesIn(L('pubH', 'rH'))} ${psNow() ? 'and the profile' : ''}`);
        });
      }

      // The file as Sindri wrote it still restores: the model, its projector and its profile.
      await fixLeg('B7: the settings file Sindri wrote reads and restores as before', async () => {
        const cur = psNow();
        if (cur) profiles.deleteProfile(cur.id);
        wipe(L('pubH'));
        models.scanModels();
        fs.writeFileSync(sS, goodS);
        const done = await restore(sS, ['PH']);
        assert(done.placed.length === 2 && done.profilesAdded.length === 1 && psNow() && lowerP(psNow().args['--mmproj']) === lowerP(sMm), `restored: ${JSON.stringify(done)}`);
        await runBackup(s1);
      });

      await fixLeg('B7: an original place that is an object shaped like a URL is never handed to the disk', async () => {
        const asWritten = fs.readFileSync(sS, 'utf8');
        const doc = JSON.parse(asWritten);
        doc.files.find((f) => f.relPath.toLowerCase().startsWith('_outside')).originalPath = urlShaped('b7-url-restore.invalid');
        fs.writeFileSync(sS, JSON.stringify(doc, null, 2));
        const idx = bf.getIndex();
        bf.setIndex(idx.filter((e) => lowerP(e.settingsFile) !== lowerP(sS))); // a lost mark is re-made by the list, which asked where each outside file came from
        const since = net.seen.length;
        let r = null;
        let threw = null;
        try { r = await everyReader(['PH']); } catch (e) { threw = e; }
        bf.setIndex(idx);
        fs.writeFileSync(sS, asWritten);
        assert(net.seen.length === since, `the object reached the disk as a path: ${reached(since)}`);
        assert(!threw, `the readers threw instead of answering: ${threw && threw.message}`);
        assert(r.item && r.item.state === 'unreadable' && /is not text/.test(r.item.detail || ''), `the Restore list: ${JSON.stringify(r.item)}`);
        assert(r.plan.ok === false && r.plan.reason === 'bad-shape' && r.applied.ok === false && r.applied.reason === 'bad-shape',
          `a plan or a restore was made: ${JSON.stringify(r.plan).slice(0, 160)} ${JSON.stringify(r.applied).slice(0, 160)}`);
      });

      // The writer never writes what the reader refuses: a file Sindri wrote that
      // it will not read back drops out of every list, and the copies it records
      // lose the protection of being recorded.
      await fixLeg('B7: Sindri does not write a settings file it would refuse to read', () => {
        const f = path.join(dir, 'b7-write.sindri-backup.json');
        for (const [what, s] of NETS) {
          for (const [where, doc] of placesOf(s)) {
            let said = null;
            try { bf.writeSettings(f, doc); } catch (e) { said = e.message; }
            assert(said !== null && /network or device path/.test(said) && said.includes(s.trim()), `${what} as ${where} was written, or refused without being named: ${said}`);
            assert(!exists(f) && !exists(f + '.tmp'), `${what} as ${where}: refused, and a file was left behind`);
          }
        }
        for (const [what, doc, says] of SHAPES) {
          let said = null;
          try { bf.writeSettings(f, doc); } catch (e) { said = e.message; }
          assert(said !== null && says.test(said), `${what} was written, or refused for another reason than ${says}: ${said}`);
          assert(!exists(f) && !exists(f + '.tmp'), `${what}: refused, and a file was left behind`);
        }
        for (const s of FINE) {
          for (const [where, doc] of placesOf(s)) {
            bf.writeSettings(f, doc);
            assert(bf.readSettings(f).ok === true, `${JSON.stringify(s)} as ${where}: written, then not read back`);
          }
        }
        for (const [what, doc] of READS) {
          bf.writeSettings(f, doc);
          assert(bf.readSettings(f).ok === true, `${what}: written, then not read back`);
        }
        fs.rmSync(f, { force: true });
      });

      const refusedBackup = (what, r, name, s) => {
        assert(r.ok === false && r.reason === 'network-path', `${what}: the backup must be refused as a network path — ${JSON.stringify(r).slice(0, 240)}`);
        assert(/network or device path/.test(r.detail) && r.detail.includes(name) && r.detail.includes(s.trim()), `${what}: the refusal names neither the profile nor the path — "${r.detail}"`);
      };
      const t1 = mkGguf(L('pubJ', 'rJ', 'J1.gguf'), 4096);
      models.scanModels();
      const sT = B('pubJ', 'rJ', 'J1.sindri-backup.json');
      const ptNow = () => profiles.listProfiles().find((p) => p.name === 'PJ');

      await fixLeg('B7: a model on a share, or with a profile that points at one, is not backed up — and nothing is copied first', async () => {
        const jobs = bj.list().length;
        // The model itself on a share: refused before the path is looked at.
        const shareModel = w('||b7-library.invalid|models|pub|repo|M.gguf');
        const since = net.seen.length;
        const onShare = mb.startBackup(shareModel);
        assert(onShare.ok === false && onShare.reason === 'network-path' && /network or device path/.test(onShare.detail) && onShare.detail.includes(shareModel), `a model on a share: ${JSON.stringify(onShare)}`);
        assert(net.seen.length === since, `the refusal looked at the share first: ${reached(since)}`);
        // A user's own profile may point at a share: that is theirs to do.
        const s = netOf('a share');
        const saved = await profiles.saveProfile({ name: 'PJ', args: { '--model': t1, '--mmproj': s } });
        assert(saved.ok, `a profile that points at a share is the user's to save: ${saved.message || saved.reason}`);
        refusedBackup('a profile whose projector is on a share', mb.startBackup(t1), 'PJ', s);
        // In the unrecognized bucket it is refused the same.
        const s2 = netOf('a device');
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1 }, unrecognized: [{ tokens: ['--totally-future-flag', s2], reason: 'unknown flag' }] });
        refusedBackup('a profile with an unknown flag that names a device', mb.startBackup(t1), 'PJ', s2);
        // A value Sindri never writes, in a user's own profile: refused the same
        // way, by name, up front.
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1, '--x': urlShaped('b7-url-own.invalid') }, unrecognized: [] });
        const odd = mb.startBackup(t1);
        assert(odd.ok === false && odd.reason === 'bad-shape' && odd.detail.includes('PJ') && odd.detail.includes('--x') && /nothing was copied/i.test(odd.detail),
          `a profile holding a value Sindri never writes: ${JSON.stringify(odd).slice(0, 240)}`);
        assert(bj.list().length === jobs && !exists(B('pubJ')), `a refused backup queued a job or wrote something: ${namesIn(B('pubJ', 'rJ'))}`);
        // Pointed at this PC again, the same model is backed up.
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1, '--ctx-size': '2048' }, unrecognized: [] });
        await runBackup(t1);
        assert(bf.readSettings(sT).ok, 'the backup of J1 reads');
      });

      await fixLeg('B7: a profile pointed at a share after its model was backed up leaves the settings file as it was, and readable', async () => {
        const s = netOf('a share in mixed slashes');
        const before = fs.readFileSync(sT, 'utf8');
        const saved = await profiles.saveProfileFrom(ptNow(), { args: { ...ptNow().args, '--chat-template-file': s } });
        assert(saved.ok, 'the save itself never fails for it');
        assert(fs.readFileSync(sT, 'utf8') === before && bf.readSettings(sT).ok, 'the profile hook wrote a network path into the settings file, or left it unreadable');
        refusedBackup('the next backup of that model', mb.startBackup(t1), 'PJ', s);
        // Back on this PC: the hook writes again, and so does a backup.
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1, '--ctx-size': '1024' } });
        assert(bf.readSettings(sT).doc.profiles.find((p) => p.name === 'PJ').args['--ctx-size'] === '1024', 'once the profile points at this PC again, the hook follows it');
        await runBackup(t1);
      });

      await fixLeg('B7: a profile pointed at a share while its backup waits in the queue stops that backup before it copies', async () => {
        const s = netOf('a long path on a drive');
        mkGguf(t1, 4096); // new bytes: this backup has a copy to make
        const copyBefore = await du.sha256Of(B('pubJ', 'rJ', 'J1.gguf'));
        const before = fs.readFileSync(sT, 'utf8');
        let release;
        const gate = new Promise((res) => { release = res; });
        bj.enqueue({ kind: 'backup', model: 'blocker', run: () => gate });
        const q = mb.startBackup(t1);
        assert(q.ok, `queued while the profile still points at this PC: ${q.detail || q.reason}`);
        await profiles.saveProfileFrom(ptNow(), { args: { ...ptNow().args, '--mmproj': s } });
        release({});
        await bj.idle();
        const job = bj.list().find((j) => j.id === q.jobId);
        assert(job.state === 'failed' && /network or device path/.test(job.error) && job.error.includes('PJ') && job.error.includes(s), `the queued backup: ${job.state} ${job.error}`);
        assert(await du.sha256Of(B('pubJ', 'rJ', 'J1.gguf')) === copyBefore, 'the copy in the backup was replaced before the backup was refused');
        assert(fs.readFileSync(sT, 'utf8') === before && namesIn(B('pubJ', 'rJ')).join() === 'J1.gguf,J1.sindri-backup.json', `the backup folder is not as it was: ${namesIn(B('pubJ', 'rJ'))}`);
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1 } });
        await runBackup(t1);
      });

      // The last door. By the time the writer could refuse, the copies are made
      // — one of them in place of an older copy — and a settings file left as it
      // was would record them under hashes no restore accepts. And the next
      // backup cannot put that right: it is refused while the profile points
      // at the share. So the files are recorded, and the profile is kept as
      // the settings file had it.
      await fixLeg('B7: a profile pointed at a share while its model\'s files are being copied — the copies are recorded, the profile is kept as the backup had it, and the job says which', async () => {
        const s = netOf('a share');
        mkGguf(t1, 4096); // new bytes: a copy to make, in place of the one the backup holds
        bj.configure({ chunkDelayMs: 600 });
        let job;
        try {
          const q = mb.startBackup(t1);
          assert(q.ok, `queued: ${q.detail || q.reason}`);
          let copying = false;
          for (let i = 0; i < 2000 && !copying; i++) {
            const j = bj.list().find((x) => x.id === q.jobId);
            copying = j.state === 'running' && j.phase === 'copying';
            if (!copying) await new Promise((res) => setTimeout(res, 5));
          }
          assert(copying, 'the backup was never seen copying');
          // Two saves inside the copy: one the backup can hold, then one it cannot.
          await profiles.saveProfileFrom(ptNow(), { args: { ...ptNow().args, '--ctx-size': '3072' } });
          await profiles.saveProfileFrom(ptNow(), { args: { ...ptNow().args, '--mmproj': s } });
          const still = bj.list().find((x) => x.id === q.jobId);
          assert(still.state === 'running', `the copy ended before the profile was changed (${still.state}): this run proved nothing`);
          await bj.idle();
          job = bj.list().find((x) => x.id === q.jobId);
        } finally {
          bj.configure({ chunkDelayMs: 0 });
        }
        assert(job.state === 'done', `the backup must end with its copies recorded: ${job.state} ${job.error}`);
        assert(Array.isArray(job.result.profilesKept) && job.result.profilesKept.join() === 'PJ', `the job says which profile it kept as it was: ${JSON.stringify(job.result)}`);
        const r = bf.readSettings(sT);
        assert(r.ok, `the settings file reads: ${r.detail}`);
        const rec = r.doc.files.find((f) => f.relPath === 'pubJ\\rJ\\J1.gguf');
        assert(rec && rec.sha256 === await du.sha256Of(t1) && await sameBytes(B('pubJ', 'rJ', 'J1.gguf'), t1), 'the copy made is not the copy recorded');
        const e = r.doc.profiles.find((p) => p.name === 'PJ');
        assert(e && e.args['--ctx-size'] === '3072' && e.args['--mmproj'] === undefined,
          `the profile as the backup had it before the share — the save before it kept, the share not: ${JSON.stringify(e && e.args)}`);
        const plan = await mb.restorePlan(sT);
        assert(plan.ok && plan.blockedBy.length === 0, `and the backup restores: ${JSON.stringify(plan.blockedBy || plan).slice(0, 200)}`);
        await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1 } });
        await runBackup(t1);
      });

      // ------------------------------------- a backup folder that holds a bin (3.5.10)
      // A settings file is a backup only where the backup put it: beside its
      // model's copy, under the model's name. A NAS keeps what is deleted in a
      // folder of its own at the share's root, the tree and the names kept, and
      // Windows keeps the inner names of a folder sent to a drive's Recycle
      // Bin. With the share's root, or the drive's, as the backup folder, that
      // folder is inside it: a backup deleted by hand was still listed by
      // Restore…, and twice once its model was backed up again (a first backup
      // to a NAS, 2026-12-21).
      const k1 = mkGguf(L('pubK', 'rK', 'K1.gguf'), 4096);
      models.scanModels();
      const sK = B('pubK', 'rK', 'K1.sindri-backup.json');
      const ghost = B('.deleted', 'pubK', 'rK', 'K1.sindri-backup.json');
      const ofK = (lst) => lst.items.filter((x) => /K1\.sindri-backup\.json$/i.test(x.settingsFile)).map((x) => x.settingsFile);
      const leftOut = (lst) => (Array.isArray(lst.elsewhere) ? lst.elsewhere.map(lowerP).sort().join() : `no list of them (${JSON.stringify(lst.elsewhere)})`);

      await fixLeg('net 1a: a backup deleted into a bin inside the backup folder is not listed, and is named as left out', async () => {
        await runBackup(k1);
        assert(ofK(mb.restoreList()).join() === sK, `the backup of K1 is listed once, in its place: ${ofK(mb.restoreList())}`);
        // What a NAS does with a folder deleted by hand: the tree, under its bin.
        fs.mkdirSync(B('.deleted', 'pubK'), { recursive: true });
        fs.renameSync(B('pubK', 'rK'), B('.deleted', 'pubK', 'rK'));
        const lst = mb.restoreList();
        assert(ofK(lst).length === 0, `a deleted backup is still listed: ${ofK(lst)}`);
        assert(leftOut(lst) === lowerP(ghost), `the list must say which settings file it left out: ${leftOut(lst)}`);
        // Backed up again: one backup of the model, not two.
        await runBackup(k1);
        assert(ofK(mb.restoreList()).join() === sK, `after the next backup the model is listed as ${ofK(mb.restoreList()).join(' and ')}`);
      });

      await fixLeg('net 1b: no plan from a settings file in the bin, and the refusal says where the file is', async () => {
        assert(exists(ghost), 'net 1a left no settings file in the bin: this leg proved nothing');
        const plan = await mb.restorePlan(ghost);
        assert(plan.ok === false && plan.reason === 'not-in-place' && String(plan.detail).includes(path.dirname(ghost)), `a plan from the bin: ${JSON.stringify(plan).slice(0, 300)}`);
        assert((await mb.restorePlan(sK)).ok === true, 'the backup in its place plans');
      });

      await fixLeg('net 1c: a later backup of the model does not write to the settings file in the bin', async () => {
        if (!exists(sK)) await runBackup(k1); // this leg stands without the one before it
        assert(exists(ghost), 'net 1a left no settings file in the bin: this leg proved nothing');
        const before = fs.readFileSync(ghost, 'utf8');
        mkGguf(k1, 4096); // new bytes: the copy in the backup is replaced, and every record of it follows
        const r = await runBackup(k1);
        assert(r.written.length === 1, `the changed model was not copied again: ${JSON.stringify(r)}`);
        assert(fs.readFileSync(ghost, 'utf8') === before, 'the backup wrote to the settings file in the bin');
      });

      await fixLeg('net 1d: a folder in a drive\'s Recycle Bin, and a settings file moved by hand, are left out the same way', async () => {
        if (!exists(sK)) await runBackup(k1);
        // Windows gives a deleted folder a name of its own and keeps what is inside.
        const binned = B('$RECYCLE.BIN', 'S-1-5-21-1-2-3-1001', '$R1A2B3C');
        fs.mkdirSync(binned, { recursive: true });
        for (const n of ['K1.gguf', 'K1.sindri-backup.json']) fs.copyFileSync(B('pubK', 'rK', n), path.join(binned, n));
        const moved = B('pubK', 'K1.sindri-backup.json'); // one folder up from its model's copy
        fs.copyFileSync(sK, moved);
        const lst = mb.restoreList();
        assert(ofK(lst).join() === sK, `only the backup in its place is listed: ${ofK(lst).join(' and ')}`);
        assert(leftOut(lst) === [ghost, path.join(binned, 'K1.sindri-backup.json'), moved].map(lowerP).sort().join(), `the three left out, by name: ${leftOut(lst)}`);
        assert((await mb.restorePlan(moved)).reason === 'not-in-place', 'no plan from a settings file moved by hand');
        // A file Sindri cannot read is still listed where it lies: its record cannot say where it belongs.
        const cut = B('.deleted', 'pubK', 'rK', 'cut.sindri-backup.json');
        fs.writeFileSync(cut, '{"sindriBackup": 1, "files": [');
        const it = mb.restoreList().items.find((x) => lowerP(x.settingsFile) === lowerP(cut));
        assert(it && it.state === 'unreadable', `an unreadable settings file: ${JSON.stringify(it)}`);
        wipe(B('$RECYCLE.BIN'));
        wipe(B('.deleted'));
        fs.rmSync(moved, { force: true });
        assert(mb.restoreList().elsewhere.length === 0, 'with the bins gone nothing is left out');
      });

      // ------------------------- a backup folder whose host does not answer (3.5.10)
      // A share whose host is switched off holds a file call for 21 s, and the
      // backup's file calls are made on the main thread (a first backup to a
      // NAS, 2026-12-21: with the folder set to an address nothing answers at,
      // the marks took 21.1 s and a timer in main fired 21 s late). So every
      // way in asks first whether the place answers (backup-reach.js), off the
      // main thread and for a bounded time, and a place that does not answer is
      // never handed to `fs`.
      //
      // Judged by what reaches `fs`: the guard above records every call on a
      // path spelled like a share, sync or not. The question itself is a seam:
      // for a share it never comes back, which is what a dead host is for 21 s,
      // and for this PC's drives it is the real call. Under the guard no call
      // can be slow, so no clock is held to anything here beyond "the door came
      // back": the measurement belongs to the packaged build
      // (tasks/packaged-drive/s11-doors.js).
      const reach = require('../src/main/backup-reach');
      const sendMod = require('../src/main/ipc-send');
      const llamaSwap = require('../src/main/llama-swap');
      const DEAD = w('||red2-nas.invalid|backups');
      const onDead = (...segs) => [DEAD, ...segs].join(BS);
      const tick = (ms) => new Promise((res) => setTimeout(res, ms));
      let asked = []; // every root the question was put to
      let down = () => false; // roots of this PC that have stopped answering
      const hostDown = (opts = {}) => {
        reach.reset();
        asked = [];
        down = () => false;
        reach.configure({
          patienceMs: 40,
          stat: (root) => { asked.push(root); return isNetSpelling(root) || down(root) ? new Promise(() => {}) : fs.promises.stat(root); },
          ...opts,
        });
      };
      // What main pushed to the page, through a stand-in window (`send` goes nowhere in a gate).
      let sent = [];
      const standInWindow = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) } };
      const indexNow = () => JSON.stringify(bf.getIndex());
      const entryFor = (modelPath) => bf.getIndex().find((e) => lowerP(e.modelPath) === lowerP(modelPath));
      const movedToDead = (idx, modelPath, file) => idx.map((e) => (lowerP(e.modelPath) === lowerP(modelPath) ? { ...e, settingsFile: file } : e));
      // One way in: what it answered, and what it handed to the disk on the
      // way. Everything a leg finds is kept and said together, so one red run
      // names every door.
      const handed = [];
      const wrong = [];
      const through = async (what, fn) => {
        const since = net.seen.length;
        const t0 = Date.now();
        const r = await fn();
        if (net.seen.length !== since) handed.push(`${what}: ${reached(since)}`);
        if (Date.now() - t0 > 3000) wrong.push(`${what} took ${Date.now() - t0} ms with a patience of 40`);
        return r;
      };
      const hold = (cond, msg) => { if (!cond) wrong.push(msg); };
      // A door asked cold: nothing is known of any place when it is called, so
      // it has to ask for itself (a door that left it to the one before would
      // pass behind it), and the share is asked once, at its root.
      const cold = async (what, fn, shares = [DEAD + BS]) => {
        hostDown();
        const r = await through(what, fn);
        const put = asked.filter(isNetSpelling);
        hold(put.map((x) => x.toLowerCase()).sort().join() === shares.map((x) => x.toLowerCase()).sort().join(), `${what}: the question went to ${put.join(', ') || 'no share'}, not once to ${shares.join(', ')}`);
        return r;
      };
      const verdict = () => {
        const h = handed.splice(0);
        const x = wrong.splice(0);
        assert(!h.length && !x.length, [h.length ? `handed to the disk — ${h.join(' ## ')}` : '', x.length ? `not as it should be — ${x.join(' ## ')}` : ''].filter(Boolean).join(' || '));
      };
      const brief = (v) => JSON.stringify(v === undefined ? null : v).slice(0, 220);

      await fixLeg('net 2a: the backup folder on a host that does not answer — every door says so in its own time, and nothing is handed to the disk', async () => {
        if (!exists(sK)) await runBackup(k1);
        const idx0 = bf.getIndex();
        const kDead = onDead('pubK', 'rK', 'K1.sindri-backup.json');
        const otherShare = w('||red2-other.invalid|share|backups');
        try {
          const kEntry = entryFor(k1);
          setSetting('model_backup_dir', DEAD);
          bf.setIndex([]); // a new install pointed at the folder: nothing is recorded yet, and the folder itself is asked
          const d0 = await cold('the folder line, with no backup recorded', () => mb.door.dir());
          hold(d0.dir === DEAD && d0.reachable === false, `the folder line, with no backup recorded: ${brief(d0)}`);
          bf.setIndex([{ ...kEntry, settingsFile: kDead }]); // as it is after a backup made there
          const before = indexNow();
          const line = await cold('the folder line', () => mb.door.dir());
          hold(line.dir === DEAD && line.reachable === false && line.freeBytes === null, `the folder line: ${brief(line)}`);
          const s = await cold('the marks', () => mb.door.states());
          hold(s.reachable === false && Object.keys(s.states).length === 0, `the marks: ${brief(s)}`);
          const lst = await cold('Restore…', () => mb.door.restoreList());
          hold(lst.ok && lst.reachable === false && lst.items.length === 0, `Restore…: ${brief(lst)}`);
          const click = await cold('a backup click', () => mb.door.start(k1));
          hold(click.ok === false && click.reason === 'backup-dir-unreachable' && String(click.detail).includes(DEAD), `a backup click: ${brief(click)}`);
          const plan = await cold('a restore plan', () => mb.door.restorePlan(kDead));
          hold(plan.ok === false && plan.reason === 'backup-dir-unreachable', `a restore plan: ${brief(plan)}`);
          const apply = await cold('a restore', () => mb.door.restoreApply({ settingsFile: kDead, profiles: [] }));
          hold(apply.ok === false && apply.reason === 'backup-dir-unreachable', `a restore: ${brief(apply)}`);
          const pick = await cold('another folder, picked on such a host', () => mb.door.setDir(otherShare), [w('||red2-other.invalid|share|')]);
          hold(pick.ok === false && pick.reason === 'backup-dir-unreachable' && String(pick.detail).includes(otherShare) && bf.getBackupDir() === DEAD, `a folder picked: ${brief(pick)}`);
          const del = await cold('the delete confirm', () => models.planRemoveAsked(k1));
          hold(del.ok && del.backup === null, `the delete confirm: ${brief(del.backup)}`);
          hold(indexNow() === before, 'the index was rewritten');
          verdict();
        } finally {
          setSetting('model_backup_dir', bak);
          bf.setIndex(idx0);
          reach.reset();
        }
      });

      await fixLeg('net 2b: a folder that answers, and one backup recorded on a host that does not — that one is not looked at, has no mark, and keeps its place in the index', async () => {
        if (!exists(sK)) await runBackup(k1);
        if (!entryFor(t1)) await runBackup(t1);
        const idx0 = bf.getIndex();
        const jDead = onDead('pubJ', 'rJ', 'J1.sindri-backup.json');
        try {
          // The folder was set by its letter when J1 was backed up and by its
          // address since: an index entry keeps the root it was made under.
          bf.setIndex(movedToDead(idx0, t1, jDead));
          const before = indexNow();
          const s = await cold('the marks', () => mb.door.states());
          hold(s.reachable === true && !!s.states[lowerP(k1)], `the folder answers and K1 has its mark: ${brief(s)}`);
          hold(!s.states[lowerP(t1)], `a mark for a backup whose share did not answer: ${brief(s.states[lowerP(t1)])}`);
          hold(indexNow() === before, `silence was read as "removed by hand", and the entry left the index: ${bf.getIndex().map((e) => path.basename(e.settingsFile))}`);
          const delJ = await cold('the delete confirm of that model', () => models.planRemoveAsked(t1));
          hold(delJ.ok && delJ.backup === null, `the delete confirm of that model: ${brief(delJ.backup)}`);
          const delK = await cold('the delete confirm of the other', () => models.planRemoveAsked(k1));
          hold(delK.ok && delK.backup && lowerP(delK.backup.settingsFile) === lowerP(sK), `the delete confirm of the other names its backup: ${brief(delK.backup)}`);
          // "Gone" still means gone where the drive answers: a settings file
          // removed by hand takes its entry with it, and only that one.
          bf.setIndex([...JSON.parse(before), { ...entryFor(k1), modelPath: L('pubGone', 'rGone', 'Gone1.gguf'), settingsFile: B('pubGone', 'rGone', 'Gone1.sindri-backup.json') }]);
          await cold('the marks, with a settings file gone from this PC', () => mb.door.states());
          hold(indexNow() === before, `after it the index holds ${bf.getIndex().map((e) => path.basename(e.settingsFile))}`);
          // A model recorded twice: under the folder as it was set then, on the
          // share that does not answer, and under the folder as it is set now
          // (Restore… puts a model it finds on disk back into the index). The
          // entry that answers names the backup and gives the mark, and the
          // silent one is given up: kept, it would be asked after, and reported
          // as not updated, at every save of a profile of that model.
          const twin = { ...idx0.find((e) => lowerP(e.modelPath) === lowerP(t1)), settingsFile: jDead };
          bf.setIndex([twin, ...idx0]);
          const delTwin = await cold('the delete confirm of a model recorded twice', () => models.planRemoveAsked(t1));
          hold(delTwin.ok && delTwin.backup && lowerP(delTwin.backup.settingsFile) === lowerP(sT), `the delete confirm of a model recorded twice names the backup that answers: ${brief(delTwin.backup)}`);
          const s2 = await cold('the marks, with a model recorded twice', () => mb.door.states());
          hold(!!s2.states[lowerP(t1)] && lowerP(s2.states[lowerP(t1)].settingsFile) === lowerP(sT), `its mark comes from the entry that answers: ${brief(s2.states[lowerP(t1)])}`);
          hold(indexNow() === JSON.stringify(idx0), `the silent twin of an entry that answers stays in the index: ${bf.getIndex().filter((e) => lowerP(e.modelPath) === lowerP(t1)).map((e) => e.settingsFile)}`);
          verdict();
        } finally {
          bf.setIndex(idx0);
          reach.reset();
        }
      });

      await fixLeg('net 2c: a profile whose model\'s backup is on a host that does not answer — every write to it is made, its settings file is not looked at, and that is said once', async () => {
        if (!entryFor(t1)) await runBackup(t1);
        // A second profile of J1, in its backup while the backup still answers:
        // the one that is deleted below.
        const j2 = await profiles.saveProfile({ name: 'red2-j2', args: { '--model': t1, '--ctx-size': '1024' } });
        assert(j2.ok && entryFor(t1).profileIds.includes(j2.id), `a second profile of J1, in its backup: ${j2.message || j2.reason || brief(entryFor(t1).profileIds)}`);
        const idx0 = bf.getIndex();
        const jDead = onDead('pubJ', 'rJ', 'J1.sindri-backup.json');
        const nDead = onDead('pubRm', 'rRm', 'Rm1.sindri-backup.json');
        const n1 = mkGguf(L('pubRm', 'rRm', 'Rm1.gguf'), 4096); // a model to delete together with its profile
        models.scanModels();
        const pn = await profiles.saveProfile({ name: 'red2-rm', args: { '--model': n1 } });
        assert(pn.ok, `the profile of Rm1: ${pn.message || pn.reason}`);
        const b2 = (await builds.registerBuild(current)).build; // the database is a new one since leg 9
        await reg.ensureRegistry(b2.id);
        const quoted = (p) => (/[\s']/.test(p) ? `"${p}"` : p);
        sent = [];
        sendMod.setWindowGetter(() => standInWindow);
        try {
          bf.setIndex([
            ...movedToDead(idx0, t1, jDead),
            { modelPath: n1, settingsFile: nDead, backedUpAt: new Date().toISOString(), bytes: 4096, profileIds: [pn.id], files: [] },
          ]);
          const before = indexNow();
          const pj = ptNow();
          const saved = await cold('a save', () => profiles.saveProfileFrom(pj, { args: { ...pj.args, '--ctx-size': '5120' } }));
          hold(saved.ok && ptNow().args['--ctx-size'] === '5120', `a save: ${brief(saved)}`);
          const fresh = await cold('a new profile of that model', () => profiles.saveProfile({ name: 'red2-new', args: { '--model': t1 } }));
          hold(fresh.ok && !!profiles.getProfile(fresh.id), `a new profile: ${brief(fresh)}`);
          const dup = await cold('a duplicate', () => profiles.duplicateProfileAsked(pj.id));
          hold(dup.ok && !!profiles.getProfile(dup.id), `a duplicate: ${brief(dup)}`);
          const ren = await cold('a rename', () => profiles.renameProfileAsked(dup.id, 'PJ-twin'));
          hold(ren.ok && profiles.getProfile(dup.id).name === 'PJ-twin', `a rename: ${brief(ren)}`);
          const gone = await cold('a delete', () => profiles.deleteProfileAsked(j2.id));
          hold(gone.ok && !profiles.listProfiles().some((p) => p.id === j2.id), `a delete: ${brief(gone)}`);
          const yaml = `models:\n  red2-swap:\n    cmd: llama-server --port \${PORT} --model ${quoted(t1)} --ctx-size 2048\n`;
          const imp = await cold('a llama-swap import', () => llamaSwap.importYaml(yaml, b2.id));
          hold(imp.ok && imp.imported.length === 1 && lowerP(profiles.getProfile(imp.imported[0].profileId).modelPath) === lowerP(t1), `a llama-swap import: ${brief(imp)}`);
          const plan = await cold('the delete confirm of a model with a profile', () => models.planRemoveAsked(n1));
          const del = await cold('the delete of that model with its profile', () => models.applyRemoveAsked({
            path: n1, deleteProfiles: true,
            confirmedFiles: [...plan.files, ...plan.extras].map((f) => f.path), confirmedProfiles: plan.profiles.map((p) => p.id),
          }));
          hold(del.ok && del.profilesDeleted === 1 && !exists(n1), `the delete of a model with its profile: ${brief(del)}`);
          hold(indexNow() === before, 'the index was rewritten');
          // Said, in the words of a settings file that could not be updated,
          // once for each file however many writes met it.
          const said = sent.filter((x) => x.channel === 'app:main-error').map((x) => x.payload.message);
          hold(said.length === 2 && said.some((t) => t.includes(jDead)) && said.some((t) => t.includes(nDead))
            && said.every((t) => /did not answer/.test(t) && /The profile itself was saved/.test(t)), `what was said: ${brief(said)}`);
          verdict();
        } finally {
          sendMod.setWindowGetter(() => null);
          bf.setIndex(idx0);
          reach.reset();
          // The share "answers" again: the settings file catches up with what it missed.
          for (const p of profiles.listProfiles().filter((x) => ['red2-swap', 'PJ-twin', 'red2-rm', 'red2-j2', 'red2-new'].includes(x.name) || /^PJ copy/.test(x.name))) profiles.deleteProfile(p.id);
          mb.profileChanged(j2.id, { deleted: true });
          await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1 } });
          wipe(L('pubRm'));
          models.scanModels();
        }
      });

      await fixLeg('net 2d: a folder that stops answering while a backup, or a restore, waits its turn — the job ends in words, and nothing is read or written', async () => {
        // A backup of J1 with new bytes (a copy to make), and a restore of K1,
        // which is on disk as the backup has it (nothing to copy: it would end
        // well). Each waits alone, so that neither can pass on the question
        // the other one put.
        await runBackup(k1);
        await runBackup(t1);
        const bakRoot = reach.rootOf(bak).toLowerCase();
        const jCopy = B('pubJ', 'rJ', 'J1.gguf');
        const realList = bf.listSettingsFiles;
        const waited = async (what, queue) => {
          hostDown({ believeMs: 1 }); // each ask is a new question
          let listed = 0;
          let release;
          const gate = new Promise((res) => { release = res; });
          bj.enqueue({ kind: 'backup', model: 'blocker', run: () => gate });
          try {
            const q = await queue();
            assert(q.ok, `${what} queued while the folder still answers: ${q.detail || q.reason}`);
            down = (root) => root.toLowerCase() === bakRoot; // the drive of the backup folder goes quiet
            await tick(10);
            // From here on nobody may read the folder. (It is on this PC, where the
            // guard records nothing: the function every reader starts with is counted.)
            bf.listSettingsFiles = (...args) => { listed++; return realList(...args); };
            release({});
            await bj.idle();
            const j = bj.list().find((x) => x.id === q.jobId);
            hold(j.state === 'failed' && /not reachable/.test(String(j.error)) && String(j.error).includes(bak), `${what} that waited: ${j.state} ${j.error || brief(j.result)}`);
            hold(listed === 0, `${what}: the backup folder was read ${listed} times after it had stopped answering`);
          } finally {
            release({});
            await bj.idle();
            bf.listSettingsFiles = realList;
            reach.reset();
          }
        };
        mkGguf(t1, 4096);
        const copyBefore = await du.sha256Of(jCopy);
        const settingsBefore = fs.readFileSync(sT, 'utf8');
        await waited('a backup', () => mb.door.start(t1));
        hold(await du.sha256Of(jCopy) === copyBefore && fs.readFileSync(sT, 'utf8') === settingsBefore && namesIn(B('pubJ', 'rJ')).join() === 'J1.gguf,J1.sindri-backup.json',
          `the backup folder is not as it was: ${namesIn(B('pubJ', 'rJ'))}`);
        await waited('a restore', () => mb.door.restoreApply({ settingsFile: sK, profiles: [] }));
        await runBackup(t1); // and once it answers again, the backup is made
        verdict();
      });

      await fixLeg('net 2e: one question to a drive or share at a time; a refusal is an answer; silence, and an error that comes after it, are not "gone"; a late answer is told to the page', async () => {
        const root = DEAD + BS;
        assert(reach.rootOf(onDead('a', 'b', 'c.json')) === root && reach.rootOf(DEAD) === root, `the root of a path on a share is the share: ${reach.rootOf(onDead('a', 'b', 'c.json'))}`);
        assert(reach.rootOf(w('S:|backups|pub|x.json')) === w('S:|'), `the root of a path on a drive is the drive: ${reach.rootOf(w('S:|backups|pub|x.json'))}`);
        const failing = (code, afterMs = 0) => () => new Promise((res, rej) => setTimeout(() => rej(Object.assign(new Error(`${code}: stand-in`), { code })), afterMs));
        sent = [];
        sendMod.setWindowGetter(() => standInWindow);
        const pushes = () => sent.filter((x) => x.channel === 'model-backup:changed').length;
        try {
          // Many askers and many paths, one call.
          let calls = 0;
          let answer = null;
          reach.reset();
          reach.configure({ patienceMs: 800, stat: () => { calls++; return new Promise((res) => { answer = res; }); } });
          assert(reach.known(DEAD) === null, 'a place nobody asked about is not known');
          const a = reach.ask([onDead('pubA', 'a.json'), onDead('pubB', 'b.json')]);
          const b = reach.ask([DEAD]);
          await tick(15);
          assert(calls === 1, `three paths on one share and two askers made ${calls} calls, not one`);
          answer({});
          await Promise.all([a, b]);
          assert(reach.known(onDead('anything', 'else.json')) === true, 'the share answered, and every path on it knows');
          await reach.ask([DEAD]);
          assert(calls === 1, `an answer is believed for a while: asked again at once, the disk was too (${calls} calls)`);
          assert(pushes() === 0, 'an answer in time is not news for the page');

          // A refusal is an answer. Nothing else is: not "no such path" (a
          // letter that is not mapped), not what a dead host ends in (UNKNOWN).
          for (const [code, answers] of [['EPERM', true], ['EACCES', true], ['EBUSY', true], ['ENOENT', false], ['ETIMEDOUT', false], ['UNKNOWN', false]]) {
            reach.reset();
            reach.configure({ patienceMs: 800, stat: failing(code) });
            await reach.ask([DEAD]);
            assert(reach.known(DEAD) === answers, `${code} from the root reads as ${reach.known(DEAD)}`);
          }
          reach.reset();
          reach.configure({ patienceMs: 800, stat: () => { throw new Error('a seam that throws'); } });
          await reach.ask([DEAD]);
          assert(reach.known(DEAD) === false, 'a call that throws is no answer, and no crash');

          // Silence: the asker is let go after the patience, the call goes on
          // alone, and nobody waits for it a second time.
          calls = 0;
          reach.reset();
          reach.configure({ patienceMs: 60, stat: () => { calls++; return new Promise(() => {}); } });
          let t0 = Date.now();
          await reach.ask([DEAD]);
          const waited = Date.now() - t0;
          assert(waited >= 45 && waited < 2000, `the first asker waits the patience of 60 ms, not ${waited}`);
          assert(reach.known(DEAD) === false, 'and is told the share did not answer');
          t0 = Date.now();
          await reach.ask([onDead('x.json')]);
          assert(Date.now() - t0 < 40 && calls === 1, `asked again while the call is still out: ${Date.now() - t0} ms, ${calls} calls`);

          // The call to a dead host does come back, after 21 s, with an error
          // (UNKNOWN, as Node reads it). That is still no answer.
          reach.reset();
          reach.configure({ patienceMs: 30, stat: failing('UNKNOWN', 100) });
          await reach.ask([DEAD]);
          await tick(170);
          assert(reach.known(DEAD) === false, 'an error that came after the patience was taken for an answer');
          assert(pushes() === 0, 'and it is not news for the page');

          // A host that was only slow (a NAS waking up): the page is told.
          reach.reset();
          reach.configure({ patienceMs: 30, stat: () => new Promise((res) => setTimeout(() => res({}), 100)) });
          await reach.ask([DEAD]);
          assert(reach.known(DEAD) === false, 'not yet');
          await tick(170);
          assert(reach.known(DEAD) === true, 'the answer that came late is not known');
          assert(pushes() === 1, `the page is told once that the share is back: ${pushes()} pushes`);

          // Two roots, each asked for itself; and what is believed for how long.
          const roots2 = [];
          reach.reset();
          reach.configure({ patienceMs: 40, believeMs: 1, stat: (r) => { roots2.push(r); return isNetSpelling(r) ? failing('ENOENT')() : Promise.resolve({}); } });
          await reach.ask([DEAD, bak, B('pubK'), onDead('y.json')]);
          assert(roots2.length === 2, `two roots, ${roots2.length} calls: ${roots2.join(', ')}`);
          await tick(20);
          assert(reach.known(DEAD) === false, 'a place that did not answer is not handed to the disk again until it has answered');
          assert(reach.known(bak) === null, 'an answer older than it is believed for is not known: the caller looks, as before');
        } finally {
          sendMod.setWindowGetter(() => null);
          reach.reset();
        }
      });

      await fixLeg('net 2f: a folder that answers — each door gives what the function behind it gives', async () => {
        reach.reset();
        if (!exists(sK)) await runBackup(k1);
        const line = await mb.door.dir();
        assert(lowerP(line.dir) === lowerP(bak) && line.reachable === true && line.freeBytes > 0 && line.floorBytes > 0, `the folder line: ${brief(line)}`);
        const s = await mb.door.states();
        assert(s.reachable === true && s.states[lowerP(k1)] && JSON.stringify(s) === JSON.stringify(mb.backupStates()), `the marks: ${brief(s)}`);
        const lst = await mb.door.restoreList();
        assert(ofK(lst).join() === sK && JSON.stringify(lst) === JSON.stringify(mb.restoreList()), `Restore…: ${brief(lst)}`);
        const plan = await mb.door.restorePlan(sK);
        assert(plan.ok === true && plan.doc === undefined && plan.files.length === 1, `a plan, as the page gets it: ${brief(plan)}`);
        mkGguf(k1, 4096);
        const click = await mb.door.start(k1);
        assert(click.ok, `a backup click: ${click.detail || click.reason}`);
        await bj.idle();
        const job = bj.list().find((j) => j.id === click.jobId);
        assert(job.state === 'done' && job.result.written.length === 1, `its job: ${job.state} ${job.error || brief(job.result)}`);
        const del = await models.planRemoveAsked(k1);
        assert(del.ok && del.backup && lowerP(del.backup.settingsFile) === lowerP(sK), `the delete confirm names the backup: ${brief(del.backup)}`);
        assert((await mb.door.setDir(path.join(dir, 'nowhere'))).reason === 'not-a-folder' && lowerP(bf.getBackupDir()) === lowerP(bak), 'a folder that is not there is refused as before');
        const set = await mb.door.setDir(bak);
        assert(set.ok === true && set.reachable === true, `the folder picked again: ${brief(set)}`);
        // The profile doors reach the settings file.
        const entry = (id) => bf.readSettings(sK).doc.profiles.find((p) => p.sindriProfileId === id);
        const pk = await profiles.saveProfile({ name: 'PK', args: { '--model': k1, '--ctx-size': '2048' } });
        assert(pk.ok && entry(pk.id) && entry(pk.id).args['--ctx-size'] === '2048', 'a save reaches the settings file');
        const dup = await profiles.duplicateProfileAsked(pk.id);
        assert(dup.ok && entry(dup.id), 'a duplicate joins it');
        assert((await profiles.renameProfileAsked(dup.id, 'PK-twin')).ok && entry(dup.id).name === 'PK-twin', 'a rename follows');
        assert((await profiles.deleteProfileAsked(dup.id)).ok && entry(dup.id).deletedInSindriAt, 'a deleted profile stays, marked deleted');
        profiles.deleteProfile(pk.id);
      });

      // A place that did not answer in time is not always gone: a NAS waking
      // its disks answers after the patience, and a USB drive is plugged in
      // again. A write to a settings file that was not made for it is made
      // when the place answers: otherwise the row would say "backed up" over
      // a settings file that holds the profile as it was.
      await fixLeg('net 2g: a share that is only slow, and a drive that comes back — the settings file gets the writes it missed', async () => {
        reach.reset();
        if (!entryFor(t1)) await runBackup(t1);
        const bakRoot = reach.rootOf(bak).toLowerCase();
        const inFile = (name) => bf.readSettings(sT).doc.profiles.find((p) => p.name === name);
        const j3 = await profiles.saveProfile({ name: 'red2-j3', args: { '--model': t1 } });
        assert(j3.ok && inFile('red2-j3') && !inFile('red2-j3').deletedInSindriAt, 'a profile of J1 that is in its backup, to delete later');
        let twin = null;
        try {
          // Slow: the answer comes after the patience. (Nothing is known of
          // the drive when the save asks: the save above had just asked it.)
          reach.reset();
          reach.configure({ patienceMs: 30, stat: (root) => (root.toLowerCase() === bakRoot ? new Promise((res) => setTimeout(() => res({}), 130)) : fs.promises.stat(root)) });
          let pj = ptNow();
          const slow = await profiles.saveProfileFrom(pj, { args: { ...pj.args, '--ctx-size': '6144' } });
          assert(slow.ok, `the save itself: ${brief(slow)}`);
          assert(inFile('PJ').args['--ctx-size'] !== '6144', 'the settings file was written before its share had answered: this run proved nothing');
          await tick(260);
          assert(inFile('PJ').args['--ctx-size'] === '6144', `a save made while the share was slow never reached the settings file: ${brief(inFile('PJ').args)}`);

          // Unplugged, then back: the writes follow the next question that finds it there.
          let plugged = false;
          reach.reset();
          reach.configure({
            patienceMs: 30, believeMs: 1,
            stat: (root) => (root.toLowerCase() === bakRoot && !plugged ? Promise.reject(Object.assign(new Error('ENOENT: stand-in'), { code: 'ENOENT' })) : fs.promises.stat(root)),
          });
          pj = ptNow();
          await profiles.saveProfileFrom(pj, { args: { ...pj.args, '--ctx-size': '7168' } });
          twin = await profiles.duplicateProfileAsked(pj.id);
          await profiles.deleteProfileAsked(j3.id);
          assert(inFile('PJ').args['--ctx-size'] === '6144' && !inFile(twin.name) && !inFile('red2-j3').deletedInSindriAt, 'the settings file was written while its drive was away: this run proved nothing');
          plugged = true;
          await tick(10);
          const line = await mb.door.dir();
          assert(line.reachable === true, `the folder answers again: ${brief(line)}`);
          assert(inFile('PJ').args['--ctx-size'] === '7168', `the save made while the drive was away: ${brief(inFile('PJ').args)}`);
          assert(!!inFile(twin.name), 'the duplicate made while the drive was away is not in the settings file');
          const marked = inFile('red2-j3');
          assert(!!marked && !!marked.deletedInSindriAt, `the profile deleted while the drive was away is not kept and marked deleted: ${brief(marked)}`);
        } finally {
          reach.reset();
          if (twin && twin.ok) profiles.deleteProfile(twin.id);
          for (const p of profiles.listProfiles().filter((x) => x.name === 'red2-j3')) profiles.deleteProfile(p.id);
          await profiles.saveProfileFrom(ptNow(), { args: { '--model': t1 } });
        }
      });

      assert(!fixFails.length, fixFails.join(' || '));
    }

    pass();
  } catch (e) {
    fail(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e));
  }
});
