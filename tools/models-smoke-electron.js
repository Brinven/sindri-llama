'use strict';
// Model management gate (PRD §4.11, 3.3.0): downloading from Hugging Face and
// deleting from disk.
//
// The download legs run against two local stub servers on two ports — a "hub"
// that serves the repo listing and answers /resolve/ with a 302, and a "CDN"
// the 302 points at — because that is the real shape (huggingface.co → its CDN,
// another origin), and the Range header has to survive the hop. The CDN stub
// misbehaves on request: cuts the connection, ignores Range, hangs, serves a
// wrong byte, lies about the size. Every leg ends by comparing bytes on disk.
//
// SINDRI_SMOKE_NET=1 adds a live leg against the real Hugging Face (one small
// GGUF, ~180 MB). Never part of the default run.
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { app } = require('electron');
const net = require('node:net');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, makeTestGguf, skip, requireBuild, envFile } = require('./_smoke-helpers');

const dir = setupSmokeEnv('MODELS');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const exists = (p) => fs.existsSync(p);

async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(15);
  }
}

// --- the stub hub + CDN -------------------------------------------------------
function startStubs() {
  const repos = new Map(); // repo -> { sha, gated, siblings, resolveStatus? }
  const files = new Map(); // `${repo}/${path}` -> { data, serve?, ...behaviour }
  const log = { api: [], resolve: [], cdn: [] };
  let cdnPort = 0;

  const cdn = http.createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/^\/blob\//, ''));
    const f = files.get(key);
    const range = req.headers.range || null;
    log.cdn.push({ key, range });
    if (!f) { res.writeHead(404); res.end(); return; }
    f.hits = (f.hits || 0) + 1;
    if (f.dead) { req.socket.destroy(); return; }
    const total = f.advertise || f.data.length;
    // open-ended (a resume) and closed (3.3.2: the 64 KB header peek) ranges
    const m = range && /^bytes=(\d+)-(\d*)$/.exec(range);
    const useRange = !!m && !f.ignoreRange;
    const start = useRange ? Number(m[1]) : 0;
    const end = useRange && m[2] !== '' ? Math.min(Number(m[2]), f.data.length - 1) : f.data.length - 1;
    if (useRange && start >= f.data.length) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
    const body = (f.serve || f.data).subarray(start, end + 1);
    if (useRange) res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': body.length, 'Accept-Ranges': 'bytes' });
    else res.writeHead(200, { 'Content-Length': f.advertise ? total : body.length, 'Accept-Ranges': 'bytes' });
    // Cut the connection mid-body. The pause lets the client read what was
    // sent first: a reset straight after the write can discard it unread.
    if (f.cutAfter != null && f.hits <= (f.cutTimes || 1)) { res.write(body.subarray(0, f.cutAfter), () => setTimeout(() => req.socket.destroy(), 150)); return; }
    if (f.hangAfter != null && f.hits === 1) { res.write(body.subarray(0, f.hangAfter)); return; } // never ends
    if (f.slow) {
      let off = 0;
      const tick = () => {
        if (res.destroyed || req.socket.destroyed) return;
        if (off >= body.length) { res.end(); return; }
        res.write(body.subarray(off, off + 16384));
        off += 16384;
        setTimeout(tick, 12);
      };
      tick();
      return;
    }
    res.end(body);
  });

  const hub = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(u.pathname);
    if (m) {
      log.api.push({ repo: m[1], blobs: u.searchParams.get('blobs') });
      const r = repos.get(m[1]);
      // The real hub answers 401 for a repo that does not exist (live 2026-11-16).
      if (!r) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"Invalid username or password."}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: m[1], sha: r.sha, gated: r.gated || false, private: false, siblings: r.siblings }));
      return;
    }
    m = /^\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(u.pathname);
    if (m) {
      const key = `${m[1]}/${decodeURIComponent(m[3])}`;
      log.resolve.push({ key, rev: m[2], range: req.headers.range || null });
      const r = repos.get(m[1]);
      const f = files.get(key);
      if (r && r.resolveStatus) { res.writeHead(r.resolveStatus); res.end(); return; }
      if (!f || f.missing) { res.writeHead(404); res.end(); return; }
      res.writeHead(302, { Location: `http://127.0.0.1:${cdnPort}/blob/${m[1]}/${m[3]}` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const listen = (srv) => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port)));
  const addRepo = (repo, entries, opts = {}) => {
    repos.set(repo, {
      sha: opts.sha || crypto.createHash('sha1').update(repo).digest('hex'), gated: opts.gated || false,
      resolveStatus: opts.resolveStatus || null,
      siblings: [
        { rfilename: 'README.md', size: 1234 },
        ...entries.map((e) => ({ rfilename: e.path, size: e.listedSize || e.data.length, lfs: { sha256: e.listedSha || sha256(e.data), size: e.data.length } })),
        ...(opts.extraSiblings || []),
      ],
    });
    for (const e of entries) files.set(`${repo}/${e.path}`, e);
  };
  return {
    repos, files, log, addRepo,
    async start() {
      cdnPort = await listen(cdn);
      const hubPort = await listen(hub);
      return `http://127.0.0.1:${hubPort}`;
    },
    stop() { for (const s of [hub, cdn]) { s.closeAllConnections(); s.close(); } },
    cdnHits: (key) => log.cdn.filter((x) => x.key === key),
  };
}

// A real (tiny) GGUF's bytes, padded to `bytes`: what lands on disk is a file
// the scan can read, so "the model is listed" is tested, not assumed.
function ggufBytes(name, bytes, opts = {}) {
  const tmp = path.join(dir, 'gguf-src', name);
  makeTestGguf(tmp, { padBytes: bytes, ...opts });
  const buf = fs.readFileSync(tmp);
  // the padding is zeros; make it incompressible and unique so a spliced or
  // repeated range cannot pass for the right bytes
  crypto.randomFillSync(buf, buf.length - bytes);
  return buf;
}

