import React, { useEffect, useMemo, useState } from 'react';
import RequestedVsActual from '../components/RequestedVsActual.jsx';
import { vramLine } from '../../main/shared/vram-line.js';
import LogView from '../components/LogView.jsx';
import CrashCard from '../components/CrashCard.jsx';
import Toggle from '../components/Toggle.jsx';
import { LIVE_STATES, TERMINAL_STATES } from '../runStates';
import { STORAGE } from '../storageKeys';
import { useNow } from '../hooks/useNow';
import { okToCut } from '../cutWarning.js';

const api = window.sindri;

const STATE_STYLE = {
  spawning: 'text-warn', loading: 'text-warn', running: 'text-ok',
  stopping: 'text-warn', stopped: 'text-text-faint', crashed: 'text-fail',
  failed: 'text-fail', 'waiting-restart': 'text-warn',
};

// Tooltip for the draft-acceptance readout: the last request's exact counts,
// then the session running total — and the caveat that acceptance is a property
// of the workload (prose vs code vs chat), not of the model (PRD §9.5 SD-4).
function draftAcceptTitle(sp) {
  const session = sp.draftGenerated > 0
    ? `session: ${Math.round((sp.draftAccepted / sp.draftGenerated) * 100)}% of ${sp.draftGenerated.toLocaleString()} drafted tokens accepted`
    : '';
  return [
    `draft acceptance from the last request — ${Math.round(sp.acceptRate * 100)}% of the drafter's tokens were accepted by the model`
      + (sp.meanLen != null ? `, ${sp.meanLen.toFixed(2)} accepted per draft on average` : ''),
    session,
    'higher acceptance = more tokens per decode step = higher t/s; it depends on the workload, not just the model',
  ].filter(Boolean).join('\n');
}

// --- who called (PRD §9.1.2) -----------------------------------------------------
// A caller's label is a best guess (a PM2 service name, a project folder, an
// exe name); the tooltip carries what it was derived from.
function callerName(c) {
  return c && c.label ? c.label : 'unknown caller';
}

