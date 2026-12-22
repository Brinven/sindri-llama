import React, { useEffect, useMemo, useState } from 'react';
import FlagField from './FlagField.jsx';
import ArgStringBox from './ArgStringBox.jsx';
import UnrecognizedBucket from './UnrecognizedBucket.jsx';
import DiffVsDefaults from './DiffVsDefaults.jsx';
import VramBar from './VramBar.jsx';
import ModelPicker from './ModelPicker.jsx';
import MetaSummary from './MetaSummary.jsx';
import ChatTemplateField, { SystemPromptField } from './ChatTemplateField.jsx';
import useProfileDraft from '../hooks/useProfileDraft.js';
import { routeSlug } from '../../main/shared/slug.js';
import { baseName } from '../../main/shared/model-names.js';
import { OTHER_GPU_APPS } from '../../main/shared/prose.js';
import { oneAtATime } from '../../main/shared/draft-guard.js';
import { cutLinesFor, okToCut } from '../cutWarning.js';
import { LIVE_STATES } from '../runStates';

const api = window.sindri;
const LEVELS = ['simple', 'tuned', 'raw'];
const LEVEL_RANK = { simple: 0, tuned: 1, raw: 2 };

// The suggested profile name (nameFromModelPath) and the bare filename for
// the path display (baseName — nothing stripped: the display truncates from
// the right, exactly where the quant tag and finetune variant live) come from
// shared/model-names.js; the shard-suffix regex used to be retyped here.
const fileNameFromModelPath = baseName;

