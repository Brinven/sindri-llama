'use strict';
// In-app llama.cpp updater (PRD §4.14 — deliberate network amendment
// 2026-07-21). Two explicit stages behind two explicit clicks:
//   check  -> GitHub releases + compare (commit list for the What's-new
//             panel) — the app's only non-HF, non-localhost calls, one click
//   download -> both zips (main + cudart) to userData/updates/<tag>
//   install  -> Expand-Archive both into <install dir>\llama-<tag> and check
//               every file each zip lists is on disk (expandArchive, below),
//               find llama-server.exe, register through the normal builds path
//               (which probes --version, so a broken extract fails loudly).
// Nothing runs on a timer. Nothing phones home unprompted.
//
// Release channels (2026-08-22). llama.cpp began semantic versioning on
// 2026-08-21 (v0.2.0): `vX.Y.Z` tags are "stable" releases that carry NO
// binaries — only a `nightly-tag.txt` naming the bNNNN build they were cut
// from — and the per-commit `bNNNN` tags are now flagged prerelease. GitHub's
// /releases/latest therefore returns the stable tag, which is why the old
// check failed with "unrecognized release tag: v0.2.0". So:
//   nightly (default) — newest bNNNN that carries this machine's asset pair,
//                       newest by BUILD NUMBER (upstream publishes out of order)
//   stable            — /releases/latest, resolved to its nightly via
//                       nightly-tag.txt (body "Nightly build:" line as fallback),
//                       and THAT build's binaries are installed
// Either way the build number stays the registry key and the zips, the
// install folder and --version all speak bNNNN.
//
// Asset naming verified live against b10075 (2026-07-21) and b10586 (2026-08-22):
//   llama-b10586-bin-win-cuda-13.3-x64.zip  +  cudart-llama-bin-win-cuda-13.3-x64.zip
// (b12428, 2026-11-15, ships the pair as cuda-13.5; 'cuda-13' matches both.)
// The variant filter is a setting (llama_update_variant, default 'cuda-13') —
// this machine's RTX 5080 needs CUDA 13.x; 12.4 runs Blackwell PTX-JIT-only.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');
const { execFile } = require('node:child_process');
const { handle } = require('./ipc-handle');
const { SETTINGS } = require('./shared/settings-keys.js');

const { isNetworkOrDevicePath } = require('./shared/network-path.js');
const { getSetting, setSetting } = require('./db');
const paths = require('./paths');
const builds = require('./builds');
const disk = require('./disk-utils');
const hardware = require('./hardware');
const gpuNotices = require('./gpu-notices');
const { send, setWindowGetter } = require('./ipc-send');
const { sleep } = require('./util');

// Everything a gate replaces (the model downloader's precedent). Production
// never calls configure().
const config = { apiBase: 'https://api.github.com/repos/ggml-org/llama.cpp' };
function configure(over) { Object.assign(config, over); }
const RELEASES_LATEST = () => `${config.apiBase}/releases/latest`;
// 30 covers several days of nightlies (6–10/day) plus any stable tag among them.
const RELEASES_LIST = () => `${config.apiBase}/releases?per_page=30`;
const RELEASE_BY_TAG = (tag) => `${config.apiBase}/releases/tags/${encodeURIComponent(tag)}`;
// llama.cpp cuts one release per master commit, so the release body only
// describes ONE commit. The real "what's new" between the user's build and the
// latest tag is the compare API's commit list — fetched during the same
// user-initiated Check click (same host, PRD §4.14).
const COMPARE = (from, to) => `${config.apiBase}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`;
const UA = { 'User-Agent': 'sindri-llama-updater' };
// One GitHub call's budget (getJson retries once on a 5xx or a network error).
const HTTP_TIMEOUT_MS = 15_000;

// The waiting period (3.5.3, decided 2026-12-15). The SHA-256
// check proves a zip is the file GitHub lists; it cannot prove the build is
// good, because a bad build published under llama.cpp's own name would match
// its hash. With a waiting period only a build whose exact files have been
// public for that many days is offered: time for other people to notice a bad
// one. '0' is off and is the default — the updater as it always was.
// It reads further back than one short page: llama.cpp publishes about 11
// nightlies a day (199 in 18 days, 2026-12-15), so seven days is the 54th
// release and fourteen the 158th. A page of a hundred is ~8.5 MB of JSON.
const DAY_MS = 86400e3;
const MAX_WAIT_DAYS = 30;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const LIST_TIMEOUT_MS = 60_000;
const RELEASES_PAGE = (page) => `${config.apiBase}/releases?per_page=${PAGE_SIZE}&page=${page}`;

