import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ProfileEditor from '../components/ProfileEditor.jsx';
import LoadModeBanner from '../components/LoadModeBanner.jsx';
import { STORAGE } from '../storageKeys.js';
import { fmtGb } from '../format.js';

const api = window.sindri;

// Green eye = vision-capable (profile carries --mmproj).
function VisionEye() {
  return (
    <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 text-ok shrink-0" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <title>vision-capable (mmproj configured)</title>
      <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

// Vision test shared by the eye marker and the VLM filter: one definition,
// or the badge and the filter drift apart.
const isVlmProfile = (p) => !!(p.args && p.args['--mmproj']);

// A profile whose model / drafter / mmproj file is gone from disk (deleted or
// moved by hand or by another app). The main process checks the paths
// at list time; the sidebar badge, the filter chip and the count all read this
// one test so they cannot disagree.
const hasMissingFiles = (p) => !!(p.missingFiles && p.missingFiles.length);
const FILE_ROLE = { '--model': 'model', '--model-draft': 'drafter', '--spec-draft-model': 'drafter', '--mmproj': 'mmproj' };
const missingLabel = (p) => {
  const roles = [...new Set(p.missingFiles.map((m) => FILE_ROLE[m.flag] || 'file'))];
  return roles.length === 1 ? `missing ${roles[0]}` : 'missing files';
};

// Sidebar width bounds: narrow enough to reclaim space, wide enough that the
// controls row never wraps into uselessness; the max keeps the editor usable.
const SIDEBAR_DEFAULT_W = 256; // = the old fixed w-64
const clampSideW = (w) => Math.min(560, Math.max(200, w));

export default function ProfilesPage({ ctx }) {
  const { activeBuildId, setPage } = ctx;
  const [profiles, setProfiles] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  // Bumped to remount the editor on a bulk rewrite (the --load-mode convert):
  // the draft it holds was read before the profile changed under it.
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [registry, setRegistry] = useState(null);   // {flags, degraded, error}
  const [overlayRes, setOverlayRes] = useState(null);
  // Sidebar sort/filter — plain UI prefs, so renderer localStorage (Sindri's
  // own window is a stable origin; the ephemeral-port caveat is webui-only).
  const [sortBy, setSortBy] = useState(() => localStorage.getItem(STORAGE.profileSort) || 'recent');
  const [filterMoe, setFilterMoe] = useState(() => localStorage.getItem(STORAGE.profileFilterMoe) === '1');
  const [filterVlm, setFilterVlm] = useState(() => localStorage.getItem(STORAGE.profileFilterVlm) === '1');
  // Search is deliberately NOT persisted — a remembered query is an invisible
  // filter that reads as "my profiles vanished" next session.
  const [search, setSearch] = useState('');
  const [sideW, setSideW] = useState(() => {
    const v = parseInt(localStorage.getItem(STORAGE.profileSidebarW), 10);
    return Number.isFinite(v) ? clampSideW(v) : SIDEBAR_DEFAULT_W;
  });

  const refresh = async () => setProfiles(await api.profiles.list());
  useEffect(() => { refresh(); }, []);

  // Unsaved edits (3.5.2, review B2). Clicking another profile, New profile,
  // duplicate, another page or another build used to drop whatever was typed
  // in the editor without a word. The open editor says whether its draft
  // differs from what was loaded or last saved (draftDirty); leaveDraft asks
  // before any of those goes ahead, and Cancel is the default button.
  const draftDirty = useRef(null);
  const setDraftDirty = useCallback((probe) => { draftDirty.current = probe; }, []);
  const leaveDraft = useCallback(async () => {
    if (!draftDirty.current || !draftDirty.current()) return true;
    const cur = profiles.find((p) => p.id === selectedId);
    const answer = await api.app.confirmOption({
      message: cur ? `Discard the unsaved changes to "${cur.name}"?` : 'Discard this unsaved new profile?',
      detail: 'The editor has changes that were not saved. Cancel goes back to it, where Save keeps them.',
      okLabel: 'Discard changes',
    });
    return !!(answer && answer.ok);
  }, [profiles, selectedId]);
  const select = async (id) => { if (id !== selectedId && await leaveDraft()) setSelectedId(id); };
  // The app shell asks the same question before it changes page or build.
  const { setLeaveGuard } = ctx;
  useEffect(() => {
    if (!setLeaveGuard) return undefined;
    setLeaveGuard(leaveDraft);
    return () => setLeaveGuard(null);
  }, [setLeaveGuard, leaveDraft]);

  useEffect(() => { localStorage.setItem(STORAGE.profileSort, sortBy); }, [sortBy]);
  useEffect(() => { localStorage.setItem(STORAGE.profileFilterMoe, filterMoe ? '1' : '0'); }, [filterMoe]);
  useEffect(() => { localStorage.setItem(STORAGE.profileFilterVlm, filterVlm ? '1' : '0'); }, [filterVlm]);

  // Not persisted on purpose: "missing" is a triage view (delete the stale
  // profiles, turn it off), and a remembered one would show an empty list next
  // session once they are gone.
  const [filterMissing, setFilterMissing] = useState(false);
  const missingCount = useMemo(() => profiles.filter(hasMissingFiles).length, [profiles]);

  const visible = useMemo(() => {
    let list = profiles;
    if (filterMoe) list = list.filter((p) => p.isMoE);
    if (filterVlm) list = list.filter(isVlmProfile);
    if (filterMissing) list = list.filter(hasMissingFiles);
    // Token AND-match, same semantics as the model picker (AD-5): every token
    // must substring-match the name+model+quant haystack.
    const tokens = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length) {
      list = list.filter((p) => {
        const hay = `${p.name} ${p.modelKey || ''} ${p.quant || ''}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
    }
    if (sortBy === 'name') {
      list = [...list].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    } else if (sortBy === 'size') {
      // Largest first; profiles whose model was never scanned (size unknown) sink.
      list = [...list].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
    } else if (sortBy === 'speed') {
      // Fastest first by the card's own number (last observed t/s, applied
      // sweeps included); never-measured profiles sink below every measured one.
      const v = (p) => (p.lastTokS != null ? p.lastTokS : -1);
      list = [...list].sort((a, b) => v(b) - v(a));
    }
    return list; // 'recent' = the list's native updated_at DESC order
  }, [profiles, sortBy, filterMoe, filterVlm, filterMissing, search]);

  // Drag-to-resize the sidebar; width persists like the other sidebar prefs.
  // Listeners go on window so the drag survives leaving the 4px handle.
  const startSideDrag = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sideW;
    const onMove = (ev) => setSideW(clampSideW(startW + (ev.clientX - startX)));
    const onUp = (ev) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      document.body.style.cursor = '';
      // A blur has no pointer position: keep whatever width the last move set.
      if (Number.isFinite(ev.clientX)) localStorage.setItem(STORAGE.profileSidebarW, String(clampSideW(startW + (ev.clientX - startX))));
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    // A drag that ends outside the window never sees mouseup; the blur does,
    // so the col-resize cursor cannot stick.
    window.addEventListener('blur', onUp);
  };
  const resetSideW = () => {
    setSideW(SIDEBAR_DEFAULT_W);
    localStorage.setItem(STORAGE.profileSidebarW, String(SIDEBAR_DEFAULT_W));
  };

  useEffect(() => {
    if (!activeBuildId) { setRegistry(null); setOverlayRes(null); return; }
    api.registry.ensure(activeBuildId, {}).then(setRegistry);
    api.overlay.resolve(activeBuildId).then(setOverlayRes);
  }, [activeBuildId]);

  const importSwap = async () => {
    if (!activeBuildId) return;
    let res;
    try { res = await api.llamaSwap.import(activeBuildId); }
    catch (e) { await api.app.alert(`Import failed: ${e && e.message ? e.message : e}`); return; }
    if (res.ok) { await refresh(); await api.app.alert(`Imported ${res.imported.length} profile(s)${res.errors.length ? `\nErrors: ${res.errors.join('; ')}` : ''}`); }
    // A YAML that would not parse used to be indistinguishable from Cancel.
    else if (!res.canceled) await api.app.alert(`Import failed: ${res.error || JSON.stringify(res)}`);
  };
  const exportSwap = async () => {
    if (!activeBuildId || profiles.length === 0) return;
    let res;
    try { res = await api.llamaSwap.export(profiles.map((p) => p.id), activeBuildId); }
    catch (e) { await api.app.alert(`Export failed: ${e && e.message ? e.message : e}`); return; }
    // A flag this build does not list is written all the same, and llama-server
    // will refuse it there. The file's first lines say which; so does this, at
    // the moment the file is saved (3.5.4, review B9). A plain export says
    // nothing, as before.
    const said = (res && res.ok && res.said) || [];
    if (said.length) {
      const shown = said.length > 14 ? [...said.slice(0, 13), `… and ${said.length - 13} more lines. The top of the file has them all.`] : said;
      await api.app.alert(`Saved ${res.path}\n\n${shown.join('\n')}`);
    }
  };

  return (
    <div className="h-full flex">
      <aside className="shrink-0 border-r border-surface-700 flex flex-col" style={{ width: sideW }}>
        <div className="p-3 flex gap-2">
          <button className="flex-1 text-sm px-2 py-1.5 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft"
            onClick={() => select('new')}>
            New profile
          </button>
        </div>
        <div className="px-3 pb-2">
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="search profiles…"
            title="Space-separated tokens AND-match against name, model and quant"
            className="w-full bg-surface-800 rounded px-2 py-1 text-xs placeholder:text-text-faint" />
        </div>
        <div className="px-3 pb-2 flex items-center gap-1.5">
          <select className="text-[10px] bg-surface-800 rounded px-1 py-0.5 text-text-muted"
            title="Sort profiles" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
            <option value="recent">recent</option>
            <option value="name">name</option>
            <option value="size">size</option>
            <option value="speed">speed</option>
          </select>
          <button
            data-profile-filter-missing
            className={`px-1.5 py-0.5 rounded text-[10px] border whitespace-nowrap ${filterMissing ? 'bg-fail/20 border-fail/50 text-fail' : missingCount ? 'border-fail/40 text-fail hover:bg-fail/10' : 'border-surface-700 text-text-faint hover:text-text-primary'}`}
            title="Show only profiles whose model, drafter or mmproj file is no longer on disk (deleted or moved?) — delete or re-point them"
            onClick={() => setFilterMissing((v) => !v)}>
            missing{missingCount ? ` (${missingCount})` : ''}
          </button>
          <button
            className={`px-1.5 py-0.5 rounded text-[10px] border ${filterMoe ? 'bg-accent/20 border-accent/50 text-accent' : 'border-surface-700 text-text-faint hover:text-text-primary'}`}
            title="Show only profiles whose model is MoE (needs the model in a scanned folder)"
            onClick={() => setFilterMoe((v) => !v)}>
            MoE
          </button>
          <button
            className={`px-1.5 py-0.5 rounded text-[10px] border ${filterVlm ? 'bg-accent/20 border-accent/50 text-accent' : 'border-surface-700 text-text-faint hover:text-text-primary'}`}
            title="Show only vision profiles (--mmproj configured)"
            onClick={() => setFilterVlm((v) => !v)}>
            VLM
          </button>
        </div>
        <LoadModeBanner profiles={profiles} onConverted={async () => { await refresh(); setEditorEpoch((n) => n + 1); }} />
        <div className="flex-1 overflow-y-auto px-3 space-y-1">
          {visible.map((p) => (
            <div key={p.id}
              data-profile-id={p.id} data-profile-name={p.name}
              className={`group rounded px-2 py-1.5 cursor-pointer ${selectedId === p.id ? 'bg-surface-700' : 'hover:bg-surface-850'}`}
              onClick={() => select(p.id)}>
              <div className="flex items-center gap-1.5">
                <span className="text-sm truncate flex-1">{p.name}</span>
                {hasMissingFiles(p) && (
                  <span data-profile-missing className="text-[10px] px-1 rounded bg-fail/20 text-fail whitespace-nowrap"
                    title={`Not on disk (deleted or moved?):\n${p.missingFiles.map((m) => `${m.flag} ${m.path}`).join('\n')}\n\nDelete this profile, or point it at a model that exists.`}>
                    {missingLabel(p)}
                  </span>
                )}
                {isVlmProfile(p) && <VisionEye />}
                {p.lastTokS != null && (
                  <span className="text-[10px] mono text-warn whitespace-nowrap"
                    title="last observed generation speed (from run history)">
                    {Math.round(p.lastTokS)} t/s
                  </span>
                )}
              </div>
              <div className="text-[10px] text-text-faint truncate">
                {p.modelKey || 'no model'}{p.quant ? ` · ${p.quant}` : ''}{p.ctx ? ` · ctx ${p.ctx.toLocaleString()}` : ''}{p.sizeBytes ? ` · ${fmtGb(p.sizeBytes)}` : ''}
              </div>
              <div className="hidden group-hover:flex gap-1 mt-1">
                <button className="text-[10px] px-1.5 rounded bg-surface-800 hover:bg-surface-600"
                  onClick={async (e) => {
                    e.stopPropagation();
                    if (!(await leaveDraft())) return; // the copy is selected, so the open draft would go
                    const d = await api.profiles.duplicate(p.id);
                    await refresh();
                    setSelectedId(d.id);
                  }}>
                  duplicate
                </button>
                <button className="text-[10px] px-1.5 rounded bg-surface-800 hover:bg-fail/40"
                  onClick={async (e) => {
                    e.stopPropagation();
                    if (await api.app.confirm(`Delete profile "${p.name}"?`)) { await api.profiles.remove(p.id); if (selectedId === p.id) setSelectedId(null); refresh(); }
                  }}>
                  delete
                </button>
              </div>
            </div>
          ))}
          {profiles.length === 0 && (
            <p className="text-xs text-text-faint p-2">
              No profiles yet. Create one, or paste a command line into a new profile — that's the whole point.
            </p>
          )}
          {profiles.length > 0 && visible.length === 0 && (
            <p className="text-xs text-text-faint p-2">
              No profiles match the {search.trim() ? 'search' : 'filter'}.
            </p>
          )}
        </div>
        <div className="p-3 border-t border-surface-700 flex gap-2">
          <button className="flex-1 text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={importSwap}>
            Import llama-swap
          </button>
          <button className="flex-1 text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={exportSwap}>
            Export llama-swap
          </button>
        </div>
      </aside>

      {/* Straddles the aside's border: 4px hot zone, invisible until hovered. */}
      <div className="w-1 -ml-0.5 shrink-0 cursor-col-resize hover:bg-accent/40 active:bg-accent/60 z-10"
        title="Drag to resize the profile list — double-click to reset"
        onMouseDown={startSideDrag} onDoubleClick={resetSideW} />

      <div className="flex-1 overflow-hidden">
        {selectedId == null ? (
          <div className="h-full flex items-center justify-center text-text-faint text-sm">
            Select or create a profile
          </div>
        ) : !activeBuildId ? (
          <div className="h-full flex items-center justify-center">
            <button className="text-accent underline" onClick={() => setPage('setup')}>Register a llama.cpp build first</button>
          </div>
        ) : registry && (
          <ProfileEditor key={`${selectedId}:${editorEpoch}`}
            profileId={selectedId === 'new' ? null : selectedId}
            buildId={activeBuildId}
            registry={registry}
            overlayRes={overlayRes}
            onSaved={async (id) => { await refresh(); setSelectedId(id); }}
            onLaunched={() => setPage('servers')}
            onSweep={(id) => { ctx.setSweepProfileId(id); setPage('sweep'); }}
            onDirtyProbe={setDraftDirty}
          />
        )}
      </div>
    </div>
  );
}