// The editor: the draft hook, the toolbar, the model row, the flag groups and
// the readouts. Split out of ProfilesPage.jsx by file on 2026-09-06 (session
// 9); the page keeps the sidebar and the list.
export default function ProfileEditor({ profileId, buildId, registry, overlayRes, onSaved, onLaunched, onSweep, onDirtyProbe = null }) {
  const d = useProfileDraft({ profileId, buildId, onSaved });
  // The page asks isDirty() before it lets the editor go (3.5.2, review B2):
  // handed up while this editor is mounted, taken back when it is not.
  const { isDirty } = d;
  useEffect(() => {
    if (!onDirtyProbe) return undefined;
    onDirtyProbe(isDirty);
    return () => onDirtyProbe(null);
  }, [onDirtyProbe, isDirty]);
  const [models, setModels] = useState([]);
  // Rescan from the editor (2026-08-22), so that a new file does not need a
  // visit to the Models page — same scan, same list.
  const [scanning, setScanning] = useState(false);
  const rescanModels = async () => {
    setScanning(true);
    try { setModels(await api.models.scan()); }
    catch (e) { await api.app.alert(`Rescan failed: ${e && e.message ? e.message : e}`); }
    finally { setScanning(false); }
  };
  const [level, setLevel] = useState('tuned');
  const [testNote, setTestNote] = useState(null);

  const flags = registry.flags;
  const byName = useMemo(() => new Map(flags.map((f) => [f.name, f])), [flags]);
  const entries = overlayRes ? overlayRes.entries : {};
  const groups = overlayRes ? overlayRes.groups : [];

  useEffect(() => {
    api.models.list().then(setModels);
    const offHealed = api.models.onHealed(() => api.models.list().then(setModels));
    return () => offHealed();
  }, []);

  const launch = async () => {
    const blocks = d.findings.filter((f) => f.severity === 'block');
    if (blocks.length && !(await api.app.confirm(`Blocking issues:\n${blocks.map((b) => '• ' + b.message).join('\n')}\n\nLaunch anyway?`))) return;
    const id = await d.save();
    if (!id) return;
    let res;
    try {
      res = await api.proc.start(id, {});
      if (!res.ok && res.reason === 'exclusive-conflict') {
        const names = res.active.map((a) => a.profileName).join(', ');
        const cut = await cutLinesFor(res.active.map((a) => a.runId));
        if (await api.app.confirm(`Exclusive mode: stop "${names}" and start this profile?${cut ? `\n\n${cut}` : ''}`)) {
          res = await api.proc.start(id, { stopActive: true });
        } else return;
      }
    } catch (e) {
      await api.app.alert(`launch failed: ${e && e.message ? e.message : e}`);
      return;
    }
    if (res.ok) onLaunched();
    else await api.app.alert(`launch failed: ${res.reason || ''}${res.detail ? ` — ${res.detail}` : ''}${!res.reason ? JSON.stringify(res) : ''}`);
  };

  // Measure THIS config once (a one-candidate sweep). Saves first, so the
  // measurement is of what the form shows.
  const runTest = async () => {
    setTestNote(null);
    const id = await d.save();
    if (!id) return;
    // A test takes the card: what runs on it is stopped, and started again
    // after. That has never needed a question — during an answer it does.
    const stopped = (await api.proc.list()).filter((x) => LIVE_STATES.includes(x.state) && !x.companion).map((x) => x.runId);
    if (!(await okToCut(stopped, 'Test anyway'))) { setTestNote('a model is in the middle of an answer'); return; }
    let r = await api.sweep.test(id);
    // Foreign tenant (2026-08-28): the refusal IS the warning. One
    // explicit click runs the test beside it — the wall already prices
    // the tenant, so the measurement is of THIS config with that app
    // loaded (a voice stack that stays resident is the case). An older main process
    // ignores the flag and refuses again — visibly, in the note.
    if (r && !r.ok && r.reason === 'foreign-vram') {
      const go = await api.app.confirm(
        `~${Number(r.foreignMb || 0).toLocaleString()} MB of VRAM is held outside Sindri (threshold ${Number(r.thresholdMb || 0).toLocaleString()} MB) — another app (${OTHER_GPU_APPS}).\n\n`
        + 'Test anyway? The measurement will be of this config running BESIDE that app — the wall already prices it. '
        + 'If that app is actively using the GPU, the numbers will be noisy.');
      if (!go) { setTestNote('test not started — VRAM is held by another app'); return; }
      r = await api.sweep.test(id, { allowForeign: true });
    }
    // Navigate only on a start: the sweep page shows live progress, and
    // landing there on a refusal would read as "nothing happened".
    if (r && r.ok) onSweep(id);
    else setTestNote(r && (r.message || r.reason) ? (r.message || r.reason) : 'could not start the test');
  };

  const runSweep = async () => { const id = await d.save(); if (id) onSweep(id); };

  // Launch, Test and Sweep each save and then start something. One at a time:
  // a second click while the first is still in flight starts nothing (3.5.2).
  // The latch is made once; the handler of the moment is its argument.
  const [acting, setActing] = useState(false);
  const once = useMemo(() => oneAtATime((handler) => handler(), setActing), []);

  const blocks = d.findings.filter((f) => f.severity === 'block');
  const warns = d.findings.filter((f) => f.severity === 'warn');
  const draftFileBlocked = blocks.some((f) => f.subject === 'draft-file');

  // Args saved in the profile whose flags do not exist in the ACTIVE build's
  // registry (e.g. profile authored on a newer build, older build selected).
  // These must stay visible and removable — never silently hidden.
  const notInBuild = Object.keys(d.parsed.args).filter((n) => !byName.has(n));

  return (
    <div className="h-full flex flex-col">
      <EditorToolbar draft={d} level={level} setLevel={setLevel}
        scanning={scanning} onRescan={rescanModels}
        onTest={() => once(runTest)} onSweep={() => once(runSweep)} onLaunch={() => once(launch)}
        acting={acting} blocking={blocks.length > 0} />

      {testNote && (
        <div className="mx-4 mt-2 rounded bg-warn/10 border border-warn/30 px-3 py-2 text-xs text-warn">
          Test did not start: {testNote}
          <button className="ml-2 underline hover:no-underline" onClick={() => setTestNote(null)}>dismiss</button>
        </div>
      )}

      {d.buildMismatch && (
        <div className="px-4 py-1.5 bg-warn/15 border-b border-warn/30 text-warn text-xs">
          Authored against build {d.buildMismatch.authored}
          {d.buildMismatch.buildRemoved && ' (no longer registered)'}; current is {d.buildMismatch.current}.
          {d.buildMismatch.buildRemoved
            ? ' Flags may have changed — no registry diff available for a removed build.'
            : ' Flags may have changed — check the registry diff.'}
        </div>
      )}
      {registry.degraded && (
        <div className="px-4 py-1.5 bg-warn/15 border-b border-warn/30 text-warn text-xs">
          --help parsing failed for this build ({registry.error}) — form disabled, raw arg string still works.
        </div>
      )}

      <div className="flex-1 overflow-hidden flex">
        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          <ModelRow parsed={d.parsed} meta={d.meta} setArg={d.setArg} models={models} setModels={setModels} />

          {!profileId && d.loadoutNote && d.loadoutNote.count > 0 && (
            <div className="text-[10px] text-text-faint flex items-center gap-2">
              <span>Started from your default loadout ({d.loadoutNote.count} settings).</span>
              {d.loadoutNote.dropped.length > 0 && (
                <span className="text-warn">
                  Skipped for this build: {d.loadoutNote.dropped.map((x) => `${x.name} (${x.reason})`).join(', ')}
                </span>
              )}
            </div>
          )}

          <SystemPromptField flags={flags} args={d.parsed.args} setArg={d.setArg} />
          <ChatTemplateField flags={flags} args={d.parsed.args} setArg={d.setArg} profileId={profileId} buildId={buildId} />

          {notInBuild.length > 0 && (
            <div className="border border-fail/40 bg-fail/10 rounded p-3 space-y-1.5">
              <div className="text-fail text-xs font-medium">
                Set in this profile but not flags in the selected build — remove them, or switch builds (top-right)
              </div>
              {notInBuild.map((name) => (
                <div key={name} className="flex items-center gap-2 text-xs">
                  <code className="mono bg-surface-900 rounded px-1.5 py-0.5">
                    {name} {d.parsed.args[name] === true ? '' : String(d.parsed.args[name])}
                  </code>
                  <button className="text-text-faint hover:text-fail ml-auto" title="remove from profile"
                    onClick={() => d.setArg(name, undefined)}>✕</button>
                </div>
              ))}
            </div>
          )}

          {!registry.degraded && (
            <FlagGroups flags={flags} entries={entries} groups={groups} level={level}
              parsed={d.parsed} meta={d.meta} setArg={d.setArg} draftFileBlocked={draftFileBlocked} />
          )}
        </div>

        <div className="w-96 border-l border-surface-700 overflow-y-auto p-4 space-y-4">
          <ArgStringBox generated={d.generated} onParse={d.parseString} onPending={d.setPendingArgText} appliedAt={d.argsAppliedAt} />
          <UnrecognizedBucket unrecognized={d.parsed.unrecognized} onRemove={d.removeUnrecognized} />
          {(blocks.length > 0 || warns.length > 0) && (
            <div className="space-y-1">
              {blocks.map((f, i) => (
                <div key={i} className="text-xs text-fail bg-fail/10 border border-fail/30 rounded px-2 py-1.5">⛔ {f.message}</div>
              ))}
              {warns.map((f, i) => (
                <div key={i} className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5">⚠ {f.message}</div>
              ))}
            </div>
          )}
          <VramBar estimate={d.estimate} />
          <DiffVsDefaults diff={d.diff} />
        </div>
      </div>
    </div>
  );
}

