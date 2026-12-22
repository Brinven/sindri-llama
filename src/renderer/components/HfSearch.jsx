import React, { useState } from 'react';
import { fmtBytes } from '../format.js';
import { baseName } from '../../main/shared/model-names.js';

const api = window.sindri;

const btn = 'text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600';
const ON_DISK = { yes: 'on disk', partial: 'partly on disk', queued: 'in the downloads list' };

// "publisher/name" out of what was typed, when it is one: an id, or a
// huggingface.co address. The file list is then one click away without a search.
function repoIdOf(text) {
  const t = String(text || '').trim();
  const url = t.match(/^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/?#\s]+\/[^/?#\s]+)/i);
  if (url) return url[1];
  return /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(t) ? t : null;
}

// Hugging Face: search, open a repo's GGUF files, download one (PRD §4.11).
// Every network call here follows a click.
export default function HfSearch({ dirInfo, onStarted }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null);
  const [busy, setBusy] = useState(false);
  const [openRepo, setOpenRepo] = useState(null);
  const [listing, setListing] = useState(null); // { loading } | listRepo's answer
  const [starting, setStarting] = useState(null);

  const search = async () => {
    if (!query.trim()) return;
    setBusy(true);
    try { setResults(await api.models.hfSearch(query)); }
    catch (e) { setResults({ ok: false, error: `search failed: ${e && e.message ? e.message : e}` }); }
    finally { setBusy(false); }
  };

  const loadFiles = async (repo) => {
    setListing({ loading: true });
    try { setListing(await api.modelDownload.repoFiles(repo)); }
    catch (e) { setListing({ ok: false, detail: e && e.message ? e.message : String(e) }); }
  };
  const toggleFiles = (repo) => {
    if (openRepo === repo) { setOpenRepo(null); setListing(null); return; }
    setOpenRepo(repo);
    loadFiles(repo);
  };

  // `table` (3.3.2): the n-gram table picked for a part 1 whose part 2 the
  // repo ships on its own — { source: 'repo', key } or { source: 'disk', path }.
  const download = async (repo, group, table = null) => {
    setStarting(group.key);
    try {
      const r = await api.modelDownload.start({ repo, keys: [group.key], ...(table ? { tables: { [group.key]: table } } : {}) });
      if (!r.ok) await api.app.alert(`Not downloaded: ${r.detail || r.reason}`);
      else if (onStarted) onStarted(r.job);
      await loadFiles(repo); // the row now says it is in the downloads list
    } finally { setStarting(null); }
  };

  const openPage = async (url) => {
    const r = await api.models.openUrl(url);
    if (r && !r.ok) await api.app.alert(`Could not open the page: ${r.detail || r.reason}`);
  };

  const direct = repoIdOf(query);
  const rows = [
    ...(direct && !(results && results.ok && results.results.some((r) => r.id === direct))
      ? [{ id: direct, url: `https://huggingface.co/${direct}`, direct: true }] : []),
    ...(results && results.ok ? results.results : []),
  ];

  return (
    <div data-hf-search>
      <h2 className="text-lg mb-2">Hugging Face</h2>
      <p className="text-text-muted text-xs mb-2">
        Search for a repo, or paste its name or address, then pick a file.
        {dirInfo.dir
          ? <> Downloads go to <span className="mono text-text-primary">{dirInfo.dir}</span>, in a <span className="mono">publisher\repo</span> folder; each is checked against Hugging Face's SHA-256 before it is listed.</>
          : <span className="text-warn"> Add a model folder first — downloads go into it.</span>}
      </p>
      <div className="flex gap-2 mb-3">
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && search()}
          placeholder="search GGUF repos, or paste publisher/name…"
          className="flex-1 bg-surface-800 rounded px-3 py-1.5 text-sm placeholder:text-text-faint" />
        <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600" disabled={busy} onClick={search}>
          {busy ? '…' : 'Search'}
        </button>
      </div>
      {results && !results.ok && <p className="text-warn text-sm select-text">{results.error}</p>}
      <div className="space-y-1.5">
        {rows.map((r) => (
          <div key={r.id} className="bg-surface-850 rounded px-3 py-2 text-sm" data-hf-repo={r.id}>
            <div className="flex items-center gap-2">
              <span className="flex-1 truncate select-text">{r.id}</span>
              {r.direct
                ? <span className="text-xs text-text-faint">as typed</span>
                : <span className="text-xs text-text-faint">{(r.downloads || 0).toLocaleString()} dl</span>}
            </div>
            <div className="flex gap-2 mt-1">
              <button className={btn} onClick={() => toggleFiles(r.id)}>{openRepo === r.id ? 'Hide files' : 'Files…'}</button>
              <button className={btn} onClick={() => openPage(r.url)}>Open page</button>
            </div>
            {openRepo === r.id && <RepoFiles repo={r.id} listing={listing} starting={starting} onDownload={download} />}
          </div>
        ))}
        {results && results.ok && rows.length === 0 && <p className="text-text-faint text-sm">no GGUF repos match</p>}
      </div>
    </div>
  );
}

// One n-gram table choice, as the <select> shows it.
const tableKey = (t) => (t.source === 'repo' ? `repo:${t.key}` : `disk:${t.path}`);
const tableLabel = (t) => [
  t.source === 'disk' ? 'on disk' : 'download',
  t.precision || 'table',
  fmtBytes(t.sizeBytes),
  t.source === 'disk' ? baseName(t.path) : null,
  t.source === 'disk' && !t.sameVolume ? 'another drive' : null,
  t.recommended ? 'recommended' : null,
].filter(Boolean).join(' · ');

