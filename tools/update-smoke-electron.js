'use strict';
// Updater gate (PRD §4.14): asset picking + tag parsing against a captured real
// release (offline, always runs), and — env-gated behind SINDRI_SMOKE_NET=1 —
// the FULL live pipeline: check GitHub, download both zips, extract to a
// scratch install root, register, and confirm the probed version matches the
// tag. The live leg downloads ~500 MB; it is never part of the default sweep.
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, skip } = require('./_smoke-helpers');

const dir = setupSmokeEnv('UPDATE');

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const upd = require('../src/main/llama-update');

    // --- tag parsing ---
    assert(upd.parseTag('b10075') === 10075, 'parseTag b10075');
    assert(upd.parseTag('b1') === 1, 'parseTag b1');
    assert(upd.parseTag('master') === null, 'parseTag rejects non-b tags');
    assert(upd.parseTag('') === null, 'parseTag rejects empty');
    ok('tag parsing');

    // --- asset picking against the captured real release ---
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-release-b10075.json'), 'utf8'));
    const cuda13 = upd.pickAssets(fixture.assets, 'cuda-13');
    assert(cuda13.main && cuda13.main.name === 'llama-b10075-bin-win-cuda-13.3-x64.zip',
      `main wrong: ${cuda13.main && cuda13.main.name}`);
    assert(cuda13.cudart && cuda13.cudart.name === 'cudart-llama-bin-win-cuda-13.3-x64.zip',
      `cudart wrong: ${cuda13.cudart && cuda13.cudart.name}`);
    const cuda12 = upd.pickAssets(fixture.assets, 'cuda-12.4');
    assert(cuda12.main.name.includes('cuda-12.4') && cuda12.cudart.name.includes('cuda-12.4'),
      'variant filter must select the 12.4 pair when asked');
    const rocm = upd.pickAssets(fixture.assets, 'rocm');
    assert(rocm.main === null && rocm.cudart === null, 'unknown variant must yield nothing, never a guess');
    assert(!cuda13.main.name.includes('vulkan') && !cuda13.main.name.includes('arm64'), 'never the wrong platform');
    ok('asset picking (cuda-13 pair; wrong variants refused)');

    // A name from the release list becomes a file name under updates\<tag>
    // (hard rule 7: a file name from a remote listing is untrusted input). One
    // that is not a bare file name is not picked, whatever else about it fits;
    // and a broken entry does not hide the honest pair beside it (an
    // independent read before 3.5.3).
    {
      const BS = String.fromCharCode(92);
      const honest = [{ name: 'llama-b1-bin-win-cuda-13.5-x64.zip' }, { name: 'cudart-llama-bin-win-cuda-13.5-x64.zip' }];
      const hostile = [
        { name: `llama-b1-bin-win-..${BS}..${BS}x-cuda-13.5-x64.zip` },
        { name: 'llama-b1-bin-win-../../x-cuda-13.5-x64.zip' },
        { name: 'llama-b1-bin-win-cuda-13.5:stream-x64.zip' },
        { name: `cudart-..${BS}llama-bin-win-cuda-13.5-x64.zip` },
        { name: 'cudart-/llama-bin-win-cuda-13.5-x64.zip' },
      ];
      const none = upd.pickAssets(hostile, 'cuda-13');
      assert(none.main === null && none.cudart === null, `a name with a separator or a colon in it must not be picked: ${JSON.stringify(none)}`);
      const broken = [null, 7, {}, { name: null }, { name: 42 }, { name: ['llama-b1-bin-win-cuda-13.5-x64.zip'] }];
      const found = upd.pickAssets([...broken, ...hostile, ...honest], 'cuda-13');
      assert(found.main === honest[0] && found.cudart === honest[1], `the honest pair beside broken and hostile entries: ${JSON.stringify(found)}`);
      ok('asset picking: a name that is not a bare file name is never picked, and a broken entry does not hide the pair beside it');
    }

    // --- release channels (llama.cpp began semantic versioning 2026-08-21) ---
    // Captured list: v0.2.0 (stable, no binaries, prerelease=false) sits among
    // bNNNN nightlies (prerelease=true). GitHub's /releases/latest now returns
    // the stable tag — the "unrecognized release tag: v0.2.0" field report.
    const rel = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-releases-2026-08-22.json'), 'utf8')).releases;
    const { pick, candidates } = upd.pickNightly(rel, 'cuda-13');
    assert(pick && pick.tag === 'b10586', `newest nightly with a pair must be b10586: ${pick && pick.tag}`);
    assert(pick.buildNumber === 10586 && pick.release.tag_name === 'b10586', 'pick carries its build number and release');
    assert(pick.main.name === 'llama-b10586-bin-win-cuda-13.3-x64.zip' && pick.cudart.name === 'cudart-llama-bin-win-cuda-13.3-x64.zip',
      `pair wrong: ${pick.main.name} / ${pick.cudart.name}`);
    assert(!candidates.some((c) => c.tag === 'v0.2.0'), 'stable vX.Y.Z tags are never nightly candidates');
    // The list is creation-ordered and upstream publishes out of order: in the
    // capture b10549 appears AFTER b10573. The pick must be by build number, and
    // the fixture must keep exhibiting that or this assertion proves nothing.
    const idx = (t) => rel.findIndex((r) => r.tag_name === t);
    assert(idx('b10549') !== -1 && idx('b10573') !== -1 && idx('b10549') < idx('b10573'),
      'fixture lost its out-of-order publishing example (b10549 listed before the older b10573)');
    assert(candidates[0].buildNumber > candidates[candidates.length - 1].buildNumber, 'candidates sorted newest build first');
    // A nightly whose CI has not uploaded the pair yet is skipped for the next one.
    const halfUploaded = rel.map((r) => r.tag_name === 'b10586'
      ? { ...r, assets: r.assets.filter((a) => !a.name.includes('cuda-13.3')) } : r);
    const p2 = upd.pickNightly(halfUploaded, 'cuda-13');
    assert(p2.pick && p2.pick.tag === 'b10585', `half-uploaded newest must be skipped: ${p2.pick && p2.pick.tag}`);
    assert(p2.candidates.some((c) => c.tag === 'b10586' && !c.hasPair), 'the skipped nightly stays visible as a candidate without a pair');
    assert(upd.pickNightly([], 'cuda-13').pick === null, 'empty list -> no pick, no throw');
    assert(upd.pickNightly(null, 'cuda-13').pick === null, 'non-array -> no pick, no throw');
    assert(upd.pickNightly(rel, 'vulkan').pick === null, 'a variant without a cudart pair never picks (the installer needs both)');
    ok('nightly channel: newest by build number, stable tags ignored, half-uploaded nightly skipped');

    const stable = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-release-v0.2.0.json'), 'utf8'));
    assert(upd.parseTag(stable.tag_name) === null, 'stable tags are not build numbers');
    assert(stable.assets.length === 1 && stable.assets[0].name === 'nightly-tag.txt', 'fixture: stable release carries only nightly-tag.txt');
    // Offline: the asset fetcher is injected. Primary path = nightly-tag.txt content (real content was "b10566\n").
    const viaAsset = await upd.nightlyTagForStable(stable, async () => 'b10566\n');
    assert(viaAsset === 'b10566', `nightly-tag.txt must resolve to b10566: ${viaAsset}`);
    const viaBody = await upd.nightlyTagForStable({ ...stable, assets: [] }, async () => { throw new Error('no net'); });
    assert(viaBody === 'b10566', `release body "Nightly build:" line must be the fallback: ${viaBody}`);
    const assetGarbage = await upd.nightlyTagForStable(stable, async () => 'not-a-tag');
    assert(assetGarbage === 'b10566', 'unparseable asset content falls through to the body, never returns garbage');
    const fetchDown = await upd.nightlyTagForStable(stable, async () => { throw new Error('HTTP 500'); });
    assert(fetchDown === 'b10566', 'asset download failure falls through to the body');
    const nothing = await upd.nightlyTagForStable({ tag_name: 'v9.9.9', body: 'nothing useful here', assets: [] }, async () => 'master');
    assert(nothing === null, 'no nightly named anywhere -> null, never a guess');
    ok('stable channel: vX.Y.Z resolves to its nightly via nightly-tag.txt, body fallback, never guesses');

    // --- changelog parsing against a captured real compare payload ---
    const cmp = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-compare-b10075-b10099.json'), 'utf8'));
    const log = upd.parseCompare(cmp);
    assert(log.totalCommits === 24, `totalCommits: ${log.totalCommits}`);
    assert(log.items.length === 24, `items: ${log.items.length}`);
    assert(log.truncated === false, 'no truncation on a 24-commit span');
    // Newest first: the span's head commit (1a064ab — the same commit b10099's
    // release body describes) must lead the list after the reverse.
    assert(log.items[0].sha === '1a064ab', `newest-first order broken: ${log.items[0].sha}`);
    assert(log.items[0].title.includes('NVFP4') && log.items[0].title.includes('#25730'),
      `title mangled: ${log.items[0].title}`);
    assert(log.items[23].sha === '305ba51', `oldest must sink to the bottom: ${log.items[23].sha}`);
    assert(log.items.every((i) => i.title && !i.title.includes('\n')), 'titles must be single lines');
    const truncLog = upd.parseCompare({ total_commits: 300, commits: cmp.commits });
    assert(truncLog.truncated === true && truncLog.totalCommits === 300, 'truncation flag must fire when total > returned');
    ok('changelog parsing (24 commits, newest first; truncation flagged)');

    // --- extract: fails closed, and works however Sindri was started ---
    // Field report 2026-11-15: an update "extracted" into an empty folder. A
    // Sindri started from a PowerShell 7 shell inherits its PSModulePath,
    // Windows PowerShell then loads PowerShell 7's Archive module, and that
    // fails with a non-terminating error — exit 0, nothing written.
    {
      const { execFileSync } = require('node:child_process');
      const xdir = path.join(dir, 'extract-leg');
      fs.rmSync(xdir, { recursive: true, force: true });
      const src = path.join(xdir, 'src');
      fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(src, 'llama-server.exe'), 'stand-in, never run');
      fs.writeFileSync(path.join(src, 'sub', 'runtime.dll'), Buffer.alloc(70_000, 7));
      // bsdtar ships in System32 and writes a zip by suffix: the fixture owes
      // nothing to the PowerShell module under test.
      const zip = path.join(xdir, 'fixture.zip');
      execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'),
        ['-a', '-cf', zip, '-C', src, 'llama-server.exe', 'sub/runtime.dll'], { windowsHide: true });
      const landed = (root) => ['llama-server.exe', path.join('sub', 'runtime.dll')]
        .every((f) => fs.existsSync(path.join(root, f)) && fs.statSync(path.join(root, f)).size === fs.statSync(path.join(src, f)).size);

      const ps7Modules = 'C:\\Program Files\\PowerShell\\7\\Modules';
      const savedModulePath = process.env.PSModulePath;
      process.env.PSModulePath = [ps7Modules, savedModulePath].filter(Boolean).join(';');
      try {
        // Does the poison bite on this machine? The command the updater ran
        // until 3.2.7, as it ran it. If it extracts, there is no PowerShell 7
        // here (or its module was fixed) and the leg below proves less — say so.
        const oldOut = path.join(xdir, 'old-command');
        fs.mkdirSync(oldOut, { recursive: true });
        let oldExit = 0;
        try {
          execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
            `Expand-Archive -LiteralPath "${zip}" -DestinationPath "${oldOut}" -Force`], { windowsHide: true, stdio: 'ignore' });
        } catch (e) { oldExit = e.status; }
        const bites = !landed(oldOut);
        if (bites) ok(`precondition: under a PowerShell 7 PSModulePath the old extract command wrote nothing and exited ${oldExit}`);
        else console.log('  (the PowerShell 7 module path did not break the old command on this machine — the next leg proves a plain extract only)');

        const out = path.join(xdir, 'out');
        await upd.extractInto([zip], out);
        assert(landed(out), 'extractInto resolved but the zip\'s files are not on disk at their sizes');
        ok(`extract ${bites ? 'under the same PSModulePath' : '(plain)'}: both files on disk at the zip's sizes`);
        assert(process.env.PSModulePath.startsWith(ps7Modules), 'the extract must scrub its child\'s environment, not Sindri\'s own');
      } finally {
        if (savedModulePath === undefined) delete process.env.PSModulePath;
        else process.env.PSModulePath = savedModulePath;
      }

      // Not a zip: a rejection that names the file, and no empty build folder left behind.
      const garbage = path.join(xdir, 'garbage.zip');
      fs.writeFileSync(garbage, 'this is not a zip file');
      const emptyTarget = path.join(xdir, 'llama-b0');
      let err = null;
      try { await upd.extractInto([garbage], emptyTarget); } catch (e) { err = e; }
      assert(err && err.message.startsWith('extract garbage.zip: ') && err.message.length > 25,
        `a file that is not a zip must reject with its name and a reason: ${err && err.message}`);
      assert(!/\bAt line:|CategoryInfo/.test(err.message), `the reason must be the message, not PowerShell's position art: ${err.message}`);
      assert(!fs.existsSync(emptyTarget), 'a failed extract that wrote nothing must not leave an empty llama-<tag> folder');
      ok(`not a zip: rejected ("${err.message.slice(0, 90)}"), no empty folder left`);

      // A file the zip lists cannot be written (a folder sits where it goes):
      // however Expand-Archive words that, the extract must not resolve.
      const blocked = path.join(xdir, 'blocked');
      fs.mkdirSync(path.join(blocked, 'llama-server.exe'), { recursive: true });
      err = null;
      try { await upd.extractInto([zip], blocked); } catch (e) { err = e; }
      assert(err && err.message.startsWith('extract fixture.zip: '), `an entry that could not be written must reject: ${err && err.message}`);
      assert(fs.existsSync(blocked), 'a target that already holds something is left for the retry, not removed');
      ok(`unwritable entry: rejected ("${err.message.slice(0, 90)}"), the non-empty folder is kept`);
    }

    // --- a download is checked against the SHA-256 GitHub lists (3.5.3) --------
    // Until 3.5.3 a zip was extracted, and the exe inside it run, on the
    // strength of its size. A stand-in GitHub on this PC lists a release and
    // serves its two zips; each leg sets what it lists and what it sends.
    {
      const http = require('node:http');
      const crypto = require('node:crypto');
      const { execFileSync } = require('node:child_process');
      const { setSetting } = require('../src/main/db');
      const { sleep } = require('./_smoke-helpers');
      const vdir = path.join(dir, 'verify-leg');
      fs.rmSync(vdir, { recursive: true, force: true });
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      const zipOf = (name, files) => {
        const src = path.join(vdir, 'src-' + name);
        fs.mkdirSync(src, { recursive: true });
        for (const [file, bytes] of Object.entries(files)) fs.writeFileSync(path.join(src, file), bytes);
        const zip = path.join(vdir, name);
        execFileSync(tar, ['-a', '-cf', zip, '-C', src, ...Object.keys(files)], { windowsHide: true });
        return fs.readFileSync(zip);
      };
      const TAG = 'b99001';
      const MAIN = `llama-${TAG}-bin-win-cuda-13.5-x64.zip`;
      const CUDART = 'cudart-llama-bin-win-cuda-13.5-x64.zip';
      const good = {
        [MAIN]: zipOf(MAIN, { 'llama-server.exe': Buffer.from('stand-in, never run'), 'llama.dll': Buffer.alloc(300_000, 3) }),
        [CUDART]: zipOf(CUDART, { 'cudart64_13.dll': Buffer.alloc(200_000, 5) }),
      };
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      // The same size, other bytes: what a size check cannot see.
      const flipped = (b) => { const c = Buffer.from(b); c[c.length >> 1] ^= 0xff; return c; };
      const stub = { listDigest: true, send: { ...good }, hits: { [MAIN]: 0, [CUDART]: 0 }, hold: null };
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://stub');
        if (u.pathname === '/releases') {
          const asset = (name) => ({
            name, size: good[name].length, state: 'uploaded',
            browser_download_url: `http://127.0.0.1:${srv.address().port}/dl/${name}`,
            ...(stub.listDigest ? { digest: 'sha256:' + sha(good[name]) } : {}),
          });
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify([{ tag_name: TAG, draft: false, prerelease: true, assets: [asset(MAIN), asset(CUDART)] }]));
          return;
        }
        const name = decodeURIComponent(u.pathname.replace('/dl/', ''));
        const bytes = stub.send[name];
        if (!bytes) { res.statusCode = 404; res.end(); return; }
        stub.hits[name]++;
        res.setHeader('content-length', bytes.length);
        if (stub.hold && stub.hold.name === name) {
          const half = bytes.length >> 1;
          res.write(bytes.subarray(0, half));
          stub.hold.reached();
          stub.hold.release.then(() => res.end(bytes.subarray(half)));
          return;
        }
        res.end(bytes);
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const root = path.join(vdir, 'install-root');
      const target = path.join(root, `llama-${TAG}`);
      const onDisk = (name) => path.join(dir, 'updates', TAG, name);
      const shaOnDisk = (name) => sha(fs.readFileSync(onDisk(name)));
      upd.configure({ apiBase: `http://127.0.0.1:${srv.address().port}` });
      setSetting('llama_update_channel', 'nightly');
      setSetting('llama_install_dir', root);
      try {
        // A release that lists no SHA-256 is not offered.
        stub.listDigest = false;
        let c = await upd.checkLatest();
        assert(c.ok === false && /SHA-256/.test(c.error) && c.error.includes(MAIN), `a release with no digest must be refused at the check, by name: ${JSON.stringify(c)}`);
        let d = await upd.downloadAssets();
        assert(d.ok === false && stub.hits[MAIN] === 0 && stub.hits[CUDART] === 0, `and nothing of it is fetched: ${JSON.stringify(d)} ${JSON.stringify(stub.hits)}`);
        ok('a release that lists no SHA-256 for its zips is refused at the check, and nothing is fetched');

        // An honest release: the zip has no name until its hash has matched.
        stub.listDigest = true;
        c = await upd.checkLatest();
        assert(c.ok && c.tag === TAG && c.assets.length === 2 && c.assets.every((a) => a.sha256 === sha(good[a.name])), `the check carries each zip's SHA-256: ${JSON.stringify(c)}`);
        let reached; let release;
        stub.hold = { name: MAIN, reached: null, release: new Promise((r) => { release = r; }) };
        const atHalf = new Promise((r) => { reached = r; });
        stub.hold.reached = reached;
        const pending = upd.downloadAssets();
        // Raced with the download itself: one that ends before its first half
        // was sent must fail the assertions below, not leave this gate waiting.
        await Promise.race([atHalf, pending]);
        const partSize = () => { try { return fs.statSync(onDisk(MAIN) + '.part').size; } catch { return -1; } };
        for (let i = 0; i < 300 && partSize() <= 0 && !fs.existsSync(onDisk(MAIN)); i++) await sleep(10);
        const midway = { named: fs.existsSync(onDisk(MAIN)), partBytes: partSize() };
        release();
        d = await pending;
        stub.hold = null;
        assert(midway.partBytes > 0 && !midway.named, `half-way through, the bytes are in a .part and the zip has no name yet: ${JSON.stringify(midway)}`);
        assert(d.ok && shaOnDisk(MAIN) === sha(good[MAIN]) && shaOnDisk(CUDART) === sha(good[CUDART]), `an honest download lands whole: ${JSON.stringify(d)}`);
        assert(!fs.existsSync(onDisk(MAIN) + '.part') && !fs.existsSync(onDisk(CUDART) + '.part'), 'and leaves no .part');
        ok('an honest download: a .part until the SHA-256 has matched, then the name');

        // The right size, the wrong bytes.
        fs.rmSync(path.join(dir, 'updates', TAG), { recursive: true, force: true });
        stub.send[MAIN] = flipped(good[MAIN]);
        d = await upd.downloadAssets();
        assert(d.ok === false && /SHA-256/.test(d.error) && d.error.includes(MAIN), `the wrong bytes at the right size must be refused, by name: ${JSON.stringify(d)}`);
        assert(!fs.existsSync(onDisk(MAIN)) && !fs.existsSync(onDisk(MAIN) + '.part'), 'neither the name nor a .part is left of it');
        let inst = await upd.installLatest();
        assert(inst.ok === false && !fs.existsSync(target), `and nothing is extracted: ${JSON.stringify(inst)}`);
        ok(`the wrong bytes at the right size: refused ("${d.error.slice(0, 100)}"), nothing kept, nothing extracted`);

        // A zip left by an earlier click is trusted for its bytes, not its size.
        stub.send[MAIN] = good[MAIN];
        d = await upd.downloadAssets();
        assert(d.ok, `the honest bytes download again: ${JSON.stringify(d)}`);
        let hits = { ...stub.hits };
        d = await upd.downloadAssets();
        assert(d.ok && stub.hits[MAIN] === hits[MAIN] && stub.hits[CUDART] === hits[CUDART], `an intact pair is kept, not fetched again: ${JSON.stringify(stub.hits)}`);
        fs.writeFileSync(onDisk(MAIN), flipped(good[MAIN]));
        hits = { ...stub.hits };
        d = await upd.downloadAssets();
        assert(d.ok && stub.hits[MAIN] === hits[MAIN] + 1 && stub.hits[CUDART] === hits[CUDART] && shaOnDisk(MAIN) === sha(good[MAIN]),
          `a zip of the right size and other bytes is fetched again: ${JSON.stringify(d)} ${JSON.stringify(stub.hits)}`);
        ok('a zip from an earlier click is kept only if its SHA-256 still matches');

        // Changed between the two clicks.
        fs.writeFileSync(onDisk(CUDART), flipped(good[CUDART]));
        inst = await upd.installLatest();
        assert(inst.ok === false && /SHA-256/.test(inst.error) && inst.error.includes(CUDART), `a zip changed after its download must stop the install, by name: ${JSON.stringify(inst)}`);
        assert(!fs.existsSync(target), 'with nothing extracted — not even the zip that was intact');
        ok(`a zip changed between download and install: refused ("${inst.error.slice(0, 100)}"), nothing extracted`);

        // An intact pair is extracted. The stand-in exe is a text file, so the
        // version probe that follows cannot run it: that failure is the next
        // step's, and it is the proof that this one let the zips through.
        c = await upd.checkLatest();
        d = await upd.downloadAssets();
        assert(c.ok && d.ok, `check and download again: ${JSON.stringify([c.ok, d])}`);
        inst = await upd.installLatest();
        assert(['llama-server.exe', 'llama.dll', 'cudart64_13.dll'].every((f) => fs.existsSync(path.join(target, f))), `an intact pair is extracted: ${JSON.stringify(inst)}`);
        assert(inst.ok === false && !/SHA-256/.test(inst.error), `and what stops the install is the stand-in exe, not the check: ${JSON.stringify(inst)}`);
        ok(`an intact pair is extracted and handed on (the stand-in exe then fails to run: "${inst.error}")`);

        // A check asked for while a step runs. The Setup page forgets that one
        // is running when it is left and opened again, so Check can be clicked
        // mid-download or mid-install — and a check begins by withdrawing the
        // offer before it. It must not take the running step's with it (an
        // independent read before 3.5.3). Each step is busy from its first
        // line, so the check on the next line here is already "during" it.
        // "As if it had not been asked" is exact: the install just above ran
        // undisturbed, and ended on the stand-in exe with this error.
        const undisturbed = inst.error;
        const extracted = () => ['llama-server.exe', 'llama.dll', 'cudart64_13.dll'].every((f) => fs.existsSync(path.join(target, f)));
        fs.rmSync(target, { recursive: true, force: true });
        const installing = upd.installLatest();
        let during = await upd.checkLatest();
        inst = await installing;
        assert(extracted() && inst.ok === false && inst.error === undisturbed,
          `an install must end as if no check had been asked for — extracted, then stopped by the stand-in exe ("${undisturbed}"): ${JSON.stringify(inst)}`);
        assert(during.ok === false && /already running/.test(during.error), `a check during an install must be refused: ${JSON.stringify(during).slice(0, 200)}`);
        c = await upd.checkLatest();
        assert(c.ok, `with nothing running, the check answers again: ${JSON.stringify(c).slice(0, 200)}`);
        const downloading = upd.downloadAssets();
        during = await upd.checkLatest();
        d = await downloading;
        assert(during.ok === false && /already running/.test(during.error), `a check during a download must be refused: ${JSON.stringify(during).slice(0, 200)}`);
        assert(d.ok, `and the download ends as if it had not been asked: ${JSON.stringify(d)}`);
        fs.rmSync(target, { recursive: true, force: true });
        inst = await upd.installLatest();
        assert(extracted() && inst.ok === false && inst.error === undisturbed, `what was downloaded is still there to install: ${JSON.stringify(inst)}`);
        ok('a check asked for while a download or an install runs is refused, and the step ends as if it had not been asked');

        // Where builds install (3.5.5, C6): picked on the Setup page. A folder
        // that cannot take a build is said when it is picked, and again before
        // 600 MB are downloaded for it — not at the install.
        const { getDb, getSetting } = require('../src/main/db');
        const stored = () => getSetting('llama_install_dir', null);
        const icacls = (...a) => execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), a, { windowsHide: true, stdio: 'pipe' });
        const EVERYONE = '*S-1-1-0';
        const mk = (name) => { const p = path.join(vdir, name); fs.mkdirSync(p, { recursive: true }); return p; };
        getDb().prepare("DELETE FROM settings WHERE key = 'llama_install_dir'").run();
        let info = await upd.installDirInfo();
        assert(info.dir === 'C:\\Tools' && info.network === false && info.missing === false && info.freeBytes > 0, `with none picked it is C:\\Tools, which need not exist yet: ${JSON.stringify(info)}`);

        const picked = mk('picked');
        let set = await upd.setInstallDir(picked);
        assert(set.ok === true && set.dir === picked && set.freeBytes > 0 && stored() === picked, `a folder that can be written is kept: ${JSON.stringify(set)}`);
        assert(fs.readdirSync(picked).length === 0, `and the try leaves nothing in it: ${fs.readdirSync(picked)}`);
        const later = path.join(picked, 'not', 'made', 'yet');
        set = await upd.setInstallDir(later);
        assert(set.ok === true && stored() === later && !fs.existsSync(path.join(picked, 'not')), `one that is not there yet is judged by the folder it would be made in, and not made: ${JSON.stringify(set)}`);
        await upd.setInstallDir(picked);

        // Two ways a folder refuses: no folder can be made in it (Program Files),
        // or one can and no file can be written into that.
        const shut = mk('shut');
        const half = mk('half-shut');
        icacls(shut, '/deny', `${EVERYONE}:(AD,WD)`);
        icacls(half, '/deny', `${EVERYONE}:(OI)(CI)(IO)(WD)`);
        try {
          for (const folder of [shut, half]) {
            set = await upd.setInstallDir(folder);
            assert(set.ok === false && set.error.includes(folder) && /cannot write/.test(set.error) && /[Pp]ick another folder/.test(set.error), `a folder that cannot be written is refused by name: ${JSON.stringify(set)}`);
            assert(set.dir === picked && stored() === picked, `and the one before it stays: ${JSON.stringify([set.dir, stored()])}`);
            assert(fs.readdirSync(folder).length === 0, `with nothing left in it: ${fs.readdirSync(folder)}`);
          }
          // Set by hand, or no longer writable since: before a byte is fetched.
          setSetting('llama_install_dir', shut);
          fs.rmSync(path.join(dir, 'updates', TAG), { recursive: true, force: true });
          hits = { ...stub.hits };
          d = await upd.downloadAssets();
          assert(d.ok === false && d.error.includes(shut) && /cannot write/.test(d.error), `the download is refused for the folder: ${JSON.stringify(d)}`);
          assert(stub.hits[MAIN] === hits[MAIN] && stub.hits[CUDART] === hits[CUDART] && !fs.existsSync(onDisk(MAIN)), `and nothing is fetched: ${JSON.stringify(stub.hits)}`);
          // Between the download and the install.
          setSetting('llama_install_dir', picked);
          d = await upd.downloadAssets();
          assert(d.ok, `with a folder that can be written it downloads: ${JSON.stringify(d)}`);
          setSetting('llama_install_dir', shut);
          inst = await upd.installLatest();
          assert(inst.ok === false && inst.error.includes(shut) && /cannot write/.test(inst.error) && !/EPERM: operation/.test(inst.error), `and the install says it in the same words: ${JSON.stringify(inst)}`);
        } finally {
          icacls(shut, '/remove:d', EVERYONE);
          icacls(half, '/remove:d', EVERYONE);
        }
        ok(`a folder that cannot take a build: refused when it is picked ("${set.error.slice(0, 80)}…"), before a download, and at the install`);

        // The folder of the moment is where it goes, and what is installed stays.
        assert(extracted(), 'the build installed earlier is still where it was');
        set = await upd.setInstallDir(picked);
        inst = await upd.installLatest();
        const moved = path.join(picked, `llama-${TAG}`);
        assert(set.ok && ['llama-server.exe', 'llama.dll', 'cudart64_13.dll'].every((f) => fs.existsSync(path.join(moved, f))), `a folder picked after the download is the one used: ${JSON.stringify(inst)}`);
        assert(extracted(), 'and the build in the folder before it is left alone');
        ok('a build goes to the folder picked last; the ones installed before stay where they are');

        // A drive that is not there.
        const free = 'ZYXWVUTSRQPONMLKJIHGFE'.split('').find((l) => !fs.existsSync(`${l}:\\`));
        set = await upd.setInstallDir(`${free}:\\llama`);
        assert(set.ok === false && set.error.includes(`${free}:\\`) && /not there/.test(set.error) && stored() === picked, `a drive that is not there: ${JSON.stringify(set)}`);
        setSetting('llama_install_dir', `${free}:\\llama`);
        info = await upd.installDirInfo();
        assert(info.dir === `${free}:\\llama` && info.missing === true && info.freeBytes === null, `and a stored one is said to be missing: ${JSON.stringify(info)}`);
        // A network path is used, and marked so the page can warn
        // (2026-12-17). Its stand-in is a device path on this PC, never a host.
        const device = `\\\\?\\${picked}`;
        set = await upd.setInstallDir(device);
        assert(set.ok === true && set.network === true && stored() === device && set.freeBytes > 0, `a network path is kept and marked: ${JSON.stringify(set)}`);
        ok('a missing drive is refused; a network path is used, and marked for the warning');
      } finally {
        upd.configure({ apiBase: 'https://api.github.com/repos/ggml-org/llama.cpp' });
        // A response still held open would keep close() from ever calling back.
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    }

    // --- a waiting period (3.5.3, decided 2026-12-15) ---------------------------
    // The SHA-256 proves a zip is the file GitHub lists. It cannot prove the
    // build is good: a bad build published under llama.cpp's own name matches
    // its hash. An optional waiting period offers only builds whose exact
    // files have been public for N days. Off (0) is the default, and is the
    // updater exactly as it was.
    {
      const DAY = 86400e3;
      const HOUR = 3600e3;
      // Since when a pair has been public: the latest of the release's publish
      // time and each zip's own created/updated times. Any date missing: null.
      const at = '2026-12-01T00:00:00Z';
      const zip = (over = {}) => ({ created_at: at, updated_at: at, ...over });
      assert(upd.publicSince({ published_at: at }, zip(), zip()) === Date.parse(at), 'a pair is as old as its release when nothing was replaced');
      assert(upd.publicSince({ published_at: at }, zip({ updated_at: '2026-12-09T12:00:00Z' }), zip()) === Date.parse('2026-12-09T12:00:00Z'),
        'a zip replaced on an old release is as new as the replacement');
      assert(upd.publicSince({ published_at: at }, zip(), zip({ created_at: '2026-12-10T00:00:00Z' })) === Date.parse('2026-12-10T00:00:00Z'),
        'and so is the runtime zip');
      for (const [what, r, m, c] of [
        ['no publish date', {}, zip(), zip()],
        ['an unreadable publish date', { published_at: 'last week' }, zip(), zip()],
        ['a zip with no upload date', { published_at: at }, { created_at: at }, zip()],
      ]) assert(upd.publicSince(r, m, c) === null, `${what}: the age is unknown, not zero`);

      // The real list of 2026-12-15 (99 nightlies and v1.1.1, trimmed to what
      // the updater reads). The expected picks were read off its dates by eye:
      //   b13059  published 2026-12-08T04:58:41Z, its main zip up at 05:02:42Z
      //   b13056  published 2026-12-07T21:54:10Z, zips up by 21:57:33Z
      //   b13171  published 2026-12-11T06:49:18Z, zips up by 06:53:36Z
      //   b13263  published 2026-12-14T11:55:10Z
      const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'llama-releases-2026-12-15.json'), 'utf8')).releases;
      const pickAt = (nowIso, days) => { const p = upd.pickNightly(real, 'cuda-13', { minAgeMs: days * DAY, now: Date.parse(nowIso) }).pick; return p && p.tag; };
      assert(pickAt('2026-12-15T05:02:00Z', 0) === 'b13304', `no waiting period: the newest (${pickAt('2026-12-15T05:02:00Z', 0)})`);
      assert(upd.pickNightly(real, 'cuda-13').pick.tag === 'b13304', 'and the same when no option is passed at all');
      assert(pickAt('2026-12-15T05:02:00Z', 1) === 'b13171', `one day: b13263 is 17 hours old (${pickAt('2026-12-15T05:02:00Z', 1)})`);
      assert(pickAt('2026-12-15T05:02:00Z', 3) === 'b13171', `three days: still b13171, nothing was published in between (${pickAt('2026-12-15T05:02:00Z', 3)})`);
      // The release is seven days old at 04:58:41. Its zip is not until 05:02:42.
      assert(pickAt('2026-12-15T05:02:00Z', 7) === 'b13056', `seven days at 05:02:00: b13059's zip landed at 05:02:42, 42 s short (${pickAt('2026-12-15T05:02:00Z', 7)})`);
      assert(pickAt('2026-12-15T05:03:00Z', 7) === 'b13059', `seven days at 05:03:00: now it is old enough (${pickAt('2026-12-15T05:03:00Z', 7)})`);
      assert(pickAt('2026-12-15T05:02:42Z', 7) === 'b13059', 'and at 05:02:42 exactly: seven days to the second counts');
      assert(pickAt('2026-12-15T05:02:00Z', 14) === null, 'fourteen days: nothing on this page is that old');
      const held = upd.pickNightly(real, 'cuda-13', { minAgeMs: 7 * DAY, now: Date.parse('2026-12-15T05:02:00Z') });
      assert(held.candidates.filter((c) => c.hasPair && !c.oldEnough).length === 54 && held.candidates[0].tag === 'b13304',
        `the 54 builds ahead of b13056 are named as held, newest first: ${held.candidates.filter((c) => c.hasPair && !c.oldEnough).length}`);
      ok('waiting period, on the real list of 2026-12-15: 0 -> b13304, 1 and 3 days -> b13171, 7 days -> b13056 until b13059\'s zip is 7 days old');

      // The whole check, against a stand-in GitHub: 250 nightlies, one every
      // two hours, the newest an hour old — release i is 1 + 2i hours old.
      const http = require('node:http');
      const { setSetting } = require('../src/main/db');
      const t0 = Date.now();
      const iso = (msAgo) => new Date(t0 - msAgo).toISOString();
      const TOP = 20250;
      const nightly = (i) => {
        const tag = `b${TOP - i}`;
        const when = iso((1 + 2 * i) * HOUR);
        const asset = (name) => ({ name, size: 1000, digest: 'sha256:' + 'ab'.repeat(32), created_at: when, updated_at: when, browser_download_url: `http://127.0.0.1:9/dl/${name}` });
        return { tag_name: tag, draft: false, prerelease: true, published_at: when, assets: [asset(`llama-${tag}-bin-win-cuda-13.5-x64.zip`), asset('cudart-llama-bin-win-cuda-13.5-x64.zip')] };
      };
      const stub = { releases: Array.from({ length: 250 }, (_, i) => nightly(i)), latest: null, calls: [] };
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://stub');
        stub.calls.push(u.pathname + u.search);
        const json = (v) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
        if (u.pathname === '/releases') {
          const per = Number(u.searchParams.get('per_page'));
          const page = Number(u.searchParams.get('page') || 1);
          return json(stub.releases.slice((page - 1) * per, page * per));
        }
        if (u.pathname === '/releases/latest') return json(stub.latest);
        if (u.pathname.startsWith('/releases/tags/')) {
          const r = stub.releases.find((x) => x.tag_name === decodeURIComponent(u.pathname.slice('/releases/tags/'.length)));
          if (r) return json(r);
        }
        if (u.pathname.startsWith('/nightly-tag/')) return res.end(u.pathname.slice('/nightly-tag/'.length) + '\n');
        res.statusCode = 404;
        return res.end('{}');
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${srv.address().port}`;
      upd.configure({ apiBase: base });
      const WAIT = 'llama_update_min_age_days';
      const checkWith = async (days, channel = 'nightly') => {
        setSetting('llama_update_channel', channel);
        setSetting(WAIT, String(days));
        stub.calls = [];
        return upd.checkLatest();
      };
      try {
        let c = await checkWith(0);
        assert(c.ok && c.tag === 'b20250' && c.minAgeDays === 0, `off: the newest build: ${JSON.stringify([c.ok, c.tag, c.minAgeDays, c.error])}`);
        assert(stub.calls.join(' ') === '/releases?per_page=30', `off: one short page, as before: ${stub.calls.join(' ')}`);

        c = await checkWith(7); // 168 h: release 84 is 169 h old
        assert(c.ok && c.tag === 'b20166' && c.minAgeDays === 7, `7 days: b20166, the newest build that old: ${JSON.stringify([c.ok, c.tag, c.minAgeDays, c.error])}`);
        assert(stub.calls.join(' ') === '/releases?per_page=100&page=1', `7 days: found on the first page of a hundred: ${stub.calls.join(' ')}`);
        assert(/waiting period/i.test(c.note) && c.note.includes('7 days') && c.note.includes('84') && c.note.includes('b20250'),
          `the note says what is held back and why: ${c.note}`);

        c = await checkWith(14); // 336 h: release 168 is 337 h old, on the second page
        assert(c.ok && c.tag === 'b20082', `14 days: b20082: ${JSON.stringify([c.ok, c.tag, c.error])}`);
        assert(stub.calls.join(' ') === '/releases?per_page=100&page=1 /releases?per_page=100&page=2', `14 days: the list is read as far back as it takes, and no further: ${stub.calls.join(' ')}`);

        // A zip replaced two hours ago on the build that would have been offered.
        const swapped = stub.releases[84];
        const before = swapped.assets[0].updated_at;
        swapped.assets[0].updated_at = iso(2 * HOUR);
        c = await checkWith(7);
        swapped.assets[0].updated_at = before;
        assert(c.ok && c.tag === 'b20165', `a zip replaced on an old release is a new file — the next older build is offered: ${JSON.stringify([c.ok, c.tag, c.error])}`);

        c = await checkWith(30); // the list ends at 499 hours
        assert(c.ok === false && c.error.includes('30 days') && c.error.includes('250'), `30 days: nothing that old, said in so many words: ${JSON.stringify(c)}`);
        assert(stub.calls.length === 3, `and the search stops where the list ends: ${stub.calls.join(' ')}`);
        ok('waiting period, the nightly channel: off -> newest; 7 days -> b20166 (page 1); 14 days -> b20082 (page 2); a replaced zip is new; none old enough is an error that says so');

        // Stable: v9.9.9 is cut from a build 21 hours old, then from one 12.5 days old.
        const cutFrom = (nightlyTag) => ({ tag_name: 'v9.9.9', draft: false, prerelease: false, published_at: iso(2 * HOUR), body: '', assets: [{ name: 'nightly-tag.txt', browser_download_url: `${base}/nightly-tag/${nightlyTag}` }] });
        stub.latest = cutFrom('b20240');
        c = await checkWith(0, 'stable');
        assert(c.ok && c.label === 'v9.9.9 (b20240)' && !c.held, `stable, off: offered at once: ${JSON.stringify([c.ok, c.label, c.error])}`);
        c = await checkWith(7, 'stable');
        assert(c.ok && c.held === true && !c.tag && /waiting period/i.test(c.note) && c.note.includes('v9.9.9 (b20240)') && c.note.includes('7 days'),
          `stable, 7 days: held, and the note says until when: ${JSON.stringify(c)}`);
        stub.latest = cutFrom('b20100');
        c = await checkWith(7, 'stable');
        assert(c.ok && !c.held && c.tag === 'b20100' && c.label === 'v9.9.9 (b20100)', `stable, 7 days, a build 12.5 days old: offered: ${JSON.stringify([c.ok, c.tag, c.label, c.error])}`);
        ok('waiting period, the stable channel: a build 21 hours old is held with the date it will be offered; one 12.5 days old is offered');

        // An answer that offers nothing withdraws the offer before it: Download
        // must not fetch the build an EARLIER check offered. (The page hides the
        // button; main is asked directly here. The stand-in's zips are at a port
        // nothing listens on, so a fetch that should not happen fails at once.)
        c = await checkWith(7, 'stable');
        assert(c.ok && c.tag === 'b20100', `an offer first: ${JSON.stringify([c.ok, c.tag, c.error])}`);
        stub.latest = cutFrom('b20240');
        c = await checkWith(7, 'stable');
        let dl = await upd.downloadAssets();
        assert(c.held === true && dl.ok === false && /check for updates first/.test(dl.error), `offered, then held: nothing is left to download: ${JSON.stringify(dl)}`);
        c = await checkWith(0);
        assert(c.ok && c.tag === 'b20250', `an offer again: ${JSON.stringify([c.ok, c.tag, c.error])}`);
        setSetting(WAIT, 'soon');
        c = await upd.checkLatest();
        dl = await upd.downloadAssets();
        assert(c.ok === false && dl.ok === false && /check for updates first/.test(dl.error), `offered, then a check that was refused: nothing is left to download: ${JSON.stringify(dl)}`);
        const inst = await upd.installLatest();
        assert(inst.ok === false && /download the update first/.test(inst.error), `and nothing is left to install: ${JSON.stringify(inst)}`);
        ok('a check that offers nothing withdraws the offer before it: Download and Install have nothing to act on');

        // A value nobody can read as a number of days is not "off".
        for (const bad of ['soon', '-1', '7.5', '31', '']) {
          setSetting(WAIT, bad);
          stub.calls = [];
          c = await upd.checkLatest();
          assert(c.ok === false && /waiting period/i.test(c.error) && stub.calls.length === 0, `"${bad}" is not a waiting period, and must not be read as none: ${JSON.stringify(c)} ${stub.calls.join(' ')}`);
        }
        ok('a waiting period that is not 0 to 30 whole days stops the check; it is never read as "off"');

        // A release with no pair for this PC is reported, whatever else is in
        // its list: an entry that is not an asset used to throw in the very
        // message that names what the release does carry (3.5.5).
        const oddities = [null, 7, {}, { name: null }, { name: 42 }];
        const b20100 = stub.releases.find((r) => r.tag_name === 'b20100');
        const itsAssets = b20100.assets;
        stub.latest = cutFrom('b20100');
        b20100.assets = [...oddities, { name: 'llama-b20100-bin-win-cuda-12.4-x64.zip' }, { name: 'llama-b20100-bin-ubuntu-x64.zip' }];
        const noPair = await checkWith(0, 'stable').catch((e) => ({ threw: e.message }));
        b20100.assets = itsAssets;
        assert(noPair.ok === false && noPair.error.includes('no "cuda-13" x64 pair') && noPair.error.includes('cuda-12.4') && !noPair.error.includes('ubuntu'),
          `a release with no pair and five broken entries: the Windows zips it does have are named: ${JSON.stringify(noPair)}`);
        stub.latest = { ...cutFrom('b20100'), assets: [...oddities, { name: 'notes.txt' }] };
        const unnamed = await checkWith(0, 'stable').catch((e) => ({ threw: e.message }));
        assert(unnamed.ok === false && unnamed.error.includes('does not name the nightly build') && unnamed.error.includes('notes.txt'),
          `a stable release that names no nightly, with the same entries: ${JSON.stringify(unnamed)}`);
        ok('a release with no pair, or one that names no nightly: said with what it carries, broken entries passed over');

        // The check says when the build it offers will not run on this PC's
        // card (C10, 3.5.5) — and offers it all the same. The sentences are
        // gate gpu's; here: they come with the offer, for the offered build.
        const hardware = require('../src/main/hardware');
        const onCard = (cards, caps, driver, cuda) => {
          process.env.SINDRI_SMOKE_SMI = JSON.stringify({ cards: { out: cards }, caps: { out: caps }, header: { out: `| NVIDIA-SMI ${driver} Driver Version: ${driver} CUDA Version: ${cuda} |` } });
          hardware.configure({ smiCommand: [process.execPath, path.join(__dirname, '_standin-smi.js')], smiTimeoutMs: 15_000 });
        };
        process.env.ELECTRON_RUN_AS_NODE = '1'; // for the stand-in nvidia-smi
        try {
          // 13.1 is enough for "cuda-13" and not for the cuda-13.5 pair this
          // release carries: only the offer knows that.
          onCard('NVIDIA GeForce RTX 2070, 8192', '7.5', '591.44', '13.1');
          c = await checkWith(0);
          assert(c.ok && c.tag === 'b20250' && c.assets.length === 2 && Array.isArray(c.gpuWarnings) && c.gpuWarnings.length === 1
            && c.gpuWarnings[0].includes('13.5') && c.gpuWarnings[0].includes('591.44'), `an RTX 2070 whose driver is older than the build: warned, and still offered: ${JSON.stringify(c)}`);
          dl = await upd.downloadAssets();
          assert(dl.ok === false && !/check for updates first/.test(dl.error), `and the download is not refused for it (this stand-in serves no zips, so it fails on the way): ${JSON.stringify(dl)}`);
          onCard('NVIDIA GeForce RTX 5080, 16303', '12.0', '621.24', '13.5');
          c = await checkWith(0);
          assert(c.ok && Array.isArray(c.gpuWarnings) && c.gpuWarnings.length === 0, `a card and driver that fit: nothing is said: ${JSON.stringify(c.gpuWarnings)}`);
          hardware.configure({ smiCommand: ['sindri-no-such-tool'] });
          c = await checkWith(0);
          assert(c.ok && c.tag === 'b20250', `and a PC with no nvidia-smi can still check: ${JSON.stringify([c.ok, c.tag, c.error])}`);
          ok('a check warns when the offered build does not fit the card or the driver, and refuses nothing for it');
        } finally {
          delete process.env.ELECTRON_RUN_AS_NODE;
          hardware.configure({ smiCommand: ['nvidia-smi'], smiTimeoutMs: 5000 });
        }
      } finally {
        setSetting(WAIT, '0');
        setSetting('llama_update_channel', 'nightly');
        upd.configure({ apiBase: 'https://api.github.com/repos/ggml-org/llama.cpp' });
        srv.closeAllConnections();
        await new Promise((r) => srv.close(r));
      }
    }

    // --- live pipeline, env-gated (downloads ~500 MB) ---
    if (process.env.SINDRI_SMOKE_NET === '1') {
      const { setSetting } = require('../src/main/db');
      const scratch = path.join(dir, 'install-root');
      setSetting('llama_install_dir', scratch);

      // Stable channel first: /releases/latest is a vX.Y.Z since 2026-08-21 and
      // must resolve to an installable bNNNN (or be a plain nightly if upstream reverts).
      setSetting('llama_update_channel', 'stable');
      const stableCheck = await upd.checkLatest();
      assert(stableCheck.ok, `live stable check failed: ${stableCheck.error}`);
      assert(stableCheck.channel === 'stable' && /^b\d+$/.test(stableCheck.tag), `stable must resolve to a bNNNN tag: ${stableCheck.tag}`);
      assert(stableCheck.stableTag === null || /^v\d+\.\d+\.\d+$/.test(stableCheck.stableTag), `odd stable tag: ${stableCheck.stableTag}`);
      assert(stableCheck.label.includes(stableCheck.tag), 'label names the build that would be installed');
      setSetting('llama_update_channel', 'nightly');
      const check = await upd.checkLatest();
      assert(check.ok, `live check failed: ${check.error}`);
      assert(check.channel === 'nightly' && check.stableTag === null, 'nightly channel reports no stable tag');
      assert(check.buildNumber >= 10075, `suspicious build number: ${check.buildNumber}`);
      assert(check.buildNumber >= stableCheck.buildNumber, 'newest nightly can never be older than the stable build it would otherwise resolve to');
      assert(check.upToDate === false, 'no builds registered in smoke DB — cannot be up to date');
      assert(check.changelog === null, 'no registered build -> no from-tag -> changelog must be null, not an error');
      ok(`live check: ${check.tag} (${Math.round(check.totalBytes / 1024 / 1024)} MB)`);

      const liveLog = await upd.fetchChangelog('b10075', check.tag);
      assert(liveLog.ok, `live changelog failed: ${liveLog.error}`);
      assert(liveLog.items.length > 0, 'live changelog empty');
      ok(`live changelog: b10075 → ${check.tag}, ${liveLog.totalCommits} commits`);

      const dl = await upd.downloadAssets();
      assert(dl.ok, `download failed: ${dl.error}`);
      assert(dl.files.length === 2, `expected 2 files: ${JSON.stringify(dl.files)}`);
      ok(`live download: ${dl.files.join(', ')}`);

      const inst = await upd.installLatest();
      assert(inst.ok, `install failed: ${inst.error}`);
      assert(inst.path.toLowerCase().endsWith('llama-server.exe'), `exe not found: ${inst.path}`);
      assert(inst.version.startsWith(String(check.buildNumber)),
        `registered version ${inst.version} does not match tag ${check.tag}`);
      const builds = require('../src/main/builds').listBuilds();
      assert(builds.some((b) => b.buildNumber === check.buildNumber), 'build not in registry after install');
      ok(`live install + register: ${inst.version} at ${inst.target}`);
    } else {
      skip('a live llama.cpp update: check, download, install', 'set SINDRI_SMOKE_NET=1 (about 500 MB)');
    }

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
