import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import SetupPage from './pages/SetupPage.jsx';
import ModelsPage from './pages/ModelsPage.jsx';
import ProfilesPage from './pages/ProfilesPage.jsx';
import ServersPage from './pages/ServersPage.jsx';
import HistoryPage from './pages/HistoryPage.jsx';
import SweepPage from './pages/SweepPage.jsx';
import OvernightPage from './pages/OvernightPage.jsx';
import OrphanDialog from './components/OrphanDialog.jsx';
import ErrorToasts from './components/ErrorToasts.jsx';
import { pushError, pushNotice } from './errorBus.js';
import { LIVE_STATES, TERMINAL_STATES } from './runStates';
import { SETTINGS } from '../main/shared/settings-keys.js';

const api = window.sindri;

// Sindri's own version for the header (3.5.4): package.json's, written in when
// the bundle is built (electron.vite.config.mjs). A bundle built without it
// shows no label instead of a blank window; `npm run ui:proof` holds the label.
const APP_VERSION = typeof __SINDRI_VERSION__ === 'string' ? __SINDRI_VERSION__ : '';

const PAGES = [
  { id: 'profiles', label: 'Profiles' },
  { id: 'servers', label: 'Servers' },
  { id: 'sweep', label: 'Sweep' },
  { id: 'overnight', label: 'Overnight' },
  { id: 'models', label: 'Models' },
  { id: 'history', label: 'History' },
  { id: 'setup', label: 'Setup' },
];

