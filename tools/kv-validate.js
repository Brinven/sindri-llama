'use strict';
// KV estimator validation against the stored run logs (2026-08-20).
//
// Not a gate — a calibration harness. `llama-server` prints the exact size of
// every KV cache it builds; this replays the estimator's kvCacheMb() against
// every run log on disk and reports predicted-vs-logged per model. Run it after
// ANY change to the KV term (PRD §4.6: every estimator input checked against a
// real observed run — here, against a few thousand of them).
//
//   npm run kv:validate            all runs, one line per model
//   npm run kv:validate -- --all   one line per RUN
// A plain node script since session 8 (2026-09-06): better-sqlite3 13 is
// N-API, so nothing here needs Electron. Output byte-identical to the
// electron-run capture it replaced.
const fs = require('node:fs');
const path = require('node:path');

const VERBOSE = process.argv.includes('--all');
// --backfill writes the observed geometry onto historical runs, so models that
// have already run once get the measured path immediately instead of waiting
// for their next launch. Opt-in: it is the only mode that opens the DB writable,
// and it wants SINDRI_DB to say which one (B21): with the variable unset it wrote
// the real database, beside a running Sindri.
const BACKFILL = process.argv.includes('--backfill');

// One `llama_context:` block per loaded model — target first, drafter second.
function segmentsOf(txt) {
  const marks = [];
  const re = /llama_context: n_ctx\s+=\s*(\d+)/g;
  let m;
  while ((m = re.exec(txt))) marks.push({ at: m.index, nCtx: +m[1] });
  return marks.map((mk, i) => ({
    nCtx: mk.nCtx,
    body: txt.slice(mk.at, i + 1 < marks.length ? marks[i + 1].at : txt.length),
  }));
}

// The size line, and the kind llama.cpp gives the cache just before it. Read as
// the app reads them (log-parser.js): "4/4 seqs" is a cache per slot, and the
// cells printed are one slot's.
const CACHE_RE = /creating\s+(non-)?(SWA) KV cache|llama_kv_cache: size =\s*([\d.]+) MiB \(\s*(\d+) cells,\s*(\d+) layers(?:,\s*\d+\/(\d+) seqs)?[^)]*\)(?:, K \((\w+)\):[^,]*, V \((\w+)\))?/g;
const { KV_BYTES: KVB } = require('../src/main/vram-estimator'); // the estimator's own table, not a copy
function cachesOf(body) {
  const out = [];
  let m, windowed;
  CACHE_RE.lastIndex = 0;
  while ((m = CACHE_RE.exec(body))) {
    if (m[2]) { windowed = !m[1]; continue; }
    const mib = +m[3], cells = +m[4] * (+m[6] || 1), layers = +m[5];
    const ktype = (m[7] || '').toLowerCase(), vtype = (m[8] || '').toLowerCase();
    const kB = KVB[ktype], vB = KVB[vtype];
    // n_embd_k_gqa per layer — the ctx-independent shape fact schema v7 stores.
    let embd = null;
    if (kB && vB && cells > 0 && layers > 0) {
      const r = Math.round((mib * 1024 * 1024) / (cells * layers * (kB + vB)));
      if (r >= 8 && r <= 65536) embd = r;
    }
    out.push({ mib, cells, layers, ktype, vtype, embd, windowed });
    windowed = undefined;
  }
  return out;
}