// The toolbar: name, level, the profile-level toggles, and the action buttons.
// Controls and buttons never shrink or wrap their labels; the name / route
// inputs give up width first, and only when the window is genuinely too
// narrow does the button group drop to a second row.
function EditorToolbar({ draft: d, level, setLevel, scanning, onRescan, onTest, onSweep, onLaunch, acting, blocking }) {
  const hasModel = !!d.parsed.args['--model'];
  return (
    <div className="px-4 py-2.5 border-b border-surface-700 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <input className="bg-surface-800 rounded px-3 py-1.5 text-sm w-64 min-w-28 shrink"
        placeholder="profile name…" value={d.name}
        title="Named from the model file until you type your own."
        onChange={(e) => d.typeName(e.target.value)} />
      <div className="flex rounded overflow-hidden border border-surface-700 shrink-0">
        {LEVELS.map((l) => (
          <button key={l}
            className={`px-3 py-1 text-xs capitalize ${level === l ? 'bg-surface-600 text-text-primary' : 'bg-surface-850 text-text-muted hover:text-text-primary'}`}
            onClick={() => setLevel(l)}>
            {l}
          </button>
        ))}
      </div>
      <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap shrink-0">
        <input type="checkbox" checked={d.restartOnCrash} onChange={(e) => d.setRestartOnCrash(e.target.checked)} />
        restart on crash
      </label>
      <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap shrink-0"
        title="Runs beside other models: starting this profile stops nothing, and starting another model leaves this one loaded. For a small always-on model such as an embedder. It stays loaded during sweeps, so its VRAM counts against what a sweep can use.">
        <input type="checkbox" checked={d.companion} onChange={(e) => d.setCompanion(e.target.checked)} />
        beside others
      </label>
      <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap shrink-0"
        title="Serve this profile through the swap proxy (port 4610 by default). Clients request it by route name in the model field.">
        <input type="checkbox" checked={d.proxyEnabled} onChange={(e) => d.setProxyEnabled(e.target.checked)} />
        proxy
      </label>
      {d.proxyEnabled && (
        <>
          <input className="bg-surface-800 rounded px-2 py-1 text-xs mono w-40 min-w-20 shrink"
            placeholder={routeSlug(d.name)}
            title="Route name clients use in the model field. Empty = slugged profile name."
            value={d.proxyRoute} onChange={(e) => d.setProxyRoute(e.target.value)} />
          <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap shrink-0"
            title="Keep warm: idle unload never stops this profile's backend.">
            <input type="checkbox" checked={d.proxyPinned} onChange={(e) => d.setProxyPinned(e.target.checked)} />
            pin
          </label>
        </>
      )}
      {/* shrink-0: the action buttons never compress — the name and route inputs give up width first */}
      <div className="ml-auto flex gap-2 shrink-0">
        <button className="px-2 py-1.5 rounded bg-surface-800 text-xs text-text-muted hover:text-text-primary hover:bg-surface-700 disabled:opacity-60 whitespace-nowrap"
          title="Rescan the model folders for new .gguf files (same as the Models page button) — the picker below updates in place"
          disabled={scanning} onClick={onRescan} data-rescan>
          {scanning ? '⟳ Scanning…' : '⟳ Rescan'}
        </button>
        <button className="px-2 py-1.5 rounded bg-surface-800 text-xs text-text-muted hover:text-text-primary hover:bg-surface-700 whitespace-nowrap"
          title="Use these settings as the starting point for every new profile (model and paths excluded)"
          onClick={d.saveAsDefaults}>
          ⭐ Set as default
        </button>
        <button className="px-3 py-1.5 rounded bg-surface-700 text-sm hover:bg-surface-600"
          disabled={acting || d.saveState === 'saving'} onClick={d.save} data-save>
          Save
        </button>
        <button className={`px-3 py-1.5 rounded text-sm ${hasModel ? 'bg-surface-700 hover:bg-surface-600' : 'bg-surface-800 text-text-faint'}`}
          title={hasModel
            ? 'Measure THIS config once: load it, discard the warmup generation, and report tok/s and VRAM — the same measurement a sweep candidate gets, without searching. Stops a running model and restores it afterwards.'
            : 'Test needs a model — the measurement runs the profile as configured'}
          disabled={acting || !hasModel}
          onClick={onTest}>
          🔬 Test
        </button>
        <button className={`px-3 py-1.5 rounded text-sm ${hasModel ? 'bg-surface-700 hover:bg-surface-600' : 'bg-surface-800 text-text-faint'}`}
          title={hasModel ? 'Find the fastest offload setting for this profile (v2 tuning sweep)' : 'Sweep needs a model — the knob and its bounds come from GGUF metadata'}
          disabled={acting || !hasModel}
          onClick={onSweep}>
          ⚡ Sweep
        </button>
        <button className={`px-4 py-1.5 rounded text-sm font-medium ${blocking ? 'bg-surface-700 text-text-muted' : 'bg-ok/80 text-surface-950 hover:bg-ok'}`}
          disabled={acting} onClick={onLaunch}>
          ▶ Launch
        </button>
      </div>
    </div>
  );
}