let lastCheck = null;  // {tag, buildNumber, assets: {main, cudart}} — each asset {name, size, url, sha256}
let downloaded = null; // {tag, dir, files: [absPath, ...], sha256: {absPath: hex}}
let busy = false;

// bNNNN -> NNNN. Stable vX.Y.Z tags are deliberately NOT build numbers.
function parseTag(tag) {
  const m = /^b(\d+)$/.exec(String(tag || ''));
  return m ? Number(m[1]) : null;
}

// Pick the pair this machine needs out of a release's asset list. A name
// becomes a file name under updates\<tag>, so it is a bare one — no separator,
// no colon — or it is not one of this release's zips (CLAUDE.md hard rule 7:
// a file name from a remote listing is untrusted input; 3.5.3). An entry that
// is not an asset at all is passed over, not thrown at the check.
function pickAssets(assets, variant) {
  const list = (Array.isArray(assets) ? assets : [])
    .filter((a) => !!a && typeof a.name === 'string' && !/[\\/:]/.test(a.name));
  const x64zip = (n) => n.endsWith('-x64.zip');
  const main = list.find((a) => /^llama-b\d+-bin-win-/.test(a.name) && a.name.includes(variant) && x64zip(a.name)) || null;
  const cudart = list.find((a) => a.name.startsWith('cudart-') && a.name.includes(variant) && x64zip(a.name)) || null;
  return { main, cudart };
}

// The file names in a release's list, for a message that says what it carries.
// An entry that is not an asset is passed over here as it is in pickAssets:
// until 3.5.5 one threw in the very sentence that reports a missing pair.
function assetNames(release) {
  return (release && Array.isArray(release.assets) ? release.assets : [])
    .map((a) => a && a.name).filter((n) => typeof n === 'string');
}

// Since when a release's two zips — these exact files — have been public, in
// ms: the latest of the release's publish time and each zip's own created and
// updated times. The zips land a few minutes after the release is published
// (3 to 6 minutes over 199 nightlies, 2026-12-15), and a zip replaced on an
// old release is a new file whatever the release's date says. null when any
// of the five dates is missing or unreadable: an unknown age is not zero.
function publicSince(release, main, cudart) {
  const times = [release && release.published_at, main && main.created_at, main && main.updated_at, cudart && cudart.created_at, cudart && cudart.updated_at]
    .map((t) => Date.parse(t));
  return times.every(Number.isFinite) ? Math.max(...times) : null;
}

// Newest nightly that actually carries this machine's asset pair. Pure.
//
// Newest by BUILD NUMBER, not list position: the list is creation-ordered and
// upstream has published out of order (b10549 landed after b10573 in the
// 2026-08-22 capture). A nightly whose CI has not finished uploading yet (the
// Windows zips land a while after the tag appears) is skipped for the next one
// rather than reported as "has no pair". Stable vX.Y.Z tags are never
// candidates here — they carry no binaries.
//
// With a waiting period (`minAgeMs`, 3.5.3) the pick is the newest nightly
// whose pair has been public that long; a candidate whose age cannot be read
// is not old enough. Without one, every candidate is.
function pickNightly(releases, variant, { minAgeMs = 0, now = Date.now() } = {}) {
  const candidates = [];
  for (const r of Array.isArray(releases) ? releases : []) {
    if (!r || r.draft) continue;
    const buildNumber = parseTag(r.tag_name);
    if (!buildNumber) continue;
    const { main, cudart } = pickAssets(r.assets, variant);
    const hasPair = !!(main && cudart);
    const since = hasPair ? publicSince(r, main, cudart) : null;
    const oldEnough = !(minAgeMs > 0) || (since != null && now - since >= minAgeMs);
    candidates.push({ tag: r.tag_name, buildNumber, hasPair, release: r, main, cudart, since, oldEnough });
  }
  candidates.sort((a, b) => b.buildNumber - a.buildNumber);
  const pick = candidates.find((c) => c.hasPair && c.oldEnough) || null;
  return { pick, candidates };
}

