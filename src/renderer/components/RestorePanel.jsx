import React, { useEffect, useState } from 'react';
import { fmtBytes } from '../format.js';
import { baseName } from '../../main/shared/model-names.js';

const api = window.sindri;
const btn = 'text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600 disabled:opacity-40';

const STATE = {
  missing: { text: 'missing from disk', cls: 'text-warn' },
  'on-disk': { text: 'on disk', cls: 'text-ok' },
  different: { text: 'a different file is on disk', cls: 'text-fail' },
  unreadable: { text: 'cannot be read', cls: 'text-fail' },
};
const ACTION = {
  copy: 'copied from the backup',
  link: 'linked — the same bytes are already here',
  'already-there': 'already on disk',
  'keep-original': 'stays at its original place',
  duplicate: 'one copy — the same file as another here',
  refused: 'refused',
};

const fmtDay = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

// Restore (3.4.0): every model in the backup folder with its state, then — for
// the one picked — exactly what a restore would do before it does it. Files
// and profiles already here are never overwritten.
export default function RestorePanel({ onClose, onStarted }) {
  const [list, setList] = useState(null);
  const [plan, setPlan] = useState(null);
  const [ticked, setTicked] = useState(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.modelBackup.restoreList().then(setList).catch((e) => setList({ ok: false, error: e.message }));
  }, []);

  const openPlan = async (item) => {
    setBusy(true);
    try {
      const p = await api.modelBackup.restorePlan(item.settingsFile);
      if (!p.ok) { await api.app.alert(`Cannot restore ${item.model}: ${p.detail || p.reason}`); return; }
      setPlan(p);
      setTicked(new Set(p.profiles.filter((x) => x.ticked).map((x) => x.name)));
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    setBusy(true);
    try {
      const r = await api.modelBackup.restoreApply({ settingsFile: plan.settingsFile, profiles: [...ticked] });
      if (!r.ok) { await api.app.alert(`Restore refused: ${r.detail || r.reason}`); return; }
      if (onStarted) onStarted(r);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const toggle = (name) => {
    const next = new Set(ticked);
    if (next.has(name)) next.delete(name); else next.add(name);
    setTicked(next);
  };

  return (
    <div className="mb-3 bg-surface-850 border border-accent/40 rounded p-3 text-sm max-h-[60%] overflow-y-auto" data-restore-panel>
      <div className="flex items-center gap-2 mb-2">
        <span className="flex-1 min-w-0 truncate">
          {plan ? <>Restore <span className="text-text-primary">{plan.model}</span></> : 'Restore from the backup'}
        </span>
        {plan && <button className={btn} onClick={() => setPlan(null)}>back</button>}
        <button className={btn} onClick={onClose}>close</button>
      </div>

      {!plan && !list && <p className="text-xs text-text-muted">reading the backup folder…</p>}
      {!plan && list && !list.ok && <p className="text-xs text-fail select-text">{list.error}</p>}
      {!plan && list && list.ok && !list.reachable && <p className="text-xs text-warn">The backup folder is not reachable — is its drive connected?</p>}
      {!plan && list && list.ok && list.reachable && list.items.length === 0 && <p className="text-xs text-text-muted">Nothing is backed up yet.</p>}
      {!plan && list && list.ok && list.items.map((x) => (
        <div key={x.settingsFile} className="flex items-center gap-2 py-1 border-t border-surface-700" data-restore-item={x.settingsFile} data-restore-state={x.state}>
          <div className="flex-1 min-w-0">
            <div className="truncate select-text" title={x.settingsFile}>{x.model}</div>
            <div className="text-xs text-text-muted select-text">
              {x.state !== 'unreadable' && `${fmtBytes(x.bytes)} · ${x.profileCount} profile${x.profileCount === 1 ? '' : 's'} · backed up ${fmtDay(x.backedUpAt)} · `}
              <span className={STATE[x.state] ? STATE[x.state].cls : ''}>{STATE[x.state] ? STATE[x.state].text : x.state}</span>
              {x.detail && <span className="text-text-faint"> — {x.detail}</span>}
            </div>
          </div>
          <button className={btn} disabled={busy || x.state === 'unreadable'} onClick={() => openPlan(x)}>Restore…</button>
        </div>
      ))}
      {/* 3.5.10: what the list left out, and why. A settings file counts only
          beside its model's copy; a NAS or a drive that keeps deleted folders
          inside the backup folder holds copies of them, names and all. */}
      {!plan && list && list.ok && Array.isArray(list.elsewhere) && list.elsewhere.length > 0 && (
        <p className="mt-2 pt-2 border-t border-surface-700 text-xs text-text-faint select-text" data-restore-elsewhere>
          Not listed: {list.elsewhere.length === 1 ? 'a settings file that is' : `${list.elsewhere.length} settings files that are`} not
          beside the model's copy, where a backup writes it — a copy in a folder of deleted files, or one moved by hand.
          {' '}<span className="break-all" title={list.elsewhere.join('\n')}>{list.elsewhere[0]}</span>{list.elsewhere.length > 1 ? ' and others.' : ''}
        </p>
      )}

      {plan && (
        <div data-restore-plan>
          <div className="text-xs text-text-muted mb-1">Files</div>
          {plan.files.map((f) => (
            <div key={f.relPath} className="text-xs flex gap-2 py-0.5" data-restore-file={f.relPath} data-restore-action={f.action}>
              <span className="flex-1 min-w-0 truncate select-text" title={f.dest}>{baseName(f.relPath)}</span>
              <span className="text-text-faint shrink-0">{fmtBytes(f.bytes)}</span>
              <span className={`shrink-0 ${f.action === 'refused' ? 'text-fail' : 'text-text-muted'}`}>{ACTION[f.action] || f.action}</span>
            </div>
          ))}
          <div className="text-xs text-text-muted mt-2 mb-1">Profiles</div>
          {plan.profiles.length === 0 && <p className="text-xs text-text-faint">none were backed up with this model</p>}
          {plan.profiles.map((p) => (
            <label key={p.name} className={`text-xs flex items-center gap-2 py-0.5 ${p.action === 'skip' ? 'text-text-faint' : ''}`} data-restore-profile={p.name}>
              <input type="checkbox" disabled={p.action === 'skip'} checked={p.action !== 'skip' && ticked.has(p.name)} onChange={() => toggle(p.name)} />
              <span className="flex-1 min-w-0 truncate select-text">{p.name}</span>
              {p.action === 'skip' && <span>a profile with this name exists{p.differs ? ' — its settings differ' : ''}; it is left as it is</span>}
              {p.action !== 'skip' && p.deletedInSindriAt && <span className="text-text-faint">deleted in Sindri on {fmtDay(p.deletedInSindriAt)}</span>}
            </label>
          ))}
          <p className="text-xs text-text-muted mt-2 select-text">
            {plan.bytesToWrite > 0 ? `${fmtBytes(plan.bytesToWrite)} to copy` : 'nothing to copy'}
            {plan.freeBytes != null && ` · ${fmtBytes(plan.freeBytes)} free`}
            {' · every copy is checked against the backup before it takes its name'}
          </p>
          {plan.blockedBy.length > 0 && (
            <div className="text-xs text-fail mt-1 select-text" data-restore-blocked>
              {plan.blockedBy.map((b) => <div key={b}>{b}</div>)}
            </div>
          )}
          <div className="mt-2 text-right">
            <button className="text-sm px-3 py-1 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft disabled:opacity-40"
              disabled={busy || plan.blockedBy.length > 0} onClick={apply}>
              Restore
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