app.whenReady().then(async () => {
  const stubs = startStubs();
  try {
    require('../src/main/db').getDb();
    const models = require('../src/main/models');
    const profiles = require('../src/main/profiles');
    const dl = require('../src/main/model-download');
    const { getSetting, setSetting } = require('../src/main/db');

    // ------------------------------------------------------------------ pure
    assert(dl.parseRepoId('unsloth/Foo-GGUF') === 'unsloth/Foo-GGUF', 'plain id');
    assert(dl.parseRepoId('  https://huggingface.co/unsloth/Foo-GGUF/tree/main?x=1 ') === 'unsloth/Foo-GGUF', 'address with /tree/main and a query');
    assert(dl.parseRepoId('hf.co/a.b/c_d-e') === 'a.b/c_d-e', 'hf.co short address');
    for (const bad of ['', 'justone', 'a/..', '../b', 'a/b c', 'datasets/x/y', 'a/con', 'a/b.', 'https://example.com/a/b']) {
      assert(dl.parseRepoId(bad) === null, `parseRepoId must refuse ${JSON.stringify(bad)}`);
    }
    for (const bad of ['', '.', '..', 'a\\b', 'a:b', 'nul', 'COM3.gguf', 'trail.', 'trail ', 'a\tb', 'x'.repeat(201), 'a..b']) {
      assert(dl.safeSegment(bad) === false, `safeSegment must refuse ${JSON.stringify(bad.slice(0, 20))}`);
    }
    assert(dl.safeSegment('Model-Q4_K_M.gguf') && dl.safeSegment('v1.5'), 'ordinary names pass');
    const root0 = path.join(dir, 'root0');
    assert(dl.destFor(root0, 'pub/repo', 'a.gguf') === path.join(root0, 'pub', 'repo', 'a.gguf'), 'destFor lays out publisher\\repo\\file');
    assert(dl.destFor(root0, 'pub/repo', 'sub/a.gguf') === path.join(root0, 'pub', 'repo', 'sub', 'a.gguf'), 'a subfolder is kept');
    for (const evil of ['../a.gguf', '..\\a.gguf', '/abs.gguf', 'C:/x.gguf', 'sub/../../a.gguf', 'a.gguf:stream']) {
      assert(dl.destFor(root0, 'pub/repo', evil) === null, `destFor must refuse ${evil}`);
    }
    assert(dl.destFor(root0, '../repo', 'a.gguf') === null && dl.destFor(root0, 'pub', 'a.gguf') === null, 'destFor refuses a bad repo id');

    const g = dl.groupFiles([
      { rfilename: 'README.md', size: 10 },
      { rfilename: 'm-Q4.gguf', size: 100, lfs: { sha256: 'a'.repeat(64) } },
      { rfilename: 'big-00002-of-00003.gguf', size: 30, lfs: { sha256: 'b'.repeat(64) } },
      { rfilename: 'big-00001-of-00003.gguf', size: 50, lfs: { sha256: 'c'.repeat(64) } },
      { rfilename: 'big-00003-of-00003.gguf', size: 20, lfs: { sha256: 'd'.repeat(64) } },
      { rfilename: 'half-00001-of-00002.gguf', size: 5, lfs: { sha256: 'e'.repeat(64) } },
      { rfilename: 'mmproj-F16.gguf', size: 7, lfs: { sha256: 'NOT-HEX' } },
      { rfilename: '../escape.gguf', size: 9 },
      { rfilename: 'a/b/c/deep.gguf', size: 9 },
      { rfilename: 'nosize.gguf' },
      { rfilename: 'Q8/sub-Q8.gguf', size: 60, lfs: { sha256: 'f'.repeat(64) } },
    ]);
    const byKey = Object.fromEntries(g.groups.map((x) => [x.key, x]));
    assert(g.other === 1, `non-GGUF files are counted, not listed: ${g.other}`);
    assert(byKey['big.gguf'] && byKey['big.gguf'].files.length === 3 && byKey['big.gguf'].sizeBytes === 100 && byKey['big.gguf'].complete,
      'three shards are one entry, sized as their sum');
    assert(byKey['big.gguf'].files[0].path === 'big-00001-of-00003.gguf', 'shards are ordered');
    assert(byKey['half.gguf'] && byKey['half.gguf'].complete === false && byKey['half.gguf'].shardsDeclared === 2, 'a set with a part missing is marked incomplete');
    assert(byKey['mmproj-F16.gguf'].kind === 'mmproj' && byKey['mmproj-F16.gguf'].hashed === false, 'an mmproj is marked; a non-hex hash is no hash');
    assert(byKey['Q8/sub-Q8.gguf'].folder === 'Q8', 'a quant subfolder is kept');
    assert(g.groups[g.groups.length - 1].kind === 'mmproj' && g.groups[0].sizeBytes <= g.groups[1].sizeBytes, 'models first by size, projectors last');
    const skippedWhy = Object.fromEntries(g.skipped.map((s) => [s.path, s.reason]));
    assert(/cannot hold/.test(skippedWhy['../escape.gguf']) && /scan would not find/.test(skippedWhy['a/b/c/deep.gguf']) && /no size/.test(skippedWhy['nosize.gguf']),
      `every refused name is reported with its reason: ${JSON.stringify(g.skipped)}`);
    ok('pure: repo ids, safe names, the on-disk layout, shard grouping — unsafe and unusable names reported, never dropped');

    // ---------------------------------------------------------------- set up
    const base = await stubs.start();
    const rootA = path.join(dir, 'library');
    const rootB = path.join(dir, 'library-2');
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    assert((await dl.startDownload({ repo: 'pub/x', keys: ['x.gguf'] })).reason === 'no-model-folder', 'no model folder -> refused before any network call');
    assert(stubs.log.api.length === 0, 'the refusal made no request');
    models.setModelDirs([rootA, rootB]);

    // The real free-space reader on this machine (the default is not replaced yet).
    const realSpace = dl.spaceCheck(rootA, 1);
    assert(realSpace.ok === true || realSpace.reason === 'no-space', `the real free-space read must answer: ${JSON.stringify(realSpace)}`);
    assert(realSpace.ok ? realSpace.free > 0 : true, 'statfs returned a number');
    // The free-space floor, on the real rule with an injected reading: 150 GB free,
    // 60 GB wanted — refused on the system drive (it keeps 100), fine elsewhere.
    const GB = 1024 ** 3;
    const du = require('../src/main/disk-utils');
    dl.configure({ freeBytes: () => 150 * GB, minFreeBytes: (d) => du.floorFor(du.isSystemDrive(d), 930 * GB) }); // this gate's C: is a 1 TB one, whatever the PC's is
    const sys = (process.env.SystemDrive || 'C:') + '\\somewhere';
    const other = (process.env.SystemDrive || 'C:').toUpperCase().startsWith('Z') ? 'Y:\\x' : 'Z:\\x';
    assert(dl.spaceCheck(sys, 60 * GB).reason === 'no-space', 'the system drive keeps 100 GB free');
    assert(/Sindri's own rule keeps 100\.0 GB/.test(dl.spaceCheck(sys, 60 * GB).detail), 'the refusal gives the floor, and says whose rule it is');
    assert(dl.spaceCheck(other, 60 * GB).ok === true, 'another drive keeps only a small reserve');
    assert(dl.spaceCheck(other, 148 * GB).reason === 'no-space', 'and still refuses to run it to zero');
    ok('free space: the real reading answers; the system-drive floor is 100 GB, 5 GB elsewhere');

    dl.configure({ baseUrl: base, retryDelaysMs: [20, 20, 20], stallMs: 400, freeBytes: () => 500 * GB, minFreeBytes: () => 0 });

    const run = async (repo, keys) => {
      const r = await dl.startDownload({ repo, keys });
      assert(r.ok, `start ${repo} ${keys}: ${JSON.stringify(r)}`);
      await dl.idle();
      return dl.listJobs().jobs.find((j) => j.id === r.job.id);
    };
    const jobOf = (id) => dl.listJobs().jobs.find((j) => j.id === id);

    // --------------------------------------------------------- list a repo
    const plain = ggufBytes('plain-Q4_K_M.gguf', 300_000);
    stubs.addRepo('pub/plain-GGUF', [{ path: 'plain-Q4_K_M.gguf', data: plain }, { path: 'mmproj-plain-F16.gguf', data: ggufBytes('mmproj-plain-F16.gguf', 40_000) }]);
    const listed = await dl.listRepo('https://huggingface.co/pub/plain-GGUF');
    assert(listed.ok && listed.repo === 'pub/plain-GGUF' && listed.revision === stubs.repos.get('pub/plain-GGUF').sha, `listing: ${JSON.stringify(listed).slice(0, 200)}`);
    assert(stubs.log.api[0].blobs === 'true', 'the listing asks for sizes and hashes in the one call');
    assert(listed.groups.length === 2 && listed.groups[0].key === 'plain-Q4_K_M.gguf' && listed.groups[0].onDisk === 'no' && listed.groups[1].kind === 'mmproj', 'model first, projector marked, nothing on disk yet');
    assert(listed.dir === rootA && listed.otherFiles === 1, 'the listing says where a download would go');
    const missing = await dl.listRepo('pub/not-there');
    assert(missing.ok === false && missing.reason === 'not-found' && /sends no Hugging Face token/.test(missing.detail), `a 401 listing reads as not-found: ${JSON.stringify(missing)}`);
    assert((await dl.listRepo('not a repo')).reason === 'bad-repo', 'a non-id is refused before any request');
    ok('listing: commit, sizes and hashes from one call; a missing or private repo is named as such');

    // ------------------------------------------------------ a plain download
    let job = await run('pub/plain-GGUF', ['plain-Q4_K_M.gguf']);
    const plainDest = path.join(rootA, 'pub', 'plain-GGUF', 'plain-Q4_K_M.gguf');
    assert(job.state === 'done' && job.bytesDone === plain.length && job.unverified.length === 0, `plain download: ${JSON.stringify(job)}`);
    assert(exists(plainDest) && fs.readFileSync(plainDest).equals(plain), 'the bytes on disk are the bytes served');
    assert(!exists(plainDest + dl.PART), 'no .part is left behind');
    assert(stubs.log.resolve.at(-1).rev === stubs.repos.get('pub/plain-GGUF').sha, 'the file URL is pinned to the listed commit');
    assert(stubs.cdnHits('pub/plain-GGUF/plain-Q4_K_M.gguf').length === 1 && stubs.cdnHits('pub/plain-GGUF/plain-Q4_K_M.gguf')[0].range === null, 'one request, no Range');
    assert(models.listModels().some((m) => m.path === plainDest && m.meta && m.meta.numLayers === 32), 'the downloaded model is in the scan, metadata read');
    assert((await dl.listRepo('pub/plain-GGUF')).groups[0].onDisk === 'yes', 'the file list now says it is on disk');
    assert((await dl.startDownload({ repo: 'pub/plain-GGUF', keys: ['plain-Q4_K_M.gguf'] })).reason === 'already-on-disk', 'downloading it again is refused, not repeated');
    fs.writeFileSync(path.join(rootA, 'pub', 'plain-GGUF', 'mmproj-plain-F16.gguf'), 'something else');
    const clash = await dl.startDownload({ repo: 'pub/plain-GGUF', keys: ['mmproj-plain-F16.gguf'] });
    assert(clash.reason === 'dest-exists' && fs.readFileSync(path.join(rootA, 'pub', 'plain-GGUF', 'mmproj-plain-F16.gguf'), 'utf8') === 'something else',
      'a different file at the destination is never overwritten');
    ok('download: lands in publisher\\repo, byte-identical, hash-checked, scanned; never overwrites, never repeats');

    // ----------------------------------- a cut connection resumes by Range
    const cut = ggufBytes('cut-Q4.gguf', 400_000);
    stubs.addRepo('pub/cut-GGUF', [{ path: 'cut-Q4.gguf', data: cut, cutAfter: 150_000 }]);
    job = await run('pub/cut-GGUF', ['cut-Q4.gguf']);
    const cutHits = stubs.cdnHits('pub/cut-GGUF/cut-Q4.gguf');
    assert(job.state === 'done' && fs.readFileSync(path.join(rootA, 'pub', 'cut-GGUF', 'cut-Q4.gguf')).equals(cut), `cut connection: ${job.state} ${job.error}`);
    const resumedAt = /^bytes=(\d+)-$/.exec(cutHits[1].range || '');
    assert(cutHits.length === 2 && resumedAt && Number(resumedAt[1]) > 0 && Number(resumedAt[1]) <= 150_000,
      `the second request must carry a Range from the bytes on disk, across the redirect: ${JSON.stringify(cutHits)}`);
    ok(`a cut connection resumes with Range (bytes=${resumedAt[1]}-) through the redirect to the other origin`);

    // ------------------------- a server that ignores Range restarts the file
    const ign = ggufBytes('ign-Q4.gguf', 300_000);
    stubs.addRepo('pub/ign-GGUF', [{ path: 'ign-Q4.gguf', data: ign, cutAfter: 100_000, ignoreRange: true }]);
    job = await run('pub/ign-GGUF', ['ign-Q4.gguf']);
    const ignOnDisk = fs.readFileSync(path.join(rootA, 'pub', 'ign-GGUF', 'ign-Q4.gguf'));
    assert(job.state === 'done' && ignOnDisk.length === ign.length && ignOnDisk.equals(ign), `Range ignored: ${job.state} ${job.error}, ${ignOnDisk.length} bytes`);
    assert(stubs.cdnHits('pub/ign-GGUF/ign-Q4.gguf')[1].range !== null, 'the retry did ask for a range');
    ok('a 200 in answer to a Range starts the file again instead of appending to it');

    // ------------------------------------------------ a stalled response
    const hang = ggufBytes('hang-Q4.gguf', 300_000);
    stubs.addRepo('pub/hang-GGUF', [{ path: 'hang-Q4.gguf', data: hang, hangAfter: 120_000 }]);
    const tHang = Date.now();
    job = await run('pub/hang-GGUF', ['hang-Q4.gguf']);
    assert(job.state === 'done' && fs.readFileSync(path.join(rootA, 'pub', 'hang-GGUF', 'hang-Q4.gguf')).equals(hang), `stall: ${job.state} ${job.error}`);
    assert(Date.now() - tHang >= 350 && stubs.cdnHits('pub/hang-GGUF/hang-Q4.gguf').length === 2, 'the hung attempt was ended by the stall timer and resumed');
    ok('a response that stops sending is ended by the stall timer and resumed');

    // ----------------------------------------------------- pause and resume
    const slow = ggufBytes('slow-Q4.gguf', 1_200_000);
    stubs.addRepo('pub/slow-GGUF', [{ path: 'slow-Q4.gguf', data: slow, slow: true }]);
    const slowDest = path.join(rootA, 'pub', 'slow-GGUF', 'slow-Q4.gguf');
    let started = await dl.startDownload({ repo: 'pub/slow-GGUF', keys: ['slow-Q4.gguf'] });
    assert(started.ok, `slow start: ${JSON.stringify(started)}`);
    await waitFor(() => jobOf(started.job.id).bytesDone > 150_000, 8000, 'the slow download to get going');
    assert(dl.pauseDownload(started.job.id).ok, 'pause accepted');
    await dl.idle();
    job = jobOf(started.job.id);
    const pausedAt = fs.statSync(slowDest + dl.PART).size;
    assert(job.state === 'paused' && pausedAt > 0 && pausedAt < slow.length && !exists(slowDest), `paused: ${job.state}, ${pausedAt} bytes in the .part`);
    assert(!models.scanModels().some((m) => m.path === slowDest), 'a .part file is never listed as a model');
    assert((await dl.startDownload({ repo: 'pub/slow-GGUF', keys: ['slow-Q4.gguf'] })).reason === 'already-queued', 'the paused job still holds the file');
    assert((await dl.listRepo('pub/slow-GGUF')).groups[0].onDisk === 'queued', 'the file list says a download holds it');
    stubs.files.get('pub/slow-GGUF/slow-Q4.gguf').slow = false;
    assert(dl.resumeDownload(started.job.id).ok, 'resume accepted');
    await dl.idle();
    job = jobOf(started.job.id);
    assert(job.state === 'done' && fs.readFileSync(slowDest).equals(slow), `resumed: ${job.state} ${job.error}`);
    assert(stubs.cdnHits('pub/slow-GGUF/slow-Q4.gguf').at(-1).range === `bytes=${pausedAt}-`, `resume asked for exactly the bytes missing: ${stubs.cdnHits('pub/slow-GGUF/slow-Q4.gguf').at(-1).range} vs ${pausedAt}`);
    ok(`pause keeps a .part (${pausedAt} of ${slow.length} bytes), resume asks for bytes=${pausedAt}- and the result is byte-identical`);

    // ------------------------------- a job cut off by an exit reads as paused
    const boot = ggufBytes('boot-Q4.gguf', 300_000);
    stubs.addRepo('pub/boot-GGUF', [{ path: 'boot-Q4.gguf', data: boot }]);
    const bootDest = path.join(rootA, 'pub', 'boot-GGUF', 'boot-Q4.gguf');
    fs.mkdirSync(path.dirname(bootDest), { recursive: true });
    fs.writeFileSync(bootDest + dl.PART, boot.subarray(0, 123_456)); // what the last session left
    const stored = JSON.parse(getSetting('model_downloads', '[]'));
    stored.push({
      id: 9001, repo: 'pub/boot-GGUF', revision: stubs.repos.get('pub/boot-GGUF').sha, gated: false, root: rootA,
      folder: path.dirname(bootDest), name: 'boot-Q4.gguf', state: 'downloading', error: null, note: null,
      createdAt: new Date().toISOString(), endedAt: null,
      files: [{ path: 'boot-Q4.gguf', size: boot.length, sha256: sha256(boot), dest: bootDest, state: 'pending' }],
    });
    setSetting('model_downloads', JSON.stringify(stored));
    dl._reset();
    dl.reconcile(); // what registerModelDownload does at app start
    await sleep(100);
    job = jobOf(9001);
    assert(job.state === 'paused' && /Sindri closed/.test(job.note) && job.bytesDone === 123_456, `after a restart: ${JSON.stringify(job)}`);
    assert(stubs.cdnHits('pub/boot-GGUF/boot-Q4.gguf').length === 0, 'nothing resumed on its own');
    assert(dl.resumeDownload(9001).ok, 'resume after restart accepted');
    await dl.idle();
    assert(jobOf(9001).state === 'done' && fs.readFileSync(bootDest).equals(boot), 'the download finished from the .part the last session left');
    assert(stubs.cdnHits('pub/boot-GGUF/boot-Q4.gguf')[0].range === 'bytes=123456-', 'it asked only for what was missing');
    ok('a download cut off by an exit is paused at the next start, and resumes only on a click, from its .part');

    // ------------------------------------------------------- a wrong byte
    const bad = ggufBytes('bad-Q4.gguf', 200_000);
    const corrupt = Buffer.from(bad);
    corrupt[150_000] ^= 0xff;
    stubs.addRepo('pub/bad-GGUF', [{ path: 'bad-Q4.gguf', data: bad, serve: corrupt }]);
    job = await run('pub/bad-GGUF', ['bad-Q4.gguf']);
    const badDest = path.join(rootA, 'pub', 'bad-GGUF', 'bad-Q4.gguf');
    assert(job.state === 'failed' && /SHA-256 does not match/.test(job.error), `hash mismatch: ${job.state} ${job.error}`);
    assert(!exists(badDest) && !exists(badDest + dl.PART), 'a file that fails its hash is deleted, and never takes its final name');
    assert(stubs.cdnHits('pub/bad-GGUF/bad-Q4.gguf').length === 1, 'a hash mismatch is not retried in a loop');
    ok('a wrong byte: SHA-256 mismatch, file deleted, nothing listed');

    // ------------------------------------------- the size is not what was listed
    const lie = ggufBytes('lie-Q4.gguf', 200_000);
    stubs.addRepo('pub/lie-GGUF', [{ path: 'lie-Q4.gguf', data: lie, advertise: lie.length + 4096 }]);
    job = await run('pub/lie-GGUF', ['lie-Q4.gguf']);
    assert(job.state === 'failed' && /bytes on the server; the listing said/.test(job.error), `size mismatch: ${job.state} ${job.error}`);
    assert(!exists(path.join(rootA, 'pub', 'lie-GGUF', 'lie-Q4.gguf')), 'nothing is placed');
    ok('a file whose size is not the listed one is a hard stop');

    // ------------------------- a sharded model is placed whole or not at all
    const s1 = ggufBytes('big-00001-of-00002.gguf', 200_000);
    const s2 = crypto.randomBytes(180_000);
    stubs.addRepo('pub/big-GGUF', [{ path: 'big-00001-of-00002.gguf', data: s1 }, { path: 'big-00002-of-00002.gguf', data: s2, missing: true }]);
    job = await run('pub/big-GGUF', ['big.gguf']);
    const s1Dest = path.join(rootA, 'pub', 'big-GGUF', 'big-00001-of-00002.gguf');
    const s2Dest = path.join(rootA, 'pub', 'big-GGUF', 'big-00002-of-00002.gguf');
    assert(job.state === 'failed' && /HTTP 404/.test(job.error), `second shard missing: ${job.state} ${job.error}`);
    assert(!exists(s1Dest) && exists(s1Dest + dl.PART) && fs.statSync(s1Dest + dl.PART).size === s1.length, 'the finished first shard waits as a .part, not under its real name');
    assert(job.files[0].state === 'verified' && job.files[1].state === 'pending', `per-file state: ${JSON.stringify(job.files)}`);
    assert(!models.scanModels().some((m) => /big-/.test(m.path)), 'a model with a part missing is never listed');
    stubs.files.get('pub/big-GGUF/big-00002-of-00002.gguf').missing = false;
    assert(dl.resumeDownload(job.id).ok, 'resume the sharded job');
    await dl.idle();
    job = jobOf(job.id);
    assert(job.state === 'done' && fs.readFileSync(s1Dest).equals(s1) && fs.readFileSync(s2Dest).equals(s2), `sharded done: ${job.state} ${job.error}`);
    assert(stubs.cdnHits('pub/big-GGUF/big-00001-of-00002.gguf').length === 1, 'the shard already checked was not fetched again');
    const bigRow = models.listModels().find((m) => m.path === s1Dest);
    assert(bigRow && bigRow.meta && bigRow.meta.shardCount === 2, 'the sharded model is listed once, with both parts');
    stubs.addRepo('pub/half-GGUF', [{ path: 'half-00001-of-00002.gguf', data: s1 }]);
    assert((await dl.startDownload({ repo: 'pub/half-GGUF', keys: ['half.gguf'] })).reason === 'incomplete-set', 'a repo missing a part is refused');
    assert((await dl.startDownload({ repo: 'pub/big-GGUF', keys: ['nope.gguf'] })).reason === 'not-in-repo', 'a name the repo does not hold is refused');
    ok('a sharded model: parts wait as .part until every one is checked, then all are placed; a checked part is not fetched twice');

    // -------------------------------------------------------------- cancel
    const can = ggufBytes('can-Q4.gguf', 1_200_000);
    stubs.addRepo('solo/can-GGUF', [{ path: 'can-Q4.gguf', data: can, slow: true }]);
    started = await dl.startDownload({ repo: 'solo/can-GGUF', keys: ['can-Q4.gguf'] });
    await waitFor(() => jobOf(started.job.id).bytesDone > 100_000, 8000, 'the download to cancel to get going');
    assert(dl.cancelDownload(started.job.id).ok, 'cancel accepted');
    await dl.idle();
    job = jobOf(started.job.id);
    assert(job.state === 'cancelled' && !job.error, `cancelled: ${job.state} ${job.error}`);
    assert(!exists(path.join(rootA, 'solo')), 'cancel removes the .part and the folders it had made');
    assert(exists(rootA), 'the model folder itself stays');
    assert(dl.dismissDownload(started.job.id).ok && !jobOf(started.job.id), 'a cancelled row can be cleared');
    ok('cancel deletes the partial file and the empty publisher\\repo folders it created');

    // ---------------------------------------------------------- no room
    stubs.addRepo('pub/room-GGUF', [{ path: 'room-Q4.gguf', data: ggufBytes('room-Q4.gguf', 100_000) }]);
    dl.configure({ freeBytes: () => 50_000 });
    const jobsBefore = dl.listJobs().jobs.length;
    const noRoom = await dl.startDownload({ repo: 'pub/room-GGUF', keys: ['room-Q4.gguf'] });
    assert(noRoom.ok === false && noRoom.reason === 'no-space' && /to download/.test(noRoom.detail), `no room: ${JSON.stringify(noRoom)}`);
    assert(dl.listJobs().jobs.length === jobsBefore && !exists(path.join(rootA, 'pub', 'room-GGUF')) && stubs.cdnHits('pub/room-GGUF/room-Q4.gguf').length === 0,
      'refused before a byte is fetched or a folder made');
    dl.configure({ freeBytes: () => 500 * GB });
    ok('not enough room is refused up front, with the numbers');

    // ------------------------------------------------------- gated repo
    stubs.addRepo('corp/gated-GGUF', [{ path: 'gated-Q4.gguf', data: ggufBytes('gated-Q4.gguf', 50_000) }], { gated: 'manual', resolveStatus: 401 });
    assert((await dl.listRepo('corp/gated-GGUF')).gated === true, 'the listing flags a gated repo');
    job = await run('corp/gated-GGUF', ['gated-Q4.gguf']);
    assert(job.state === 'failed' && /gated repo/.test(job.error) && /no token/.test(job.error), `gated: ${job.state} ${job.error}`);
    assert(stubs.log.resolve.filter((r) => r.key === 'corp/gated-GGUF/gated-Q4.gguf').length === 1, 'a refusal is not retried');
    ok('a gated repo is refused by name, once');

    // --------------------------------------- a connection that never delivers
    stubs.addRepo('pub/dead-GGUF', [{ path: 'dead-Q4.gguf', data: ggufBytes('dead-Q4.gguf', 50_000), dead: true }]);
    job = await run('pub/dead-GGUF', ['dead-Q4.gguf']);
    assert(job.state === 'failed' && /attempts in a row without a byte/.test(job.error), `dead: ${job.state} ${job.error}`);
    assert(stubs.cdnHits('pub/dead-GGUF/dead-Q4.gguf').length === 3, `it stops after the configured attempts: ${stubs.cdnHits('pub/dead-GGUF/dead-Q4.gguf').length}`);
    assert(dl.dismissDownload(job.id).ok && !exists(path.join(rootA, 'pub', 'dead-GGUF')), 'clearing a failed row removes what it left');
    ok('a connection that never delivers ends as failed (resumable), not as a loop');

    // --------------------------------------------- the download folder
    assert(dl.setDownloadDir(path.join(dir, 'elsewhere')).reason === 'not-a-model-folder', 'only a scanned folder can take downloads');
    assert(dl.setDownloadDir(rootB).ok && dl.downloadDir() === rootB, 'the download folder is a setting');
    const two = ggufBytes('two-Q4.gguf', 60_000);
    stubs.addRepo('pub/two-GGUF', [{ path: 'two-Q4.gguf', data: two }]);
    job = await run('pub/two-GGUF', ['two-Q4.gguf']);
    assert(job.state === 'done' && fs.readFileSync(path.join(rootB, 'pub', 'two-GGUF', 'two-Q4.gguf')).equals(two), 'the next download lands in the chosen folder');
    models.setModelDirs([rootA]);
    assert(dl.downloadDir() === rootA, 'a chosen folder that left the scan falls back to the first one');
    ok('where downloads go is a setting among the scanned folders');

    // ================================== an n-gram repo (3.3.2)
    // ISTA-DASLab's and Abiray's layout: each quant is part 1 of 2 at the repo
    // root, the n-gram table (part 2) ships once, in ngram/, in two
    // precisions. 3.3.1 refused every part 1 ("the repo is missing parts") and
    // offered only the tables — which left a user with two
    // tables and no model.
    const splitBuf = (name, opts) => fs.readFileSync(makeTestGguf(path.join(dir, 'gguf-src', name), opts));
    const samePathT = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const p1o = (bytes, pleWidth = 128) => ({
      arch: 'qwen4exp', split: { no: 0, count: 2, tensorsCount: 3 }, pleWidth,
      tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes }, { name: 'output.weight', dims: [64, 64], type: 8, bytes }],
    });
    const tbo = (type, bytes, width = 128) => ({
      arch: null, split: { no: 1, count: 2, tensorsCount: 3 }, padBytes: 0,
      tensors: [{ name: 'per_layer_token_embd.weight', dims: [width, 512], type, bytes }],
    });
    const iq3 = splitBuf('Q-IQ3_S-00001-of-00002.gguf', p1o(96_000));
    const iq2 = splitBuf('Q-IQ2_S-00001-of-00002.gguf', p1o(64_000));
    const tq8 = splitBuf('q-ngram-Q8_0.gguf', tbo(8, 139_264));
    const tiq4 = splitBuf('q-ngram-IQ4_NL.gguf', tbo(20, 73_728));
    const NG = 'abi/q4-ngram-GGUF';
    stubs.addRepo(NG, [
      { path: 'Q-IQ3_S-00001-of-00002.gguf', data: iq3 }, { path: 'Q-IQ2_S-00001-of-00002.gguf', data: iq2 },
      { path: 'ngram/q-ngram-Q8_0.gguf', data: tq8 }, { path: 'ngram/q-ngram-IQ4_NL.gguf', data: tiq4 },
      { path: 'mmproj-q.gguf', data: ggufBytes('mmproj-q.gguf', 20_000) },
    ]);
    const peeks = () => stubs.log.cdn.filter((x) => x.range === 'bytes=0-65535');
    const peeks0 = peeks().length;
    let ng = await dl.listRepo(NG);
    const newPeeks = peeks().slice(peeks0); // this one listing's peeks
    const ngBy = Object.fromEntries(ng.groups.map((x) => [x.key, x]));
    const gIQ3 = ngBy['Q-IQ3_S.gguf'];
    assert(ng.ok && gIQ3 && gIQ3.kind === 'model' && gIQ3.complete === false && gIQ3.pairable === true && gIQ3.missingFileNo === 2, `part 1 is offered with a table: ${JSON.stringify(gIQ3)}`);
    assert(gIQ3.tables.filter((t) => t.source === 'repo').map((t) => t.precision).sort().join() === 'IQ4_NL,Q8_0', `both repo tables: ${JSON.stringify(gIQ3.tables)}`);
    // The default table follows the PC's RAM (2026-12-07):
    // over 32 GB the Q8_0 table (better answers), otherwise the smallest. The
    // gate pins the RAM through the seam; the real reading is os.totalmem().
    const GiB = 1024 ** 3;
    const spl = require('../src/main/split-parts');
    assert(gIQ3.defaultTable && gIQ3.defaultTable.source === 'repo' && gIQ3.recommendReason, `a default table, with why: ${JSON.stringify(gIQ3)}`);
    spl.configure({ totalRamBytes: () => 64 * GiB });
    let g64 = (await dl.listRepo(NG)).groups.find((x) => x.key === 'Q-IQ3_S.gguf');
    assert(g64.defaultTable.key === 'ngram/q-ngram-Q8_0.gguf' && /64 GB/.test(g64.recommendReason) && /Q8_0/.test(g64.recommendReason), `64 GB of RAM -> the Q8_0 table: ${JSON.stringify([g64.defaultTable, g64.recommendReason])}`);
    spl.configure({ totalRamBytes: () => 31.7 * GiB });
    const g32 = (await dl.listRepo(NG)).groups.find((x) => x.key === 'Q-IQ3_S.gguf');
    assert(g32.defaultTable.key === 'ngram/q-ngram-IQ4_NL.gguf' && /IQ4_NL/.test(g32.recommendReason), `a "32 GB" PC (31.7 visible) -> the smaller table: ${JSON.stringify([g32.defaultTable, g32.recommendReason])}`);
    spl.configure({ totalRamBytes: () => 64 * GiB });
    assert(ngBy['ngram/q-ngram-Q8_0.gguf'].kind === 'table' && ngBy['ngram/q-ngram-IQ4_NL.gguf'].kind === 'table' && ngBy['ngram/q-ngram-Q8_0.gguf'].precision === 'Q8_0', 'the tables are marked as tables, not models');
    assert(ngBy['mmproj-q.gguf'].kind === 'mmproj', 'the projector stays a projector');
    assert(newPeeks.length === 2 && newPeeks.every((x) => /\/ngram\//.test(x.key)), `exactly the two ngram files were peeked, 64 KB each: ${JSON.stringify(newPeeks)}`);

    // Download IQ3_S with the Q8_0 table: part 1 and the table, then the link.
    job = await (async () => {
      const r = await dl.startDownload({ repo: NG, keys: ['Q-IQ3_S.gguf'], tables: { 'Q-IQ3_S.gguf': { source: 'repo', key: 'ngram/q-ngram-Q8_0.gguf' } } });
      assert(r.ok, `start IQ3_S + Q8_0: ${JSON.stringify(r)}`);
      await dl.idle();
      return jobOf(r.job.id);
    })();
    const ngDir = path.join(rootA, 'abi', 'q4-ngram-GGUF');
    const iq3P1 = path.join(ngDir, 'Q-IQ3_S-00001-of-00002.gguf');
    const iq3P2 = path.join(ngDir, 'Q-IQ3_S-00002-of-00002.gguf');
    const q8OnDisk = path.join(ngDir, 'ngram', 'q-ngram-Q8_0.gguf');
    assert(job.state === 'done', `IQ3_S + table: ${job.state} ${job.error}`);
    assert(fs.readFileSync(iq3P1).equals(iq3) && fs.readFileSync(q8OnDisk).equals(tq8), 'part 1 and the table hold the bytes served');
    assert(fs.statSync(iq3P2, { bigint: true }).ino === fs.statSync(q8OnDisk, { bigint: true }).ino, 'part 2 is a hard link to the table');
    assert(models.listModels().find((r) => r.path === iq3P1).missingParts.length === 0, 'the model is listed whole');
    ng = await dl.listRepo(NG);
    assert(ng.groups.find((x) => x.key === 'Q-IQ3_S.gguf').onDisk === 'yes', 'the listing says it is on disk');

    // IQ2_S: the Q8_0 table is on disk now — it is the default, and nothing of it is fetched again.
    const gIQ2 = ng.groups.find((x) => x.key === 'Q-IQ2_S.gguf');
    assert(gIQ2.defaultTable && gIQ2.defaultTable.source === 'disk' && samePathT(gIQ2.defaultTable.path, q8OnDisk), `the Q8_0 table on disk is the default (no download): ${JSON.stringify(gIQ2.defaultTable)}`);
    spl.configure({ totalRamBytes: () => 16 * GiB });
    g64 = (await dl.listRepo(NG)).groups.find((x) => x.key === 'Q-IQ2_S.gguf');
    assert(g64.defaultTable.source === 'repo' && g64.defaultTable.key === 'ngram/q-ngram-IQ4_NL.gguf', `on 16 GB the smaller table wins even over a Q8_0 on disk: ${JSON.stringify(g64.defaultTable)}`);
    spl.configure({ totalRamBytes: () => 64 * GiB });
    const tableFetches = () => stubs.cdnHits(`${NG}/ngram/q-ngram-Q8_0.gguf`).filter((x) => x.range !== 'bytes=0-65535').length;
    const fetched0 = tableFetches();
    let r2 = await dl.startDownload({ repo: NG, keys: ['Q-IQ2_S.gguf'], tables: { 'Q-IQ2_S.gguf': gIQ2.defaultTable } });
    assert(r2.ok, `start IQ2_S on the disk table: ${JSON.stringify(r2)}`);
    await dl.idle();
    job = jobOf(r2.job.id);
    const iq2P2 = path.join(ngDir, 'Q-IQ2_S-00002-of-00002.gguf');
    assert(job.state === 'done' && tableFetches() === fetched0 && job.bytesTotal === iq2.length, `only part 1 was fetched: ${job.state} ${job.error} ${job.bytesTotal}`);
    assert(fs.statSync(iq2P2, { bigint: true }).ino === fs.statSync(q8OnDisk, { bigint: true }).ino && fs.statSync(q8OnDisk).nlink === 3, 'three names, one table');

    // A table that does not fit: width 256 against a part 1 of 128. Checked
    // on disk after the hashes, before any name is placed.
    stubs.addRepo('abi/wide-GGUF', [
      { path: 'W-00001-of-00002.gguf', data: splitBuf('W-00001-of-00002.gguf', p1o(8192)) },
      { path: 'ngram/w-ngram.gguf', data: splitBuf('w-ngram.gguf', tbo(8, 139_264, 256)) },
    ]);
    const noTable = await dl.startDownload({ repo: 'abi/wide-GGUF', keys: ['W.gguf'] });
    assert(noTable.ok === false && noTable.reason === 'incomplete-set' && /pick/.test(noTable.detail), `a part 1 with no table picked is refused: ${JSON.stringify(noTable)}`);
    r2 = await dl.startDownload({ repo: 'abi/wide-GGUF', keys: ['W.gguf'], tables: { 'W.gguf': { source: 'repo', key: 'ngram/w-ngram.gguf' } } });
    assert(r2.ok, `start the misfit: ${JSON.stringify(r2)}`);
    await dl.idle();
    job = jobOf(r2.job.id);
    const wDir = path.join(rootA, 'abi', 'wide-GGUF');
    assert(job.state === 'failed' && /width/.test(job.error), `a table that does not fit fails the job, with the reason: ${job.state} ${job.error}`);
    assert(!exists(path.join(wDir, 'W-00001-of-00002.gguf')) && !exists(path.join(wDir, 'W-00002-of-00002.gguf')) && !exists(path.join(wDir, 'ngram', 'w-ngram.gguf')), 'no name is placed');
    assert(exists(path.join(wDir, `W-00001-of-00002.gguf${dl.PART}`)) && exists(path.join(wDir, 'ngram', `w-ngram.gguf${dl.PART}`)), 'the checked files wait as .part files');
    assert(dl.dismissDownload(job.id).ok, 'clear the misfit');

    // a vanished on-disk table fails the job (Review Focus 3)
    const looseTable = path.join(rootA, 'loose-tables', 'spare-Q8_0.gguf');
    fs.mkdirSync(path.dirname(looseTable), { recursive: true });
    fs.writeFileSync(looseTable, tq8);
    stubs.addRepo('abi/slow-GGUF', [
      { path: 'S-00001-of-00002.gguf', data: splitBuf('S-00001-of-00002.gguf', p1o(600_000)), slow: true },
      { path: 'ngram/s-ngram-Q8_0.gguf', data: tq8 },
    ]);
    const slowGroup = (await dl.listRepo('abi/slow-GGUF')).groups.find((x) => x.key === 'S.gguf');
    const spare = slowGroup.tables.find((t) => t.source === 'disk' && samePathT(t.path, looseTable));
    assert(spare && spare.sameVolume, `a same-shaped table elsewhere on the drive is offered: ${JSON.stringify(slowGroup.tables)}`);
    r2 = await dl.startDownload({ repo: 'abi/slow-GGUF', keys: ['S.gguf'], tables: { 'S.gguf': { source: 'disk', path: looseTable } } });
    assert(r2.ok, `start on the spare table: ${JSON.stringify(r2)}`);
    await waitFor(() => jobOf(r2.job.id).bytesDone > 50_000, 8000, 'the slow part 1 to get going');
    fs.rmSync(looseTable);
    await dl.idle();
    job = jobOf(r2.job.id);
    assert(job.state === 'failed' && job.error.includes('spare-Q8_0.gguf'), `a vanished table fails the job, named: ${job.state} ${job.error}`);
    assert(!exists(path.join(rootA, 'abi', 'slow-GGUF', 'S-00001-of-00002.gguf')) && !exists(path.join(rootA, 'abi', 'slow-GGUF', 'S-00002-of-00002.gguf')), 'nothing is placed');
    assert(dl.dismissDownload(job.id).ok, 'clear it');

    const half = await dl.startDownload({ repo: 'pub/half-GGUF', keys: ['half.gguf'] });
    assert(half.reason === 'incomplete-set' && /ships no part 2/.test(half.detail), `a repo with no table says so: ${JSON.stringify(half)}`);
    const peeksBefore = peeks().length;
    await dl.listRepo('pub/plain-GGUF');
    assert(peeks().length === peeksBefore, 'a listing with no incomplete part 1 makes no range request');
    spl.configure({ totalRamBytes: null });
    ok('n-gram repo: each part 1 is offered with a table (the repo\'s or one on disk); placed whole, part 2 as a hard link, after a header check; a misfit or a vanished table places nothing');

    // ===================================================== pair (3.3.2)
    // Qwen4's part 2 is an n-gram table some repos ship once, in ngram/, for
    // the user to place beside the part 1 they chose. Sindri pairs them with a
    // hard link: one copy of the bytes however many quants use it.
    const sp = require('../src/main/split-parts');
    const gm = require('../src/main/gguf-meta');
    const libPair = path.join(dir, 'lib-pair');
    const LP = (...segs) => path.join(libPair, ...segs);
    const part1Opts = (count = 2, tensorsCount = 3) => ({
      arch: 'qwen4exp', split: { no: 0, count, tensorsCount }, pleWidth: 128,
      tensors: [{ name: 'blk.0.w', dims: [64, 64], type: 8, bytes: 4096 }, { name: 'output.weight', dims: [64, 64], type: 8, bytes: 4096 }],
    });
    const tableOpts = (type, bytes, width = 128, no = 1, count = 2, tensorsCount = 3) => ({
      arch: null, split: { no, count, tensorsCount }, padBytes: 0,
      tensors: [{ name: 'per_layer_token_embd.weight', dims: [width, 512], type, bytes }],
    });
    const q4p1 = makeTestGguf(LP('pubA', 'q4-GGUF', 'q4-00001-of-00002.gguf'), part1Opts());
    const tQ8 = makeTestGguf(LP('pubA', 'q4-GGUF', 'ngram', 't-Q8_0.gguf'), tableOpts(8, 69632));
    const tIQ4 = makeTestGguf(LP('pubA', 'q4-GGUF', 'ngram', 't-IQ4_NL.gguf'), tableOpts(20, 36864));
    const tWide = makeTestGguf(LP('pubB', 'other', 'wide-table.gguf'), tableOpts(8, 139264, 256));
    const bigP1 = makeTestGguf(LP('pubC', 'big', 'b-00001-of-00003.gguf'), part1Opts(3, 4));
    models.setModelDirs([libPair]);
    models.scanModels();

    const f1 = gm.readPartFacts(q4p1);
    const fWide = gm.readPartFacts(tWide);
    const fTable = gm.readPartFacts(tQ8);
    let fit = sp.fits(f1, fWide, 2);
    assert(fit.ok === false && /width/.test(fit.reason), `a table of another width does not fit: ${JSON.stringify(fit)}`);
    fit = sp.fits(gm.readPartFacts(bigP1), fTable, 3);
    assert(fit.ok === false && /part 2.*part 3/.test(fit.reason), `fits checks which part: ${JSON.stringify(fit)}`);
    assert(sp.fits(f1, fTable, 2).ok === true, 'the repo\'s own table fits');
    // Review finding (2026-12-07): a 3-part model whose part 2 is on disk and
    // part 3 is missing, offered a "part 2" file — the refusal must say which
    // part is missing, never "delete the part you have".
    makeTestGguf(LP('pubC', 'big', 'b-00002-of-00003.gguf'), tableOpts(8, 69632, 128, 1, 3, 4));
    const otherPart2 = makeTestGguf(LP('pubC', 'spare', 'p2-of-3.gguf'), tableOpts(8, 69632, 128, 1, 3, 4));
    const wrongPart = sp.pair(bigP1, otherPart2);
    assert(wrongPart.ok === false && wrongPart.reason === 'no-fit' && /part 2; part 3 is the one missing/.test(wrongPart.detail) && !/delete/.test(wrongPart.detail),
      `the refusal names the missing part: ${JSON.stringify(wrongPart)}`);
    assert(sp.partName(q4p1, 2) === LP('pubA', 'q4-GGUF', 'q4-00002-of-00002.gguf'), 'partName');

    let cands = sp.pairCandidates(q4p1);
    const candBy = Object.fromEntries((cands.candidates || []).map((c) => [path.basename(c.path), c]));
    assert(cands.ok && cands.missingFileNo === 2, `candidates: ${JSON.stringify(cands)}`);
    assert(candBy['t-Q8_0.gguf'] && candBy['t-Q8_0.gguf'].fit.ok && candBy['t-Q8_0.gguf'].precision === 'Q8_0' && candBy['t-Q8_0.gguf'].sameVolume, 'the Q8_0 table is offered');
    assert(candBy['t-IQ4_NL.gguf'] && candBy['t-IQ4_NL.gguf'].fit.ok && candBy['t-IQ4_NL.gguf'].precision === 'IQ4_NL', 'the IQ4_NL table is offered');
    assert(candBy['wide-table.gguf'] && candBy['wide-table.gguf'].fit.ok === false && /width/.test(candBy['wide-table.gguf'].fit.reason), 'the wide table is shown, with why it does not fit');
    // Pair recommends by the PC's RAM too: over 32 GB the Q8_0, else the smallest.
    sp.configure({ totalRamBytes: () => 64 * 1024 ** 3 });
    let rec = sp.pairCandidates(q4p1);
    assert(rec.candidates[0].recommended === true && rec.candidates[0].precision === 'Q8_0' && rec.candidates.filter((c) => c.recommended).length === 1 && /Q8_0/.test(rec.recommendReason),
      `Pair recommends Q8_0 on 64 GB: ${JSON.stringify(rec.candidates.map((c) => [c.precision, c.recommended]))} ${rec.recommendReason}`);
    sp.configure({ totalRamBytes: () => 16 * 1024 ** 3 });
    rec = sp.pairCandidates(q4p1);
    assert(rec.candidates[0].recommended === true && rec.candidates[0].precision === 'IQ4_NL' && /IQ4_NL/.test(rec.recommendReason), `and IQ4_NL on 16 GB: ${JSON.stringify(rec.candidates.map((c) => [c.precision, c.recommended]))}`);
    sp.configure({ totalRamBytes: null });

    let pr = sp.pair(q4p1, tQ8);
    const q4p2 = LP('pubA', 'q4-GGUF', 'q4-00002-of-00002.gguf');
    assert(pr.ok && pr.linked === q4p2 && exists(q4p2), `pair: ${JSON.stringify(pr)}`);
    const sA = fs.statSync(q4p2, { bigint: true });
    const sB = fs.statSync(tQ8, { bigint: true });
    assert(sA.ino === sB.ino && sA.dev === sB.dev && sB.nlink === 2n, 'the part-2 name is a hard link to the table: one copy of the bytes');
    assert(gm.getModelMeta(q4p1).missingParts.length === 0, 'the model is whole after the pair');
    assert(sp.pairCandidates(q4p1).ok === false && sp.pairCandidates(q4p1).reason === 'nothing-missing', 'a whole model has nothing to pair');

    const tables = sp.findTables([libPair]);
    const q8Entry = tables.find((t) => t.names.some((n) => n === tQ8));
    assert(q8Entry && q8Entry.names.length === 2 && q8Entry.usedBy.length === 1 && q8Entry.usedBy[0] === q4p1, `findTables dedupes the linked pair: ${JSON.stringify(tables.map((t) => ({ names: t.names, usedBy: t.usedBy })))}`);
    assert(tables.filter((t) => t.facts.splitCount === 2).length === 3, `three distinct 2-part tables on disk (Q8_0, IQ4_NL, wide): ${tables.length}`);

    fs.rmSync(q4p2);
    fs.writeFileSync(q4p2, 'other bytes');
    pr = sp.pair(q4p1, tIQ4);
    assert(pr.ok === false && pr.reason === 'dest-exists' && fs.readFileSync(q4p2, 'utf8') === 'other bytes', `pair refuses a taken name: ${JSON.stringify(pr)}`);
    fs.rmSync(q4p2);

    sp.configure({ volumeOf: (p) => (p.includes(`${path.sep}pubB${path.sep}`) ? 2 : 1) });
    try {
      const wideTwin = makeTestGguf(LP('pubB', 'other', 'twin-table.gguf'), tableOpts(8, 69632));
      pr = sp.pair(q4p1, wideTwin);
      assert(pr.ok === false && pr.reason === 'other-volume' && !exists(q4p2), `another drive is refused: ${JSON.stringify(pr)}`);
      cands = sp.pairCandidates(q4p1);
      assert(cands.candidates.find((c) => c.path === wideTwin).sameVolume === false, 'and shown as on another drive');
    } finally {
      sp.configure({ volumeOf: null });
    }
    pr = sp.pair(q4p1, tIQ4);
    assert(pr.ok && fs.statSync(q4p2, { bigint: true }).ino === fs.statSync(tIQ4, { bigint: true }).ino, 'pairing with the other table works the same way');
    ok('pair: a fitting table is hard-linked as part 2 (one copy of the bytes); a misfit, a taken name and another drive are refused with the reason');

    // ============================================ not listed (3.3.2)
    // The scan used to drop a GGUF that is not a model without a word — two
    // Qwen4 tables were in the folder and nothing said why they were not listed.
    fs.rmSync(q4p2); // undo the pair: q4 is missing its part 2 again
    makeTestGguf(LP('pubM', 'imx-GGUF', 'model.imatrix.gguf'), { generalType: 'imatrix', arch: null });
    fs.writeFileSync(LP('broken.gguf'), Buffer.alloc(50, 7));
    // An orphan part with its shard name (the README's rename done before the
    // quant arrives, or a part 1 deleted in Explorer): it must read as the
    // table it is — never as "unreadable … damaged" beside a delete button.
    const orphan = makeTestGguf(LP('pubO', 'orphan-GGUF', 'o-00002-of-00002.gguf'), tableOpts(8, 69632));
    let rows = models.scanModels();
    let q4row = rows.find((r) => r.path === q4p1);
    assert(q4row && !q4row.hidden && q4row.splitCount === 2 && q4row.missingParts.join() === '2', `a split model missing its part 2 is listed and flagged: ${JSON.stringify(q4row)}`);
    let nl = models.listNotListed();
    const nlBy = Object.fromEntries(nl.map((x) => [path.basename(x.path), x]));
    assert(nlBy['t-IQ4_NL.gguf'] && nlBy['t-IQ4_NL.gguf'].kind === 'ngram-table' && /part 2 of 2/.test(nlBy['t-IQ4_NL.gguf'].reason), `a table is named as such: ${JSON.stringify(nlBy['t-IQ4_NL.gguf'])}`);
    assert(nlBy['model.imatrix.gguf'] && nlBy['model.imatrix.gguf'].kind === 'imatrix' && nlBy['model.imatrix.gguf'].reason, 'an imatrix file is named');
    assert(nlBy['o-00002-of-00002.gguf'] && nlBy['o-00002-of-00002.gguf'].kind === 'ngram-table' && /part 2 of 2/.test(nlBy['o-00002-of-00002.gguf'].reason),
      `an orphan shard-named part reads as the table it is: ${JSON.stringify(nlBy['o-00002-of-00002.gguf'])}`);
    assert(sp.findTables([libPair]).some((t) => t.names.includes(orphan)), 'and Pair can offer it');
    // An unreadable GGUF stays LISTED, as "metadata unreadable" (the scan's
    // rule since 2026-08-22: a damaged download is shown, not dropped) — so it
    // is not in this list, and it has not vanished either.
    assert(!nlBy['broken.gguf'] && rows.some((r) => r.path === LP('broken.gguf') && r.meta === null), 'an unreadable file is listed as metadata unreadable, not skipped');
    assert(nl.every((x) => x.reason && x.size >= 0) && !nl.some((x) => x.path === q4p1), 'every entry has a reason; listed models are not in it');
    assert(nlBy['t-IQ4_NL.gguf'].freesBytes === nlBy['t-IQ4_NL.gguf'].size && nlBy['t-IQ4_NL.gguf'].usedBy.length === 0, 'an unused table would free its size');

    assert(sp.pair(q4p1, tIQ4).ok, 're-pair q4 with the IQ4_NL table');
    const q4bP1 = makeTestGguf(LP('pubA', 'q4b-GGUF', 'q4b-00001-of-00002.gguf'), part1Opts());
    models.scanModels();
    assert(sp.pair(q4bP1, tIQ4).ok, 'a second model shares the same table');
    rows = models.listModels(); // no rescan: part facts are derived fresh
    q4row = rows.find((r) => r.path === q4p1);
    const q4bRow = rows.find((r) => r.path === q4bP1);
    assert(q4row.missingParts.length === 0 && q4bRow.missingParts.length === 0 && q4bRow.meta.shardCount === 2, `fresh without a rescan: ${JSON.stringify({ q4: q4row.missingParts, q4b: q4bRow.missingParts })}`);
    assert(q4row.ngramTableBytes === 36864, `the n-gram bytes are the table's: ${q4row.ngramTableBytes}`);
    nl = models.listNotListed();
    const iq4 = nl.find((x) => x.path === tIQ4);
    assert(iq4 && iq4.usedBy.map((u) => u.path).sort().join() === [q4p1, q4bP1].sort().join() && iq4.freesBytes === 0, `a linked table names its users and frees nothing: ${JSON.stringify(iq4)}`);

    const seen = new Set();
    let unique = 0;
    for (const r of models.listModels()) {
      for (let i = 1; i <= (r.splitCount || 1); i++) {
        const p = (r.splitCount || 1) > 1 ? sp.partName(r.path, i) : r.path;
        if (!exists(p)) continue;
        const st = fs.statSync(p, { bigint: true });
        const id = `${st.dev}:${st.ino}`;
        if (seen.has(id)) continue;
        seen.add(id);
        unique += Number(st.size);
      }
    }
    const summed = models.listModels().reduce((n, r) => n + (r.meta ? r.meta.sizeBytes : 0), 0);
    const summary = models.librarySummary();
    assert(summary.modelBytes === unique && unique < summed, `the library total counts a shared table once: ${summary.modelBytes} vs unique ${unique}, naive ${summed}`);
    assert(summary.notListed === models.listNotListed().length, 'the summary counts the files not listed');
    ok('not listed: every GGUF the scan skips is named with its reason; split models carry fresh part facts; shared bytes are counted once');

    // ======================================== delete shared (3.3.2)
    // legHandRenamed: a user placed a table the repo's README's way — renamed to
    // part 2, one name, no ngram/ copy. It is still a table: offered to the
    // other quant, and deleting the first model keeps the bytes the second uses.
    const dquiet = { residents: [], busy: null };
    // Delete the way the page does: plan, then apply with what the plan listed.
    // Apply refuses a delete nobody was shown (B1, 3.5.2).
    const shown = (pl) => (pl.ok
      ? { confirmedFiles: [...pl.files, ...pl.extras].map((f) => f.path), confirmedProfiles: pl.profiles.map((x) => x.id) }
      : {});
    const del = (p, extra = {}, opts = dquiet) => models.applyRemove({ path: p, ...shown(models.planRemove(p, opts)), ...extra }, opts);
    let dplan;
    let dout;
    makeTestGguf(path.join(dir, 'outside', 'stray-Q4.gguf'));
    const hP1 = makeTestGguf(LP('pubD', 'hand', 'h-00001-of-00002.gguf'), part1Opts());
    const hP2 = makeTestGguf(LP('pubD', 'hand', 'h-00002-of-00002.gguf'), tableOpts(8, 69632));
    const h2P1 = makeTestGguf(LP('pubD', 'hand2', 'h2-00001-of-00002.gguf'), part1Opts());
    models.scanModels();
    assert(models.listModels().find((r) => r.path === hP1).missingParts.length === 0, 'a hand-renamed part 2 makes its model whole');
    const handCand = sp.pairCandidates(h2P1).candidates.find((c) => c.names.includes(hP2));
    assert(handCand && handCand.fit.ok, `the hand-renamed table is offered to the other quant: ${JSON.stringify(sp.pairCandidates(h2P1).candidates.map((c) => c.path))}`);
    assert(sp.pair(h2P1, hP2).ok, 'and pairs with it');
    const h2P2 = sp.partName(h2P1, 2);
    dplan = models.planRemove(hP1, dquiet);
    const p2Entry = dplan.ok && dplan.files.find((f) => f.path === hP2);
    assert(p2Entry && p2Entry.freed === false && p2Entry.nlink === 2 && dplan.files.find((f) => f.path === hP1).freed === true, `a shared part is deleted by name only: ${JSON.stringify(dplan.files)}`);
    assert(dplan.kept.some((k) => k.path === hP2 && /its bytes stay/.test(k.why) && k.why.includes(path.basename(h2P2))), `the confirm says whose bytes stay: ${JSON.stringify(dplan.kept)}`);
    assert(dplan.totalBytes === fs.statSync(hP1).size, `only part 1 is freed: ${dplan.totalBytes} vs ${fs.statSync(hP1).size}`);
    dout = del(hP1);
    assert(dout.ok && dout.freedBytes === fs.statSync(h2P1).size && !exists(hP1) && !exists(hP2), `delete h: ${JSON.stringify(dout)}`);
    assert(gm.readPartFacts(h2P2) && gm.readPartFacts(h2P2).ngram, 'the other model\'s part 2 still reads');
    assert(models.listModels().find((r) => r.path === h2P1).missingParts.length === 0, 'and that model is still whole');

    // A table under ngram/ that two models still link to: deleting it is a
    // plan of its own, and it frees nothing.
    dplan = models.planRemove(tIQ4, dquiet);
    assert(dplan.ok && dplan.kind === 'file' && dplan.profiles.length === 0 && dplan.totalBytes === 0, `deleting a still-linked table frees nothing: ${JSON.stringify(dplan)}`);
    assert(/q4-00002-of-00002/.test(dplan.kept[0].why), `and says who still has it: ${JSON.stringify(dplan.kept)}`);
    const looseQ8 = models.planRemove(tQ8, dquiet);
    assert(looseQ8.ok && looseQ8.kind === 'file' && looseQ8.totalBytes === fs.statSync(tQ8).size, 'an unused table frees its size');
    dout = del(tQ8);
    assert(dout.ok && !exists(tQ8) && dout.freedBytes === looseQ8.totalBytes, `an unused table is deleted: ${JSON.stringify(dout)}`);
    assert(models.planRemove(path.join(dir, 'outside', 'stray-Q4.gguf'), dquiet).reason === 'unknown-model', 'a file outside the scanned folders is still refused');
    ok('delete shared: a hard-linked part is deleted by name and its bytes stay for the other model; a table not listed can be deleted on its own plan; freed counts only what is freed');

    // ============================================================== delete
    const lib = path.join(dir, 'lib-delete');
    const P = (...segs) => path.join(lib, ...segs);
    makeTestGguf(P('pubA', 'repo1', 'alpha-Q4.gguf'));
    makeTestGguf(P('pubA', 'repo1', 'mmproj-alpha-F16.gguf'));
    fs.writeFileSync(P('pubA', 'repo1', 'config.json'), '{}');
    makeTestGguf(P('pubA', 'repo2', 'beta-00001-of-00002.gguf'));
    fs.writeFileSync(P('pubA', 'repo2', 'beta-00002-of-00002.gguf'), Buffer.alloc(5000, 1));
    makeTestGguf(P('pubA', 'repo2', 'beta-Q8.gguf'));
    makeTestGguf(P('pubA', 'repo2', 'mmproj-beta.gguf'));
    makeTestGguf(P('pubB', 'assist', 'gamma-assistant.gguf'), { layers: 4 });
    makeTestGguf(P('loose-Q4.gguf'));
    makeTestGguf(P('pubC', 'solo', 'solo-Q4.gguf'));
    makeTestGguf(P('pubC', 'solo', 'mmproj-solo.gguf'));
    makeTestGguf(P('pubC', 'desk', 'desk-Q4.gguf'));
    makeTestGguf(P('pubC', 'desk', 'mmproj-desk.gguf'));
    fs.writeFileSync(P('pubC', 'desk', 'notes.txt'), 'three weeks of prompt notes');
    fs.writeFileSync(P('pubC', 'desk', 'results.csv'), 'run,tok_s\n1,61.8\n');
    makeTestGguf(P('pubC', 'sub', 'sub-Q4.gguf'));
    makeTestGguf(P('pubC', 'sub', 'mmproj-sub.gguf'));
    fs.mkdirSync(P('pubC', 'sub', 'data'), { recursive: true });
    fs.writeFileSync(P('pubC', 'sub', 'data', 'x.txt'), 'x');
    makeTestGguf(path.join(dir, 'outside', 'stray-Q4.gguf'));
    models.setModelDirs([lib]);
    const scanned = models.scanModels();
    assert(scanned.length === 8, `scan found ${scanned.length} models (alpha, beta, beta-Q8, gamma, loose, solo, desk, sub): ${scanned.map((m) => m.name)}`);

    const mk = async (name, args) => (await profiles.saveProfile({ name, buildId: null, args })).id;
    const p1 = await mk('P1 alpha', { '--model': P('pubA', 'repo1', 'alpha-Q4.gguf'), '--mmproj': P('pubA', 'repo1', 'mmproj-alpha-F16.gguf') });
    const p2 = await mk('P2 beta', { '--model': P('pubA', 'repo2', 'beta-00001-of-00002.gguf') });
    const p3 = await mk('P3 beta-Q8', {
      '--model': P('pubA', 'repo2', 'beta-Q8.gguf'), '--model-draft': P('pubB', 'assist', 'gamma-assistant.gguf'),
      '--mmproj': P('pubA', 'repo1', 'mmproj-alpha-F16.gguf'),
    });
    const quiet = { residents: [], busy: null };

    // plans (read-only)
    let plan = models.planRemove(P('pubA', 'repo2', 'beta-00002-of-00002.gguf'), quiet);
    assert(plan.ok && plan.path === P('pubA', 'repo2', 'beta-00001-of-00002.gguf') && plan.files.length === 2, `any shard names the whole model: ${JSON.stringify(plan)}`);
    assert(plan.removeFolder === false && plan.extras.length === 0, 'another model shares the folder: nothing else is touched');
    assert(plan.profiles.length === 1 && plan.profiles[0].id === p2 && plan.draftUsers.length === 0, 'the plan names the profile that launches it');

    plan = models.planRemove(P('pubA', 'repo1', 'alpha-Q4.gguf'), quiet);
    assert(plan.ok && plan.removeFolder === false && plan.extras.length === 0 && plan.kept.some((k) => /mmproj-alpha/.test(k.path) && /P3 beta-Q8/.test(k.why)),
      `an mmproj another model's profile uses is kept, with the reason: ${JSON.stringify(plan.kept)}`);
    await profiles.saveProfile({ id: p3, name: 'P3 beta-Q8', buildId: null, args: { '--model': P('pubA', 'repo2', 'beta-Q8.gguf'), '--model-draft': P('pubB', 'assist', 'gamma-assistant.gguf') } });
    plan = models.planRemove(P('pubA', 'repo1', 'alpha-Q4.gguf'), quiet);
    assert(plan.extras.map((x) => path.basename(x.path)).join() === 'mmproj-alpha-F16.gguf',
      `a folder's last model takes its projector with it and nothing else: ${JSON.stringify(plan.extras)}`);
    assert(plan.removeFolder === false && plan.left.join('|') === 'config.json',
      `a file that is not a model's stays, and the folder with it: removeFolder ${plan.removeFolder}, left ${JSON.stringify(plan.left)}`);
    assert(plan.totalBytes === [...plan.files, ...plan.extras].reduce((n, f) => n + f.size, 0) && plan.totalBytes > 0, 'the total is what will be freed');

    plan = models.planRemove(P('pubC', 'solo', 'solo-Q4.gguf'), quiet);
    assert(plan.removeFolder === true && plan.extras.map((x) => path.basename(x.path)).join() === 'mmproj-solo.gguf' && plan.left.length === 0,
      `a folder that holds only the model and its projector goes with them: ${JSON.stringify(plan)}`);
    plan = models.planRemove(P('pubC', 'desk', 'desk-Q4.gguf'), quiet);
    assert(plan.extras.map((x) => path.basename(x.path)).join() === 'mmproj-desk.gguf' && plan.left.join('|') === 'notes.txt|results.csv' && plan.removeFolder === false,
      `beside someone's notes: the projector leaves, the notes are named as staying: ${JSON.stringify({ extras: plan.extras, left: plan.left, removeFolder: plan.removeFolder })}`);
    plan = models.planRemove(P('pubC', 'sub', 'sub-Q4.gguf'), quiet);
    assert(plan.extras.length === 0 && plan.left.join('|') === 'data\\|mmproj-sub.gguf' && plan.removeFolder === false,
      `beside a subfolder nothing but the model leaves: ${JSON.stringify({ extras: plan.extras, left: plan.left })}`);
    plan = models.planRemove(P('loose-Q4.gguf'), quiet);
    assert(plan.left.length === 0, 'a model in the scan root says nothing about the rest of the root');

    plan = models.planRemove(P('pubB', 'assist', 'gamma-assistant.gguf'), quiet);
    assert(plan.ok && plan.profiles.length === 0 && plan.draftUsers.length === 1 && plan.draftUsers[0].id === p3, 'a model used as a drafter names the profiles that draft with it');

    plan = models.planRemove(P('loose-Q4.gguf'), quiet);
    assert(plan.ok && plan.removeFolder === false && plan.files.length === 1, 'a model sitting in the scan root never takes the root with it');

    assert(models.planRemove(path.join(dir, 'outside', 'stray-Q4.gguf'), quiet).reason === 'unknown-model', 'a file the scan does not list is refused');
    assert(models.planRemove(P('pubA', 'repo1', 'config.json'), quiet).reason === 'unknown-model', 'so is a file that is not a model');
    assert(models.planRemove('', quiet).ok === false, 'no path, no plan');

    // refusals
    plan = models.planRemove(P('pubA', 'repo1', 'alpha-Q4.gguf'), { residents: [{ profileId: p1, profileName: 'P1 alpha', state: 'running' }], busy: null });
    assert(plan.blockedBy.length === 1 && /P1 alpha is loaded/.test(plan.blockedBy[0]), `loaded: ${JSON.stringify(plan.blockedBy)}`);
    let out = models.applyRemove({ path: P('pubA', 'repo1', 'alpha-Q4.gguf') }, { residents: [{ profileId: p1, profileName: 'P1 alpha', state: 'running' }], busy: null });
    assert(out.ok === false && out.reason === 'in-use' && exists(P('pubA', 'repo1', 'alpha-Q4.gguf')), 'a loaded model is not deleted');
    out = models.applyRemove({ path: P('pubB', 'assist', 'gamma-assistant.gguf') }, { residents: [{ profileId: p3, profileName: 'P3 beta-Q8', state: 'loading' }], busy: null });
    assert(out.reason === 'in-use' && /P3 beta-Q8 is loading/.test(out.detail), 'nor one a running profile drafts with');
    out = models.applyRemove({ path: P('loose-Q4.gguf') }, { residents: [], busy: 'a sweep is measuring — unloading now would corrupt its measurements' });
    assert(out.reason === 'in-use' && out.detail === 'a sweep is measuring' && exists(P('loose-Q4.gguf')), `busy: ${JSON.stringify(out)}`);
    ok('delete plan: every shard, the projector that leaves with a folder\'s last model, what stays and why, the profiles affected; refused while loaded or measuring');

    // apply
    out = del(P('pubA', 'repo2', 'beta-00001-of-00002.gguf'));
    assert(out.ok && out.deleted.length === 2 && out.freedBytes > 5000 && out.folderRemoved === false && out.profilesDeleted === 0, `delete beta: ${JSON.stringify(out)}`);
    assert(!exists(P('pubA', 'repo2', 'beta-00001-of-00002.gguf')) && !exists(P('pubA', 'repo2', 'beta-00002-of-00002.gguf')), 'both shards are gone');
    assert(exists(P('pubA', 'repo2', 'beta-Q8.gguf')) && exists(P('pubA', 'repo2', 'mmproj-beta.gguf')), 'the other model and its projector stay');
    assert(!models.listModels().some((m) => /beta-00001/.test(m.path)), 'the list no longer has it');
    const p2After = profiles.listProfiles().find((p) => p.id === p2);
    assert(p2After && p2After.missingFiles.some((f) => f.flag === '--model'), 'its profile stays, flagged missing model');

    // What the page showed is what gets deleted (B1, 3.5.2). Apply rebuilds the
    // plan, so whatever changed after the confirm used to go, or stay, unseen.
    const alpha = P('pubA', 'repo1', 'alpha-Q4.gguf');
    const alphaShown = shown(models.planRemove(alpha, quiet));
    out = models.applyRemove({ path: alpha }, quiet);
    assert(out.ok === false && out.reason === 'not-confirmed' && exists(alpha), `a delete that carries no confirmed list is refused: ${JSON.stringify(out)}`);
    makeTestGguf(P('pubA', 'repo1', 'mmproj-alpha-late.gguf')); // arrives after the confirm was on screen
    out = models.applyRemove({ path: alpha, ...alphaShown }, quiet);
    assert(out.ok === false && out.reason === 'plan-changed' && out.detail.includes('mmproj-alpha-late.gguf'), `a projector that arrived after the confirm: ${JSON.stringify(out)}`);
    assert(exists(alpha) && exists(P('pubA', 'repo1', 'mmproj-alpha-F16.gguf')) && exists(P('pubA', 'repo1', 'mmproj-alpha-late.gguf')), 'and nothing was deleted');
    fs.rmSync(P('pubA', 'repo1', 'mmproj-alpha-late.gguf'));
    out = models.applyRemove({ path: alpha, ...alphaShown, confirmedFiles: [...alphaShown.confirmedFiles, P('pubA', 'repo1', 'mmproj-alpha-gone.gguf')] }, quiet);
    assert(out.reason === 'plan-changed' && out.detail.includes('mmproj-alpha-gone.gguf') && exists(alpha), `a file the confirm listed that is no longer part of it: ${JSON.stringify(out)}`);
    const late = await mk('P9 alpha, saved late', { '--model': alpha });
    out = models.applyRemove({ path: alpha, deleteProfiles: true, ...alphaShown }, quiet);
    assert(out.reason === 'plan-changed' && out.detail.includes('P9 alpha, saved late') && exists(alpha) && profiles.listProfiles().some((p) => p.id === late),
      `a profile saved after the confirm is not deleted on the strength of the tick: ${JSON.stringify(out)}`);
    profiles.deleteProfile(late);
    out = models.applyRemove({ path: alpha, deleteProfiles: true, ...alphaShown, confirmedFiles: alphaShown.confirmedFiles.map((f) => f.toUpperCase()) }, quiet);
    assert(out.ok && out.deleted.length === 2 && out.folderRemoved === false && out.profilesDeleted === 1, `delete alpha with its profile (the same list, spelled in capitals): ${JSON.stringify(out)}`);
    assert(!exists(alpha) && !exists(P('pubA', 'repo1', 'mmproj-alpha-F16.gguf')), 'the model and its projector are gone');
    assert(fs.readFileSync(P('pubA', 'repo1', 'config.json'), 'utf8') === '{}', 'config.json is not a model\'s file: it stays, and its folder with it');
    ok('delete: what was confirmed is what is deleted — a file or a profile that arrived after the confirm refuses it (plan-changed), and so does no list at all');

    out = del(P('pubC', 'desk', 'desk-Q4.gguf'));
    assert(out.ok && out.deleted.length === 2 && out.folderRemoved === false, `delete desk: ${JSON.stringify(out)}`);
    assert(fs.readFileSync(P('pubC', 'desk', 'notes.txt'), 'utf8') === 'three weeks of prompt notes' && exists(P('pubC', 'desk', 'results.csv')), 'notes and results beside a model survive its delete');
    out = del(P('pubC', 'sub', 'sub-Q4.gguf'));
    assert(out.ok && out.deleted.length === 1 && exists(P('pubC', 'sub', 'mmproj-sub.gguf')) && exists(P('pubC', 'sub', 'data', 'x.txt')), `beside a subfolder only the model itself goes: ${JSON.stringify(out)}`);
    out = del(P('pubC', 'solo', 'solo-Q4.gguf'));
    assert(out.ok && out.deleted.length === 2 && out.folderRemoved === true && !exists(P('pubC', 'solo')) && exists(P('pubC', 'desk')),
      `a folder the delete emptied goes; the publisher folder stays for its other repos: ${JSON.stringify(out)}`);
    ok('delete: a model\'s files and its projector, never another file — notes, results and config.json stay with their folder; an emptied folder goes');
    assert(!profiles.listProfiles().some((p) => p.id === p1), 'the profile was deleted with it, because that was asked');

    fs.writeFileSync(P('pubB', 'assist', 'other.gguf.part'), 'a download in progress');
    out = del(P('pubB', 'assist', 'gamma-assistant.gguf'));
    assert(out.ok && out.folderRemoved === false && exists(P('pubB', 'assist', 'other.gguf.part')), 'a download in progress keeps its folder');
    assert(profiles.listProfiles().find((p) => p.id === p3).missingFiles.some((f) => /model-draft/.test(f.flag)), 'the drafting profile is flagged missing drafter');
    fs.rmSync(P('pubB', 'assist', 'other.gguf.part'));
    makeTestGguf(P('pubB', 'assist', 'delta-Q4.gguf'));
    models.scanModels();
    out = del(P('pubB', 'assist', 'delta-Q4.gguf'));
    assert(out.ok && out.folderRemoved && !exists(P('pubB')) && exists(lib), 'the last repo of a publisher takes the publisher folder; the scan root stays');

    // Held open by another program (3.3.1). A real delete
    // failed on a GGUF a backup program had open, and the dialog said only
    // "EPERM, Permission denied". A child holds this file the way that program
    // did — open, no delete sharing — and the refusal must name it by pid,
    // leave the file on disk and the model listed.
    if (process.platform === 'win32') {
      const held = P('loose-Q4.gguf');
      const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "$f = [System.IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('HELD'); [Console]::Out.Flush(); Start-Sleep -Seconds 60; $f.Close()"],
      { env: { ...process.env, HOLD_PATH: held }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('the holder child never opened the file')), 20_000);
          holder.stdout.on('data', (c) => { if (String(c).includes('HELD')) { clearTimeout(t); resolve(); } });
          holder.once('exit', (code) => { clearTimeout(t); reject(new Error(`the holder child exited ${code} before holding the file`)); });
        });
        out = del(held);
        assert(out.ok === false && out.reason === 'delete-failed' && exists(held), `a held file is not deleted: ${JSON.stringify(out)}`);
        assert(Array.isArray(out.holders) && out.holders.some((h) => h.pid === holder.pid), `the holder is found, pid ${holder.pid}: ${JSON.stringify(out.holders)}`);
        assert(out.detail.includes(`pid ${holder.pid}) has the file open`) && /\((EPERM|EBUSY|EACCES): /.test(out.detail), `the message names the holder and keeps the OS's code: ${out.detail}`);
        assert(models.listModels().some((m) => m.path === held), 'the model stays listed');
      } finally {
        if (holder.exitCode === null && holder.signalCode === null) {
          const gone = new Promise((r) => holder.once('exit', r));
          holder.kill();
          await gone;
        }
      }
      ok('delete: a file another program holds open is refused with that program named (Restart Manager), and nothing is lost');
    }

    out = del(P('loose-Q4.gguf'));
    assert(out.ok && exists(lib) && exists(P('pubA', 'repo2', 'beta-Q8.gguf')), 'a model in the root is deleted alone');
    assert(del(P('loose-Q4.gguf')).ok === false, 'deleting it twice is a refusal, not a crash');
    ok('delete: the files in the plan and nothing else; folders go only when emptied; profiles go only when asked');

    // ----------------------------------------------------------- live (env-gated)
    if (process.env.SINDRI_SMOKE_NET === '1') {
      const liveRoot = path.join(dir, 'live');
      fs.mkdirSync(liveRoot, { recursive: true });
      models.setModelDirs([liveRoot]);
      dl.configure({ baseUrl: 'https://huggingface.co', retryDelaysMs: [2000, 5000, 15000], stallMs: 60_000 });
      const repo = process.env.SINDRI_SMOKE_HF_REPO || 'unsloth/ERNIE-4.5-0.3B-PT-GGUF';
      const live = await dl.listRepo(repo);
      assert(live.ok && live.groups.length > 0 && /^[0-9a-f]{40}$/.test(live.revision), `live listing: ${JSON.stringify(live).slice(0, 300)}`);
      const pick = live.groups.find((x) => x.kind === 'model' && x.complete && x.hashed);
      assert(pick && pick.sizeBytes < 1024 ** 3, `smallest hashed model must be under 1 GB for this leg: ${pick && pick.sizeBytes}`);
      const t0 = Date.now();
      const st = await dl.startDownload({ repo, keys: [pick.key] });
      assert(st.ok, `live start: ${JSON.stringify(st)}`);
      // pause a third of the way in, then resume: the real CDN honours the Range
      await waitFor(() => jobOf(st.job.id).bytesDone > pick.sizeBytes / 3 || jobOf(st.job.id).state !== 'downloading', 300_000, 'a third of the live download');
      dl.pauseDownload(st.job.id);
      await dl.idle();
      const at = jobOf(st.job.id).bytesDone;
      assert(jobOf(st.job.id).state === 'paused' && at > 0 && at < pick.sizeBytes, `live pause at ${at}`);
      assert(dl.resumeDownload(st.job.id).ok, 'live resume');
      await dl.idle();
      const done = jobOf(st.job.id);
      assert(done.state === 'done' && done.unverified.length === 0, `live download: ${done.state} ${done.error}`);
      const landed = path.join(liveRoot, ...repo.split('/'), pick.files[0].path);
      assert(fs.statSync(landed).size === pick.files[0].size, 'live file is the listed size');
      assert(models.listModels().some((m) => m.path === landed && m.meta), 'the live download is a model the scan reads');
      ok(`LIVE: ${repo} ${pick.name} — ${(pick.sizeBytes / 1e6).toFixed(0)} MB in ${((Date.now() - t0) / 1000).toFixed(1)} s, paused at ${(at / 1e6).toFixed(0)} MB and resumed, SHA-256 matched`);
    } else {
      skip('a live download from Hugging Face, paused and resumed', 'set SINDRI_SMOKE_NET=1 (about 180 MB)');
    }

    // ------------------------------------------- live split pair (env-gated, 3.3.2)
    // The 2026-12-07 spike as a leg: a real Qwen4 part 1 and a real n-gram
    // table — from ANOTHER repo — paired by hard link in a scratch folder on
    // their drive, loaded CPU-only (--device none: 0 VRAM, so it can run
    // beside whatever holds the card), one completion, then everything removed.
    const livePart1 = envFile('SINDRI_SMOKE_SPLIT_PART1');
    const liveTable = envFile('SINDRI_SMOKE_SPLIT_TABLE');
    if (livePart1 && liveTable) {
      const liveSp = require('../src/main/split-parts');
      const tmpDir = path.join(path.parse(livePart1).root, 'Sindri', 'tmp-split-smoke');
      const t1 = path.join(tmpDir, 'T-00001-of-00002.gguf');
      const t2 = path.join(tmpDir, 'T-00002-of-00002.gguf');
      fs.mkdirSync(tmpDir, { recursive: true });
      for (const p of [t1, t2]) fs.rmSync(p, { force: true });
      fs.linkSync(livePart1, t1);
      let child = null;
      const killChild = () => { if (child && child.exitCode === null && child.signalCode === null) child.kill(); };
      process.on('exit', killChild);
      try {
        const livePair = liveSp.pair(t1, liveTable);
        assert(livePair.ok && livePair.linked === t2, `live pair: ${JSON.stringify(livePair)}`);
        const exe = requireBuild().current;
        // An ephemeral port, assigned at spawn — the supervisor's own rule (CLAUDE.md §2.1).
        const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
        child = spawn(exe, ['--model', t1, '--device', 'none', '-ngl', '0', '-c', '512', '-t', '4', '--load-mode', 'mmap',
          '--host', '127.0.0.1', '--port', String(port), '-lv', '3'], { stdio: 'ignore', windowsHide: true });
        const t0 = Date.now();
        await waitFor(async () => {
          if (child.exitCode !== null) throw new Error(`llama-server exited ${child.exitCode} before it was healthy`);
          try { return (await fetch(`http://127.0.0.1:${port}/health`)).ok; } catch { return false; }
        }, 300_000, 'the split model to load');
        const loadS = ((Date.now() - t0) / 1000).toFixed(1);
        const c = await (await fetch(`http://127.0.0.1:${port}/completion`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'The capital of France is', n_predict: 8, temperature: 0 }),
        })).json();
        assert(c && typeof c.content === 'string' && c.content.trim().length > 0, `live completion: ${JSON.stringify(c).slice(0, 300)}`);
        ok(`LIVE split pair: ${path.basename(livePart1)} + ${path.basename(liveTable)} hard-linked, healthy in ${loadS} s on ${path.basename(path.dirname(exe))}, answered "${c.content.trim()}"`);
      } finally {
        killChild();
        if (child) await new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)));
        for (const p of [t2, t1]) { try { fs.rmSync(p, { force: true }); } catch (e) { console.error(`could not remove ${p}: ${e.message}`); } }
        try { fs.rmdirSync(tmpDir); } catch { /* not empty or gone */ }
      }
    } else {
      skip('a live split model with its n-gram table linked', 'set SINDRI_SMOKE_SPLIT_PART1 and SINDRI_SMOKE_SPLIT_TABLE');
    }

    stubs.stop();
    pass();
  } catch (e) {
    stubs.stop();
    fail(e.stack || String(e));
  }
});