async function defaultFetchText(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// The bNNNN a stable vX.Y.Z release was cut from. Upstream's machine-readable
// contract is the `nightly-tag.txt` asset ("contains the tag of the
// corresponding nightly release"); the release body's "**Nightly build:** [bNNNN]"
// line is the fallback. Returns null rather than guessing.
async function nightlyTagForStable(release, fetchText = defaultFetchText) {
  const asset = (release && Array.isArray(release.assets) ? release.assets : [])
    .find((a) => a && a.name === 'nightly-tag.txt' && a.browser_download_url);
  if (asset) {
    try {
      const t = String(await fetchText(asset.browser_download_url)).trim();
      if (parseTag(t)) return t;
    } catch { /* fall through to the body */ }
  }
  const m = /Nightly build:\**\s*\[?(b\d+)\b/i.exec(String((release && release.body) || ''));
  return m ? m[1] : null;
}

// The SHA-256 GitHub lists for a release asset, lowercase hex, or null. The
// release API gives each asset `digest: "sha256:<64 hex>"` (read live
// 2026-12-15: all 37 assets of b13302 and of b13304; the fixtures captured in
// August predate the field). Any other shape, or none, is "not listed".
function sha256Listed(asset) {
  const m = /^sha256:([0-9a-f]{64})$/i.exec(String((asset && asset.digest) || ''));
  return m ? m[1].toLowerCase() : null;
}

const slim = (a) => ({ name: a.name, size: a.size, url: a.browser_download_url, sha256: sha256Listed(a) });

// Compare payload -> changelog model. Pure; smoke-tested against a captured
// real payload. Newest commit first, one title line each.
function parseCompare(json) {
  const commits = Array.isArray(json.commits) ? json.commits : [];
  const items = commits
    .map((c) => ({
      sha: String(c.sha || '').slice(0, 7),
      title: String((c.commit && c.commit.message) || '').split('\n')[0].trim(),
    }))
    .reverse();
  const total = Number(json.total_commits) || commits.length;
  // The compare API returns at most 250 commits regardless of the true span.
  return { totalCommits: total, truncated: total > commits.length, items };
}

async function fetchChangelog(fromTag, toTag) {
  try {
    const res = await fetch(COMPARE(fromTag, toTag), { headers: UA, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) {
      return {
        ok: false,
        error: res.status === 404
          ? `no upstream tag "${fromTag}" to compare against (locally built?)`
          : `commit list: GitHub answered ${res.status}`,
      };
    }
    return { ok: true, fromTag, toTag, ...parseCompare(await res.json()) };
  } catch (e) {
    return { ok: false, error: 'commit list fetch failed: ' + e.message };
  }
}

// One retry on a 5xx or a network error: GitHub's API gateway does flake (a
// 504 on /releases/tags/b10566 failed the live gate on 2026-08-22), and a
// user-initiated click deserves the second try a human would make anyway.
// 4xx is never retried — a 403 is the rate limit, a 404 is a real answer.
async function getJson(url, attempt = 1, timeoutMs = HTTP_TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (attempt < 2) { await sleep(1500); return getJson(url, attempt + 1, timeoutMs); }
    throw e;
  }
  if (!res.ok) {
    if (res.status >= 500 && attempt < 2) { await sleep(1500); return getJson(url, attempt + 1, timeoutMs); }
    throw new Error(res.status === 403
      ? 'GitHub API rate limit hit — wait a few minutes and try again'
      : `GitHub API answered ${res.status} for ${url.slice(config.apiBase.length)}`);
  }
  return res.json();
}

function channelSetting() {
  return getSetting(SETTINGS.llamaUpdateChannel, 'nightly') === 'stable' ? 'stable' : 'nightly';
}

// The bNNNN release whose binaries would be installed, per channel:
//   stable  — /releases/latest, resolved to the nightly it was cut from
//             (nightly-tag.txt); a plain bNNNN "latest" is taken as-is rather
//             than assuming the semver scheme is permanent (AD-1 spirit)
//   nightly — the newest bNNNN, by build number, that carries this machine's
//             asset pair; newer ones whose CI is still uploading are noted,
//             not reported as broken
// With a waiting period (minAgeDays > 0) the build must also have been public
// that long: the nightly channel reads back through the list for the newest
// one that has; the stable channel offers its one build or holds it.
// Returns { release, stableTag, note }, { held } (a sentence: nothing is
// offered yet) or { error }; network faults throw.
async function resolveRelease(channel, variant, minAgeDays = 0) {
  const minAgeMs = minAgeDays * DAY_MS;
  const now = Date.now();
  if (channel === 'stable') {
    const latest = await getJson(RELEASES_LATEST());
    let release = latest;
    let stableTag = null;
    if (!parseTag(latest.tag_name)) {
      const nightly = await nightlyTagForStable(latest);
      if (!nightly) {
        const names = assetNames(latest).join(', ') || 'none';
        return { error: `stable release ${latest.tag_name} does not name the nightly build it was cut from — cannot locate its binaries (assets: ${names})` };
      }
      release = await getJson(RELEASE_BY_TAG(nightly));
      stableTag = latest.tag_name;
    }
    const { main, cudart } = pickAssets(release.assets, variant);
    if (minAgeDays && main && cudart) {
      const since = publicSince(release, main, cudart);
      if (!(since != null && now - since >= minAgeMs)) {
        const label = stableTag ? `${stableTag} (${release.tag_name})` : release.tag_name;
        return {
          held: since == null
            ? `Waiting period ${minAgeDays} days: ${label} carries no readable publish dates, so its age cannot be checked. It is not offered.`
            : `Waiting period ${minAgeDays} days: ${label} has been public for ${howLong(now - since)} and will be offered from ${dayOf(since + minAgeMs)}. On the stable channel nothing older is offered in the meantime, and a newer stable release starts the wait again.`,
        };
      }
    }
    return { release, stableTag, note: null };
  }

  let list = [];
  let found = { pick: null, candidates: [] };
  if (!minAgeDays) {
    list = await getJson(RELEASES_LIST());
    found = pickNightly(list, variant);
  } else {
    for (let page = 1; page <= MAX_PAGES && !found.pick; page++) {
      const batch = await getJson(RELEASES_PAGE(page), 1, LIST_TIMEOUT_MS);
      if (!Array.isArray(batch) || !batch.length) break;
      list = list.concat(batch);
      found = pickNightly(list, variant, { minAgeMs, now });
      if (batch.length < PAGE_SIZE) break;
    }
  }
  const { pick, candidates } = found;
  if (!pick) {
    if (minAgeDays && candidates.some((c) => c.hasPair)) {
      return { error: `waiting period ${minAgeDays} days: none of the newest ${list.length} releases has had its "${variant}" x64 pair public for that long. Choose a shorter waiting period, or wait.` };
    }
    const seen = candidates.slice(0, 8).map((c) => c.tag).join(', ') || 'no bNNNN tags at all';
    return { error: `no nightly (bNNNN) release among the last ${Array.isArray(list) ? list.length : 0} carries a "${variant}" x64 pair — saw: ${seen}` };
  }
  const newer = candidates.filter((c) => c.buildNumber > pick.buildNumber);
  const notes = [];
  const withoutPair = newer.filter((c) => !c.hasPair).map((c) => c.tag);
  if (withoutPair.length) notes.push(`newer ${withoutPair.join(', ')} skipped — no "${variant}" x64 pair yet (CI still uploading?)`);
  const held = newer.filter((c) => c.hasPair && !c.oldEnough);
  if (held.length) {
    notes.push(`Waiting period ${minAgeDays} days: ${held.length} newer build${held.length === 1 ? ' is' : 's are'} held back — the newest, ${held[0].tag}, has been public for ${held[0].since == null ? 'a time that cannot be read' : howLong(now - held[0].since)}. ${pick.tag} has been public since ${dayOf(pick.since)}.`);
  }
  return { release: pick.release, stableTag: null, note: notes.join(' ') || null };
}

// A calendar day for a sentence. GitHub's times are UTC and so is this day;
// it says so, because near midnight it is not the reader's.
const dayOf = (ms) => `${new Date(ms).toISOString().slice(0, 10)} (UTC)`;
// "5 hours", "3 days": how long, for a sentence.
function howLong(ms) {
  const hours = Math.round(ms / 3600e3);
  if (hours < 1) return 'less than an hour';
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.floor(hours / 24)} days`;
}

// The waiting period in whole days, 0 (off) to 30, or null when the stored
// value is anything else. null stops the check: a setting nobody can read
// must not quietly mean "off".
function waitSetting() {
  const raw = String(getSetting(SETTINGS.llamaUpdateMinAgeDays, '0'));
  return /^\d{1,2}$/.test(raw) && Number(raw) <= MAX_WAIT_DAYS ? Number(raw) : null;
}

async function checkLatest() {
  // Not while a download or an install runs: the two lines below would take
  // away what that step is working from. The Setup page disables Check while
  // one runs, but it forgets that when it is left and opened again — and an
  // install then ended with "Cannot read properties of null" and nothing
  // extracted (an independent read before 3.5.3).
  if (busy) return { ok: false, error: 'an update step is already running — wait for the download or the install to finish, then check again' };
  // A check that ends without an offer — refused, held, or failed — must not
  // leave the offer of an earlier check for Download and Install to act on.
  lastCheck = null;
  downloaded = null;
  const variant = getSetting('llama_update_variant', 'cuda-13');
  const channel = channelSetting();
  const minAgeDays = waitSetting();
  if (minAgeDays == null) {
    return { ok: false, error: `the waiting period is stored as "${String(getSetting(SETTINGS.llamaUpdateMinAgeDays, '')).slice(0, 40)}", which is not a number of days from 0 to ${MAX_WAIT_DAYS}. Nothing was checked — choose a waiting period above again.` };
  }

  let resolved;
  try { resolved = await resolveRelease(channel, variant, minAgeDays); }
  catch (e) { return { ok: false, error: 'release check failed: ' + e.message }; }
  if (resolved.error) return { ok: false, error: resolved.error };
  // Nothing to offer yet: the one build this channel has is inside the wait.
  if (resolved.held) return { ok: true, held: true, channel, minAgeDays, note: resolved.held };
  const { release, stableTag, note } = resolved;

  const buildNumber = parseTag(release.tag_name);
  if (!buildNumber) return { ok: false, error: `unrecognized release tag: ${release.tag_name}` };

  const newest = builds.listBuilds()[0] || null; // ordered build_number DESC
  const { main, cudart } = pickAssets(release.assets, variant);
  if (!main || !cudart) {
    const winAssets = assetNames(release).filter((n) => n.includes('win')).join(', ') || 'none';
    return { ok: false, error: `release ${release.tag_name} has no "${variant}" x64 pair — windows assets: ${winAssets}` };
  }
  // A zip is extracted and the exe inside it run. Without a hash to hold the
  // download to, the release is not offered at all (3.5.3).
  const unlisted = [main, cudart].filter((a) => !sha256Listed(a)).map((a) => a.name);
  if (unlisted.length) {
    return { ok: false, error: `release ${release.tag_name}: GitHub lists no SHA-256 for ${unlisted.join(' or ')}, so the download could not be checked. Sindri does not install a build it cannot check; a build you trust can still be registered by hand on the Setup page.` };
  }

  lastCheck = { tag: release.tag_name, buildNumber, assets: { main: slim(main), cudart: slim(cudart) } };

  // What's-new commit list, only when there is a registered build to diff from
  // and it's actually behind. Additive: a changelog failure never fails the check.
  let changelog = null;
  if (newest && buildNumber > newest.buildNumber) {
    changelog = await fetchChangelog(`b${newest.buildNumber}`, release.tag_name);
  }

  // What this very build needs of the card and the driver (3.5.5, review C10):
  // said beside the offer, never a reason to withhold it.
  const gpuWarnings = gpuNotices.buildWarnings(await hardware.gpuSurvey(), gpuNotices.cudaBuildOf(main.name));

  return {
    ok: true,
    gpuWarnings,
    channel,
    minAgeDays,                                              // the waiting period this answer was given under (0 = off)
    tag: release.tag_name,                                   // always bNNNN — what gets installed
    stableTag,                                               // vX.Y.Z when the stable channel resolved one
    label: stableTag ? `${stableTag} (${release.tag_name})` : release.tag_name,
    buildNumber,
    currentBuildNumber: newest ? newest.buildNumber : null,
    upToDate: newest ? buildNumber <= newest.buildNumber : false,
    totalBytes: main.size + cudart.size,
    assets: [slim(main), slim(cudart)],
    changelog,
    note,
  };
}

// --- where builds install (3.5.5) --------------------------------------------
// One folder, picked on the Setup page; each build gets its own llama-<tag> in
// it. With none picked it is C:\Tools: an ordinary Windows user may make a
// folder at the top of C: (its rights, read 2026-12-17).
const INSTALL_DIR_KEY = 'llama_install_dir';
const installRoot = () => getSetting(INSTALL_DIR_KEY, null) || 'C:\\Tools';

// `dir`, or the nearest folder above it that is there; null when not even its
// drive is. A folder that is there and will not be read is its own answer:
// the try below says why. Async, all of this: a share that is away takes
// Windows seconds, and the window must not wait with it.
async function nearestFolder(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try { await fs.promises.stat(d); return d; } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(e.code)) return d;
    }
    if (path.dirname(d) === d) return null;
  }
}

// Why no build could be installed in `dir`, or null. Tried, not read from the
// folder's rights: a folder is made and a file written in it, as an install
// does, and both are taken away again.
async function installDirProblem(dir) {
  const at = await nearestFolder(dir);
  if (!at) return `${dir}: that drive is not there. Connect it, or pick another folder.`;
  let made = null;
  try {
    made = await fs.promises.mkdtemp(path.join(at, '.sindri-try-'));
    await fs.promises.writeFile(path.join(made, 'try'), '');
    return null;
  } catch (e) {
    return `Sindri cannot write in ${dir} (${e.code || e.message}), so no build can be installed there. Pick another folder.`;
  } finally {
    if (made) await fs.promises.rm(made, { recursive: true, force: true }).catch((e) => console.error(`[llama-update] could not remove ${made}:`, e.message));
  }
}

// What the Setup page shows. `network`: used all the same, with a warning — a
// build installs to a share and runs from one, until the share is away.
async function installDirInfo() {
  const dir = installRoot();
  const at = await nearestFolder(dir);
  let freeBytes = null;
  if (at) {
    try { const s = await fs.promises.statfs(at); freeBytes = Number(s.bavail) * Number(s.bsize); } catch (e) { console.error(`[llama-update] reading the free space of ${at} failed:`, e.message); }
  }
  return { dir, freeBytes, network: isNetworkOrDevicePath(dir), missing: !at };
}

// Said when the folder is picked, not at the install. Refused, the folder
// before it stays.
async function setInstallDir(dir) {
  const error = await installDirProblem(dir);
  if (!error) setSetting(INSTALL_DIR_KEY, dir);
  return { ok: !error, error, ...(await installDirInfo()) };
}

async function chooseInstallDir(win) {
  const { dialog } = require('electron');
  const before = await installDirInfo();
  const res = await dialog.showOpenDialog(win, {
    title: 'Where new llama.cpp builds install',
    ...(before.missing ? {} : { defaultPath: before.dir }),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return { ok: true, error: null, ...before };
  return setInstallDir(res.filePaths[0]);
}

async function downloadAssets() {
  // The offer is taken once: a check that runs while this download does
  // clears lastCheck, and must not change what is being downloaded.
  const offer = lastCheck;
  if (!offer) return { ok: false, error: 'check for updates first' };
  if (busy) return { ok: false, error: 'an update step is already running' };
  busy = true;
  try {
    const problem = await installDirProblem(installRoot());
    if (problem) return { ok: false, error: `${problem} Nothing was downloaded.` };
    const dir = path.join(paths.userDataDir(), 'updates', offer.tag);
    fs.mkdirSync(dir, { recursive: true });
    const files = [];
    const sha256 = {};
    for (const a of [offer.assets.main, offer.assets.cudart]) {
      const dest = path.join(dir, a.name);
      // A zip from an earlier click is kept for its bytes, not for its size
      // (3.5.3); anything else is downloaded again.
      if (fs.existsSync(dest) && fs.statSync(dest).size === a.size && (await disk.sha256Of(dest)) === a.sha256) {
        send('llama-update:progress', { phase: 'download', file: a.name, received: a.size, total: a.size });
      } else {
        await fetchChecked(a, dest);
      }
      files.push(dest);
      sha256[dest] = a.sha256;
    }
    downloaded = { tag: offer.tag, dir, files, sha256 };
    return { ok: true, dir, files: files.map((f) => path.basename(f)) };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    busy = false;
  }
}

// One zip to `dest`. The bytes go to `<dest>.part` and take the name only
// when their size and their SHA-256 are the release's — the rule a model file
// is held to (CLAUDE.md hard rule 7), and for a stronger reason: this one is
// extracted and its exe run. Whatever happens, no .part is left behind.
async function fetchChecked(a, dest) {
  const part = dest + '.part';
  try {
    const res = await fetch(a.url, { headers: UA });
    if (!res.ok || !res.body) throw new Error(`${a.name}: HTTP ${res.status}`);
    const hash = crypto.createHash('sha256');
    let received = 0;
    let lastPush = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        hash.update(chunk);
        received += chunk.length;
        const now = Date.now();
        if (now - lastPush > 400 || received === a.size) {
          lastPush = now;
          send('llama-update:progress', { phase: 'download', file: a.name, received, total: a.size });
        }
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(part));
    const got = fs.statSync(part).size;
    if (got !== a.size) throw new Error(`${a.name}: size mismatch after download (${got} vs ${a.size})`);
    const sum = hash.digest('hex');
    if (sum !== a.sha256) {
      throw new Error(`${a.name}: the download does not match the SHA-256 GitHub lists for it (${sum.slice(0, 12)}… where ${String(a.sha256).slice(0, 12)}… was expected). It was not kept and nothing was installed — download it again.`);
    }
    disk.renameRetry(part, dest);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

// Extract one zip into `dest` with Windows PowerShell 5.1, and PROVE it landed.
//
// Field report 2026-11-15 (b12428): "extracted, but no llama-server.exe found"
// over an empty folder. The folder was right. Sindri had been started from a PowerShell 7
// shell and inherited that shell's PSModulePath, so powershell.exe (5.1)
// loaded PowerShell 7's copy of Microsoft.PowerShell.Archive, which calls a
// .NET overload 5.1 does not have ("Cannot find an overload for
// ExtractToDirectory"). That is a NON-terminating error: nothing written, exit
// code 0 — and exit 0 was all this function read. Three things now, any one of
// which would have caught it:
//   - PSModulePath is dropped for this child, so 5.1 builds its own default
//     and finds its own module however Sindri was started
//   - $ErrorActionPreference = 'Stop': any error ends the command with exit 1
//   - the command ends by checking that every file the zip lists is on disk at
//     the size the zip says, so a "successful" extract is one that was checked
// The two paths travel as environment variables, never spliced into the text.
const EXPAND_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  'Expand-Archive -LiteralPath $env:SINDRI_ZIP -DestinationPath $env:SINDRI_DEST -Force',
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$zip = [IO.Compression.ZipFile]::OpenRead($env:SINDRI_ZIP)',
  'try {'
    + ' $files = @($zip.Entries | Where-Object { $_.Name });' // a directory entry has no Name
    + ' $bad = @($files | Where-Object { $f = Get-Item -LiteralPath (Join-Path $env:SINDRI_DEST $_.FullName) -Force -ErrorAction SilentlyContinue; -not $f -or $f.Length -ne $_.Length });'
    + ' if ($bad.Count) { throw "$($bad.Count) of $($files.Count) files in the zip are missing or the wrong size on disk (first: $($bad[0].FullName))" }'
    + ' } finally { $zip.Dispose() }',
].join('; ');

function expandEnv(zip, dest) {
  const env = { ...process.env, SINDRI_ZIP: zip, SINDRI_DEST: dest };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return env;
}

// PowerShell prints the message, then "At line:1 char:…" and the position
// art. The message is the part a person can act on.
function psErrorText(stderr) {
  return String(stderr || '').split(/\r?\n\s*At /)[0].replace(/\s+/g, ' ').trim().slice(0, 300);
}

function expandArchive(zip, dest) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', EXPAND_COMMAND],
      { timeout: 300_000, windowsHide: true, env: expandEnv(zip, dest) },
      (err, _stdout, stderr) => {
        if (!err) return resolve();
        const why = err.killed ? 'timed out after 5 minutes' : (psErrorText(stderr) || err.message.slice(0, 300));
        reject(new Error(`extract ${path.basename(zip)}: ${why}`));
      });
  });
}

// Every zip into ONE folder (a Windows CUDA release needs the runtime DLLs
// beside the exe). A failure that wrote nothing takes the folder back out:
// an empty llama-<tag> reads as an installed build to anyone looking. rmdir
// refuses a folder with anything in it, so a partial extract stays where it is
// for the retry to overwrite.
async function extractInto(zips, target, onZip = () => {}) {
  fs.mkdirSync(target, { recursive: true });
  try {
    for (const zip of zips) {
      onZip(zip);
      await expandArchive(zip, target);
    }
  } catch (e) {
    try { fs.rmdirSync(target); } catch { /* not empty */ }
    throw e;
  }
}

function findExe(dir, depth = 0) {
  if (depth > 3) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (e.isFile() && e.name.toLowerCase() === 'llama-server.exe') return path.join(dir, e.name);
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const f = findExe(path.join(dir, e.name), depth + 1);
      if (f) return f;
    }
  }
  return null;
}

async function installLatest() {
  if (!downloaded) return { ok: false, error: 'download the update first' };
  if (busy) return { ok: false, error: 'an update step is already running' };
  busy = true;
  try {
    const root = installRoot();
    const problem = await installDirProblem(root);
    if (problem) return { ok: false, error: `${problem} The download is kept: install again after that.` };
    // Versioned folder = instant rollback; the previous build's folder is untouched.
    const target = path.join(root, `llama-${downloaded.tag}`);
    // Checked again before anything is extracted: the zips sat on disk
    // between two clicks (3.5.3).
    for (const zip of downloaded.files) {
      const name = path.basename(zip);
      send('llama-update:progress', { phase: 'install', file: name, step: 'checking' });
      const sum = await disk.sha256Of(zip).catch(() => null);
      if (sum !== downloaded.sha256[zip]) {
        return { ok: false, error: `${name} no longer matches the SHA-256 GitHub lists for it: it changed, or went missing, after it was downloaded. Nothing was extracted. Check for the update again and download it once more.` };
      }
    }
    await extractInto(downloaded.files, target, (zip) => {
      send('llama-update:progress', { phase: 'install', file: path.basename(zip), step: 'extracting' });
    });
    const exe = findExe(target);
    if (!exe) return { ok: false, error: `extracted, but no llama-server.exe found under ${target}` };
    send('llama-update:progress', { phase: 'install', file: 'llama-server.exe', step: 'registering' });
    const reg = await builds.registerBuild(exe); // probes --version: broken extract fails here, loudly
    if (!reg.ok) return { ok: false, error: `installed but registration failed: ${reg.error}` };
    try { fs.rmSync(downloaded.dir, { recursive: true, force: true }); } catch { /* zips are disposable */ }
    const result = { ok: true, path: exe, version: reg.build.version, buildId: reg.build.id, target };
    downloaded = null;
    return result;
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    busy = false;
  }
}

function registerUpdater(getWindowFn) {
  setWindowGetter(getWindowFn);
  handle('llama-update:check', () => checkLatest());
  handle('llama-update:download', () => downloadAssets());
  handle('llama-update:install', () => installLatest());
  handle('llama-update:install-dir:get', () => installDirInfo());
  handle('llama-update:install-dir:choose', () => chooseInstallDir(getWindowFn()));
}

module.exports = {
  registerUpdater, checkLatest, downloadAssets, installLatest, installDirInfo, setInstallDir,
  expandArchive, extractInto, configure, publicSince,
  parseTag, pickAssets, pickNightly, nightlyTagForStable, parseCompare, fetchChangelog,
};
