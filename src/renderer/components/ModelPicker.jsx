import React, { useEffect, useMemo, useState } from 'react';
import MetaSummary from './MetaSummary.jsx';
import { isNetworkOrDevicePath } from '../../main/shared/network-path.js';

// Token AND-match picker (AD-5): every
// whitespace-separated token must substring-match the name+path haystack.
//
// Filters (2026-08-22): "unprofiled only" for the new-profile flow, "show
// drafters" (companion drafters — *-assistant / MTP heads / dflash — are
// models, but nobody profiles one on its own, so the kind hides by default),
// "show hidden" for models the user hid with the per-row button. Plain UI
// prefs → renderer localStorage, same as the profile sidebar's sort/filter.
const LS = {
  unprofiled: 'sindri.modelPicker.unprofiledOnly',
  drafters: 'sindri.modelPicker.showDrafters',
  hidden: 'sindri.modelPicker.showHidden',
  sort: 'sindri.modelPicker.sort',
};

// Sort orders for the Models page (3.3.1: a library can hold 100+ models, and
// the list had one order, the folder's). Every key reads a field the scan already
// carries; 'folder' is the scan's own order (publisher\repo\file).
const sizeOf = (m) => (m.meta && m.meta.sizeBytes) || 0;
const SORTS = {
  folder: { label: 'folder', cmp: null }, // the scan's own order, untouched
  name: { label: 'name', cmp: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) },
  size: { label: 'size, largest first', cmp: (a, b) => sizeOf(b) - sizeOf(a) },
  profiles: { label: 'profiles, most first', cmp: (a, b) => (b.profileCount || 0) - (a.profileCount || 0) },
};
const lsBool = (key, dflt) => {
  try { const v = localStorage.getItem(key); return v == null ? dflt : v === '1'; } catch { return dflt; }
};
const lsSet = (key, v) => { try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* private mode etc. */ } };

// fill: the list takes the height its parent gives it (the Models page)
// instead of the compact 14rem (the profile editor's picker). sortable: a sort
// menu, remembered across sessions.
// A split model with a part not beside it (3.3.2): llama-server cannot load
// it. Qwen4's part 2 is its n-gram table, which some repos ship on its own.
function missingPartText(m) {
  const ks = m.missingParts;
  const table = m.meta && m.meta.pleWidth ? ' (n-gram table)' : '';
  return ks.length === 1
    ? `needs part ${ks[0]} of ${m.splitCount}${table} — it cannot load without it`
    : `needs parts ${ks.join(', ')} of ${m.splitCount} — it cannot load without them`;
}