export default function App() {
  const [page, setPage] = useState('profiles');
  // A page with unsaved work puts a guard here (ProfilesPage, 3.5.2). Leaving
  // the page, or changing the build its editor reads, asks it first. `go` is
  // what the nav buttons, the tray and the pages themselves call.
  const leaveGuard = useRef(null);
  const setLeaveGuard = useCallback((guard) => { leaveGuard.current = guard; }, []);
  const pageNow = useRef(page);
  useEffect(() => { pageNow.current = page; }, [page]);
  const mayLeave = useCallback(async () => !leaveGuard.current || !!(await leaveGuard.current()), []);
  const go = useCallback(async (id) => {
    if (id === pageNow.current) return;
    if (await mayLeave()) setPage(id);
  }, [mayLeave]);
  const [builds, setBuilds] = useState([]);
  const [activeBuildId, setActiveBuildId] = useState(null);
  const [runs, setRuns] = useState([]);
  // Runs the user cleared off the Servers page (3.3.1). Main stops pushing a
  // run once it has ended, but a late push (a crash card classified after the
  // exit) must not bring a cleared card back.
  const clearedRunIds = useRef(new Set());
  const [orphans, setOrphans] = useState([]);
  const [degraded, setDegraded] = useState(null);
  const [firstRun, setFirstRun] = useState(false);
  const [sweepProfileId, setSweepProfileId] = useState(null); // ProfilesPage "Sweep" button preselect

  // The graphics card (3.5.5, main's gpu-notices.js): the strip below the
  // header, and what the Setup page shows. Read when the window opens and
  // again each time Setup does. Guarded: a renderer reloaded over an older
  // main process has no such bridge method yet (lesson #12).
  const [gpu, setGpu] = useState(null);
  const refreshGpu = useCallback(async () => {
    if (api.gpuNotices) setGpu(await api.gpuNotices.state());
  }, []);
  useEffect(() => { refreshGpu(); }, [refreshGpu]);
  const dismissGpuStrip = async (id) => {
    await api.gpuNotices.dismiss(id);
    setGpu((g) => (g ? { ...g, strip: null } : g));
  };

  const refreshBuilds = async () => {
    const list = await api.builds.list(); // ordered newest build_number first
    setBuilds(list);
    // The active build must be deterministic and sticky: restore the user's
    // persisted choice; otherwise default to the newest build.
    const savedRaw = await api.settings.get(SETTINGS.activeBuildId, null);
    const saved = savedRaw != null ? Number(savedRaw) : null;
    setActiveBuildId((cur) => {
      if (cur && list.some((b) => b.id === cur)) return cur;
      if (saved && list.some((b) => b.id === saved)) return saved;
      return list[0] ? list[0].id : null;
    });
    setFirstRun(list.length === 0);
    return list;
  };

  // Changing the build reloads the open profile against it, so an unsaved
  // draft is asked about first (3.5.2).
  const pickBuild = async (id) => {
    if (id === activeBuildId || !(await mayLeave())) return;
    setActiveBuildId(id);
    api.settings.set(SETTINGS.activeBuildId, String(id));
  };

  useEffect(() => {
    refreshBuilds();
    api.proc.list().then(setRuns);
    api.proc.cleanupStatus().then((s) => { if (s.degraded) setDegraded(s.error || 'cleanup degraded'); });

    const offStatus = api.proc.onStatus((st) => {
      if (clearedRunIds.current.has(st.runId) && TERMINAL_STATES.includes(st.state)) return;
      setRuns((prev) => {
        const rest = prev.filter((r) => r.runId !== st.runId);
        return [...rest, st].sort((a, b) => b.runId - a.runId);
      });
      if (st.degradedCleanup) setDegraded((d) => d || 'Job Object unavailable');
    });
    const offOrphans = api.proc.onOrphans(({ orphans: found }) => setOrphans(found));
    const offDegraded = api.proc.onDegraded(({ reason }) => setDegraded(reason));
    // Main-process failures nobody caught (unhandled rejections, uncaught
    // exceptions) arrive here as toasts. Guarded: a renderer reloaded over an
    // older main process has no such bridge method yet (lesson #12).
    const offMainError = api.app.onMainError
      ? api.app.onMainError(({ kind, message }) => pushError({ source: `main: ${kind}`, message }))
      : () => {};
    // Startup re-probe found a build whose version changed or whose exe is
    // gone (index.js sends this after refreshAll). Until 2026-09-05 it was
    // sent to nobody. Refresh the list and say what happened.
    const offBuilds = api.builds.onChanged
      ? api.builds.onChanged(({ changed, missing }) => {
          refreshBuilds();
          const parts = [];
          if (changed && changed.length) parts.push(`version changed: ${changed.map((b) => `${b.previousVersion} → ${b.version} (${b.fileName})`).join(', ')}`);
          if (missing && missing.length) parts.push(`not found: ${missing.map((b) => b.path).join(', ')}`);
          if (parts.length) pushNotice({ source: 'llama.cpp builds', message: `${parts.join(' · ')} — check the Setup page` });
        })
      : () => {};
    // The tray menu's "All profiles…" (tray.js). Guarded like the others: a
    // renderer reloaded over an older main has no such method.
    const offNavigate = api.app.onNavigate
      ? api.app.onNavigate(({ page: want }) => { if (PAGES.some((p) => p.id === want)) go(want); })
      : () => {};
    return () => { offStatus(); offOrphans(); offDegraded(); offMainError(); offBuilds(); offNavigate(); };
  }, [go]); // go never changes: this still runs once

  const activeBuild = useMemo(() => builds.find((b) => b.id === activeBuildId) || null, [builds, activeBuildId]);
  const liveCount = runs.filter((r) => LIVE_STATES.includes(r.state)).length;

  // Drop every ended run's card (stopped, crashed, failed) from this session's
  // list. Display only: nothing in main changes, the run history keeps them,
  // and a run that is stopping or waiting to restart is not ended. Returns the
  // ids it cleared so a page can drop what it cached for them.
  const clearEndedRuns = useCallback(() => {
    const ended = runs.filter((r) => TERMINAL_STATES.includes(r.state)).map((r) => r.runId);
    for (const id of ended) clearedRunIds.current.add(id);
    setRuns((prev) => prev.filter((r) => !TERMINAL_STATES.includes(r.state)));
    return ended;
  }, [runs]);

  const ctx = { builds, activeBuildId, refreshBuilds, runs, clearEndedRuns, setPage: go, setLeaveGuard, sweepProfileId, setSweepProfileId, gpu, refreshGpu };

  return (
    <div className="h-screen flex flex-col">
      {degraded && (
        <div className="bg-fail/20 border-b border-fail/40 text-fail text-xs px-4 py-1.5">
          Guaranteed cleanup unavailable ({degraded}) — if Sindri crashes, check for stray llama-server
          processes on next start. Supervision still works; kills fall back to taskkill.
        </div>
      )}
      <header className="flex items-center gap-1 px-4 py-2 bg-surface-900 border-b border-surface-700 select-none">
        <span className="text-accent font-semibold tracking-wide mr-4">SINDRI</span>
        {PAGES.map((p) => (
          <button key={p.id}
            data-nav={p.id}
            className={`px-3 py-1 rounded text-sm ${page === p.id ? 'bg-surface-700 text-text-primary' : 'text-text-muted hover:text-text-primary'}`}
            onClick={() => go(p.id)}>
            {p.label}
            {p.id === 'servers' && liveCount > 0 && (
              <span className="ml-1.5 inline-block w-2 h-2 rounded-full bg-ok" />
            )}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2 text-xs text-text-muted">
          {activeBuild ? (
            <select
              className="bg-surface-800 rounded px-2 py-1 text-text-primary"
              value={activeBuildId || ''}
              onChange={(e) => pickBuild(Number(e.target.value))}>
              {builds.map((b) => (
                <option key={b.id} value={b.id}>b{b.buildNumber} — {b.fileName}</option>
              ))}
            </select>
          ) : (
            <span className="text-warn">no llama.cpp build registered</span>
          )}
          {/* Outside the build branch: a first launch has no build and still
              says which Sindri it is. Selectable, for a bug report. It names
              Sindri: llama.cpp's stable tags are vX.Y.Z too, this sits beside
              its selector, and a bare number could be read as llama.cpp's. */}
          {APP_VERSION && (
            <span data-app-version className="mono select-text cursor-text">Sindri v{APP_VERSION}</span>
          )}
        </div>
      </header>
      {gpu && gpu.strip && (
        <div data-gpu-strip={gpu.strip.id} className="flex items-start gap-3 bg-warn/10 border-b border-warn/40 text-warn text-xs px-4 py-1.5">
          <span className="flex-1 select-text">{gpu.strip.text}</span>
          <button className="shrink-0 px-2 py-0.5 rounded bg-surface-700 text-text-primary hover:bg-surface-600"
            title="Hide this until the graphics cards in this PC change. The Setup page always names them."
            onClick={() => dismissGpuStrip(gpu.strip.id)}>
            Dismiss
          </button>
        </div>
      )}

      <main className="flex-1 overflow-hidden">
        {firstRun && page !== 'setup' ? (
          <FirstRunGuide onSetup={() => setPage('setup')} />
        ) : (
          <>
            {page === 'setup' && <SetupPage ctx={ctx} />}
            {page === 'models' && <ModelsPage ctx={ctx} />}
            {page === 'profiles' && <ProfilesPage ctx={ctx} />}
            {page === 'servers' && <ServersPage ctx={ctx} />}
            {page === 'sweep' && <SweepPage ctx={ctx} />}
            {page === 'overnight' && <OvernightPage ctx={ctx} />}
            {page === 'history' && <HistoryPage ctx={ctx} />}
          </>
        )}
      </main>

      {orphans.length > 0 && (
        <OrphanDialog orphans={orphans} onClose={() => setOrphans([])} />
      )}
      <ErrorToasts />
    </div>
  );
}

// First-run must guide, not error (PRD §5).
function FirstRunGuide({ onSetup }) {
  return (
    <div className="h-full flex items-center justify-center">
      <div className="max-w-md text-center space-y-4">
        <div className="text-accent text-4xl">⚒</div>
        <h1 className="text-xl">Welcome to Sindri</h1>
        <p className="text-text-muted text-sm">
          Sindri is a workbench for llama-server: it discovers the flags your build supports,
          renders them as a validated form, and launches and supervises the server for you.
        </p>
        <p className="text-text-muted text-sm">
          Start by pointing Sindri at a <span className="mono text-text-primary">llama-server.exe</span>.
          No llama.cpp yet? The same page downloads a build for you (NVIDIA cards, CUDA 13).
        </p>
        <button className="px-4 py-2 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft"
          onClick={onSetup}>
          Register a llama.cpp build
        </button>
      </div>
    </div>
  );
}