// The model row: the path, the picker, Browse, and the metadata summary.
function ModelRow({ parsed, meta, setArg, models, setModels }) {
  const [showPicker, setShowPicker] = useState(false);
  return (
    <div className="bg-surface-850 rounded p-3">
      <div className="flex items-center gap-2">
        <span className="text-xs text-text-muted w-24">Model</span>
        <code className="mono text-xs flex-1 truncate"
          title={parsed.args['--model'] ? String(parsed.args['--model']) : undefined}>
          {parsed.args['--model'] ? String(parsed.args['--model']) : '(none)'}
        </code>
        <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
          onClick={() => setShowPicker((s) => !s)}>
          {showPicker ? 'Close' : 'Pick from scan…'}
        </button>
        <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
          onClick={async () => {
            const picked = await api.models.pickFile();
            if (picked) setArg('--model', picked.path);
          }}>
          Browse…
        </button>
      </div>
      {parsed.args['--model'] && (
        <div className="flex items-start gap-2 mt-1.5">
          <span className="text-xs text-text-muted w-24 shrink-0" />
          <code className="mono text-[11px] text-text-muted break-all leading-snug"
            title={String(parsed.args['--model'])}>
            {fileNameFromModelPath(parsed.args['--model'])}
          </code>
        </div>
      )}
      {showPicker && (
        <div className="mt-2">
          <ModelPicker models={models} value={parsed.args['--model']}
            onPick={(m) => { setArg('--model', m.path); setShowPicker(false); }}
            onToggleHidden={async (m) => {
              await api.models.setHidden(m.path, !m.hidden);
              setModels(await api.models.list());
            }} />
        </div>
      )}
      {meta && <MetaSummary meta={meta} detail className="text-[10px] text-text-faint mt-1.5" />}
    </div>
  );
}

