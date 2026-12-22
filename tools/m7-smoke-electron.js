'use strict';
// M7 gate — THE gate that matters (hard rule 1):
// kill Sindri the way Task Manager does (TerminateProcess, no cleanup handlers)
// and prove the llama-server child dies with it via the Job Object.
//
// One file, two roles:
//   ORCHESTRATOR (default): spawns this same file as a VICTIM Electron process,
//     reads {childPid, port}, taskkill /F the victim's MAIN process, then polls
//     the child: it must be dead within 5s. The orchestrator survives to report
//     because it was never the victim.
//   VICTIM: creates the kill-on-close job, spawns a stand-in llama-server
//     (plain-Node HTTP server via ELECTRON_RUN_AS_NODE that serves the real
//     /health 503-then-200 sequence), assigns it to the job, reports, and idles.
//     Set SINDRI_SMOKE_LLAMA_REAL + SINDRI_SMOKE_MODEL to use a real
//     llama-server instead (the full-fat manual gate).
const { app } = require('electron');
const { spawn, execFile } = require('node:child_process');
const { setupSmokeEnv, fail, pass, ok, assert, sleep, skip, envFile } = require('./_smoke-helpers');

const ROLE = process.env.M7_SMOKE_ROLE || 'orchestrator';

// The real server, when one is asked for: { exe, model }, else the stand-in.
function realServer() {
  const exe = envFile('SINDRI_SMOKE_LLAMA_REAL'), model = envFile('SINDRI_SMOKE_MODEL');
  return exe && model ? { exe, model } : null;
}

// Stand-in llama-server: real /health semantics (503 Loading model -> 200 ok).
// Port arrives via env (M7_PORT) — `node -e` shifts argv, so positional args are
// a trap here.
const STANDIN_SCRIPT = `
const http = require('http');
const port = Number(process.env.M7_PORT);
const t0 = Date.now();
http.createServer((req, res) => {
  if (Date.now() - t0 < 2000) {
    res.writeHead(503, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({error: {code: 503, message: 'Loading model', type: 'unavailable_error'}}));
  } else {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({status: 'ok'}));
  }
}).listen(port, '127.0.0.1');
setInterval(() => {}, 60000);
`;

if (ROLE === 'victim') {
  app.whenReady().then(async () => {
    try {
      const jobObject = require('../src/main/job-object');
      const portAlloc = require('../src/main/port-alloc');
      const health = require('../src/main/health');

      if (!jobObject.init()) {
        console.log(JSON.stringify({ ready: false, error: 'koffi init failed: ' + (jobObject.getInitError() || {}).message }));
        return app.exit(1);
      }
      const hJob = jobObject.createKillOnCloseJob();
      const port = await portAlloc.allocatePort();

      let child;
      const real = realServer();
      if (real) {
        child = spawn(real.exe, ['-m', real.model, '--host', '127.0.0.1', '--port', String(port), '-ngl', '99'],
          { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
      } else {
        child = spawn(process.execPath, ['-e', STANDIN_SCRIPT], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', M7_PORT: String(port) },
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
        });
      }

      const { hProcess, ctime } = jobObject.assignPid(hJob, child.pid);
      const inJob = jobObject.isPidInJob(hJob, child.pid);
      if (inJob !== true) {
        console.log(JSON.stringify({ ready: false, error: 'IsProcessInJob=' + inJob }));
        return app.exit(1);
      }

      const res = await health.waitUntilReady(port, { timeoutMs: real ? 300_000 : 30_000 });
      if (!res.ok) {
        console.log(JSON.stringify({ ready: false, error: 'health: ' + res.reason }));
        return app.exit(1);
      }
      console.log(JSON.stringify({ ready: true, childPid: child.pid, port, ctime, loadTimeMs: res.loadTimeMs }));
      // Idle forever holding hJob/hProcess. NO cleanup handlers — the whole point
      // is that death is unclean and the kernel does the cleanup.
      void hProcess;
      setInterval(() => {}, 60_000);
    } catch (e) {
      console.log(JSON.stringify({ ready: false, error: e.message }));
      app.exit(1);
    }
  });
} else {
  setupSmokeEnv('M7');
  app.whenReady().then(async () => {
    try {
      // 0. koffi loads and the struct layout asserts hold under this Electron ABI.
      const jobObject = require('../src/main/job-object');
      assert(jobObject.init(), `koffi init failed: ${(jobObject.getInitError() || {}).message}`);
      ok('koffi + Job Object struct layout (144/64)');

      // 1. Spawn the victim (a full Electron main process, like the real app).
      const victim = spawn(process.execPath, [__filename], {
        env: { ...process.env, M7_SMOKE_ROLE: 'victim' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let victimErr = '';
      victim.stderr.on('data', (d) => { victimErr += d.toString(); });

      // 2. Wait for {ready, childPid, port}.
      const info = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('victim never reported ready. stderr: ' + victimErr.slice(-500))), 90_000);
        victim.stdout.on('data', (d) => {
          buf += d.toString();
          for (const line of buf.split('\n')) {
            if (line.trim().startsWith('{')) {
              try {
                const obj = JSON.parse(line.trim());
                clearTimeout(timer);
                return resolve(obj);
              } catch { /* partial line */ }
            }
          }
        });
        victim.on('exit', (c) => { clearTimeout(timer); reject(new Error(`victim exited early (${c}). stderr: ${victimErr.slice(-500)}`)); });
      });
      assert(info.ready, `victim not ready: ${info.error}`);
      ok(`victim up: child pid ${info.childPid} on port ${info.port} (ctime ${info.ctime}), health gate passed in ${info.loadTimeMs}ms`);

      // 3. Pre-kill: child is alive, /health really answers 200.
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      assert(alive(info.childPid), 'child not alive before the kill');
      const h = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(3000) });
      assert(h.status === 200, `health not 200 before kill: ${h.status}`);
      ok('pre-kill: child alive, health 200');

      // 4. THE GATE: TerminateProcess the victim's MAIN process — identical to
      //    Task Manager "End task". No /T: we kill only the main process; the
      //    child must die via the job handle teardown, not via taskkill's tree.
      await new Promise((resolve, reject) => {
        execFile('taskkill', ['/F', '/PID', String(victim.pid)], { windowsHide: true },
          (err) => err ? reject(new Error('taskkill failed: ' + err.message)) : resolve());
      });
      ok(`victim pid ${victim.pid} terminated (Task-Manager-equivalent)`);

      // 5. The child must be gone within 5s.
      const deadline = Date.now() + 5000;
      let dead = false;
      while (Date.now() < deadline) {
        if (!alive(info.childPid)) { dead = true; break; }
        await sleep(100);
      }
      if (!dead) {
        // Cleanup so the failure doesn't strand a process, then fail loudly.
        execFile('taskkill', ['/F', '/PID', String(info.childPid)], { windowsHide: true }, () => {});
        return fail(`child pid ${info.childPid} SURVIVED the parent kill — Job Object did not fire`);
      }
      ok('child died with the job — kill-on-close verified');
      if (!realServer()) skip('the same with a real llama-server in the job', 'set SINDRI_SMOKE_LLAMA_REAL and SINDRI_SMOKE_MODEL');

      pass();
    } catch (e) {
      fail(e.stack || String(e));
    }
  });
}