function RepoFiles({ repo, listing, starting, onDownload }) {
  const [choices, setChoices] = useState({}); // group key -> tableKey
  if (!listing || listing.loading) return <div className="text-xs text-text-muted mt-2">reading the file list…</div>;
  if (!listing.ok) return <div className="text-xs text-warn mt-2 select-text">{listing.detail || listing.reason}</div>;
  const models = listing.groups.filter((g) => g.kind === 'model');
  const tableGroups = listing.groups.filter((g) => g.kind === 'table');
  const projectors = listing.groups.filter((g) => g.kind === 'mmproj');
  // A part 1 whose part 2 the repo ships on its own (3.3.2): the table picked
  // for it, defaulting to the one Sindri recommends for this PC's RAM.
  const chosen = (g) => {
    if (!g.pairable) return null;
    const k = choices[g.key];
    return (k && g.tables.find((t) => tableKey(t) === k)) || g.tables.find((t) => t.recommended) || g.tables[0];
  };
  const row = (g) => {
    const state = ON_DISK[g.onDisk];
    const table = chosen(g);
    const tableGroup = table && table.source === 'repo' ? tableGroups.find((x) => x.key === table.key) : null;
    const fetchBytes = g.sizeBytes + (tableGroup && tableGroup.onDisk !== 'yes' ? tableGroup.sizeBytes : 0);
    const blocked = g.onDisk === 'yes' || g.onDisk === 'queued' || (!g.complete && !g.pairable)
      || (table && table.source === 'disk' && !table.sameVolume);
    return (
      <div key={g.key} className="flex items-center gap-2 py-1 border-t border-surface-700" data-hf-file={g.key}>
        <div className="flex-1 min-w-0">
          <div className="truncate select-text" title={g.files.map((f) => f.path).join('\n')}>{g.name}</div>
          <div className="text-xs text-text-muted">
            {fmtBytes(g.sizeBytes)}
            {g.kind === 'table' && g.precision && ` · ${g.precision}`}
            {g.shardsDeclared > 1 && (g.pairable ? ` · part 1 of ${g.shardsDeclared} + n-gram table` : ` · ${g.files.length} of ${g.shardsDeclared} parts`)}
            {g.folder && ` · in ${g.folder}/`}
            {!g.hashed && ' · no SHA-256 listed'}
            {state && <span className={g.onDisk === 'yes' ? 'text-ok' : 'text-warn'}> · {state}</span>}
            {!g.complete && !g.pairable && <span className="text-fail"> · the repo is missing parts</span>}
          </div>
          {g.pairable && g.onDisk !== 'yes' && (
            <div className="mt-1">
              <label className="text-xs text-text-muted flex items-center gap-2">
                n-gram table
                <select data-table-choice={g.key} value={tableKey(table)}
                  onChange={(e) => setChoices({ ...choices, [g.key]: e.target.value })}
                  className="bg-surface-800 rounded px-1.5 py-0.5 text-xs min-w-0 flex-1">
                  {g.tables.map((t) => (
                    <option key={tableKey(t)} value={tableKey(t)} disabled={t.source === 'disk' && !t.sameVolume}>{tableLabel(t)}</option>
                  ))}
                </select>
              </label>
              {g.recommendReason && <div className="text-[11px] text-text-faint select-text">recommended: {g.recommendReason}</div>}
            </div>
          )}
        </div>
        <button className={`${btn} disabled:opacity-40 whitespace-nowrap`} disabled={blocked || starting === g.key}
          title={g.onDisk === 'partial' ? 'continues from what is already on disk' : undefined}
          onClick={() => onDownload(repo, g, table ? (table.source === 'repo' ? { source: 'repo', key: table.key } : { source: 'disk', path: table.path }) : null)}>
          {starting === g.key ? '…' : g.onDisk === 'partial' ? 'Continue' : g.pairable ? `Download ${fmtBytes(fetchBytes)}` : 'Download'}
        </button>
      </div>
    );
  };
  return (
    <div className="mt-2 text-sm" data-hf-files={listing.groups.length}>
      {listing.gated && (
        <div className="text-xs text-warn mb-1">
          This repo is gated: Hugging Face wants its licence accepted and a login. Sindri sends no token, so a download from it will be refused.
        </div>
      )}
      {models.length === 0 && projectors.length === 0 && <div className="text-xs text-text-muted">no GGUF files in this repo</div>}
      {models.map(row)}
      {tableGroups.length > 0 && (
        <div className="text-xs text-text-faint mt-2 mb-0.5">n-gram tables — part 2 of a split model, not a model on its own (pick one beside a quant above)</div>
      )}
      {tableGroups.map(row)}
      {projectors.length > 0 && (
        <div className="text-xs text-text-faint mt-2 mb-0.5">vision projector{projectors.length === 1 ? '' : 's'} (mmproj) — a vision profile needs one beside its model</div>
      )}
      {projectors.map(row)}
      {listing.skipped.map((s) => (
        <div key={s.path} className="text-xs text-warn border-t border-surface-700 py-1 select-text">not offered: {s.path} — {s.reason}</div>
      ))}
    </div>
  );
}
