import React, { useCallback, useEffect, useState } from 'react';
import { SETTINGS } from '../../main/shared/settings-keys.js';
import { fmtBytes, fmtMb } from '../format.js';

const api = window.sindri;

export default function SetupPage({ ctx }) {
  const { builds, refreshBuilds, activeBuildId, gpu, refreshGpu } = ctx;
  useEffect(() => { refreshGpu(); }, [refreshGpu]); // a driver may have been installed since the window opened
  const [registryInfo, setRegistryInfo] = useState({});
  const [diff, setDiff] = useState(null);
  const [diffPair, setDiffPair] = useState({ a: null, b: null });
  const [overlayInfo, setOverlayInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [changelog, setChangelog] = useState(null); // from UpdatePanel's check

  const ensureRegistry = async (buildId, force = false) => {
    setBusy(true);
    try {
      const res = await api.registry.ensure(buildId, { force });
      setRegistryInfo((prev) => ({ ...prev, [buildId]: res }));
    } catch (e) {
      // A --help run that throws (exe locked, timeout) used to leave the row at
      // '…' forever; it renders as a degraded registry with the reason instead.
      setRegistryInfo((prev) => ({ ...prev, [buildId]: { flags: [], degraded: true, error: e && e.message ? e.message : String(e) } }));
    } finally {
      setBusy(false);
    }
  };

  const buildIdKey = builds.map((b) => b.id).join(',');
  useEffect(() => {
    for (const b of builds) if (!registryInfo[b.id]) ensureRegistry(b.id);
    if (!activeBuildId) return;
    let stale = false;
    api.overlay.resolve(activeBuildId).then((o) => { if (!stale) setOverlayInfo(o); });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the set of builds changes, not on every registryInfo update
  }, [buildIdKey, activeBuildId]);

  const addBuild = async () => {
    const res = await api.builds.pick();
    if (res.ok) {
      await refreshBuilds();
      await ensureRegistry(res.build.id);
    } else if (!res.canceled) {
      await api.app.alert(res.error);
    }
  };

  // Remove is destructive and used to be a single unguarded click that failed
  // SILENTLY when profiles referenced the build (the IPC threw, the await
  // rejected, nothing rendered). Ask first, with the real numbers, and always
  // surface the outcome.
  const removeBuild = async (b) => {
    const usage = await api.builds.usage(b.id);
    const profiles = usage.ok ? usage.profiles : [];
    const lines = [`Remove build ${b.version}?`, b.path, ''];
    if (profiles.length) {
      lines.push(
        `${profiles.length} profile${profiles.length === 1 ? '' : 's'} authored against it will keep ` +
        `every setting and the "${b.version}" stamp, but lose the link to this build:`,
        ...profiles.slice(0, 8).map((p) => `  • ${p.name}`),
        ...(profiles.length > 8 ? [`  • …and ${profiles.length - 8} more`] : []),
        '',
      );
    }
    lines.push(
      `The cached --help registry${usage.ok ? ` (${usage.flagCount} flags)` : ''} is dropped; ` +
      're-registering the build re-parses it.',
    );
    if (!(await api.app.confirm(lines.join('\n')))) return;

    const res = await api.builds.remove(b.id);
    if (!res || !res.ok) {
      await api.app.alert(`Could not remove build ${b.version}:\n${(res && res.reason) || 'unknown error'}`);
      return;
    }
    await refreshBuilds();
  };

  const runDiff = async () => {
    if (!diffPair.a || !diffPair.b) return;
    setDiff(await api.registry.diff(Number(diffPair.a), Number(diffPair.b)));
  };

  return (
    <div className="h-full overflow-y-auto p-6 space-y-6">
      <div className="flex flex-wrap gap-6 items-start">
      <section className="flex-1 min-w-0 max-w-4xl">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg">llama.cpp builds</h2>
          <button className="px-3 py-1.5 rounded bg-accent text-surface-950 text-sm font-medium hover:bg-accent-soft"
            onClick={addBuild}>
            Register build…
          </button>
        </div>
        {builds.length === 0 && (
          <p className="text-text-muted text-sm">No builds yet. Point Sindri at a llama-server.exe.</p>
        )}
        <div className="space-y-2">
          {builds.map((b) => {
            const reg = registryInfo[b.id];
            return (
              <div key={b.id} className="bg-surface-850 rounded p-3 flex items-center gap-4">
                <div className="flex-1 min-w-0">
                  <div className="mono text-sm truncate">{b.path}</div>
                  <div className="text-xs text-text-muted">
                    version {b.version} · first seen {(b.firstSeen || '').slice(0, 10)}
                  </div>
                  {reg && reg.degraded && (
                    <div className="text-xs text-warn mt-1">
                      Registry degraded: {reg.error} — raw arg-string mode only for this build.
                    </div>
                  )}
                </div>
                <div className="text-xs text-text-muted whitespace-nowrap">
                  {reg ? `${reg.flags.length} flags` : '…'}
                </div>
                <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
                  disabled={busy} onClick={() => ensureRegistry(b.id, true)}>
                  Re-parse --help
                </button>
                <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-fail/40"
                  onClick={() => removeBuild(b)}>
                  Remove
                </button>
              </div>
            );
          })}
        </div>
        <UpdatePanel refreshBuilds={refreshBuilds} onChangelog={setChangelog} gpu={gpu} />
      </section>
      <ChangelogPanel log={changelog} />
      </div>

      <section className="max-w-4xl">
        <h2 className="text-lg mb-3">Model list</h2>
        <ModelListPanel />
      </section>

      {builds.length >= 2 && (
        <section className="max-w-4xl">
          <h2 className="text-lg mb-3">Registry diff</h2>
          <div className="flex items-center gap-2 text-sm">
            <select className="bg-surface-800 rounded px-2 py-1" value={diffPair.a || ''}
              onChange={(e) => setDiffPair((p) => ({ ...p, a: e.target.value }))}>
              <option value="">from build…</option>
              {builds.map((b) => <option key={b.id} value={b.id}>b{b.buildNumber}</option>)}
            </select>
            <span className="text-text-muted">→</span>
            <select className="bg-surface-800 rounded px-2 py-1" value={diffPair.b || ''}
              onChange={(e) => setDiffPair((p) => ({ ...p, b: e.target.value }))}>
              <option value="">to build…</option>
              {builds.map((b) => <option key={b.id} value={b.id}>b{b.buildNumber}</option>)}
            </select>
            <button className="px-3 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={runDiff}>Diff</button>
          </div>
          {diff && (
            <div className="grid grid-cols-2 gap-4 mt-3 text-sm">
              <div className="bg-surface-850 rounded p-3">
                <div className="text-ok mb-2">Added ({diff.added.length})</div>
                <div className="mono text-xs space-y-0.5 max-h-64 overflow-y-auto">
                  {diff.added.map((n) => <div key={n}>{n}</div>)}
                </div>
              </div>
              <div className="bg-surface-850 rounded p-3">
                <div className="text-fail mb-2">Removed ({diff.removed.length})</div>
                <div className="mono text-xs space-y-0.5 max-h-64 overflow-y-auto">
                  {diff.removed.map((n) => <div key={n}>{n}</div>)}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      <section className="max-w-4xl">
        <h2 className="text-lg mb-3">Metadata overlay</h2>
        <p className="text-text-muted text-xs mb-2 max-w-xl">
          The overlay controls how flags render (widget, range, group, tooltips) and holds versioned
          validation rules. It is a plain JSON file you can edit without rebuilding — Sindri re-reads
          it on reload. Help output remains the source of truth for which flags exist.
        </p>
        <div className="flex gap-2">
          <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={() => api.overlay.openFile()}>
            Open overlay file
          </button>
          <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={async () => { await api.overlay.load({ force: true }); if (activeBuildId) setOverlayInfo(await api.overlay.resolve(activeBuildId)); }}>
            Reload overlay
          </button>
          <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-fail/40"
            onClick={async () => {
              // The overlay is a file the user is told to edit by hand: never
              // replaced without a question, and the old one is kept beside it.
              const go = await api.app.confirm('Replace your flag overlay with the one Sindri ships?\n\nEvery edit you made to flag-overlay.json is undone. Your current file is kept beside it as flag-overlay.json.bak.');
              if (!go) return;
              await api.overlay.reset();
              if (activeBuildId) setOverlayInfo(await api.overlay.resolve(activeBuildId));
            }}>
            Reset to shipped
          </button>
        </div>
        {overlayInfo && (
          <div className="text-xs text-text-muted mt-2">
            {Object.keys(overlayInfo.entries).length} flags styled · {overlayInfo.rules.length} rules
            {overlayInfo.overlayError && <span className="text-warn"> · {overlayInfo.overlayError}</span>}
            {overlayInfo.buildMismatchWarnings.length > 0 && (
              <div className="text-warn mt-1">
                In overlay but not in this build (build-mismatch): {overlayInfo.buildMismatchWarnings.join(', ')}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="max-w-4xl">
        <h2 className="text-lg mb-3">New-profile loadout</h2>
        <LoadoutPanel activeBuildId={activeBuildId} />
      </section>

      <section className="max-w-4xl">
        <h2 className="text-lg mb-3">Residency</h2>
        <ResidencyToggle />
      </section>

      <section className="max-w-4xl">
        <h2 className="text-lg mb-3">Window</h2>
        <CloseToTrayToggle />
      </section>
    </div>
  );
}

// The settings a new profile opens with (field ask 2026-07-27 — every new model
// meant re-typing the same handful of flags). Authored by capture, not by hand:
// the "Set as default" button in the profile editor is the write path, so the
// loadout is always a set of values that actually worked somewhere.
function LoadoutPanel({ activeBuildId }) {
  const [state, setState] = useState(null);

  const load = useCallback(() => {
    api.profiles.defaults(activeBuildId || null).then(setState);
  }, [activeBuildId]);
  useEffect(() => { load(); }, [load]);

  if (!state) return <p className="text-text-muted text-xs">loading…</p>;
  const rows = Object.entries(state.args);

  return (
    <>
      <p className="text-text-muted text-xs mb-2 max-w-xl">
        Every new profile starts from these settings, then you adjust. To change them, open a
        profile that is set up the way you like and press <span className="text-text-primary">⭐ Set as default</span> —
        the model, ports and file paths are never included.
      </p>
      {rows.length === 0 ? (
        <p className="text-xs text-text-faint">Empty — new profiles start blank.</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {rows.map(([flag, value]) => (
            <code key={flag} className="mono text-[11px] bg-surface-850 rounded px-2 py-1">
              <span className="text-text-muted">{flag}</span>
              {value === true ? '' : <span className="text-accent-soft"> {String(value)}</span>}
            </code>
          ))}
        </div>
      )}
      {state.dropped && state.dropped.length > 0 && (
        <div className="text-xs text-warn mt-2">
          Not available in the selected build, so new profiles skip{' '}
          {state.dropped.map((d) => `${d.name} (${d.reason})`).join(', ')}.
        </div>
      )}
      <div className="flex gap-2 mt-3">
        <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-fail/40"
          onClick={async () => {
            if (!(await api.app.confirm('Reset the new-profile loadout to Sindri\'s defaults?'))) return;
            await api.profiles.resetDefaults();
            load();
          }}>
          Reset to defaults
        </button>
        {rows.length > 0 && (
          <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={async () => {
              if (!(await api.app.confirm('Clear the loadout? New profiles will start blank.'))) return;
              await api.profiles.setDefaults({}, activeBuildId || null);
              load();
            }}>
            Clear
          </button>
        )}
      </div>
      {state.isSeed && (
        <p className="text-[10px] text-text-faint mt-2">
          These are Sindri's starting values — you haven't set your own yet.
        </p>
      )}
    </>
  );
}

// llama.cpp updater (PRD §4.14) — two deliberate stages behind two clicks:
// check (the app's only GitHub call, user-initiated) -> download -> install.
// The state machine is the hook; the panel renders it (session 8, 2026-09-06).
function useUpdater({ refreshBuilds, onChangelog, onInstalled }) {
  const [check, setCheck] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle|checking|checked|downloading|downloaded|installing|installed
  const [progress, setProgress] = useState({});
  const [installStep, setInstallStep] = useState(null);
  const [error, setError] = useState(null);
  const [installed, setInstalled] = useState(null);
  // Release channel (2026-08-22, llama.cpp semver): nightly = per-commit bNNNN
  // (what Sindri has always installed); stable = upstream's vX.Y.Z, which carries
  // no binaries itself, so Sindri installs the nightly it was cut from.
  const [channel, setChannel] = useState('nightly');
  useEffect(() => {
    api.settings.get(SETTINGS.llamaUpdateChannel, 'nightly').then((v) => setChannel(v === 'stable' ? 'stable' : 'nightly'));
  }, []);
  const pickChannel = async (c) => {
    if (c === channel) return;
    setChannel(c); setCheck(null); setPhase('idle'); setError(null); setInstalled(null); onChangelog?.(null);
    await api.settings.set(SETTINGS.llamaUpdateChannel, c);
  };
  // The waiting period (3.5.3): whole days as the setting stores them, '0' =
  // off. Kept as the stored string, so a value this page did not write is
  // shown for what it is rather than as "off".
  const [wait, setWait] = useState('0');
  useEffect(() => {
    api.settings.get(SETTINGS.llamaUpdateMinAgeDays, '0').then((v) => setWait(String(v)));
  }, []);
  const pickWait = async (days) => {
    if (days === wait) return;
    setWait(days); setCheck(null); setPhase('idle'); setError(null); setInstalled(null); onChangelog?.(null);
    await api.settings.set(SETTINGS.llamaUpdateMinAgeDays, days);
  };

  useEffect(() => api.llamaUpdate.onProgress((p) => {
    if (p.phase === 'download') setProgress((prev) => ({ ...prev, [p.file]: { received: p.received, total: p.total } }));
    if (p.phase === 'install') setInstallStep(`${p.step} ${p.file}…`);
  }), []);

  // The three stages return {ok:false, error} for the failures they expect;
  // a throw (the network stack, the filesystem) used to leave the panel stuck
  // at 'checking…' / 'downloading…' with no message. Same slot for both.
  const attempt = async (fn, fallbackPhase) => {
    try { return await fn(); }
    catch (e) { setError(e && e.message ? e.message : String(e)); setPhase(fallbackPhase); return null; }
  };
  const doCheck = async () => {
    setPhase('checking'); setError(null); setInstalled(null); setProgress({}); setCheck(null);
    onChangelog?.(null);
    const res = await attempt(() => api.llamaUpdate.check(), 'idle');
    if (!res) return;
    if (!res.ok) { setError(res.error); setPhase('idle'); return; }
    setCheck(res); setPhase('checked');
    onChangelog?.(res.changelog || null);
  };
  const doDownload = async () => {
    setPhase('downloading'); setError(null);
    const res = await attempt(() => api.llamaUpdate.download(), 'checked');
    if (!res) return;
    if (!res.ok) { setError(res.error); setPhase('checked'); return; }
    setPhase('downloaded');
  };
  const doInstall = async () => {
    setPhase('installing'); setError(null); setInstallStep(null);
    const res = await attempt(() => api.llamaUpdate.install(), 'downloaded');
    if (!res) return;
    if (!res.ok) { setError(res.error); setPhase('downloaded'); return; }
    setInstalled(res); setPhase('installed');
    await onInstalled?.(res);
    await refreshBuilds();
  };

  return { check, phase, progress, installStep, error, installed, channel, pickChannel, wait, pickWait, doCheck, doDownload, doInstall };
}

// The waiting periods the page offers, in days. Main accepts any whole number
// from 0 to 30 (llama-update.js waitSetting).
const WAIT_CHOICES = [['0', 'Off — newest build'], ['1', '1 day'], ['3', '3 days'], ['7', '7 days'], ['14', '14 days'], ['30', '30 days']];

// The NVIDIA driver's "CUDA - Sysmem Fallback Policy" is set per program, and
// the driver matches the LITERAL launch path (2026-10-07: the entry for
// b11445's exe did nothing for b11418, b10816, or the same exe reached through
// a junction). Every updater install is a new folder, so each one is
// unprotected — an over-full config spills into shared RAM instead of failing
// — until its path is added by hand. This keeps the installed paths on screen
// until the user says each one is done; it survives closing the page.
function useSysmemPending() {
  const [pending, setPending] = useState([]);
  const read = useCallback(async () => {
    let list;
    try { list = JSON.parse(await api.settings.get(SETTINGS.sysmemPolicyPending, '[]')); } catch { list = []; }
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string' && p) : [];
  }, []);
  useEffect(() => { read().then(setPending); }, [read]);
  const write = async (list) => {
    await api.settings.set(SETTINGS.sysmemPolicyPending, JSON.stringify(list));
    setPending(list);
  };
  const add = async (exePath) => {
    const list = await read();
    if (exePath && !list.includes(exePath)) await write([...list, exePath]);
  };
  const done = async (exePath) => write((await read()).filter((p) => p !== exePath));
  return { pending, add, done };
}

function SysmemReminder({ pending, onDone }) {
  if (!pending.length) return null;
  return (
    <div className="border border-warn/50 rounded p-2 text-xs space-y-1.5" data-sysmem-reminder={pending.length}>
      <div className="text-warn">
        NVIDIA sysmem fallback — {pending.length === 1 ? 'this build is' : 'these builds are'} not in the driver's list yet.
      </div>
      <div className="text-text-muted">
        Until it is added, a config that does not fit spills into system RAM and runs ~20× slower instead of
        failing at load. NVIDIA Control Panel → Manage 3D settings → Program Settings → Add → browse to the
        file → CUDA - Sysmem Fallback Policy → Prefer No Sysmem Fallback. The driver matches the exact path,
        so every new build folder needs its own entry.
      </div>
      {pending.map((p) => (
        <div key={p} className="flex items-center gap-2">
          <span className="mono text-text-primary truncate flex-1" title={p}>{p}</span>
          <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={() => navigator.clipboard.writeText(p)}>Copy path</button>
          <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={() => onDone(p)}>Done — added</button>
        </div>
      ))}
    </div>
  );
}

function UpdatePanel({ refreshBuilds, onChangelog, gpu }) {
  const sysmem = useSysmemPending();
  const { check, phase, progress, installStep, error, installed, channel, pickChannel, wait, pickWait, doCheck, doDownload, doInstall } =
    useUpdater({ refreshBuilds, onChangelog, onInstalled: (res) => sysmem.add(res.path) });
  const mb = fmtMb;

  // What the builds need and this PC lacks (3.5.5): before a check, what is
  // known of any CUDA 13 build; after one, what holds for the build offered.
  const gpuWarnings = (check && check.gpuWarnings) || (gpu && gpu.updater) || [];
  // `held`: the channel's one build is inside the waiting period — an answer,
  // not an update and not "up to date".
  const updateAvailable = check && !check.upToDate && !check.held;
  const dlDone = phase === 'downloaded' || phase === 'installing' || phase === 'installed';
  const busy = ['checking', 'downloading', 'installing'].includes(phase);
  // A stored value this page does not offer is shown as itself: a number of
  // days main accepts, or something it will refuse at the next check.
  const waitChoices = WAIT_CHOICES.some(([v]) => v === wait)
    ? WAIT_CHOICES
    : [...WAIT_CHOICES, [wait, /^\d{1,2}$/.test(wait) && Number(wait) <= 30 ? `${Number(wait)} days` : `"${wait}" — choose again`]];

  return (
    <div className="bg-surface-850 rounded p-3 mt-3 text-sm space-y-2">
      {gpu && (
        <div className="text-xs text-text-muted select-text">
          Graphics card: <span className="text-text-primary" data-gpu-line>{gpu.line}</span>
        </div>
      )}
      {gpuWarnings.map((text) => (
        <div key={text} data-gpu-warning className="border border-warn/50 rounded p-2 text-xs text-warn select-text">{text}</div>
      ))}
      <div className="flex items-center gap-3 flex-wrap">
        <div className="inline-flex rounded overflow-hidden border border-surface-700 text-xs" data-update-channel={channel}
          title="nightly = every master commit (bNNNN); stable = upstream's vX.Y.Z releases, installed as the nightly they were cut from">
          {[['nightly', 'Nightly'], ['stable', 'Stable']].map(([id, label]) => (
            <button key={id} data-channel={id}
              className={`px-2 py-1 ${channel === id ? 'bg-surface-600 text-text-primary' : 'bg-surface-800 text-text-muted hover:bg-surface-700'}`}
              disabled={['checking', 'downloading', 'installing'].includes(phase)}
              onClick={() => pickChannel(id)}>{label}</button>
          ))}
        </div>
        <label className="inline-flex items-center gap-1.5 text-xs text-text-muted">
          Waiting period
          <select className="bg-surface-800 rounded px-1.5 py-1 text-text-primary" data-update-wait={wait}
            disabled={busy} value={wait} onChange={(e) => pickWait(e.target.value)}>
            {waitChoices.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
        <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600"
          disabled={busy}
          onClick={doCheck}>
          {phase === 'checking' ? 'Checking…' : 'Check for llama.cpp update'}
        </button>
        {check && check.held && <span className="text-xs text-text-muted" data-update-held>nothing to offer yet</span>}
        {check && check.upToDate && (
          <span className="text-ok text-xs">✓ up to date — {check.minAgeDays
            ? `the newest ${check.channel} build at least ${check.minAgeDays} day${check.minAgeDays === 1 ? '' : 's'} old`
            : `latest ${check.channel}`} is {check.label || check.tag}
            {check.currentBuildNumber != null && check.currentBuildNumber > check.buildNumber && (
              <span className="text-text-muted"> · you have b{check.currentBuildNumber}, ahead of it</span>
            )}
          </span>
        )}
        {updateAvailable && (
          <span className="text-xs">
            <span className="text-accent">{check.label || check.tag} available</span>
            <span className="text-text-muted"> · you have b{check.currentBuildNumber ?? '?'}</span>
          </span>
        )}
        {updateAvailable && phase === 'checked' && (
          <button className="text-sm px-3 py-1.5 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft"
            onClick={doDownload}>
            Download {check.tag} ({mb(check.totalBytes)})
          </button>
        )}
        {phase === 'downloading' && <span className="text-xs text-text-muted">downloading…</span>}
        {updateAvailable && dlDone && phase !== 'installed' && (
          <button className="text-sm px-3 py-1.5 rounded bg-ok/80 text-surface-950 font-medium hover:bg-ok"
            disabled={phase === 'installing'}
            onClick={doInstall}>
            {phase === 'installing' ? (installStep || 'Installing…') : 'Install & register'}
          </button>
        )}
      </div>
      {phase === 'downloading' && Object.entries(progress).map(([file, p]) => (
        <div key={file} className="flex items-center gap-2 text-xs">
          <span className="mono text-text-muted truncate flex-1">{file}</span>
          <div className="w-40 h-1.5 bg-surface-700 rounded overflow-hidden">
            <div className="h-full bg-accent" style={{ width: `${Math.min(100, (p.received / p.total) * 100)}%` }} />
          </div>
          <span className="text-text-faint w-24 text-right">{mb(p.received)} / {mb(p.total)}</span>
        </div>
      ))}
      {installed && (
        <div className="text-xs text-ok">
          ✓ {installed.version} registered from {installed.target} — it's now in the build selector (top right).
          The old build stays registered as your rollback; run a registry diff to see what changed.
        </div>
      )}
      <InstallFolder disabled={busy} />
      <SysmemReminder pending={sysmem.pending} onDone={sysmem.done} />
      {check && check.note && <div className="text-xs text-text-muted">{check.note}</div>}
      {error && <div className="text-xs text-fail">{error}</div>}
      <div className="text-xs text-text-muted" data-update-wait-why>
        <span className="text-text-primary">Why wait?</span> Every download is checked against the SHA-256 GitHub
        lists for it. That catches a damaged or swapped file. It cannot catch a bad build published under
        llama.cpp's own name: its hash would match. With a waiting period Sindri offers only builds that
        have been public that long, which gives other people time to notice a bad one before you run it.
        The price: support for new models, and fixes, reach you that many days later. Off offers the
        newest build.
      </div>
      <div className="text-[10px] text-text-faint">
        Downloads the CUDA-13 x64 pair (server + cudart) from llama.cpp's GitHub releases into a NEW
        versioned folder — nothing is overwritten, nothing runs without a click.
        Nightly = every master commit (bNNNN, what Sindri has always installed). Stable = upstream's
        vX.Y.Z releases since 2026-08-21; those carry no binaries, so Sindri installs the nightly build
        the stable tag was cut from.
      </div>
    </div>
  );
}

// Where new builds install (3.5.5): the folder, its free space, and a way to
// change it. Main tries a picked folder before it keeps it, so one that cannot
// take a build is refused here and not after a download.
function InstallFolder({ disabled }) {
  const [info, setInfo] = useState(null); // { dir, freeBytes, network, missing, error? }
  const [picking, setPicking] = useState(false);
  const failed = (e) => setInfo((prev) => ({ ...prev, error: e && e.message ? e.message : String(e) }));
  useEffect(() => { api.llamaUpdate.installDir().then(setInfo, failed); }, []);
  const change = async () => {
    setPicking(true);
    try { setInfo(await api.llamaUpdate.chooseInstallDir()); } catch (e) { failed(e); } finally { setPicking(false); }
  };
  if (!info) return null;
  return (
    <div className="text-xs text-text-muted space-y-1" data-install-folder={info.dir || ''}>
      <div className="flex items-center gap-2 flex-wrap">
        <span>New builds install to <span className="mono text-text-primary select-text">{info.dir}</span></span>
        {info.freeBytes != null && <span className="text-text-faint">{fmtBytes(info.freeBytes)} free</span>}
        <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600 disabled:opacity-40" data-install-folder-change
          disabled={disabled || picking} onClick={change}>Change…</button>
        <span className="text-text-faint">Builds you already have stay where they are.</span>
      </div>
      {info.missing && <div className="text-warn select-text" data-install-folder-missing>That drive is not there. Connect it, or pick another folder.</div>}
      {info.network && (
        <div className="text-warn select-text" data-install-folder-network>
          This is a network folder. Builds install there and run from there, so no model can start while it is out of reach.
        </div>
      )}
      {info.error && <div className="text-fail select-text" data-install-folder-error>{info.error}</div>}
    </div>
  );
}

// What's-new commit list between the registered build and the latest tag,
// fetched during the same Check click (llama.cpp cuts a release per commit,
// so the release body alone only ever describes one commit).
function ChangelogPanel({ log }) {
  if (!log) return null;
  if (!log.ok) {
    return (
      <div className="w-[26rem] shrink-0 bg-surface-850 rounded p-3 text-xs text-warn">
        What's-new list unavailable: {log.error}
      </div>
    );
  }
  // llama.cpp commit style is "module : summary (#PR)" — tint the module prefix.
  const splitTitle = (title) => {
    const i = title.indexOf(':');
    return i > 0 && i <= 20
      ? [title.slice(0, i + 1), title.slice(i + 1)]
      : [null, title];
  };
  return (
    <div className="w-[26rem] shrink-0 bg-surface-850 rounded p-3 text-sm">
      <div className="flex items-baseline justify-between mb-2">
        <h3 className="text-base">What's new</h3>
        <span className="text-xs text-text-muted">
          {log.fromTag} → {log.toTag} · {log.totalCommits} commit{log.totalCommits === 1 ? '' : 's'}
        </span>
      </div>
      <div className="space-y-1 max-h-[38rem] overflow-y-auto pr-1">
        {log.items.map((c) => {
          const [prefix, rest] = splitTitle(c.title);
          return (
            <div key={c.sha} className="mono text-xs leading-snug flex gap-2">
              <span className="text-text-faint shrink-0">{c.sha}</span>
              <span className="min-w-0 break-words">
                {prefix && <span className="text-accent">{prefix}</span>}
                {rest}
              </span>
            </div>
          );
        })}
      </div>
      {log.truncated && (
        <div className="text-[10px] text-text-faint mt-2">
          Span too large — GitHub's compare API returns only the first {log.items.length} of {log.totalCommits} commits (the oldest; the newest are not shown).
        </div>
      )}
    </div>
  );
}

// The list of what this PC runs, to send to someone (3.5.0). Markdown for an
// email or a post, CSV for a spreadsheet; Copy puts the Markdown on the
// clipboard. The profile-name choice is remembered, because forgetting it would
// put the names back in the next list without a word.
function ModelListPanel() {
  const [names, setNames] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }
  useEffect(() => { api.settings.get(SETTINGS.modelListNames, '1').then((v) => setNames(v !== '0')); }, []);
  const pickNames = async (v) => { setNames(v); await api.settings.set(SETTINGS.modelListNames, v ? '1' : '0'); };

  const run = async (act) => {
    setBusy(true); setResult(null);
    try { setResult(await act()); }
    catch (e) { setResult({ ok: false, text: e && e.message ? e.message : String(e) }); }
    finally { setBusy(false); }
  };
  const counted = (r) => `${r.profiles} profiles, ${r.models} models`
    + (r.omitted ? `; ${r.omitted} left out because the model file is gone` : '');
  const save = (format) => run(async () => {
    const r = await api.modelList.save({ format, includeNames: names });
    if (r.reason === 'canceled') return null;
    return r.ok ? { ok: true, text: `Saved ${r.path} (${counted(r)}).` } : { ok: false, text: r.detail };
  });
  const copy = () => run(async () => {
    const r = await api.modelList.text({ includeNames: names });
    if (!r.ok) return { ok: false, text: r.detail };
    await navigator.clipboard.writeText(r.text);
    return { ok: true, text: `Copied as Markdown (${counted(r)}).` };
  });

  const button = 'px-3 py-1 rounded bg-surface-700 hover:bg-surface-600 disabled:opacity-50';
  return (
    <div className="text-sm space-y-2" data-model-list>
      <p className="text-xs text-text-muted max-w-xl">
        A list to share: every profile with its model, quant, size, context, t/s and Hugging Face link.
        Folder paths, launch settings, system prompts and app routes are never in it.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button className={button} disabled={busy} onClick={() => save('md')}>Save as Markdown…</button>
        <button className={button} disabled={busy} onClick={() => save('csv')}>Save as CSV…</button>
        <button className={button} disabled={busy} onClick={copy}>Copy list</button>
        <label className="flex items-center gap-2 ml-2">
          <input type="checkbox" checked={names} onChange={(e) => pickNames(e.target.checked)} />
          <span>Include profile names</span>
        </label>
      </div>
      {result && <p className={`text-xs break-all ${result.ok ? 'text-ok' : 'text-fail'}`}>{result.text}</p>}
    </div>
  );
}

// What the window's X does (3.3.0). On: the window hides and Sindri keeps
// running behind its tray icon — models, proxy and all. Off: X quits, as it
// did before there was a tray icon.
function CloseToTrayToggle() {
  const [on, setOn] = useState(true);
  useEffect(() => { api.settings.get(SETTINGS.closeToTray, '1').then((v) => setOn(v !== '0')); }, []);
  const set = async (v) => { setOn(v); await api.settings.set(SETTINGS.closeToTray, v ? '1' : '0'); };
  return (
    <div className="text-sm space-y-1" data-close-to-tray={on ? 'on' : 'off'}>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
        <span>Closing the window keeps Sindri running in the tray</span>
      </label>
      <p className="text-xs text-text-muted">
        {on
          ? 'The X hides the window. Models stay loaded and the proxy keeps answering; the tray icon opens the window again, and its right-click menu has Quit. Quit Sindri from there before running a new installer.'
          : 'The X quits Sindri: every model is stopped and the proxy goes down with it. The tray icon and its menu still work while Sindri is open.'}
      </p>
    </div>
  );
}

function ResidencyToggle() {
  const [mode, setMode] = useState('exclusive');
  useEffect(() => { api.settings.get(SETTINGS.residencyMode, 'exclusive').then(setMode); }, []);
  const set = async (m) => { setMode(m); await api.settings.set(SETTINGS.residencyMode, m); };
  return (
    <div className="text-sm space-y-1">
      <label className="flex items-center gap-2">
        <input type="radio" checked={mode === 'exclusive'} onChange={() => set('exclusive')} />
        <span>Exclusive — starting a profile stops the running one first (default)</span>
      </label>
      <label className="flex items-center gap-2">
        <input type="radio" checked={mode === 'concurrent'} onChange={() => set('concurrent')} />
        <span>Concurrent — allow multiple servers, gated only by the VRAM <em>estimate</em>. Loud warnings apply.</span>
      </label>
    </div>
  );
}
