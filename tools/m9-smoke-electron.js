'use strict';
// M9 gate: crash surfacing end-to-end (real llama-server, real failures ->
// readable cards), restart policy decisions, orphan-scan machinery, and startup
// reconciliation. Uses the real llama-server exe (no model needed for the
// unknown-flag and file-not-found modes — both fail before any load).
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert, makeTestGguf, sleep, requireBuild } = require('./_smoke-helpers');

setupSmokeEnv('M9');
// The health-timeout finish path (2026-09-05 legs) cannot wait five minutes
// per run; the supervisor reads this before the real-exe legs, which all
// exit long before any health gate matters.
process.env.SINDRI_HEALTH_TIMEOUT_MS = '4000';

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const { getDb } = require('../src/main/db');
    const builds = require('../src/main/builds');
    const reg = require('../src/main/flag-registry');
    const profiles = require('../src/main/profiles');
    const supervisor = require('../src/main/supervisor');
    const orphans = require('../src/main/orphans');

    const { current } = requireBuild();
    const build = (await builds.registerBuild(current)).build;
    await reg.ensureRegistry(build.id);

    const waitTerminal = async (runId, timeoutMs = 60_000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const row = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(runId);
        if (row && row.ended_at) return row;
        await sleep(250);
      }
      throw new Error('run never reached a terminal state');
    };

    // --- stale-alias polarity guard (2026-07-19, the --no-mmproj-offload no-op):
    // a profile pasted with a negative alias must NOT keep spawning it after the
    // user flips the toggle back on. The remembered alias wins only while it
    // still expresses the value.
    {
      const flags = reg.loadRegistry(build.id);
      const off = flags.find((f) => (f.aliases || []).includes('--mmproj-offload'));
      if (off) {
        const mkProfile = (value) => ({
          args_json: JSON.stringify({ [off.name]: value }),
          order_json: JSON.stringify({
            order: [{ kind: 'flag', name: off.name }],
            boolAliases: { [off.name]: '--no-mmproj-offload' },
          }),
          unrecognized_json: '[]',
        });
        const argvOn = supervisor.buildArgv(mkProfile(true), flags, 12345);
        assert(!argvOn.includes('--no-mmproj-offload') && argvOn.includes(off.name),
          `stale negative alias overrode value=true: ${argvOn.join(' ')}`);
        const argvOff = supervisor.buildArgv(mkProfile(false), flags, 12345);
        assert(argvOff.includes('--no-mmproj-offload'),
          `matching negative alias not honored for value=false: ${argvOff.join(' ')}`);
        ok('buildArgv: stale bool alias never overrides the value');
      } else {
        ok('build lacks --mmproj-offload — polarity guard tested via m4 only');
      }
    }

    // --- the embedder's prompt cache (2026-10-15): an embedding profile gets
    // `--cache-ram 0` from the registry's own spelling, unless it set one;
    // a chat profile and a build without the flag get nothing.
    {
      const flags = reg.loadRegistry(build.id);
      const cram = flags.find((f) => (f.aliases || []).includes('--cache-ram'));
      const emb = flags.find((f) => (f.aliases || []).includes('--embedding') || (f.aliases || []).includes('--embeddings'));
      if (cram && emb) {
        const mk = (args) => ({ args_json: JSON.stringify(args), order_json: null, unrecognized_json: '[]' });
        const valueAfter = (argv, name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
        const embArgv = supervisor.buildArgv(mk({ [emb.name]: true }), flags, 12345);
        assert(valueAfter(embArgv, cram.name) === '0', `embedder argv lacks ${cram.name} 0: ${embArgv.join(' ')}`);
        const setArgv = supervisor.buildArgv(mk({ [emb.name]: true, [cram.name]: '512' }), flags, 12345);
        assert(setArgv.filter((t) => t === cram.name).length === 1 && valueAfter(setArgv, cram.name) === '512',
          `profile-set ${cram.name} was overridden: ${setArgv.join(' ')}`);
        const chatArgv = supervisor.buildArgv(mk({ '--ctx-size': '4096' }), flags, 12345);
        assert(!chatArgv.includes(cram.name), `chat profile got ${cram.name}: ${chatArgv.join(' ')}`);
        const oldArgv = supervisor.buildArgv(mk({ [emb.name]: true }), flags.filter((f) => f !== cram), 12345);
        assert(!oldArgv.includes(cram.name), 'a build without --cache-ram got it injected');
        ok(`buildArgv: embedder gets ${cram.name} 0; profile value, chat and old builds untouched`);
      } else {
        ok(`build lacks ${cram ? '--embedding' : '--cache-ram'} — prompt-cache injection not applicable`);
      }
    }

    // --- verbosity for a CPU-only profile (2026-10-17): `--device none` gets
    // 3, because 4 prints device_info and opens a ~300 MiB CUDA context; any
    // other profile gets 4; a profile that set its own level keeps it.
    {
      const flags = reg.loadRegistry(build.id);
      const lv = flags.find((f) => (f.aliases || []).includes('--log-verbosity') || (f.aliases || []).includes('-lv'));
      const dev = flags.find((f) => (f.aliases || []).includes('--device'));
      if (lv && dev) {
        const mk = (args) => ({ args_json: JSON.stringify(args), order_json: null, unrecognized_json: '[]' });
        const valueAfter = (argv, name) => { const i = argv.indexOf(name); return i < 0 ? null : argv[i + 1]; };
        const cpu = supervisor.buildArgv(mk({ [dev.name]: 'none', '--n-gpu-layers': '0' }), flags, 12345);
        assert(valueAfter(cpu, lv.name) === '3', `a --device none profile must get ${lv.name} 3: ${cpu.join(' ')}`);
        const cpuCase = supervisor.buildArgv(mk({ [dev.name]: ' None ' }), flags, 12345);
        assert(valueAfter(cpuCase, lv.name) === '3', `--device " None " must read as CPU-only: ${cpuCase.join(' ')}`);
        const gpu = supervisor.buildArgv(mk({ [dev.name]: 'CUDA0' }), flags, 12345);
        assert(valueAfter(gpu, lv.name) === '4', `a --device CUDA0 profile must keep ${lv.name} 4: ${gpu.join(' ')}`);
        const plain = supervisor.buildArgv(mk({ '--ctx-size': '4096' }), flags, 12345);
        assert(valueAfter(plain, lv.name) === '4', `a plain profile must get ${lv.name} 4: ${plain.join(' ')}`);
        const own = supervisor.buildArgv(mk({ [dev.name]: 'none', [lv.name]: '2' }), flags, 12345);
        assert(own.filter((t) => t === lv.name).length === 1 && valueAfter(own, lv.name) === '2', `a profile-set level was overridden: ${own.join(' ')}`);
        ok(`buildArgv: --device none gets ${lv.name} 3; GPU and plain profiles 4; a profile's own level stands`);
      } else {
        ok(`build lacks ${lv ? '--device' : '--log-verbosity'} — CPU-only verbosity not applicable`);
      }
    }

    // --- the bounded run log (2026-10-15): head, then two tail segments used
    // in turn; the tail read takes the newest lines across them; lines past
    // the write buffer are dropped and counted, never queued without limit.
    {
      const runLog = require('../src/main/run-log');
      const os = require('node:os');
      const fs = require('node:fs');
      const path = require('node:path');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sindri-m9-runlog-'));
      const head = path.join(dir, 'run-1.log');
      const log = runLog.createRunLog(head, { headMax: 2000, tailMax: 1000 });
      for (let i = 0; i < 400; i++) log.write(`line ${String(i).padStart(4, '0')} ${'x'.repeat(20)}`);
      log.end();
      await sleep(300);
      const sizes = [head, runLog.tailPath(head, 1), runLog.tailPath(head, 2)].map((p) => fs.statSync(p).size);
      assert(sizes[0] <= 2000 + 200 && sizes[1] <= 1000 + 200 && sizes[2] <= 1000 + 200, `segments over their caps: ${sizes.join(', ')}`);
      assert(fs.readFileSync(head, 'utf8').startsWith('line 0000'), 'head lost the first lines');
      const tail = runLog.readTail(head, 5);
      assert(tail.length === 5 && tail[4].startsWith('line 0399'), `tail read wrong: ${JSON.stringify(tail)}`);
      const many = runLog.readTail(head, 60);
      assert(many[many.length - 1].startsWith('line 0399') && many.length > 30, `tail across segments: ${many.length} lines`);

      const dropHead = path.join(dir, 'run-2.log');
      const dropLog = runLog.createRunLog(dropHead, { maxBuffered: 1000 });
      for (let i = 0; i < 5000; i++) dropLog.write(`burst ${i} ${'y'.repeat(60)}`);
      dropLog.end();
      await sleep(300);
      const dropText = fs.readFileSync(dropHead, 'utf8');
      assert(/\[sindri\] \d+ log lines dropped: the disk fell behind/.test(dropText), 'a burst past the buffer did not report its drops');
      fs.rmSync(dir, { recursive: true, force: true });
      ok('run log: head + rotating tail stay within caps, tail read spans segments, bursts drop with a count');
    }

    // --- the companion spill watch (2026-10-15): counter lines as Get-Counter
    // prints them, and every branch of the restart decision. Figures are the
    // field's: a fresh embeddinggemma-2 reads 748 MB dedicated + 116 MB shared.
    {
      const watch = require('../src/main/companion-watch');
      const mem = watch.parseCounterLines([
        '\\\\desktop-1\\gpu process memory(pid_53344_luid_0x00000000_0x00013234_phys_0)\\shared usage|121634816',
        '\\\\desktop-1\\gpu process memory(pid_53344_luid_0x00000000_0x00013234_phys_0)\\dedicated usage|784334848',
        '\\\\desktop-1\\gpu process memory(pid_777_luid_0x00000000_0x00013234_phys_0)\\shared usage|786432000',
        '\\\\desktop-1\\gpu process memory(pid_777_luid_0x00000000_0x00013234_phys_0)\\dedicated usage|125829120',
        'garbage line',
      ].join('\r\n'));
      const fresh = mem.get(53344), spilled = mem.get(777);
      assert(fresh && Math.round(fresh.sharedMb) === 116 && Math.round(fresh.dedicatedMb) === 748, `counter parse: ${JSON.stringify(fresh)}`);
      assert(!watch.isSpilled(fresh) && watch.isSpilled(spilled), 'a fresh companion read as spilled, or a spilled one as fresh');
      const base = { sample: spilled, freeMb: 9000, ageMs: 600_000, now: 10_000_000 };
      const d1 = watch.decide({ ...base, streak: 0 });
      assert(d1.action === 'wait' && d1.streak === 1, `first spilled sample must only confirm: ${JSON.stringify(d1)}`);
      assert(watch.decide({ ...base, streak: 1 }).action === 'restart', 'second spilled sample with room did not restart');
      assert(watch.decide({ ...base, streak: 1, freeMb: 800 }).action === 'wait', 'restarted with no room on the card');
      assert(watch.decide({ ...base, streak: 1, freeMb: null }).action === 'wait', 'restarted with free VRAM unknown');
      assert(watch.decide({ ...base, streak: 1, busy: 'a sweep is measuring' }).action === 'wait', 'restarted during a sweep');
      assert(watch.decide({ ...base, streak: 1, lastRestartAt: base.now - 60_000 }).action === 'wait', 'restarted inside the cooldown');
      assert(watch.decide({ ...base, streak: 1, ageMs: 30_000 }).action === 'ok', 'judged a run still settling');
      assert(watch.decide({ ...base, sample: fresh, streak: 1 }).action === 'ok' && watch.decide({ ...base, sample: fresh, streak: 1 }).streak === 0,
        'a fresh sample did not clear the streak');
      ok('companion watch: counter parse, spill test, and the restart decision (confirm, room, busy, cooldown, settling)');
    }

    // --- failure mode 1: unknown flag (instant exit, must NOT restart) ---
    // The bad flag arrives via the unrecognized bucket — exactly how a pasted
    // config with a fake flag would launch if the user overrides the warnings.
    const p1 = await profiles.saveProfile({
      name: 'crash-unknown-flag', buildId: build.id,
      args: {}, order: null,
      unrecognized: [{ tokens: ['--definitely-not-a-real-flag', 'on'], reason: 'smoke' }],
      restartOnCrash: true, // even with restart ON, unknown-flag must not restart
    });
    const s1 = await supervisor.startProfile(p1.id);
    assert(s1.ok, `start 1 failed: ${JSON.stringify(s1)}`);
    const r1 = await waitTerminal(s1.runId);
    assert(r1.failure_mode === 'unknown-flag', `mode 1: expected unknown-flag, got ${r1.failure_mode} (exit ${r1.exit_code})`);
    ok(`unknown flag -> '${r1.failure_mode}' card (exit ${r1.exit_code})`);

    // Hard rule 4: no restart on unknown-flag. Wait past the first backoff window.
    await sleep(3000);
    const restarts1 = getDb().prepare('SELECT COUNT(*) c FROM runs WHERE restart_of = ?').get(s1.runId).c;
    assert(restarts1 === 0, 'unknown-flag exit WAS restarted — hard rule 4 violated');
    ok('no restart on unknown-flag (hard rule 4)');

    // --- failure mode 2: file not found ---
    const p2 = await profiles.saveProfile({
      name: 'crash-missing-model', buildId: build.id,
      args: { '--model': 'C:\\nope\\definitely-missing.gguf' },
    });
    const s2 = await supervisor.startProfile(p2.id, { stopActive: true });
    assert(s2.ok, `start 2 failed: ${JSON.stringify(s2)}`);
    const r2 = await waitTerminal(s2.runId);
    assert(r2.failure_mode === 'file-not-found', `mode 2: expected file-not-found, got ${r2.failure_mode} (exit ${r2.exit_code})`);
    ok(`missing model -> '${r2.failure_mode}' card`);

    // Runs rows carry the estimator/actual columns (AD-6 shape check).
    const cols = Object.keys(r2);
    for (const c of ['load_time_ms', 'vram_estimate_mb', 'vram_actual_mb', 'tok_s', 'actual_json', 'log_path', 'args_json']) {
      assert(cols.includes(c), `runs row missing ${c}`);
    }
    // v3 (2026-07-21): args frozen at spawn — the profile can mutate afterwards,
    // the run must still say what it actually launched with.
    const frozen = JSON.parse(r2.args_json || 'null');
    assert(frozen && frozen['--model'], `args snapshot missing/empty: ${r2.args_json}`);
    assert(cols.includes('kv_observed_json'), 'runs row missing kv_observed_json (schema v7)');
    ok('runs rows carry sweep-ready columns (incl. args frozen at spawn)');

    // --- v7: observed cache geometry reaches the DB --------------------------
    // Lesson #16, third time: the parser firing is NOT the same as the value
    // being stored. m8 proves the events; only a row read proves persistence.
    // Driven through the real handleLogEvent -> kvObservedJson path with run
    // 2077's verbatim lines, then written and read back as a runs row.
    const NEWLINE = String.fromCharCode(10);
    const { createLogParser } = require('../src/main/log-parser');
    const rt = { runId: r2.id, state: 'loading', actuals: {}, vramActualByDevice: {} };
    const lp = createLogParser({ onEvent: (e) => supervisor.handleLogEvent(rt, e) });
    lp.push([
      'llama_context: n_ctx                 = 200192',
      'llama_context: n_ubatch              = 512',
      'srv    load_model: initializing, n_slots = 4, n_ctx_slot = 200192',
      'llama_kv_cache: size = 1099.69 MiB (200192 cells,   5 layers,  4/1 seqs), K (q4_0):  549.84 MiB, V (q4_0):  549.84 MiB',
      'llama_kv_cache: size =  253.12 MiB (  4608 cells,  25 layers,  4/1 seqs), K (q4_0):  126.56 MiB, V (q4_0):  126.56 MiB',
      '',
    ].join(NEWLINE));
    const payload = supervisor.kvObservedJson(rt);
    assert(payload, 'kvObservedJson produced nothing from real cache lines');
    getDb().prepare('UPDATE runs SET kv_observed_json = ? WHERE id = ?').run(payload, r2.id);
    const stored = JSON.parse(getDb().prepare('SELECT kv_observed_json FROM runs WHERE id = ?').get(r2.id).kv_observed_json);
    assert(stored.nCtx === 200192 && stored.nSeq === 4, `observation header wrong: ${JSON.stringify(stored)}`);
    assert(stored.groups.length === 2, `expected 2 groups, got ${stored.groups.length}`);
    const fullG = stored.groups.find((g) => !g.windowed);
    const swaG = stored.groups.find((g) => g.windowed);
    assert(fullG && fullG.layers === 5 && fullG.embdPerLayer === 1024, `full group wrong: ${JSON.stringify(fullG)}`);
    assert(swaG && swaG.layers === 25 && swaG.embdPerLayer === 2048, `windowed group wrong: ${JSON.stringify(swaG)}`);
    ok('v7: observed cache geometry survives storage and reads back windowed-tagged');

    // And the estimator picks it up through the SAME lookup the app uses --
    // proving the wiring, not just the function.
    // (This run is the one whose model file is missing: it never became ready,
    // and only a run that did teaches anything. Given a load time here.)
    const kvObs = require('../src/main/kv-observations');
    const readyIn = (ms) => getDb().prepare('UPDATE runs SET load_time_ms = ? WHERE id = ?').run(ms, r2.id);
    readyIn(1200);
    kvObs.clearCache();
    const found = kvObs.latestForModel(JSON.parse(r2.args_json)['--model']);
    assert(found && found.groups && found.groups.length === 2,
      `latestForModel did not return the stored observation: ${JSON.stringify(found)}`);
    ok('v7: latestForModel resolves the observation by model path');

    // What a PARTIAL run teaches about the recurrent state (3.5.5). The line
    // Sindri reads, `llama_memory_recurrent: size =`, is the model's whole
    // state wherever it sits; until 3.5.5 it was divided by the offload share
    // as if it were the card's part, and this run (2875, 15 of 66 units) taught
    // Sindri that the model needs 10,534 MiB. The file says 2,394.
    const RUN_2875 = [
      'load_tensors: offloaded 15/66 layers to GPU',
      'llama_context: n_ctx                 = 262144',
      'llama_context: n_ubatch              = 512',
      'llama_kv_cache:        CPU KV buffer size =  3456.00 MiB',
      'llama_kv_cache:      CUDA0 KV buffer size =  1152.00 MiB',
      'llama_kv_cache: size = 4608.00 MiB (262144 cells,  16 layers,  4/1 seqs), K (q4_0): 2304.00 MiB, V (q4_0): 2304.00 MiB',
      'llama_memory_recurrent:        CPU RS buffer size =  1945.12 MiB',
      'llama_memory_recurrent:      CUDA0 RS buffer size =   448.88 MiB',
      'llama_memory_recurrent: size = 2394.00 MiB (     4 cells,  64 layers,  4 seqs  3 rs_seq), R (f32):   90.00 MiB, S (f32): 2304.00 MiB',
    ];
    const rtP = { runId: r2.id, state: 'loading', actuals: {}, vramActualByDevice: {} };
    const lpP = createLogParser({ onEvent: (e) => supervisor.handleLogEvent(rtP, e) });
    lpP.push(RUN_2875.concat('').join(NEWLINE));
    const learned = supervisor.kvObservedJson(rtP);
    assert(JSON.parse(learned).recurrentMib === 2394, `the whole recurrent state: ${learned}`);
    const estimateOf = (json, extra) => {
      getDb().prepare('UPDATE runs SET kv_observed_json = ? WHERE id = ?').run(json, r2.id);
      kvObs.clearCache();
      const model = JSON.parse(r2.args_json)['--model'];
      return kvObs.estimateWithObservations({
        meta: { architecture: 'qwen35', numLayers: 65, nextnPredictLayers: 1, fullAttentionInterval: 4, headCount: 24, headCountKv: 4, keyLength: 256, embeddingLength: 3072, ssmStateSize: 16, ssmInnerSize: 6144, sizeBytes: 12 * 1024 ** 3 },
        args: { '--model': model, '--ctx-size': '262144', '--n-gpu-layers': '99', '--cache-type-k': 'q4_0', '--cache-type-v': 'q4_0', ...extra }, vramTotalMb: 16302,
      });
    };
    const now = estimateOf(learned);
    assert(now.recurrentMb === 2394 && now.recurrentCounted, `every layer on the card counts 2,394 MB, not ${now.recurrentMb}`);
    // The same run priced at its own flags: what its log says the card held
    // (448.88 recurrent; 1,152 of cache, and 1,024 for the MTP head's own).
    const own = estimateOf(learned, { '--n-gpu-layers': '15', '--spec-type': 'draft-mtp' });
    assert(own.recurrentMb === 449 && own.kvMb === 2176, `at -ngl 15 of 66: recurrent ${own.recurrentMb} (449), cache ${own.kvMb} (2,176)`);
    // A row an older Sindri stored keeps its wrong figure; reading it must not.
    const old = estimateOf(JSON.stringify({ ...JSON.parse(learned), recurrentFullMib: 2394 / (15 / 66), offloadShare: 15 / 66 }));
    assert(old.recurrentMb === 2394, `a row stored before 3.5.5 reads right too: ${old.recurrentMb}`);
    ok('a partial run teaches the whole recurrent state, and an older row no longer inflates it (run 2875)');

    // The compute buffers reach the row and the next estimate (3.5.5): run 5708's
    // lines, the target's and its drafter's, the host's own left out. The same
    // lines come twice in a real log (a re-reservation); the largest counts.
    const rtC = { runId: r2.id, state: 'loading', actuals: {}, vramActualByDevice: {} };
    const lpC = createLogParser({ onEvent: (e) => supervisor.handleLogEvent(rtC, e) });
    lpC.push([
      'llama_context: n_ctx                 = 131072',
      'llama_context: n_ubatch              = 512',
      'llama_kv_cache: size =  576.00 MiB (131072 cells,   4 layers,  4/1 seqs), K (q4_0):  288.00 MiB, V (q4_0):  288.00 MiB',
      'llama_kv_cache: size =   28.12 MiB (  2560 cells,  20 layers,  4/1 seqs), K (q4_0):   14.06 MiB, V (q4_0):   14.06 MiB',
      'sched_reserve:      CUDA0 compute buffer size =   851.46 MiB',
      'sched_reserve:  CUDA_Host compute buffer size =  9176.53 MiB', // run 5708 says 176.53; made the larger, or leaving it out proves nothing
      "common_speculative_init_result: loading draft model 'M:\\x\\mtp.gguf'",
      'sched_reserve:      CUDA0 compute buffer size =   658.54 MiB',
      'sched_reserve:  CUDA_Host compute buffer size =   142.54 MiB',
      'sched_reserve:      CUDA0 compute buffer size =   600.00 MiB',
      '',
    ].join(NEWLINE));
    const taughtC = JSON.parse(supervisor.kvObservedJson(rtC));
    assert(taughtC.compute && taughtC.compute.mainMib === 851.46 && taughtC.compute.draftMib === 658.54, `both buffers stored, the card's only: ${JSON.stringify(taughtC.compute)}`);
    const e4bMeta = {
      architecture: 'gemma4', numLayers: 42, sharedKvLayers: 18, headCount: 8, headCountKv: 2, keyLength: 512, keyLengthSwa: 256,
      embeddingLength: 2560, slidingWindow: 512, swaLayerFraction: 35 / 42, sizeBytes: 4.5 * 1024 ** 3, swaPerLayer: Array.from({ length: 42 }, (_, i) => (i + 1) % 6 !== 0),
    };
    const modelC = JSON.parse(r2.args_json)['--model'];
    const argsC = { '--model': modelC, '--ctx-size': '131072', '--n-gpu-layers': '21' };
    const rowArgs = (args, taught = taughtC) => getDb().prepare('UPDATE runs SET kv_observed_json = ?, args_json = ? WHERE id = ?').run(JSON.stringify(taught), JSON.stringify(args), r2.id);
    const computeNow = (args = argsC) => { kvObs.clearCache(); return kvObs.estimateWithObservations({ meta: e4bMeta, args, vramTotalMb: 16302 }).computeMb; };
    rowArgs(argsC);
    assert(computeNow() === 851, `the next estimate uses it: ${computeNow()}`);
    // A drafter that works in the model's own buffer (3.5.6, b13359) adds none.
    // What 3.5.5 stored for such a run is that buffer under both names.
    const e4bHead = { ...argsC, '--spec-type': 'draft-mtp' };
    e4bMeta.nextnPredictLayers = 1;
    rowArgs(e4bHead);
    assert(computeNow(e4bHead) === 1510, `two buffers when there are two: ${computeNow(e4bHead)}`);
    rowArgs(e4bHead, { ...taughtC, compute: { mainMib: 851.46, draftMib: 0, draftShared: true } });
    assert(computeNow(e4bHead) === 851, `one when they share it: ${computeNow(e4bHead)}`);
    rowArgs(e4bHead, { ...taughtC, compute: { mainMib: 851.46, draftMib: 851.46 } });
    assert(computeNow(e4bHead) === 851, `and for a row 3.5.5 stored: ${computeNow(e4bHead)}`);
    delete e4bMeta.nextnPredictLayers;
    // A profile pointed at another model keeps its old runs; they are not the new model's.
    rowArgs({ ...argsC, '--model': 'M:\\another\\model.gguf' });
    assert(computeNow() !== 851, 'a run of another model under the same profile teaches nothing');
    getDb().prepare('UPDATE runs SET args_json = ? WHERE id = ?').run(r2.args_json, r2.id);
    ok('the compute buffers of a run are stored and priced at the next estimate, for that model only (run 5708)');

    // --- what one launch may teach (3.5.5, B17) -------------------------------
    // The lines of CPU-only probes of b13359 (2026-12-16), through the real
    // parser and the real row, then priced at a config that was not launched. Each
    // launch is an ordinary one, and each taught a layer several times too wide or
    // a window as the whole context, until this model was launched again.
    const shapeOf = (lines) => {
      const rtS = { runId: r2.id, state: 'loading', actuals: {}, vramActualByDevice: {} };
      createLogParser({ onEvent: (e) => supervisor.handleLogEvent(rtS, e) }).push(lines.concat('').join(NEWLINE));
      return supervisor.kvObservedJson(rtS);
    };
    const size = (mib, cells, layers, seqs, type = 'q8_0') => `llama_kv_cache: size = ${mib} MiB (${cells} cells, ${layers} layers,  ${seqs} seqs), K (${type}): ${mib / 2} MiB, V (${type}): ${mib / 2} MiB`;
    const iswa = ({ ctx, full, swa }) => [
      `llama_context: n_ctx                 = ${ctx}`,
      'llama_context: n_ubatch              = 512',
      `llama_kv_cache_iswa: creating non-SWA KV cache, size = ${full[1]} cells`, size(...full),
      `llama_kv_cache_iswa: creating     SWA KV cache, size = ${swa[1]} cells`, size(...swa),
    ];
    const slots = (n, ctx) => [`srv    load_model: initializing, n_slots = ${n}, n_ctx_slot = ${ctx}`, `slot   load_model: id  0 | task -1 | new slot, n_ctx = ${ctx}`];
    const spark = { architecture: 'spark2_5', numLayers: 36, headCount: 16, headCountKv: 4, keyLength: 256, embeddingLength: 2560, slidingWindow: 512, sizeBytes: 2.6 * 1024 ** 3 };
    const kvAt = (json, extra, meta = spark) => {
      getDb().prepare('UPDATE runs SET kv_observed_json = ? WHERE id = ?').run(json, r2.id);
      kvObs.clearCache();
      return kvObs.estimateWithObservations({ meta, vramTotalMb: 16302,
        args: { '--model': modelC, '--ctx-size': '32768', '--n-gpu-layers': '99', '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0', ...extra } }).kvMb;
    };
    const near = (got, want, what) => assert(Math.abs(got - want) <= 1, `${what}: ${got} MiB, llama.cpp built ${want}`);

    // -c 2048: no longer than the window, so both caches hold the same cells.
    const short = shapeOf([...iswa({ ctx: 2048, full: [38.25, 2048, 9, '4/1'], swa: [114.75, 2048, 27, '4/1'] }), ...slots(4, 2048)]);
    near(kvAt(short), 755.44, 'learned at -c 2048, priced at 32,768');
    ok('a launch at a context no longer than the window does not teach that every layer holds the whole context');

    // --parallel 4: four caches, the cells of one printed beside the MiB of all.
    const four = shapeOf([...iswa({ ctx: 32768, full: [612, 8192, 9, '4/4'], swa: [229.5, 1024, 27, '4/4'] }), ...slots(4, 8192)]);
    near(kvAt(four), 755.44, 'learned with --parallel 4, priced without');
    near(kvAt(four, { '--parallel': '4' }), 841.5, 'learned with --parallel 4, priced with it');
    assert(JSON.parse(four).nCtx === 32768, `the context is the context's, not one slot's: ${four}`);
    const lfm = shapeOf(['llama_context: n_ctx                 = 8192', size(51, 2048, 6, '4/4'), ...slots(4, 2048)]);
    near(kvAt(lfm, { '--ctx-size': '8192' }, { architecture: 'lfm2', numLayers: 16, headCount: 16, headCountKv: 8, keyLength: 64, embeddingLength: 1024, sizeBytes: 1.2 * 1024 ** 3 }), 51, 'LFM2 learned with --parallel 4, priced without');
    ok('a launch with --parallel 4 does not teach a layer four times as wide');

    // --swa-full: the windowed cache at the size of the whole context.
    const swaFull = shapeOf([...iswa({ ctx: 32768, full: [612, 32768, 9, '4/1'], swa: [1836, 32768, 27, '4/1'] }), ...slots(4, 32768)]);
    near(kvAt(swaFull), 755.44, 'learned with --swa-full, priced without');
    near(kvAt(swaFull, { '--swa-full': true }), 2448, 'learned with --swa-full, priced with it');
    ok('a launch with --swa-full teaches a window, and the flag prices it in full');

    // Two caches alike in everything but their kind are two caches. Composed
    // from run 1460 (gpt-oss, 12 full-context layers and 12 windowed, 1,024
    // cells in the window) at the context where the two are the same size.
    const alike = JSON.parse(shapeOf(iswa({ ctx: 1024, full: [6.75, 1024, 12, '4/1', 'q4_0'], swa: [6.75, 1024, 12, '4/1', 'q4_0'] })));
    assert(alike.groups.length === 2 && alike.groups.filter((g) => g.windowed).length === 1, `24 layers, not 12: ${JSON.stringify(alike.groups)}`);
    // A model that builds no windowed cache says nothing about kinds; and a build
    // that stopped naming them would leave the size to go by, as before.
    const unnamed = JSON.parse(shapeOf(iswa({ ctx: 32768, full: [612, 32768, 9, '4/1'], swa: [143.44, 2560, 27, '4/1'] }).filter((l) => !/creating/.test(l))));
    assert(JSON.stringify(unnamed.groups.map((g) => g.windowed)) === '[false,true]', `by size when nothing is named: ${JSON.stringify(unnamed.groups)}`);
    // The name belongs to the next cache only: Qwen4's second one is unnamed.
    const third = JSON.parse(shapeOf([...iswa({ ctx: 32768, full: [612, 32768, 9, '4/1'], swa: [143.44, 2560, 27, '4/1'] }), size(153, 32768, 9, '4/1')]));
    assert(third.groups.length === 3 && third.groups[2].windowed === false, `a cache nobody named is not the last one's kind: ${JSON.stringify(third.groups)}`);
    // Run 4823 started without -c: 561,152 tokens, and slots capped at 262,144.
    const capped = JSON.parse(shapeOf(['llama_context: n_ctx                 = 561152', size(5822.5, 561152, 10, '4/1'), ...slots(4, 262144)]));
    assert(capped.nCtx === 561152 && capped.groups[0].windowed === false, `run 4823's context: ${JSON.stringify(capped)}`);
    ok('a cache is learned by the kind llama.cpp gives it, and the context by its own line (runs 1460, 4823)');

    // Which runs teach: those that became ready, with this model. Nine newer rows
    // that must not, so a reader that looks at the newest few and then filters
    // finds nothing.
    const good = shapeOf([...iswa({ ctx: 32768, full: [612, 32768, 9, '4/1'], swa: [143.44, 2560, 27, '4/1'] }), ...slots(4, 32768)]);
    const cut = JSON.stringify({ ...JSON.parse(good), recurrentMib: 5000, groups: JSON.parse(good).groups.slice(0, 1) });
    const rowsAdded = [];
    const addRow = (json, ms, model) => {
      const id = getDb().prepare("INSERT INTO runs (profile_id, started_at, status, load_time_ms, args_json, kv_observed_json) VALUES (?, ?, 'failed', ?, ?, ?)")
        .run(r2.profile_id, r2.started_at, ms, JSON.stringify({ '--model': model }), json).lastInsertRowid;
      rowsAdded.push(id);
    };
    const priced = () => {
      getDb().prepare('UPDATE runs SET kv_observed_json = ? WHERE id = ?').run(good, r2.id);
      kvObs.clearCache();
      return kvObs.estimateWithObservations({ meta: spark, vramTotalMb: 16302, args: { '--model': modelC, '--ctx-size': '32768', '--n-gpu-layers': '99', '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0' } });
    };
    for (let i = 0; i < 9; i++) addRow(cut, null, modelC);
    near(priced().kvMb, 755.44, 'nine newer runs that died while loading');
    assert(priced().recurrentMb === 0, `nor do they teach a recurrent state: ${priced().recurrentMb}`);
    for (const id of rowsAdded.splice(0)) getDb().prepare('DELETE FROM runs WHERE id = ?').run(id);
    for (let i = 0; i < 9; i++) addRow(cut, 900, 'M:\\another\\model.gguf');
    near(priced().kvMb, 755.44, 'nine newer runs of another model under the same profile');
    assert(priced().recurrentMb === 0, `nor does another model's recurrent state count: ${priced().recurrentMb}`);
    for (const id of rowsAdded.splice(0)) getDb().prepare('DELETE FROM runs WHERE id = ?').run(id);
    addRow('{ not json', 900, modelC);
    near(priced().kvMb, 755.44, 'a newer row that cannot be read');
    for (const id of rowsAdded.splice(0)) getDb().prepare('DELETE FROM runs WHERE id = ?').run(id);
    readyIn(null);
    kvObs.clearCache();
    assert(kvObs.latestForModel(modelC) === null, 'a model that never became ready has taught nothing: its header answers');
    ok('only a run that became ready, with this very model, teaches: 9 newer ones that did not are passed over');

    // --- CUDA OOM: the classifier is table-tested in m8 on captured lines,
    // and the LIVE absurd-context launch lives in m8's full-fat leg since
    // 2026-09-07. It sat here env-gated from July and could never see its
    // subject: this gate's 4 s health gate (top of the file — a module
    // constant the supervisor reads once) killed the real model while it was
    // still allocating, so the one run it ever got reported `health-timeout`.
    // What a 2M context actually does on this machine is recorded there.

    // --- failure mode 3: the OS refuses the spawn (2026-09-05) ---
    // A build whose path exists but is not a runnable exe (here: a folder)
    // makes spawn() return with no pid and report ENOENT/EACCES on 'error' a
    // tick later — 'exit' never fires. Before the fix this threw out of
    // startProfile (updateRun with an undefined pid) and stranded a phantom
    // 'spawning' resident in `active` that blocked every exclusive launch.
    const goodPath = getDb().prepare('SELECT path FROM builds WHERE id = ?').get(build.id).path;
    getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run('C:\\Windows', build.id);
    let r4;
    try {
      const p4 = await profiles.saveProfile({ name: 'crash-spawn-refused', buildId: build.id, args: {} });
      const s4 = await supervisor.startProfile(p4.id, { stopActive: true });
      assert(s4.ok, `start 4 did not return ok: ${JSON.stringify(s4)}`);
      // waitForRun (2026-09-05): the promise the proxy's swap and the sweep's
      // candidate load wait on. It rejects with the facts once the run ends —
      // settled from the supervisor's own state change, no poll, no row read.
      const w4 = await supervisor.waitForRun(s4.runId, { timeoutMs: 10_000 }).then(() => null, (e) => e);
      assert(w4 && w4.state === 'failed' && w4.failureMode === 'spawn-error' && w4.card && w4.card.mode === 'spawn-error',
        `waitForRun on a refused spawn: ${w4 ? JSON.stringify({ state: w4.state, failureMode: w4.failureMode, card: w4.card && w4.card.mode, message: w4.message }) : 'resolved'}`);
      r4 = await waitTerminal(s4.runId, 10_000);
    } finally {
      getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(goodPath, build.id);
    }
    assert(r4.status === 'failed' && r4.failure_mode === 'spawn-error',
      `refused spawn: expected failed/spawn-error, got ${r4.status}/${r4.failure_mode}`);
    assert(!supervisor.listActive().some((x) => !supervisor.TERMINAL_STATES.includes(x.state)),
      'refused spawn left a live-looking resident in listActive');
    ok(`refused spawn -> failed/spawn-error, no phantom resident (${r4.stop_reason})`);
    // ...and the next exclusive launch is not blocked by it.
    const s5 = await supervisor.startProfile(p2.id);
    assert(s5.ok, `launch after refused spawn blocked: ${JSON.stringify(s5)}`);
    await waitTerminal(s5.runId);
    ok('exclusive launch proceeds after a refused spawn');
    // Stopping a finished run must not overwrite its recorded status.
    const stale = await supervisor.stopRun(s5.runId, 'smoke-stale-stop');
    assert(stale.ok === false && stale.reason === 'already-terminal', `stop on terminal run: ${JSON.stringify(stale)}`);
    const r5 = getDb().prepare('SELECT status FROM runs WHERE id = ?').get(s5.runId);
    assert(r5.status === 'failed', `terminal status overwritten by stop: ${r5.status}`);
    ok('stop on a finished run is refused and leaves the row alone');
    // waitForRun on a run that already ended answers at once, and on a runId
    // nobody holds it says so (err.gone) instead of hanging.
    const wDone = await supervisor.waitForRun(s5.runId).then(() => null, (e) => e);
    assert(wDone && wDone.state === 'failed' && wDone.card, `waitForRun on a finished run: ${wDone ? wDone.message : 'resolved'}`);
    const wGone = await supervisor.waitForRun(999999).then(() => null, (e) => e);
    assert(wGone && wGone.gone === true, `waitForRun on an unknown run: ${wGone ? wGone.message : 'resolved'}`);
    ok('waitForRun: rejects with state + card on a finished run, with gone on an unknown run');

    // --- corrupt args_json is refused before a runs row exists (2026-09-05) ---
    // Launching `{}` instead would start a server with none of the profile's
    // settings and blame the model file; a throw left the renderer a bare
    // rejection. Both were "something happened, nothing said what".
    {
      const pE = await profiles.saveProfile({ name: 'corrupt-args', buildId: build.id, args: { '--model': 'C:\\nope\\x.gguf' } });
      getDb().prepare("UPDATE profiles SET args_json = '{nope' WHERE id = ?").run(pE.id);
      const before = getDb().prepare('SELECT COUNT(*) c FROM runs WHERE profile_id = ?').get(pE.id).c;
      const sE = await supervisor.startProfile(pE.id, { stopActive: true });
      assert(sE.ok === false && sE.reason === 'corrupt-args', `corrupt args_json: ${JSON.stringify(sE)}`);
      assert(getDb().prepare('SELECT COUNT(*) c FROM runs WHERE profile_id = ?').get(pE.id).c === before, 'a runs row was written for a refused launch');
      ok('corrupt args_json is refused before any run row exists');
    }

    // --- stand-ins for the lifecycle legs (2026-09-05) ---
    // The registered build's path is pointed at THIS Electron binary running
    // as Node (ELECTRON_RUN_AS_NODE inherited from the smoke's own env for the
    // duration of the spawn), with a script file as the profile's one
    // unrecognized token: argv becomes `electron.exe <script> --log-verbosity
    // 4 --host 127.0.0.1 --port N`, and the script reads its port from argv.
    // (`-e <code>` cannot be used: node parses the trailing --flags as its own
    // options and dies with "bad option".)
    const smokeDir = require('electron').app.getPath('userData');
    const fs = require('node:fs');
    const path = require('node:path');
    const writeStandin = (name, lines) => { const p = path.join(smokeDir, name); fs.writeFileSync(p, lines.join(String.fromCharCode(10))); return p; };
    const PORT_LINE = "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);";
    // Serves /health 200 at once, then dies with exit 7 while 'running' — a
    // non-deterministic crash, which is what the restart policy acts on.
    const crashScript = writeStandin('standin-crash.js', [
      "const http = require('node:http');", PORT_LINE,
      "http.createServer((q, s) => { s.writeHead(200, {'Content-Type': 'application/json'}); s.end('{\"status\":\"ok\"}'); }).listen(port, '127.0.0.1');",
      'setTimeout(() => process.exit(7), 2500);',
    ]);
    // Answers 503 Loading model forever: the health gate must time out.
    const neverReadyScript = writeStandin('standin-503.js', [
      "const http = require('node:http');", PORT_LINE,
      "http.createServer((q, s) => { s.writeHead(503, {'Content-Type': 'application/json'}); s.end('{\"error\":{\"code\":503,\"message\":\"Loading model\"}}'); }).listen(port, '127.0.0.1');",
      'setInterval(() => {}, 60000);',
    ]);
    const startStandin = async (profileId, opts) => {
      getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(process.execPath, build.id);
      process.env.ELECTRON_RUN_AS_NODE = '1';
      try { return await supervisor.startProfile(profileId, opts); }
      finally {
        delete process.env.ELECTRON_RUN_AS_NODE;
        getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(goodPath, build.id);
      }
    };
    const waitState = async (runId, pred, timeoutMs, label) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        const st = supervisor.listActive().find((x) => x.runId === runId);
        if (pred(st)) return st;
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${label} on run ${runId}`);
    };
    const noneLive = () => !supervisor.listActive().some((x) => !supervisor.TERMINAL_STATES.includes(x.state));

    // --- health timeout finishes ONCE, and the card agrees with the row ---
    // Before: awaitReadiness killed the child, handleExit finished it as a
    // generic crash (card generic), then awaitReadiness finished it AGAIN as
    // health-timeout — two terminal writes, two eviction timers, a card that
    // said one thing and a row that said another.
    {
      const pA = await profiles.saveProfile({
        name: 'standin-never-ready', buildId: build.id, args: {},
        unrecognized: [{ tokens: [neverReadyScript], reason: 'smoke' }],
      });
      const sA = await startStandin(pA.id, { stopActive: true });
      assert(sA.ok, `never-ready stand-in did not start: ${JSON.stringify(sA)}`);
      const rowA = await waitTerminal(sA.runId, 20_000);
      assert(rowA.status === 'failed' && rowA.failure_mode === 'health-timeout',
        `health timeout: expected failed/health-timeout, got ${rowA.status}/${rowA.failure_mode}`);
      assert(/no \/health ready within 4s/.test(rowA.stop_reason || ''), `health timeout stop_reason: ${rowA.stop_reason}`);
      const stA = supervisor.listActive().find((x) => x.runId === sA.runId);
      assert(stA && stA.crashCard && stA.crashCard.mode === 'health-timeout',
        `health timeout: card mode is ${stA && stA.crashCard ? stA.crashCard.mode : 'none'} — the card and the row disagree (double finish)`);
      let aliveA = true;
      try { process.kill(stA.pid, 0); } catch { aliveA = false; }
      assert(!aliveA, `never-ready stand-in pid ${stA.pid} survived the health timeout`);
      ok('health timeout: one finish — row failed/health-timeout, card health-timeout, process gone');
    }

    // --- how long a load may take goes by what there is to read (3.5.4, B15) ---
    // It was five minutes for every model. A 40 GB one on a slow disk needs
    // more, and llama-server says nothing while it reads, so the only thing
    // that can be known is how much there is: the base (300 s; 4 here) plus
    // the bytes of the model files on the command line at 30 MB/s.
    const STANDIN = path.join(__dirname, '_standin-server.js');
    const MB = 1_000_000;
    const fileOf = (name, bytes) => {
      const p = path.join(smokeDir, 'b15', name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      makeTestGguf(p, { layers: 4 });
      fs.truncateSync(p, bytes); // a header, then zeros: only its size matters here
      return p;
    };
    const part1 = fileOf('split-Q4-00001-of-00002.gguf', 30 * MB);
    fileOf('split-Q4-00002-of-00002.gguf', 30 * MB);
    const projector = fileOf('mmproj-b15.gguf', 30 * MB);
    const drafter = fileOf('drafter-b15.gguf', 30 * MB);
    const standinProfile = (name, how, args = {}) => profiles.saveProfile({
      name, buildId: build.id, args,
      // The script has to come before any flag: Node exits on a flag it does not know.
      order: [{ kind: 'unrecognized', index: 0 }, ...Object.keys(args).map((n) => ({ kind: 'flag', name: n }))],
      unrecognized: [{ tokens: [STANDIN, ...how], reason: 'smoke' }],
    });
    const took = (row) => Date.parse(row.ended_at) - Date.parse(row.started_at);
    {
      // 1. What counts, each row worked by hand at 30 MB/s on a base of 300 s.
      const health = require('../src/main/health');
      const single = fileOf('single-b15.gguf', 60 * MB);
      const otherFile = fileOf('server-b15.log', 60 * MB);
      const rows = [
        ['no model file', ['--ctx-size', '4096'], 300],
        ['one file of 60 MB', ['--model', single], 302],
        ['both parts of a split model', ['--model', part1], 302],
        ['the projector too', ['--model', part1, '--mmproj', projector], 303],
        ['the drafter too', ['--model', part1, '--mmproj', projector, '--model-draft', drafter], 304],
        ['a file named twice, in another case', ['--model', single, '--model-draft', single.toUpperCase()], 302],
        ['a file that is not there', ['--model', path.join(smokeDir, 'b15', 'gone.gguf')], 300],
        ['a file that is not a model file', ['--log-file', otherFile, '--model', single], 302],
      ];
      for (const [what, argv, s] of rows) {
        const got = health.loadLimit(argv, 300_000);
        assert(got.ms === s * 1000, `load limit, ${what}: ${got.ms / 1000} s, expected ${s}`);
      }
      const big = health.limitText({ baseMs: 300_000, bytes: 40_000 * MB });
      assert(big === '27.2 min (5 min, plus 22.2 min to read 40.0 GB of model files at 30 MB/s)', `a 40 GB model's limit reads "${big}"`);
      ok('load limit: every part, the projector and the drafter at 30 MB/s, each file once; 40 GB gets 27 minutes');
    }
    {
      // 2. 120 MB to read is 4 s on top of the 4: a load of 6 s is let finish...
      const files = { '--model': part1, '--mmproj': projector, '--model-draft': drafter };
      const pS = await standinProfile('standin-slow-load', ['--ready-after', '6000'], files);
      const sS = await startStandin(pS.id, { stopActive: true });
      assert(sS.ok, `slow stand-in did not start: ${JSON.stringify(sS)}`);
      const wS = await supervisor.waitForRun(sS.runId, { timeoutMs: 12_000 }).then((r) => r, (e) => e);
      assert(wS.state === 'running', `a load of 6 s with 120 MB to read (limit 8 s) ended as ${wS.state}: ${wS.stopReason || wS.message}`);
      assert(wS.loadTimeMs >= 5500, `the slow stand-in was ready after ${wS.loadTimeMs} ms — this leg proved nothing`);
      await supervisor.stopRun(sS.runId, 'smoke-b15');
      // ...and one that never ends is stopped at 8, and the card says why 8.
      const pN = await standinProfile('standin-never-load', ['--ready-after', 'never'], files);
      const sN = await startStandin(pN.id, { stopActive: true });
      assert(sN.ok, `never-ready stand-in did not start: ${JSON.stringify(sN)}`);
      const rowN = await waitTerminal(sN.runId, 20_000);
      assert(rowN.failure_mode === 'health-timeout', `a load that never ends: ${rowN.status}/${rowN.failure_mode}`);
      assert(took(rowN) >= 8000 && took(rowN) < 11_000, `a load that never ends was stopped after ${took(rowN)} ms, expected 8 s and a little`);
      const why = 'within 8s (4s, plus 4s to read 120 MB of model files at 30 MB/s)';
      const stN = supervisor.listActive().find((x) => x.runId === sN.runId);
      assert((rowN.stop_reason || '').includes(why), `its row reads "${rowN.stop_reason}"`);
      assert(stN.crashCard.message.includes(why), `its card reads "${stN.crashCard.message}"`);
      ok('load limit, live: 6 s to load with 120 MB to read is waited for, a load without an end is stopped at 8 s and the card says why');
    }
    {
      // 3. A server that is ready on a PC too busy to say so within the usual
      // 2 s (run 4039: "listening" at 2:54, stopped as never ready). Before
      // it gives up, the gate asks once more and waits longer.
      const pB = await standinProfile('standin-busy-pc', ['--health-delay', '3000']);
      const sB = await startStandin(pB.id, { stopActive: true });
      assert(sB.ok, `busy stand-in did not start: ${JSON.stringify(sB)}`);
      const wB = await supervisor.waitForRun(sB.runId, { timeoutMs: 15_000 }).then((r) => r, (e) => e);
      assert(wB.state === 'running', `a ready server whose /health takes 3 s ended as ${wB.state}: ${wB.stopReason || wB.message}`);
      assert(wB.loadTimeMs >= 4000, `it was ready after ${wB.loadTimeMs} ms, before the limit — this leg proved nothing`);
      await supervisor.stopRun(sB.runId, 'smoke-b15');
      // Stop during that last, long ask is a stop, and stays one.
      const pH = await standinProfile('standin-hung', ['--health-delay', '60000']);
      const sH = await startStandin(pH.id, { stopActive: true });
      assert(sH.ok, `hung stand-in did not start: ${JSON.stringify(sH)}`);
      await sleep(6500); // asked at 0 and 2.5 s, 2 s each; the long ask began at 5
      const mid = supervisor.listActive().find((x) => x.runId === sH.runId);
      assert(mid && mid.state === 'loading', `6.5 s in, the hung stand-in is "${mid && mid.state}", expected loading (in its last ask)`);
      await supervisor.stopRun(sH.runId, 'smoke-b15-stop');
      await sleep(1500);
      const rowH = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(sH.runId);
      assert(rowH.status === 'stopped' && rowH.stop_reason === 'smoke-b15-stop' && rowH.failure_mode == null,
        `stopped during the last ask: ${rowH.status}/${rowH.stop_reason}/${rowH.failure_mode}`);
      assert(noneLive(), 'a live-looking resident remains after the last ask');
      ok('health gate: asks once more, with a longer wait, before it gives up; a Stop during that ask is a stop');
    }

    // --- a restart that cannot start is reported, not lost ---
    // Before: the timer deleted the old rt from `active` and called
    // startProfile with no catch and no look at its result — a refusal (or a
    // throw) meant no new run AND no old card: the server simply vanished.
    {
      const pB = await profiles.saveProfile({
        name: 'standin-crash-restart', buildId: build.id, args: {}, restartOnCrash: true,
        unrecognized: [{ tokens: [crashScript], reason: 'smoke' }],
      });
      const sB = await startStandin(pB.id, { stopActive: true });
      assert(sB.ok, `crash stand-in did not start: ${JSON.stringify(sB)}`);
      // The resolve side of waitForRun: a live load, settled the moment the
      // health gate passes.
      const wB = await supervisor.waitForRun(sB.runId, { timeoutMs: 15_000 });
      assert(wB.state === 'running' && wB.runId === sB.runId, `waitForRun resolved with ${JSON.stringify({ state: wB.state, runId: wB.runId })}`);
      const stWait = await waitState(sB.runId, (st) => st && st.state === 'waiting-restart', 15_000, 'waiting-restart');
      assert(stWait.restart && stWait.restart.attempt === 1, `restart info: ${JSON.stringify(stWait.restart)}`);
      // Make the restart impossible before its 2 s timer fires.
      getDb().prepare("UPDATE profiles SET args_json = '{not json' WHERE id = ?").run(pB.id);
      const stFail = await waitState(sB.runId, (st) => st && st.state === 'crashed' && st.restart && st.restart.failed, 15_000, 'the restart failure to be reported');
      assert(/corrupt-args/.test(stFail.restart.failed), `restart failure reason: ${stFail.restart.failed}`);
      assert(stFail.crashCard && stFail.crashCard.mode === 'restart-failed', `restart-failed card missing: ${JSON.stringify(stFail.crashCard)}`);
      assert(getDb().prepare('SELECT COUNT(*) c FROM runs WHERE restart_of = ?').get(sB.runId).c === 0, 'a restart run row exists although the restart was refused');
      const rowB = getDb().prepare('SELECT status, stop_reason FROM runs WHERE id = ?').get(sB.runId);
      assert(rowB.status === 'crashed' && /^restart-failed: corrupt-args/.test(rowB.stop_reason || ''), `row after failed restart: ${JSON.stringify(rowB)}`);
      assert(noneLive(), 'a live-looking resident remains after the failed restart');
      const sB2 = await supervisor.startProfile(p2.id);
      assert(sB2.ok, `launch after a failed restart blocked: ${JSON.stringify(sB2)}`);
      await waitTerminal(sB2.runId);
      ok('restart that cannot start: reported on the card + row, no phantom run, next launch not blocked');
    }

    // --- Stop while a restart is pending cancels it ---
    // Before: stopRun walked the exited child through stopChildHard, which
    // returns at once for an exited child — the rt sat at 'stopping' for the
    // rest of the session: an exclusive conflict for every launch.
    {
      const pC = await profiles.saveProfile({
        name: 'standin-crash-cancel', buildId: build.id, args: {}, restartOnCrash: true,
        unrecognized: [{ tokens: [crashScript], reason: 'smoke' }],
      });
      const sC = await startStandin(pC.id, { stopActive: true });
      assert(sC.ok, `crash stand-in 2 did not start: ${JSON.stringify(sC)}`);
      await waitState(sC.runId, (st) => st && st.state === 'waiting-restart', 20_000, 'waiting-restart');
      const stop = await supervisor.stopRun(sC.runId, 'smoke-cancel-restart');
      assert(stop.ok && stop.cancelledRestart, `stop on waiting-restart: ${JSON.stringify(stop)}`);
      const stC = supervisor.listActive().find((x) => x.runId === sC.runId);
      assert(stC && stC.state === 'crashed' && stC.restart && stC.restart.cancelled === 'smoke-cancel-restart',
        `after cancelling the restart: ${JSON.stringify(stC && { state: stC.state, restart: stC.restart })}`);
      await sleep(3000); // past the 2 s restart delay
      assert(getDb().prepare('SELECT COUNT(*) c FROM runs WHERE restart_of = ?').get(sC.runId).c === 0, 'restart ran despite the stop');
      assert(noneLive(), 'stop on waiting-restart left a non-terminal rt (the old stopping-forever wedge)');
      ok('stop on a pending restart cancels it: crashed + reason, no restart, nothing resident');
    }

    // A stand-in that is ready at once and stays up: a healthy server.
    const readyScript = writeStandin('standin-ready.js', [
      "const http = require('node:http');", PORT_LINE,
      "http.createServer((q, s) => { s.writeHead(200, {'Content-Type': 'application/json'}); s.end('{\"status\":\"ok\"}'); }).listen(port, '127.0.0.1');",
      'setInterval(() => {}, 60000);',
    ]);
    const readyProfile = (name) => profiles.saveProfile({ name, buildId: build.id, args: {}, unrecognized: [{ tokens: [readyScript], reason: 'smoke' }] });
    // Like startStandin, for whatever is launched inside `fn` — two at once.
    const asStandin = async (fn) => {
      getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(process.execPath, build.id);
      process.env.ELECTRON_RUN_AS_NODE = '1';
      try { return await fn(); }
      finally {
        delete process.env.ELECTRON_RUN_AS_NODE;
        getDb().prepare('UPDATE builds SET path = ? WHERE id = ?').run(goodPath, build.id);
      }
    };
    const liveRuns = () => supervisor.listActive().filter((x) => !supervisor.TERMINAL_STATES.includes(x.state));
    const until = async (pred, timeoutMs, label) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) { if (pred()) return; await sleep(100); }
      throw new Error(`timed out waiting for ${label}`);
    };
    const stopLive = async () => {
      for (const r of liveRuns()) await supervisor.stopRun(r.runId, 'smoke-clear');
      await until(noneLive, 15_000, 'every stand-in to stop');
    };
    const pidGone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
    const runRow = (id) => getDb().prepare('SELECT status, stop_reason, ended_at, load_time_ms FROM runs WHERE id = ?').get(id);

    // --- one launch at a time (3.5.4, review B10) ---
    // The residency check came before three awaits — stop the others, read
    // the card's memory, allocate a port — and the run joined the active list
    // after them. Two launches inside that window each saw nothing running:
    // a double-click on Launch, or a click racing the tray or the proxy,
    // loaded two models under "exclusive". Launches now go one after another.
    {
      const pX = await readyProfile('standin-at-once-x');
      const pY = await readyProfile('standin-at-once-y');
      const oneWon = (pair, what) => {
        const won = pair.filter((r) => r.ok);
        const lost = pair.filter((r) => !r.ok);
        assert(won.length === 1 && lost.length === 1, `${what}: one launch starts and one is refused, got ${JSON.stringify(pair)}`);
        assert(lost[0].reason === 'exclusive-conflict' && lost[0].active.length === 1 && lost[0].active[0].runId === won[0].runId,
          `${what}: the refusal names the run that got there first: ${JSON.stringify(lost[0])}`);
        assert(liveRuns().length === 1 && liveRuns()[0].runId === won[0].runId, `${what}: one server is live, got ${JSON.stringify(liveRuns().map((r) => [r.runId, r.state]))}`);
      };
      // Two profiles in one tick, neither allowed to displace.
      oneWon(await asStandin(() => Promise.all([supervisor.startProfile(pX.id), supervisor.startProfile(pY.id)])), 'two profiles at once');
      await stopLive();
      // The same profile twice: a double-click that got past the page.
      oneWon(await asStandin(() => Promise.all([supervisor.startProfile(pX.id), supervisor.startProfile(pX.id)])), 'one profile twice');
      await stopLive();
      // A sweep's candidate (its own args for one run) and a click.
      oneWon(await asStandin(() => Promise.all([supervisor.startProfile(pX.id, { argsOverride: {} }), supervisor.startProfile(pY.id)])), "a sweep's candidate and a click");
      await stopLive();
      // Both allowed to displace (a proxy swap racing a click): the later one
      // displaces the earlier — one server at the end, not two.
      const [first, second] = await asStandin(() => Promise.all([
        supervisor.startProfile(pX.id, { stopActive: true }), supervisor.startProfile(pY.id, { stopActive: true }),
      ]));
      assert(first.ok && second.ok, `two displacing launches both start, in turn: ${JSON.stringify([first, second])}`);
      await until(() => liveRuns().length <= 1 && !!runRow(first.runId).ended_at, 15_000, 'the displaced run to end');
      assert(liveRuns().length === 1 && liveRuns()[0].runId === second.runId, `the later launch is the one left: ${JSON.stringify(liveRuns().map((r) => [r.runId, r.state]))}`);
      assert(runRow(first.runId).status === 'stopped' && runRow(first.runId).stop_reason === 'exclusive-preempt', `the earlier one was displaced: ${JSON.stringify(runRow(first.runId))}`);
      await stopLive();
      // A launch that throws must not hold up the next. The throw here is a
      // real one: the database refuses the new run's row.
      getDb().exec("CREATE TRIGGER smoke_no_run_row BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'smoke: no row for you'); END;");
      let threw;
      try { threw = await asStandin(() => supervisor.startProfile(pX.id).then((r) => r, (e) => e)); }
      finally { getDb().exec('DROP TRIGGER smoke_no_run_row'); }
      assert(threw instanceof Error && /no row for you/.test(threw.message) && noneLive(), `a launch whose row cannot be written starts nothing and says why: ${threw instanceof Error ? threw.message : JSON.stringify(threw)}`);
      const after = await asStandin(() => supervisor.startProfile(pX.id));
      assert(after.ok, `the launch after one that threw: ${JSON.stringify(after)}`);
      await stopLive();
      ok('launches go one at a time: two in one tick never both pass the residency check, a displacing pair leaves one server, a launch that throws does not hold up the next');
    }

    // --- a state change does not wait on its row (3.5.4, review B11) ---
    // Each change of state wrote the run's row first and changed the state in
    // memory after. A write that failed — a full disk, the file held by
    // another program — threw in between: a dead server stayed "resident" (the
    // proxy routed to its port, every launch was refused), a healthy one never
    // became 'running', and Stop did not stop. The row is the record; what is
    // in memory is what the residency check, the proxy and Stop read. The
    // write is tried again, and its failure is reported, not swallowed.
    {
      const mainErrors = require('../src/main/main-errors');
      mainErrors.init(() => null);
      const errorLog = () => { try { return fs.readFileSync(mainErrors.mainErrorLogPath(), 'utf8'); } catch { return ''; } };
      const escaped = [];
      const onEscape = (e) => escaped.push(e && e.message ? e.message : String(e));
      process.on('uncaughtException', onEscape);
      process.on('unhandledRejection', onEscape);
      const refuse = (states) => getDb().exec(`CREATE TRIGGER smoke_no_status BEFORE UPDATE OF status ON runs WHEN NEW.status IN (${states.map((s) => `'${s}'`).join(', ')}) BEGIN SELECT RAISE(ABORT, 'smoke: the disk is full'); END;`);
      const allow = () => getDb().exec('DROP TRIGGER IF EXISTS smoke_no_status');
      const pZ = await readyProfile('standin-row-refused');
      try {
        // (1) The 'running' write fails: the server is healthy and must be running to its callers.
        refuse(['running']);
        const s1b = await asStandin(() => supervisor.startProfile(pZ.id));
        assert(s1b.ok, `the stand-in starts: ${JSON.stringify(s1b)}`);
        const ready = await supervisor.waitForRun(s1b.runId, { timeoutMs: 10_000 }).then((r) => r, (e) => e);
        assert(ready && ready.state === 'running', `a healthy server is running to its callers although its row could not be written: ${ready instanceof Error ? ready.message : JSON.stringify(ready)}`);
        assert(runRow(s1b.runId).status !== 'running' && /run \d+: .*was not written/.test(errorLog()), `…and the failed write is reported: row ${JSON.stringify(runRow(s1b.runId))}, log ${errorLog().slice(-300)}`);
        allow();
        await until(() => runRow(s1b.runId).status === 'running' && runRow(s1b.runId).load_time_ms != null, 8_000, 'the running row to be written on the second try');

        // (2) The 'stopping' write fails: Stop must still stop.
        refuse(['stopping']);
        const pid2 = supervisor.listActive().find((x) => x.runId === s1b.runId).pid;
        const stopped = await supervisor.stopRun(s1b.runId, 'smoke-stop-unrecorded').then((r) => r, (e) => e);
        assert(stopped && stopped.ok === true, `Stop answers ok although 'stopping' could not be written: ${stopped instanceof Error ? stopped.message : JSON.stringify(stopped)}`);
        await until(() => pidGone(pid2), 10_000, 'the stopped stand-in to exit');
        await until(() => !!runRow(s1b.runId).ended_at, 5_000, 'the stopped row');
        assert(runRow(s1b.runId).status === 'stopped' && runRow(s1b.runId).stop_reason === 'smoke-stop-unrecorded' && noneLive(),
          `…the process is gone and the run ended stopped, with its reason: ${JSON.stringify(runRow(s1b.runId))}`);
        allow();

        // (3) The end-of-run write fails: a dead server must not stay resident.
        const s3b = await asStandin(() => supervisor.startProfile(pZ.id));
        await supervisor.waitForRun(s3b.runId, { timeoutMs: 10_000 });
        refuse(['stopped', 'crashed', 'failed']);
        process.kill(supervisor.listActive().find((x) => x.runId === s3b.runId).pid);
        await until(() => { const st = supervisor.listActive().find((x) => x.runId === s3b.runId); return !st || supervisor.TERMINAL_STATES.includes(st.state); }, 10_000, 'the dead run to end in memory');
        assert(noneLive(), `a server that died is not resident although its last row could not be written: ${JSON.stringify(liveRuns().map((r) => [r.runId, r.state]))}`);
        assert(!runRow(s3b.runId).ended_at, 'the fixture must have refused the end-of-run write');
        allow(); // before the second try, two seconds after the first
        const next = await asStandin(() => supervisor.startProfile(pZ.id));
        assert(next.ok, `…and the next launch is not refused: ${JSON.stringify(next)}`);
        await until(() => !!runRow(s3b.runId).ended_at, 8_000, 'the end-of-run row to be written on the second try');
        assert(runRow(s3b.runId).status === 'crashed', `the row says what the run ended as: ${JSON.stringify(runRow(s3b.runId))}`);
        // The second try at (2)'s 'stopping' was due by now. Its fields had been
        // written since by the end of that run, so it must have written nothing.
        assert(runRow(s1b.runId).status === 'stopped' && runRow(s1b.runId).stop_reason === 'smoke-stop-unrecorded',
          `a write that failed never lands on top of a later one: ${JSON.stringify(runRow(s1b.runId))}`);
        await stopLive();
        assert(escaped.length === 0, `nothing escaped as an uncaught error: ${JSON.stringify(escaped)}`);
      } finally {
        allow();
        process.off('uncaughtException', onEscape);
        process.off('unhandledRejection', onEscape);
      }
      ok("a state change does not wait on its row: a server whose 'running', 'stopping' or last write fails is still running to its callers, still stopped by Stop, and not resident once dead — the write is reported and tried again");
    }

    // --- orphan machinery ---
    const list = await orphans.enumerateLlamaServers();
    assert(Array.isArray(list), 'enumerateLlamaServers not an array');
    ok(`llama-server enumeration (${list.length} live now)`);

    const scan = await orphans.scanForOrphans();
    assert(Array.isArray(scan), 'scanForOrphans not an array');
    for (const o of scan) {
      assert(['sindri-stray', 'foreign'].includes(o.classification), `bad classification ${o.classification}`);
    }
    ok('orphan scan classifies');

    // --- adopted run: Stop must actually terminate it (2026-09-05) ---
    // stopChildHard returned on `!rt.child`, and adopted orphans have no child
    // handle — Stop wrote 'stopping', reported ok, and the process kept its
    // VRAM. Stand-in: a plain-Node idle loop adopted by pid, like a real orphan.
    const { spawn: spawnStandin } = require('node:child_process');
    const standin = spawnStandin(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', windowsHide: true,
    });
    assert(standin.pid, 'stand-in did not spawn');
    const adopted = supervisor.adoptExternal({ pid: standin.pid, port: 0 });
    assert(adopted.ok, `adopt failed: ${JSON.stringify(adopted)}`);
    const adoptedStatus = supervisor.listActive().find((x) => x.runId === adopted.runId);
    assert(adoptedStatus && adoptedStatus.pid === standin.pid, `adopted status lacks pid: ${JSON.stringify(adoptedStatus)}`);
    const stopRes = await supervisor.stopRun(adopted.runId, 'smoke-adopted-stop');
    assert(stopRes.ok, `stopRun on adopted run: ${JSON.stringify(stopRes)}`);
    // A deliberate stop reaches a waiter as state 'stopped' + the reason — the
    // sweep reads exclusive-preempt off exactly this field.
    const wStopped = await supervisor.waitForRun(adopted.runId).then(() => null, (e) => e);
    assert(wStopped && wStopped.state === 'stopped' && wStopped.stopReason === 'smoke-adopted-stop',
      `waitForRun on a stopped run: ${wStopped ? JSON.stringify({ state: wStopped.state, stopReason: wStopped.stopReason }) : 'resolved'}`);
    let standinAlive = true;
    try { process.kill(standin.pid, 0); } catch { standinAlive = false; }
    assert(!standinAlive, `adopted pid ${standin.pid} survived stopRun`);
    const adoptedRow = await waitTerminal(adopted.runId, 10_000);
    assert(adoptedRow.status === 'stopped' && adoptedRow.stop_reason === 'smoke-adopted-stop',
      `adopted run row: expected stopped/smoke-adopted-stop, got ${adoptedRow.status}/${adoptedRow.stop_reason}`);
    ok('adopted run: Stop terminates the process and records stopped + reason');

    // --- adopt with a profile that no longer exists (2026-09-05) ---
    // The orphan scan hands over the profile_id of a historical runs row; the
    // profile may be gone by then. Before: the INSERT failed the FK and threw
    // out of the startup reconcile — or, past it, listActive() threw for
    // every caller on rt.profile.id.
    {
      const pD = await profiles.saveProfile({ name: 'deleted-before-adopt', buildId: build.id, args: {} });
      profiles.deleteProfile(pD.id);
      assert(!getDb().prepare('SELECT id FROM profiles WHERE id = ?').get(pD.id), 'profile still exists after delete');
      const standin2 = spawnStandin(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', windowsHide: true,
      });
      assert(standin2.pid, 'stand-in 2 did not spawn');
      const adopted2 = supervisor.adoptExternal({ pid: standin2.pid, port: 0, profileId: pD.id });
      assert(adopted2.ok, `adopt with a deleted profile: ${JSON.stringify(adopted2)}`);
      const stD = supervisor.listActive().find((x) => x.runId === adopted2.runId);
      assert(stD && stD.profileId === null && /deleted/.test(stD.profileName), `adopted shape: ${JSON.stringify(stD)}`);
      assert(getDb().prepare('SELECT profile_id FROM runs WHERE id = ?').get(adopted2.runId).profile_id === null, 'runs row kept the dead profile_id');
      await supervisor.stopRun(adopted2.runId, 'smoke-adopted-stop-2');
      await waitTerminal(adopted2.runId, 10_000);
      ok('adopt with a deleted profile: anonymous adoption, list works, row profile_id NULL');
    }

    // --- startup reconciliation: a stranded open row gets closed ---
    const stranded = getDb().prepare(`
      INSERT INTO runs (profile_id, started_at, port, pid, pid_ctime, status)
      VALUES (?, ?, 59999, 4294000, '99999999999999999', 'running')
    `).run(p1.id, new Date().toISOString());
    const { closed } = orphans.reconcileRunsTable();
    assert(closed >= 1, 'reconcile closed nothing');
    const strandedRow = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(stranded.lastInsertRowid);
    assert(strandedRow.status === 'crashed' && strandedRow.stop_reason === 'lost-at-startup',
      `stranded row not reconciled: ${JSON.stringify(strandedRow)}`);
    ok('startup reconciliation closes stranded runs');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