main();
function main() {
  const Database = require('better-sqlite3');
  if (BACKFILL && !process.env.SINDRI_DB) {
    console.error('--backfill writes to the database. Set SINDRI_DB to the one it should write, a copy of sindri.db for instance.');
    return process.exit(2);
  }
  const dbPath = process.env.SINDRI_DB || path.join(process.env.APPDATA, 'Sindri', 'sindri.db');
  if (!fs.existsSync(dbPath)) {
    console.error('no Sindri database at ' + dbPath + ' (set SINDRI_DB to override)');
    return process.exit(1);
  }
  const db = new Database(dbPath, { readonly: !BACKFILL });
  // This tool opens the DB raw, so it never runs migrations. --backfill would
  // otherwise die on a cryptic SQL error against a pre-v7 profile; say what is
  // actually wrong and how to fix it (opening the app runs the migration).
  if (BACKFILL) {
    const cols = db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
    if (!cols.includes('kv_observed_json')) {
      console.error(`this database is schema v${db.pragma('user_version', { simple: true })} and has no runs.kv_observed_json column.`);
      console.error('open Sindri once to run the v7 migration, then re-run with --backfill.');
      db.close();
      return process.exit(1);
    }
  }
  const { kvCacheMb, kvFromObserved, cacheCells, slotsOf, seqCount, usesInModelMtp, recurrentStateMb, kvLayers, targetPlacement, recurrentShare } = require('../src/main/vram-estimator');
  const { getModelMeta } = require('../src/main/gguf-meta');

  const rows = db.prepare(`
    SELECT r.id, r.log_path, p.model_path, r.args_json
    FROM runs r JOIN profiles p ON p.id = r.profile_id
    WHERE r.log_path IS NOT NULL AND r.args_json IS NOT NULL
    ORDER BY r.id DESC`).all();

  const perModel = new Map();
  const rs = [];
  const obsByModel = new Map();
  const xval = [];
  const head2head = [];
  const backfill = [];
  const placed = [];
  let checked = 0, skipped = 0;

  for (const r of rows) {
    if (!fs.existsSync(r.log_path)) { skipped++; continue; }
    let txt;
    try { txt = fs.readFileSync(r.log_path, 'latin1'); } catch { skipped++; continue; }
    const segs = segmentsOf(txt);
    if (!segs.length) { skipped++; continue; }
    // The in-model MTP head opens its OWN llama_context block ("creating MTP
    // draft context against the target model") — that cache is still the
    // target's. A real --model-draft opens one too, and that one is not.
    let targetBody = segs[0].body;
    for (let i = 1; i < segs.length; i++) {
      if (/creating MTP draft context against the target model/.test(segs[i - 1].body)) targetBody += segs[i].body;
      else break;
    }
    const target = { nCtx: segs[0].nCtx, body: targetBody };
    const caches = cachesOf(target.body);
    // What the APP would store is narrower than what we compare against: the
    // MTP head's cache line sits after "creating MTP draft context", which is a
    // DRAFT_SECTION_START marker, so log-parser suppresses it. Synthesize the
    // observation from the model's own load block only, or the harness would be
    // validating a payload the supervisor never writes.
    const ownCaches = cachesOf(segs[0].body);
    if (!caches.length) { skipped++; continue; }
    const meta = getModelMeta(r.model_path);
    if (!meta) { skipped++; continue; }

    let args; try { args = JSON.parse(r.args_json); } catch { skipped++; continue; }
    const actualMib = caches.reduce((a, c) => a + c.mib, 0);
    const pred = kvCacheMb({
      meta,
      ctx: target.nCtx,                       // the RESOLVED context llama.cpp used
      ...slotsOf(args),
      ub: Number(args['--ubatch-size']) || 512,
      kType: String(args['--cache-type-k'] || 'f16').toLowerCase(),
      vType: String(args['--cache-type-v'] || 'f16').toLowerCase(),
      mtpActive: usesInModelMtp(args),
    });
    const errPct = actualMib > 0 ? ((pred.mb - actualMib) / actualMib) * 100 : 0;

    // The observation this run would have recorded, in the v7 shape.
    // The supervisor accumulates these across the WHOLE run (they are their own
    // parser events), and n_slots is logged well after the model's load block --
    // scoping them to the target segment made the harness synthesize
    // nSeq: null and silently disable the windowed re-derivation below.
    const nSeqObs = (txt.match(/\bn_slots\s*=\s*(\d+)/) || [])[1];
    const nUbObs = (txt.match(/\bn_ubatch\s*=\s*(\d+)/) || [])[1];
    const obsGroups = ownCaches.filter((c) => c.embd > 0).map((c) => ({
      cells: c.cells, layers: c.layers, embdPerLayer: c.embd,
      kType: c.ktype, vType: c.vtype, mib: c.mib, windowed: c.windowed ?? c.cells < target.nCtx,
    }));
    if (obsGroups.length) {
      const obs = {
        nCtx: target.nCtx, nSeq: nSeqObs ? +nSeqObs : null, nUbatch: nUbObs ? +nUbObs : null,
        groups: obsGroups, recurrentMib: null,
      };
      obsByModel.set(r.model_path, obsByModel.get(r.model_path) || obs);
      const ownMib = ownCaches.reduce((a, c) => a + c.mib, 0);
      xval.push({
        runId: r.id, model: r.model_path, nCtx: target.nCtx,
        actualMib: ownMib, args, meta, ggufMb: pred.mb, mtpMib: actualMib - ownMib,
      });
      if (BACKFILL) backfill.push([JSON.stringify({ ...obs, observedAt: null }), r.id]);
    }

    // Recurrent (SSM) state is a separate llama.cpp allocation with its own log
    // line — validate it separately, it never appears in a kv_cache line.
    const rsM = target.body.match(/llama_memory_recurrent: size =\s*([\d.]+) MiB/);
    if (rsM) {
      const rsActual = +rsM[1];
      const rsPred = recurrentStateMb({ meta, nLayer: pred.nLayer, nSeq: seqCount(args) });
      const rsErr = rsActual > 0 ? ((rsPred - rsActual) / rsActual) * 100 : 0;
      rs.push({ runId: r.id, name: path.basename(r.model_path), rsActual, rsPred, rsErr });
    }
    // Partial offload (3.5.5): what the estimator puts ON THE CARD against the
    // per-device lines, from the header and from the run's own learned shape.
    const off = targetBody.match(/offloaded (\d+)\/(\d+) layers to GPU/) || txt.slice(0, txt.indexOf(targetBody)).match(/offloaded (\d+)\/(\d+) layers to GPU/);
    if (off && +off[1] < +off[2] && args['--device'] !== 'none') {
      const L = kvLayers(meta);
      const place = targetPlacement({ L, args });
      const price = (observed) => kvCacheMb({
        meta, ctx: target.nCtx, ...slotsOf(args), ub: Number(args['--ubatch-size']) || 512,
        kType: String(args['--cache-type-k'] || 'f16').toLowerCase(), vType: String(args['--cache-type-v'] || 'f16').toLowerCase(),
        mtpActive: usesInModelMtp(args), place, observed,
      }).cardMb;
      const onCard = (re) => [...targetBody.matchAll(re)].reduce((a, m) => a + (/^CPU|_Host$/.test(m[1]) ? 0 : +m[2]), 0);
      const rsShare = recurrentShare({ meta, L, place, ctx: target.nCtx });
      placed.push({
        runId: r.id, name: path.basename(r.model_path), off: `${off[1]}/${off[2]}`,
        unitsOk: place.ngl === +off[1] && place.units === +off[2],
        actual: onCard(/llama_kv_cache:\s+(\S+) KV buffer size\s*=\s*([\d.]+) MiB/g),
        header: price(null), learned: obsGroups.length ? price({ groups: obsGroups, nCtx: target.nCtx }) : null,
        rsActual: rsM ? onCard(/llama_memory_recurrent:\s+(\S+) RS buffer size\s*=\s*([\d.]+) MiB/g) : null,
        rsPred: rsM ? +rsM[1] * rsShare : null,
      });
    }
    checked++;
    const name = path.basename(r.model_path);
    if (!perModel.has(name)) {
      perModel.set(name, { runs: 0, worst: 0, sample: { runId: r.id, nCtx: target.nCtx, actualMib, predMb: pred.mb, errPct, caches } });
    }
    const e = perModel.get(name);
    e.runs++;
    if (Math.abs(errPct) > Math.abs(e.worst)) e.worst = errPct;
    if (VERBOSE) {
      console.log(`run ${r.id} ${name.slice(0, 42)} ctx=${target.nCtx} actual=${actualMib.toFixed(1)} pred=${pred.mb.toFixed(1)} err=${errPct.toFixed(1)}%`);
    }
  }

  const list = [...perModel.entries()].sort((a, b) => Math.abs(b[1].worst) - Math.abs(a[1].worst));
  console.log(`\n=== KV estimator vs logged truth — ${checked} runs, ${perModel.size} models (${skipped} skipped) ===\n`);
  console.log('  worst%   runs  ctx       actual MiB   pred MiB   model');
  for (const [name, e] of list) {
    const s = e.sample;
    console.log(`  ${e.worst >= 0 ? '+' : ''}${e.worst.toFixed(1).padStart(6)}  ${String(e.runs).padStart(4)}  ${String(s.nCtx).padStart(8)}  ${s.actualMib.toFixed(1).padStart(10)}  ${s.predMb.toFixed(1).padStart(9)}   ${name.slice(0, 44)}`);
  }
  if (rs.length) {
    const byModel = new Map();
    for (const e of rs) if (!byModel.has(e.name) || Math.abs(e.rsErr) > Math.abs(byModel.get(e.name).rsErr)) byModel.set(e.name, e);
    console.log(`
=== recurrent (SSM) state — ${rs.length} runs, ${byModel.size} models ===
`);
    console.log('  worst%   actual MiB   pred MiB   model');
    for (const [name, e] of byModel) {
      console.log(`  ${e.rsErr >= 0 ? '+' : ''}${e.rsErr.toFixed(1).padStart(6)}  ${e.rsActual.toFixed(1).padStart(10)}  ${e.rsPred.toFixed(1).padStart(9)}   ${name.slice(0, 44)}`);
    }
  }

  // --- cross-validation: does ONE observation price a DIFFERENT context? -----
  // This is the whole claim of schema v7. Each model's first observation is used
  // to predict every OTHER run of that model, most of them at other contexts.
  const xerr = [];
  for (const x of xval) {
    const obs = obsByModel.get(x.model);
    if (!obs || obs.nCtx === x.nCtx) continue;      // same ctx proves nothing
    const pred = kvFromObserved({
      observed: obs,
      cells: cacheCells({ meta: x.meta, ctx: x.nCtx, ...slotsOf(x.args), ub: Number(x.args['--ubatch-size']) || 512 }),
      kType: String(x.args['--cache-type-k'] || 'f16').toLowerCase(),
      vType: String(x.args['--cache-type-v'] || 'f16').toLowerCase(),
    });
    if (!(x.actualMib > 0)) continue;
    xerr.push({ ...x, err: ((pred.mb - x.actualMib) / x.actualMib) * 100 });
    // Head-to-head on the SAME target. The GGUF prediction includes the MTP
    // head term when drafting is engaged; the observed groups never do (the
    // parser suppresses that block), so compare it against the own-cache total.
    head2head.push({
      runId: x.runId, model: x.model,
      gguf: ((x.ggufMb - x.mtpMib - x.actualMib) / x.actualMib) * 100,
      obs: ((pred.mb - x.actualMib) / x.actualMib) * 100,
    });
  }
  if (xerr.length) {
    const within = (n) => xerr.filter((e) => Math.abs(e.err) <= n).length;
    const worst = xerr.reduce((a, b) => (Math.abs(b.err) > Math.abs(a.err) ? b : a));
    console.log(`
=== cross-validation: one observation -> a DIFFERENT context ===
`);
    console.log(`  ${xerr.length} run/context pairs across ${obsByModel.size} models`);
    console.log(`  within 1%: ${within(1)}   within 5%: ${within(5)}   within 10%: ${within(10)}`);
    console.log(`  worst: ${worst.err.toFixed(1)}% (run ${worst.runId}, ctx ${worst.nCtx}, ${worst.model.split(/[\\/]/).pop().slice(0, 40)})`);
  }

  if (head2head.length) {
    const better = head2head.filter((h) => Math.abs(h.obs) < Math.abs(h.gguf) - 0.5).length;
    const worse = head2head.filter((h) => Math.abs(h.obs) > Math.abs(h.gguf) + 0.5).length;
    const tie = head2head.length - better - worse;
    const mean = (f) => (head2head.reduce((a, h) => a + Math.abs(f(h)), 0) / head2head.length);
    console.log(`
=== head-to-head on the same runs: observed vs GGUF-derived ===
`);
    console.log(`  observed better: ${better}   worse: ${worse}   tie: ${tie}   (of ${head2head.length})`);
    console.log(`  mean |error|  GGUF ${mean((h) => h.gguf).toFixed(1)}%   observed ${mean((h) => h.obs).toFixed(1)}%`);
    const regressions = head2head.filter((h) => Math.abs(h.obs) > Math.abs(h.gguf) + 5);
    if (regressions.length) {
      const byModel = new Map();
      for (const h of regressions) if (!byModel.has(h.model)) byModel.set(h.model, h);
      console.log(`  models where observed is >5pp WORSE (${byModel.size}):`);
      for (const [name, h] of [...byModel].slice(0, 8)) {
        console.log(`    gguf ${h.gguf.toFixed(1)}%  obs ${h.obs.toFixed(1)}%  ${name.split(/[\\/]/).pop().slice(0, 44)}`);
      }
    }
  }

  if (placed.length) {
    const close = (a, b) => Math.abs(a - b) <= Math.max(1, b * 0.01);
    const part = (what, of, ok) => {
      const bad = of.filter((p) => !ok(p));
      console.log(`  ${what.padEnd(44)} ${of.length - bad.length} of ${of.length}${bad.length ? `   first miss: run ${bad[0].runId} ${bad[0].off} ${bad[0].name.slice(0, 40)} ${JSON.stringify(bad[0])}` : ''}`);
    };
    console.log(`
=== partial offload: what is on the card — ${placed.length} runs, ${new Set(placed.map((p) => p.name)).size} models ===
`);
    part('layers on the card, as llama.cpp counts them', placed, (p) => p.unitsOk);
    part('KV on the card within 1%, from the header', placed, (p) => close(p.header, p.actual));
    part('KV on the card within 1%, learned shape', placed.filter((p) => p.learned != null), (p) => close(p.learned, p.actual));
    part('recurrent state on the card within 1%', placed.filter((p) => p.rsActual != null), (p) => close(p.rsPred, p.rsActual));
  }

  if (BACKFILL) {
    const stmt = db.prepare('UPDATE runs SET kv_observed_json = ? WHERE id = ?');
    const tx = db.transaction((pairs) => { for (const [json, id] of pairs) stmt.run(json, id); });
    tx(backfill);
    console.log(`
  backfilled kv_observed_json onto ${backfill.length} runs`);
  }

  const worstAll = list.length ? Math.max(...list.map(([, e]) => Math.abs(e.worst))) : 0;
  const within10 = list.filter(([, e]) => Math.abs(e.worst) <= 10).length;
  console.log(`\n  models within 10%: ${within10}/${list.length}   worst absolute error: ${worstAll.toFixed(1)}%`);
  db.close();
}