export default function ModelPicker({ models, value, onPick, onToggleHidden = null, onDelete = null, onPair = null, onBackup = null, backupStates = null, backupPending = null, fill = false, sortable = false, placeholder = 'search models… (space-separated tokens AND-match)' }) {
  const [query, setQuery] = useState('');
  const [moeOnly, setMoeOnly] = useState(false);
  const [unprofiledOnly, setUnprofiledOnly] = useState(() => lsBool(LS.unprofiled, false));
  const [showDrafters, setShowDrafters] = useState(() => lsBool(LS.drafters, false));
  const [showHidden, setShowHidden] = useState(() => lsBool(LS.hidden, false));
  const [sortKey, setSortKey] = useState(() => {
    try { const v = localStorage.getItem(LS.sort); return v && SORTS[v] ? v : 'folder'; } catch { return 'folder'; }
  });
  useEffect(() => { try { localStorage.setItem(LS.sort, sortKey); } catch { /* preference only */ } }, [sortKey]);
  useEffect(() => { lsSet(LS.unprofiled, unprofiledOnly); }, [unprofiledOnly]);
  useEffect(() => { lsSet(LS.drafters, showDrafters); }, [showDrafters]);
  useEffect(() => { lsSet(LS.hidden, showHidden); }, [showHidden]);

  const counts = useMemo(() => ({
    hidden: models.filter((m) => m.hidden).length,
    drafters: models.filter((m) => m.kind === 'drafter' && !m.hidden).length,
    profiled: models.filter((m) => m.profileCount > 0).length,
  }), [models]);

  const visible = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = models.filter((m) => {
      if (tokens.length) {
        const hay = `${m.name} ${m.path}`.toLowerCase();
        if (!tokens.every((t) => hay.includes(t))) return false;
      }
      // The model a profile already points at is never filtered away — a
      // picker that hides the current selection reads as "it's gone".
      if (value && m.path === value) return true;
      if (m.hidden && !showHidden) return false;
      if (m.kind === 'drafter' && !showDrafters) return false;
      if (unprofiledOnly && m.profileCount > 0) return false;
      if (moeOnly && !(m.meta && m.meta.isMoE)) return false;
      return true;
    });
    // 'folder' is the order the scan hands over (SQLite's ORDER BY path), kept
    // as is: localeCompare would reorder mixed-case publisher folders. The
    // other keys sort a copy; Array#sort is stable, so ties keep that order.
    if (!sortable || sortKey === 'folder') return shown;
    return shown.sort(SORTS[sortKey].cmp);
  }, [models, query, moeOnly, unprofiledOnly, showDrafters, showHidden, value, sortable, sortKey]);

  const filterNotes = [];
  if (unprofiledOnly && counts.profiled) filterNotes.push(`${counts.profiled} already profiled`);
  if (!showDrafters && counts.drafters) filterNotes.push(`${counts.drafters} drafter${counts.drafters === 1 ? '' : 's'}`);
  if (!showHidden && counts.hidden) filterNotes.push(`${counts.hidden} hidden`);

  const check = (label, checked, set, title, hook) => (
    <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap" title={title}>
      <input type="checkbox" checked={checked} onChange={(e) => set(e.target.checked)} data-picker-filter={hook} />
      {label}
    </label>
  );

  return (
    <div className={fill ? 'flex flex-col gap-2 flex-1 min-h-0' : 'space-y-2'} data-model-picker>
      <div className="flex flex-wrap gap-x-3 gap-y-1 items-center">
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
          className="flex-1 min-w-48 bg-surface-800 rounded px-3 py-1.5 text-sm placeholder:text-text-faint" />
        {check('MoE only', moeOnly, setMoeOnly, 'only mixture-of-experts models', 'moe')}
        {check('unprofiled only', unprofiledOnly, setUnprofiledOnly, 'only models no profile uses yet', 'unprofiled')}
        {check(`show drafters${counts.drafters ? ` (${counts.drafters})` : ''}`, showDrafters, setShowDrafters,
          'companion drafters (*-assistant, MTP heads, dflash) are models, but they are used via --model-draft, not profiled on their own — hidden by default', 'drafters')}
        {check(`show hidden${counts.hidden ? ` (${counts.hidden})` : ''}`, showHidden, setShowHidden,
          'models you hid with the "hide" button; they stay on disk and in the scan', 'hidden')}
        {sortable && (
          <label className="flex items-center gap-1.5 text-xs text-text-muted whitespace-nowrap">
            sort
            <select value={sortKey} onChange={(e) => setSortKey(e.target.value)} data-picker-sort
              className="bg-surface-800 rounded px-1.5 py-0.5 text-xs">
              {Object.entries(SORTS).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
            </select>
          </label>
        )}
      </div>
      <div className={fill ? 'flex-1 min-h-0 overflow-y-auto space-y-1' : 'max-h-56 overflow-y-auto space-y-1'} data-picker-list>
        {visible.map((m) => (
          <div key={m.path} className="flex items-stretch gap-1">
            <button data-model-path={m.path}
              className={`flex-1 min-w-0 text-left px-3 py-2 rounded text-sm ${value === m.path ? 'bg-accent/20 border border-accent/50' : 'bg-surface-850 hover:bg-surface-800 border border-transparent'}`}
              onClick={() => onPick(m)}>
              <div className="flex items-center gap-2">
                <div className="truncate flex-1">{m.name}</div>
                {m.kind === 'drafter' && (
                  <span className="shrink-0 text-[10px] leading-none text-info bg-surface-700 rounded-full px-1.5 py-0.5"
                    title="companion drafter — used via --model-draft, not profiled on its own">
                    drafter
                  </span>
                )}
                {m.hidden && (
                  <span className="shrink-0 text-[10px] leading-none text-text-faint bg-surface-700 rounded-full px-1.5 py-0.5"
                    title="hidden from the picker">
                    hidden
                  </span>
                )}
                {m.profileCount > 0 && (
                  <span className="shrink-0 text-[11px] leading-none text-text-muted bg-surface-700 rounded-full px-1.5 py-0.5"
                    title={`used in ${m.profileCount} profile${m.profileCount === 1 ? '' : 's'}`}>
                    {m.profileCount}
                  </span>
                )}
              </div>
              <div className="text-xs text-text-muted flex gap-3">
                {m.meta ? (
                  <MetaSummary meta={m.meta} />
                ) : (
                  <span className="text-warn">metadata unreadable</span>
                )}
              </div>
              {m.missingParts && m.missingParts.length > 0 && (
                <div className="text-xs text-warn" data-missing-part={m.path}
                  title="llama-server loads a split model only with every part beside part 1">
                  {missingPartText(m)}
                </div>
              )}
              {onBackup && isNetworkOrDevicePath(m.path) && (
                // 3.5.3: what "back up" would answer, said before the click.
                <div className="text-xs text-warn" data-backup-blocked={m.path}
                  title="Sindri does not back up a model from a network or device path. Map the share to a drive letter and add that as the model folder, then back up.">
                  cannot be backed up — it is on a network or device path
                </div>
              )}
              {backupPending && backupPending[m.path.toLowerCase()] ? (
                // In place of the mark below, which comes back when the job ends.
                <div className="text-xs text-info" data-backup-mark={m.path} data-backup-state={backupPending[m.path.toLowerCase()]}>
                  {backupPending[m.path.toLowerCase()] === 'running' ? 'backing up' : 'queued for backup'}
                </div>
              ) : backupStates && backupStates[m.path.toLowerCase()] && (() => {
                const st = backupStates[m.path.toLowerCase()];
                const day = st.backedUpAt ? new Date(st.backedUpAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
                return (
                  <div className={`text-xs ${st.state === 'backed-up' ? 'text-ok' : 'text-warn'}`}
                    data-backup-mark={m.path} data-backup-state={st.state}
                    title={st.state === 'backed-up' ? `a verified copy is in the backup folder (${st.settingsFile})` : st.reasons.join('\n')}>
                    {st.state === 'backed-up' ? `backed up ${day}` : 'backup out of date — back up again'}
                  </div>
                );
              })()}
            </button>
            {onBackup && (
              <button data-model-backup={m.path}
                className="shrink-0 px-2 rounded text-[11px] text-text-faint hover:text-text-primary bg-surface-850 hover:bg-surface-800"
                title="copy this model, everything its profiles use, and its settings to the backup folder — every copy is checked"
                onClick={(e) => { e.stopPropagation(); onBackup(m); }}>
                back up
              </button>
            )}
            {onPair && m.missingParts && m.missingParts.length > 0 && (
              <button data-pair={m.path}
                className="shrink-0 px-2 rounded text-[11px] text-accent-soft hover:text-text-primary bg-surface-850 hover:bg-surface-800"
                title="link a table already on disk as the missing part — no copy, no download"
                onClick={(e) => { e.stopPropagation(); onPair(m); }}>
                pair…
              </button>
            )}
            {onToggleHidden && (
              <button data-model-hide={m.path}
                className="shrink-0 px-2 rounded text-[11px] text-text-faint hover:text-text-primary bg-surface-850 hover:bg-surface-800"
                title={m.hidden
                  ? 'unhide — show this model in the picker again'
                  : 'hide this model from the picker (it stays on disk and in the scan; "show hidden" brings it back)'}
                onClick={(e) => { e.stopPropagation(); onToggleHidden(m); }}>
                {m.hidden ? 'unhide' : 'hide'}
              </button>
            )}
            {onDelete && (
              <button data-model-delete={m.path}
                className="shrink-0 px-2 rounded text-[11px] text-text-faint hover:text-fail bg-surface-850 hover:bg-surface-800"
                title="delete this model's files from disk — a confirm lists exactly what goes, and which profiles use it"
                onClick={(e) => { e.stopPropagation(); onDelete(m); }}>
                delete
              </button>
            )}
          </div>
        ))}
        {visible.length === 0 && (
          <div className="text-text-faint text-sm px-3 py-4">
            {models.length === 0 ? 'no models scanned yet'
              : filterNotes.length ? `no models match — filters are hiding ${filterNotes.join(', ')}`
              : 'no models match'}
          </div>
        )}
      </div>
      <div className="text-[11px] text-text-faint px-1" data-picker-count>
        {visible.length} of {models.length} shown{filterNotes.length ? ` · not shown: ${filterNotes.join(', ')}` : ''}
      </div>
    </div>
  );
}