function callerTitle(c) {
  if (!c || !c.label) return 'the caller was not recorded (requests before 3.2.3 carry none) or could not be identified';
  return [
    c.how && `identified as: ${c.how}`,
    c.pid && `pid ${c.pid}`,
    c.exe,
    c.cmdline && `command line: ${c.cmdline}`,
    c.parent && `started by: ${c.parent}`,
    c.userAgent && `user agent: ${c.userAgent}`,
    c.origin && `page: ${c.origin}`,
    'the name is a best guess from these facts',
  ].filter(Boolean).join('\n');
}

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Last day by caller and route, then the on-demand loads: which program keeps
// loading a model.
function CallersTable({ callers, now }) {
  const rows = callers.byCaller || [];
  const loads = callers.recentLoads || [];
  return (
    <div className="px-4 py-2 border-b border-surface-700 text-xs space-y-2 max-h-64 overflow-y-auto" data-callers-panel>
      {rows.length === 0 ? (
        <div className="text-text-faint">
          No proxied request in the last {callers.windowHours} hours carries a caller. Recording began with 3.2.3; older requests have none.
        </div>
      ) : (
        <table className="w-full">
          <thead>
            <tr className="text-left text-[10px] uppercase tracking-wider text-text-faint">
              <th className="font-normal pr-3">Caller, last {callers.windowHours} h</th>
              <th className="font-normal pr-3">Route</th>
              <th className="font-normal pr-3 text-right">Requests</th>
              <th className="font-normal pr-3 text-right" title="requests that had to load the model first">Loads</th>
              <th className="font-normal pr-3 text-right" title="answered with HTTP 400 or above">Failed</th>
              <th className="font-normal">Last</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.caller}|${r.route}`} data-caller-row={r.caller}>
                <td className="pr-3 text-info" title={callerTitle(r.detail || { label: r.caller })}>{r.caller}</td>
                <td className="pr-3 mono truncate max-w-0 w-1/2" title={r.route}>{r.route}</td>
                <td className="pr-3 mono text-right">{r.n.toLocaleString()}</td>
                <td className={`pr-3 mono text-right ${r.loads ? 'text-warn' : 'text-text-faint'}`}>{r.loads}</td>
                <td className={`pr-3 mono text-right ${r.failed ? 'text-fail' : 'text-text-faint'}`}>{r.failed}</td>
                <td className="text-text-muted whitespace-nowrap" title={new Date(r.lastTs).toLocaleString()}>{ago(new Date(r.lastTs).getTime(), now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {loads.length > 0 && (
        <div>
          <div className="text-[10px] uppercase tracking-wider text-text-faint mb-0.5">Recent on-demand loads</div>
          {loads.map((l, i) => (
            <div key={i} className="flex gap-2" data-load-row>
              <span className="text-text-muted whitespace-nowrap" title={new Date(l.ts).toLocaleString()}>{ago(new Date(l.ts).getTime(), now)}</span>
              <span className={l.caller ? 'text-info' : 'text-text-faint'} title={callerTitle(l.detail || { label: l.caller })}>
                {l.caller || 'not recorded'}
              </span>
              <span className="text-text-faint">asked for</span>
              <span className="mono truncate" title={l.route}>{l.route}</span>
              <span className="text-text-faint whitespace-nowrap">loaded in {(l.swapMs / 1000).toFixed(1)}s{l.status >= 400 ? ` · HTTP ${l.status}` : ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// PRD §9.1.2 — the proxy's requested-vs-actual: what's routed, what's resident,
// what's queued, how long the last swap took, and who has been calling.
function ProxyPanel({ callers }) {
  const now = useNow(5000);
  const [callersOpen, setCallersOpen] = useState(() => {
    try { return localStorage.getItem(STORAGE.proxyCallersOpen) === '1'; } catch { return false; }
  });
  const toggleCallers = () => setCallersOpen((v) => {
    try { localStorage.setItem(STORAGE.proxyCallersOpen, v ? '0' : '1'); } catch { /* preference only */ }
    return !v;
  });
  // The route list (3.3.1): 100+ names on one wrapping line took over the
  // page, so it folds to its count, closed by default, remembered.
  const [routesOpen, setRoutesOpen] = useState(() => {
    try { return localStorage.getItem(STORAGE.proxyRoutesOpen) === '1'; } catch { return false; }
  });
  const toggleRoutes = () => setRoutesOpen((v) => {
    try { localStorage.setItem(STORAGE.proxyRoutesOpen, v ? '0' : '1'); } catch { /* preference only */ }
    return !v;
  });
  const [st, setSt] = useState(null);
  const [extForm, setExtForm] = useState(null); // null | {id?, route, baseUrl, healthPath, declaredType, quant, ctx, note}
  useEffect(() => {
    api.proxy.status().then(setSt);
    const off = api.proxy.onStatus(setSt);
    const t = setInterval(() => api.proxy.status().then(setSt), 3000);
    return () => { off(); clearInterval(t); };
  }, []);
  if (!st) return null;

  const toggle = async () => setSt((await api.proxy.set({ enabled: !st.enabled })).status);
  const refresh = async () => setSt(await api.proxy.status());

  const saveExt = async () => {
    const res = await api.proxy.externalSave(extForm);
    if (!res.ok) { await api.app.alert(`Could not save external route: ${res.reason}${res.detail ? `\n${res.detail}` : ''}`); return; }
    setExtForm(null);
    refresh();
  };
  const removeExt = async (r) => {
    if (!await api.app.confirm(`Remove external route "${r.route}" (${r.baseUrl})?\nSindri does not manage the backend — this only removes the route.`)) return;
    await api.proxy.externalRemove(r.id);
    refresh();
  };
  const probeDot = (r) => {
    if (r.blocked) return { cls: 'bg-fail', tip: 'target is not localhost and the LAN gate is off — route not served' };
    if (!r.enabled) return { cls: 'bg-surface-600', tip: 'disabled' };
    if (!r.probe) return { cls: 'bg-surface-600', tip: 'not probed yet' };
    if (r.probe.ok) return r.probe.loading ? { cls: 'bg-warn', tip: 'answering: loading' } : { cls: 'bg-ok', tip: `answering (HTTP ${r.probe.status})` };
    return { cls: 'bg-fail', tip: `not answering: ${r.probe.error || `HTTP ${r.probe.status}`}` };
  };

  const externals = st.externals || [];
  const lastCaller = callers && callers.byCaller && callers.byCaller[0];
  // A held GPU (hold.js) outlives a restart, so a holder that died without
  // releasing would otherwise leave every GPU route refusing with no visible cause.
  const releaseHold = async () => {
    const r = await api.hold.release();
    if (r && r.failed && r.failed.length) {
      await api.app.alert(`Released, but could not restore: ${r.failed.map((f) => `profile #${f.profileId} (${f.reason}${f.detail ? ` — ${f.detail}` : ''})`).join(', ')}`);
    }
    refresh();
  };
  return (
    <>
    {st.hold && (
      <div className="px-4 py-2 border-b border-warn/40 bg-warn/10 flex items-center gap-3 text-xs" data-hold-banner>
        <span className="text-warn font-medium">GPU held{st.hold.reason ? ` for ${st.hold.reason}` : ''}</span>
        <span className="text-text-muted">
          by {st.hold.by || 'an unnamed caller'} {ago(new Date(st.hold.at).getTime(), now)} — nothing that uses the card
          starts until it is released; CPU-only servers keep running.
          {(st.hold.prior?.residentProfileIds?.length || st.hold.prior?.companionProfileIds?.length)
            ? ' Release brings back what the hold stopped.' : ''}
          {st.holdIdle && st.holdIdle.afterMin > 0 && (st.holdIdle.releaseAt
            ? <span className="text-warn"> The card is idle — the holder looks gone; auto-release in {Math.max(0, Math.ceil((st.holdIdle.releaseAt - now) / 60_000))}m.</span>
            : ` Releases itself if the card sits under ${(st.holdIdle.belowMb / 1024).toFixed(1)} GB for ${st.holdIdle.afterMin} min (the holder crashed or closed).`)}
        </span>
        <button className="ml-auto px-2 py-0.5 rounded border border-warn text-warn hover:bg-warn/10 whitespace-nowrap"
          title="give the GPU back now (POST /api/v0/release does the same) — the holder normally does this itself when it exits"
          onClick={releaseHold}>
          Release
        </button>
      </div>
    )}
    <div className="px-4 py-2 border-b border-surface-700 flex items-center gap-3 text-xs">
      <Toggle on={st.enabled}
        title={st.enabled ? 'proxy on — click to stop' : 'proxy off — click to start'}
        onClick={toggle} />
      <span className="text-text-muted">Swap proxy</span>
      {st.enabled && st.listening && (
        <button className="mono text-info hover:underline" title="copy proxy endpoint"
          onClick={() => navigator.clipboard.writeText(`http://127.0.0.1:${st.port}/v1`)}>
          http://127.0.0.1:{st.port}/v1 ⧉
        </button>
      )}
      {st.error && <span className="text-fail">{st.error}</span>}
      {st.enabled && !st.error && (
        <>
          {st.routes.length > 0 ? (
            <button className="text-text-faint hover:text-text-primary whitespace-nowrap" data-routes-toggle
              title={routesOpen ? 'fold the route list' : 'show every route the proxy serves'}
              onClick={toggleRoutes}>
              {routesOpen ? '▾' : '▸'} {st.routes.length} route{st.routes.length === 1 ? '' : 's'}
            </button>
          ) : (
            <span className="text-text-faint">0 routes</span>
          )}
          {st.conflicts.length > 0 && (
            <span className="text-warn" title={st.conflicts.map((c) => `${c.route} also claimed by ${c.profileName}`).join('\n')}>
              ⚠ {st.conflicts.length} route conflict{st.conflicts.length === 1 ? '' : 's'}
            </span>
          )}
          {st.queueDepth > 0 && <span className="text-warn">queue {st.queueDepth}</span>}
          {st.lastSwapMs != null && <span className="text-text-faint">last swap {(st.lastSwapMs / 1000).toFixed(1)}s</span>}
        </>
      )}
      {callers && (
        <span className="ml-auto flex items-center gap-2 whitespace-nowrap">
          {lastCaller && (
            <span className="text-text-faint" data-last-caller title={callerTitle(lastCaller.detail || { label: lastCaller.caller })}>
              last request: <span className="text-info">{lastCaller.caller}</span>, {ago(new Date(lastCaller.lastTs).getTime(), now)}
            </span>
          )}
          <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600" data-callers-toggle
            title="which programs have been sending requests to the proxy, and which of them caused a model to load"
            onClick={toggleCallers}>
            {callersOpen ? 'Callers ▴' : 'Callers ▾'}
          </button>
        </span>
      )}
      {st.enabled && (
        <button className={`${callers ? '' : 'ml-auto '}px-2 py-0.5 rounded border border-warn text-warn hover:bg-warn/10 whitespace-nowrap`} data-ext-add
          title="add an external route — an OpenAI-compatible endpoint Sindri routes to but does not manage"
          onClick={() => setExtForm({ route: '', baseUrl: 'http://127.0.0.1:', healthPath: '/health', declaredType: 'llm', quant: '', ctx: '', note: '' })}>
          ＋ external route
        </button>
      )}
    </div>

    {st.enabled && !st.error && routesOpen && st.routes.length > 0 && (
      <div className="px-4 py-1.5 border-b border-surface-700 text-xs text-text-faint mono max-h-40 overflow-y-auto" data-routes-list>
        {st.routes.map((r) => r.route).join(', ')}
      </div>
    )}

    {callers && callersOpen && <CallersTable callers={callers} now={now} />}

    {st.enabled && (externals.length > 0 || extForm) && (
      <div className="px-4 py-1.5 border-b border-surface-700 space-y-1 text-xs" data-ext-panel>
        {externals.map((r) => {
          const dot = probeDot(r);
          return (
            <div key={r.id} className="flex items-center gap-2" data-ext-route={r.route}>
              <span className={`w-2 h-2 rounded-full ${dot.cls}`} title={dot.tip} />
              <span className="mono">{r.route}</span>
              <span className="mono text-text-faint truncate">→ {r.baseUrl}</span>
              <span className="text-text-faint px-1 rounded bg-surface-800" title="Sindri routes to this endpoint but does not launch, stop, or supervise it">external</span>
              {r.blocked && <span className="text-fail" title="non-localhost target with the LAN gate off — not served">LAN gate off</span>}
              {!r.enabled && <span className="text-text-faint">disabled</span>}
              {r.probe && !r.blocked && r.enabled && (r.probe.ok
                ? <span className="text-ok">{r.probe.loading ? 'answering — loading a model' : 'answering'}</span>
                : <span className="text-fail">
                    not answering{r.probe.error ? `: ${r.probe.error}` : ` (HTTP ${r.probe.status})`} — Sindri does not start this backend; start it, then ⟳
                  </span>)}
              {r.note && <span className="text-text-faint truncate" title={r.note}>“{r.note}”</span>}
              <span className="ml-auto flex gap-1.5">
                <button className="text-text-faint hover:text-text-muted" title="probe the target's health endpoint now"
                  data-ext-probe onClick={() => api.proxy.externalProbe(r.route).then(refresh)}>⟳</button>
                <button className="text-text-faint hover:text-text-muted" title={r.enabled ? 'disable route' : 'enable route'}
                  onClick={async () => { await api.proxy.externalSave({ ...r, enabled: !r.enabled }); refresh(); }}>
                  {r.enabled ? '⏸' : '▶'}
                </button>
                <button className="text-text-faint hover:text-text-muted" title="edit"
                  onClick={() => setExtForm({ id: r.id, route: r.route, baseUrl: r.baseUrl, healthPath: r.healthPath, declaredType: r.declaredType || 'llm', quant: r.quant || '', ctx: r.ctx || '', note: r.note || '' })}>✎</button>
                <button className="text-text-faint hover:text-fail" title="remove route" onClick={() => removeExt(r)}>✕</button>
              </span>
            </div>
          );
        })}
        {extForm && (
          <div className="flex items-end gap-1.5 flex-wrap py-1 px-2 rounded border border-warn/60" data-ext-form>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-warn">route name — what clients call it</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-36 mono" placeholder="freetoken"
                value={extForm.route} onChange={(e) => setExtForm({ ...extForm, route: e.target.value })} />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-warn">target base URL (localhost)</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-56 mono" placeholder="http://127.0.0.1:1919"
                title="base URL — localhost only unless the LAN gate setting is deliberately enabled"
                value={extForm.baseUrl} onChange={(e) => setExtForm({ ...extForm, baseUrl: e.target.value })} />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-faint">health path</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-24 mono" placeholder="/health"
                value={extForm.healthPath} onChange={(e) => setExtForm({ ...extForm, healthPath: e.target.value })} />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-faint">type</span>
              <select className="bg-surface-800 rounded px-1.5 py-1" title="declared type (vlm marks it vision-capable for apps that ask)"
                value={extForm.declaredType} onChange={(e) => setExtForm({ ...extForm, declaredType: e.target.value })}>
                <option value="llm">llm</option>
                <option value="vlm">vlm</option>
              </select>
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-faint">quant (shown)</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-20 mono" placeholder="NVFP4"
                value={extForm.quant} onChange={(e) => setExtForm({ ...extForm, quant: e.target.value })} />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-text-faint">ctx (shown)</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-20 mono" placeholder="32768"
                value={extForm.ctx} onChange={(e) => setExtForm({ ...extForm, ctx: e.target.value })} />
            </label>
            <label className="flex flex-col gap-0.5 flex-1 min-w-24">
              <span className="text-[10px] text-text-faint">note</span>
              <input className="bg-surface-800 rounded px-2 py-1 w-full" placeholder="what this server is"
                value={extForm.note} onChange={(e) => setExtForm({ ...extForm, note: e.target.value })} />
            </label>
            <button className="px-2 py-1 rounded bg-accent text-surface-950 font-medium" onClick={saveExt}>Save</button>
            <button className="px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={() => setExtForm(null)}>Cancel</button>
          </div>
        )}
      </div>
    )}
    </>
  );
}