// The flag form: one section per overlay group, at the chosen level.
function FlagGroups({ flags, entries, groups, level, parsed, meta, setArg, draftFileBlocked }) {
  // group flags for rendering
  const grouped = useMemo(() => {
    const out = new Map(groups.map((g) => [g, []]));
    if (!out.has('Advanced')) out.set('Advanced', []);
    for (const f of flags) {
      const entry = entries[f.name];
      const hasValue = parsed.args[f.name] !== undefined;
      // Retired stubs (still in --help, but llama-server exits if passed) must
      // not be offered as controls. One a profile already carries stays visible
      // so it can be seen and removed — validation blocks it meanwhile.
      if (f.removed && !hasValue) continue;
      if (entry) {
        const show = hasValue || LEVEL_RANK[entry.level || 'raw'] <= LEVEL_RANK[level];
        if (show) {
          const g = out.get(entry.group) || out.get('Advanced');
          g.push({ def: f, entry });
        }
      } else if (hasValue || level === 'raw') {
        out.get('Advanced').push({ def: f, entry: null });
      }
    }
    return out;
  }, [flags, entries, parsed.args, level, groups]);

  return [...grouped.entries()].map(([groupName, items]) => (
    items.length > 0 && (
      <section key={groupName}>
        <h3 className="text-xs uppercase tracking-wider text-text-faint mb-1">{groupName}</h3>
        <div className="grid grid-cols-2 gap-x-4">
          {items.map(({ def, entry }) => (
            def.name !== '--model' &&
            <FlagField key={def.name} def={def} entry={entry} meta={meta}
              modelPath={parsed.args['--model'] ? String(parsed.args['--model']) : null}
              value={parsed.args[def.name]}
              // The draft file is blocked (missing / folder / not a model):
              // keep the one-click drafters visible beside the complaint.
              forceSuggest={draftFileBlocked && (def.aliases || []).includes('--model-draft')}
              onChange={(v) => setArg(def.name, v)}
              onClear={() => setArg(def.name, undefined)} />
          ))}
        </div>
      </section>
    )
  ));
}