export default function ServersPage({ ctx }) {
  const { runs } = ctx;
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [logs, setLogs] = useState({});       // runId -> [{stream,line}]
  const [actuals, setActuals] = useState({}); // runId -> {id: event}
  const [requested, setRequested] = useState({}); // runId -> args
  const [speeds, setSpeeds] = useState({});   // runId -> {promptTokS, tokS, at}
  // runId -> {loading} | {ok, prompt} | {ok:false, error} — the server's own
  // /apply-template render, so a thinking level is SEEN in the system block
  // rather than trusted (2026-09-02).
  const [preview, setPreview] = useState({});
  // Who asked the proxy for what: per run of this session, and the last day
  // from the rollup. Polled — a request is not a state change anyone pushes.
  const [callers, setCallers] = useState(null);
  useEffect(() => {
    const load = () => api.proxy.callers().then(setCallers)
      .catch((e) => console.error('proxy callers read failed:', e));
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, []);
  const runCallers = (r) => (callers && callers.runs && callers.runs[r.runId]) || null;

  // Live runs first, then the ended ones, newest first within each (3.3.1):
  // newest-first alone sank the boot-time embedders under every model loaded
  // since.
  const ordered = useMemo(() => [...runs].sort((a, b) =>
    (TERMINAL_STATES.includes(a.state) - TERMINAL_STATES.includes(b.state)) || (b.runId - a.runId)), [runs]);
  const endedCount = ordered.filter((r) => TERMINAL_STATES.includes(r.state)).length;
  const clearEnded = () => {
    const cleared = new Set(ctx.clearEndedRuns());
    if (!cleared.size) return;
    const prune = (m) => Object.fromEntries(Object.entries(m).filter(([id]) => !cleared.has(Number(id))));
    setLogs(prune); setActuals(prune); setRequested(prune); setSpeeds(prune); setPreview(prune);
    if (cleared.has(selectedRunId)) setSelectedRunId(null);
  };
  // With nothing picked, the detail pane shows the NEWEST run, whatever its
  // state — not ordered[0], which since the live-first order is the newest
  // live one: a model that just crashed would hide its crash card behind the
  // always-running embedders.
  const newest = useMemo(() => runs.reduce((a, r) => (!a || r.runId > a.runId ? r : a), null), [runs]);
  const selected = ordered.find((r) => r.runId === selectedRunId) || newest;

  useEffect(() => {
    const offLog = api.proc.onLog(({ runId, lines }) => {
      setLogs((prev) => {
        const cur = prev[runId] || [];
        const next = [...cur, ...lines];
        return { ...prev, [runId]: next.length > 2000 ? next.slice(-1500) : next };
      });
    });
    const offActual = api.proc.onActual((ev) => {
      setActuals((prev) => ({ ...prev, [ev.runId]: { ...(prev[ev.runId] || {}), [ev.id]: ev } }));
    });
    const offSpeed = api.proc.onSpeed((s) => {
      setSpeeds((prev) => ({ ...prev, [s.runId]: s }));
    });
    return () => { offLog(); offActual(); offSpeed(); };
  }, []);

  // Last speeds for a run: live stream first, else what the supervisor carries
  // in its status payload (covers renderer reloads mid-session).
  const speedsFor = (r) => speeds[r.runId] || r.speeds || null;

  // Backfill for a selected run we haven't streamed (e.g. after renderer reload).
  // Once per run: the guards below read the current maps when the run changes.
  const shownRunId = selected ? selected.runId : null;
  useEffect(() => {
    if (!selected) return;
    if (!logs[selected.runId]) {
      api.proc.logTail(selected.runId, { lines: 400 }).then((lines) => {
        setLogs((prev) => prev[selected.runId] ? prev : { ...prev, [selected.runId]: lines });
      });
    }
    if (!actuals[selected.runId]) {
      api.proc.getActual(selected.runId).then((a) => {
        setActuals((prev) => prev[selected.runId] ? prev : { ...prev, [selected.runId]: a });
      });
    }
    if (!requested[selected.runId] && selected.profileId) {
      api.profiles.get(selected.profileId, null).then((p) => {
        if (p) setRequested((prev) => ({ ...prev, [selected.runId]: p.args }));
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per run; actuals, logs, requested, selected are read at that moment
  }, [shownRunId]);

  if (!ordered.length) {
    return (
      <div className="h-full flex flex-col">
        <ProxyPanel callers={callers} />
        <div className="flex-1 flex items-center justify-center text-text-faint text-sm">
          No servers this session. Launch a profile — supervised servers appear here.
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      <ProxyPanel callers={callers} />
      <div className="flex-1 flex overflow-hidden">
      <aside className="w-72 border-r border-surface-700 overflow-y-auto p-3 space-y-2">
        {endedCount > 0 && (
          <button className="w-full text-xs px-2 py-1 rounded bg-surface-850 hover:bg-surface-800 text-text-muted hover:text-text-primary"
            data-clear-ended
            title="remove the cards of servers that have stopped, crashed or failed from this list (their history and logs stay on the History page)"
            onClick={clearEnded}>
            Clear {endedCount} ended
          </button>
        )}
        {ordered.map((r) => (
          <button key={r.runId}
            className={`w-full text-left rounded p-2.5 ${selected && selected.runId === r.runId ? 'bg-surface-700' : 'bg-surface-850 hover:bg-surface-800'}`}
            onClick={() => setSelectedRunId(r.runId)}>
            <div className="flex items-center gap-2 text-sm">
              <span className={`w-2 h-2 rounded-full ${r.state === 'running' ? 'bg-ok' : ['crashed', 'failed'].includes(r.state) ? 'bg-fail' : 'bg-warn'}`} />
              <span className="flex-1 truncate">{r.profileName}</span>
              <span className={`text-xs ${STATE_STYLE[r.state] || ''}`}>{r.state}</span>
            </div>
            <div className="text-[10px] text-text-faint mt-0.5 mono">
              run #{r.runId}{r.port ? ` · :${r.port}` : ''}{r.pid ? ` · pid ${r.pid}` : ''}
              {r.state === 'loading' && ` · ${Math.round(r.elapsedMs / 1000)}s`}
              {r.loadTimeMs != null && ` · loaded in ${(r.loadTimeMs / 1000).toFixed(1)}s`}
              {(() => { const sp = speedsFor(r); return sp && sp.tokS != null ? ` · ${sp.tokS.toFixed(1)} t/s` : ''; })()}
              {(() => { const sp = speedsFor(r); return sp && sp.acceptRate != null ? ` · draft ${Math.round(sp.acceptRate * 100)}%` : ''; })()}
            </div>
            {(() => {
              const rc = runCallers(r);
              if (!rc || (!rc.loadedFor && !rc.served.length)) return null;
              const who = rc.loadedFor || rc.served[0];
              return (
                <div className="text-[10px] text-info mt-0.5 truncate" data-run-caller title={callerTitle(who)}>
                  {rc.loadedFor ? 'loaded for ' : 'called by '}{callerName(who)}
                  {!rc.loadedFor && rc.served.length > 1 ? ` +${rc.served.length - 1}` : ''}
                </div>
              );
            })()}
            {r.restart && r.state === 'waiting-restart' && (
              <div className="text-[10px] text-warn mt-0.5">
                restart {r.restart.attempt}/{r.restart.maxAttempts} pending…
              </div>
            )}
            {r.restart && r.restart.failed && (
              <div className="text-[10px] text-fail mt-0.5" data-restart-failed>
                restart {r.restart.attempt}/{r.restart.maxAttempts} could not start: {r.restart.failed}
              </div>
            )}
            {r.restart && r.restart.cancelled && (
              <div className="text-[10px] text-text-muted mt-0.5">
                pending restart cancelled ({r.restart.cancelled})
              </div>
            )}
          </button>
        ))}
      </aside>

      {selected && (
        <div className="flex-1 flex flex-col overflow-hidden">
          <div className="px-4 py-2.5 border-b border-surface-700 flex items-center gap-3">
            <span className="text-sm">{selected.profileName}</span>
            <span className={`text-xs ${STATE_STYLE[selected.state]}`}>{selected.state}</span>
            {(() => {
              const sp = speedsFor(selected);
              if (!sp || (sp.tokS == null && sp.promptTokS == null)) return null;
              return (
                <span className="text-xs mono text-ok" title="from the last request's server timings — generation t/s (and prompt-processing t/s)">
                  ⚡ {sp.tokS != null ? `${sp.tokS.toFixed(1)} t/s` : '—'}
                  {sp.promptTokS != null && <span className="text-text-faint"> · prompt {sp.promptTokS.toFixed(1)} t/s</span>}
                  {sp.acceptRate != null && (
                    <span className="text-text-faint" title={draftAcceptTitle(sp)}>
                      {' '}· draft {Math.round(sp.acceptRate * 100)}% accepted{sp.meanLen != null ? ` (mean ${sp.meanLen.toFixed(1)})` : ''}
                    </span>
                  )}
                </span>
              );
            })()}
            {selected.port && selected.state === 'running' && (
              <>
                <button className="mono text-xs text-info hover:underline"
                  title="copy endpoint"
                  onClick={() => navigator.clipboard.writeText(`http://127.0.0.1:${selected.port}/v1`)}>
                  http://127.0.0.1:{selected.port}/v1 ⧉
                </button>
                <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
                  title="open the built-in web UI in your browser (profile system prompt pre-seeded)"
                  onClick={async () => {
                    const r = await api.app.openLocal(`http://127.0.0.1:${selected.port}/`);
                    if (r && !r.ok) await api.app.alert(`Could not open the web UI: ${r.detail || r.reason}`);
                  }}>
                  Open web UI ↗
                </button>
                <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
                  title="ask this server to render its chat template for a one-line turn (no inference) — shows what the thinking level / template actually put in the system block"
                  disabled={!!(preview[selected.runId] && preview[selected.runId].loading)}
                  onClick={async () => {
                    const runId = selected.runId;
                    setPreview((p) => ({ ...p, [runId]: { loading: true } }));
                    let res;
                    try { res = await api.proc.applyTemplate(runId, {}); }
                    catch (e) { res = { ok: false, reason: 'ipc-failed', error: e && e.message ? e.message : String(e) }; }
                    setPreview((p) => ({ ...p, [runId]: res }));
                  }}>
                  {preview[selected.runId] && preview[selected.runId].loading ? 'Rendering…' : 'Preview prompt'}
                </button>
              </>
            )}
            <div className="ml-auto flex gap-2">
              {LIVE_STATES.includes(selected.state) && (
                <button className="text-xs px-3 py-1 rounded bg-fail/70 hover:bg-fail text-surface-950 font-medium"
                  onClick={async () => { if (await okToCut([selected.runId], 'Stop anyway')) await api.proc.stop(selected.runId); }}>
                  ■ Stop
                </button>
              )}
              {['running', ...TERMINAL_STATES].includes(selected.state) && selected.profileId && (
                <button className="text-xs px-3 py-1 rounded bg-surface-700 hover:bg-surface-600"
                  onClick={async () => {
                    let res;
                    try {
                      if (selected.state === 'running') {
                        if (!(await okToCut([selected.runId], 'Restart anyway'))) return;
                        res = await api.proc.restart(selected.runId);
                      } else {
                        // What it would displace is known from the refusal.
                        res = await api.proc.start(selected.profileId, {});
                        if (!res.ok && res.reason === 'exclusive-conflict') {
                          if (!(await okToCut(res.active.map((a) => a.runId), 'Stop it and start'))) return;
                          res = await api.proc.start(selected.profileId, { stopActive: true });
                        }
                      }
                    } catch (e) {
                      await api.app.alert(`Restart failed: ${e && e.message ? e.message : e}`);
                      return;
                    }
                    if (!res.ok) await api.app.alert(`Restart refused: ${res.reason || JSON.stringify(res)}${res.detail ? ` — ${res.detail}` : ''}`);
                  }}>
                  ↻ Restart
                </button>
              )}
            </div>
          </div>

          {(() => {
            const rc = runCallers(selected);
            if (!rc || (!rc.loadedFor && !rc.served.length)) return null;
            return (
              <div className="px-4 py-1.5 border-b border-surface-700 text-xs flex items-center gap-x-4 gap-y-1 flex-wrap" data-run-callers>
                {rc.loadedFor ? (
                  <span title={callerTitle(rc.loadedFor)}>
                    <span className="text-text-faint">Loaded on demand for </span>
                    <span className="text-info">{callerName(rc.loadedFor)}</span>
                    <span className="text-text-faint">
                      {rc.loadedFor.how ? ` (${rc.loadedFor.how}${rc.loadedFor.pid ? `, pid ${rc.loadedFor.pid}` : ''})` : ''}
                      {' '}at {clock(rc.loadedFor.at)}, route <span className="mono">{rc.loadedFor.route}</span>
                    </span>
                  </span>
                ) : (
                  <span className="text-text-faint">Already running when first called.</span>
                )}
                {rc.served.length > 0 && (
                  <span>
                    <span className="text-text-faint">Requests this run: </span>
                    {rc.served.map((s, i) => (
                      <span key={i} title={`${callerTitle(s)}\nlast request ${new Date(s.lastAt).toLocaleTimeString()}`}>
                        {i > 0 && <span className="text-text-faint">, </span>}
                        <span className="text-info">{callerName(s)}</span>
                        <span className="mono text-text-muted"> ×{s.n}</span>
                      </span>
                    ))}
                  </span>
                )}
              </div>
            );
          })()}

          <div className="flex-1 overflow-hidden grid grid-cols-2 gap-0">
            <div className="overflow-y-auto p-4 space-y-4 border-r border-surface-700">
              {selected.crashCard && <CrashCard card={selected.crashCard} />}
              {preview[selected.runId] && !preview[selected.runId].loading && (
                <section>
                  <div className="flex items-center mb-2">
                    <h3 className="text-xs uppercase tracking-wider text-text-faint">Rendered prompt</h3>
                    <span className="ml-2 text-xs text-text-faint">what the chat template produced for a one-line user turn</span>
                    <button className="ml-auto text-xs text-text-faint hover:text-text-primary"
                      onClick={() => setPreview((p) => { const n = { ...p }; delete n[selected.runId]; return n; })}>✕</button>
                  </div>
                  {preview[selected.runId].ok ? (
                    <pre className="mono text-xs whitespace-pre-wrap break-words bg-surface-900 border border-surface-700 rounded p-2 max-h-72 overflow-y-auto">
                      {preview[selected.runId].prompt}
                    </pre>
                  ) : (
                    <div className="text-xs text-fail bg-surface-900 border border-fail/40 rounded p-2 whitespace-pre-wrap break-words">
                      <div className="font-medium mb-1">The template refused to render ({preview[selected.runId].reason}) — every chat request to this server will fail the same way.</div>
                      {preview[selected.runId].error}
                    </div>
                  )}
                </section>
              )}
              {vramLine(selected) && (
                <div className="text-xs flex items-baseline gap-2" data-run-vram
                  title={'What this model holds on the graphics card. The estimate was made before the launch; the actual figure is added up from llama-server\'s own log (weights, cache, compute buffers, vision projector).\nTask Manager and nvidia-smi show more: Windows and other apps use the card too.'}>
                  <span className="uppercase tracking-wider text-text-faint">VRAM</span>
                  <span className="mono text-text-primary">{vramLine(selected).text}</span>
                </div>
              )}
              <section>
                <h3 className="text-xs uppercase tracking-wider text-text-faint mb-2">Requested vs actual</h3>
                <RequestedVsActual
                  requested={requested[selected.runId]}
                  actuals={actuals[selected.runId] || {}} />
              </section>
            </div>
            <div className="p-4 flex flex-col min-h-0">
              <h3 className="text-xs uppercase tracking-wider text-text-faint mb-2">Log</h3>
              <LogView lines={logs[selected.runId] || []} />
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
