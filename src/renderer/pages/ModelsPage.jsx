import React, { useCallback, useEffect, useState } from 'react';
import ModelPicker from '../components/ModelPicker.jsx';
import DownloadsPanel from '../components/DownloadsPanel.jsx';
import BackupPanel from '../components/BackupPanel.jsx';
import RestorePanel from '../components/RestorePanel.jsx';
import { useBackups } from '../hooks/useBackups.js';
import HfSearch from '../components/HfSearch.jsx';
import { useDownloads } from '../hooks/useDownloads.js';
import { pushNotice } from '../errorBus.js';
import { fmtBytes, fmtFree } from '../format.js';
import { baseName } from '../../main/shared/model-names.js';
import { isNetworkOrDevicePath } from '../../main/shared/network-path.js';

const api = window.sindri;

// A model folder on a network or device path (3.5.3): its models load as any
// other, and a backup refuses them (PRD §4.19). Said the moment such a folder
// is added and under it for as long as it is listed, so nobody first hears of
// it from a refused backup.
const NETWORK_DIR_NOTE = 'Models kept here load as usual, but Sindri does not back them up. To have backups of them, map the share to a drive letter (Z:, for example) and add that folder instead.';

// A confirm's file list, short enough to read: the first few names, then a count.
function nameLines(files, max = 6) {
  const names = files.slice(0, max).map((f) => `    ${baseName(f.path)}`);
  if (files.length > max) names.push(`    … and ${files.length - max} more`);
  return names;
}

// What a GGUF the scan does not list is (3.3.2), in a word or two.
const NOT_LISTED_KIND = {
  'ngram-table': 'n-gram table', 'split-part': 'part of a split model', imatrix: 'imatrix data',
  adapter: 'LoRA adapter', 'no-architecture': 'not a model', unreadable: 'unreadable', 'not-scanned': 'not scanned yet',
};

export default function ModelsPage() {
  const [dirs, setDirs] = useState([]);
  const [models, setModels] = useState([]);
  const [scanning, setScanning] = useState(false);
  // 3.3.2: what the scan does not list, the library's size with shared files
  // counted once, and the Pair panel for a split model missing a part.
  const [notListed, setNotListed] = useState([]);
  const [summary, setSummary] = useState(null);
  const [showNotListed, setShowNotListed] = useState(false);
  const [pairing, setPairing] = useState(null); // { model, res }

  const reloadExtras = useCallback(async () => {
    try {
      setNotListed(await api.models.notListed());
      setSummary(await api.models.librarySummary());
    } catch (e) {
      console.error('[models] reading the files not listed failed:', e);
    }
  }, []);
  const reloadModels = useCallback(() => api.models.list().then(setModels).then(reloadExtras), [reloadExtras]);
  // A finished download has already been scanned in main; re-read the list.
  const downloads = useDownloads({ onDone: reloadModels });
  const { dirInfo } = downloads;
  // 3.4.0: copies of the models that matter on another drive; a finished
  // restore adds models, so the list is read again.
  const backups = useBackups({ onChanged: reloadModels });
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    api.models.dirs().then(setDirs);
    reloadModels();
    // Startup heal re-parses rows whose metadata failed in an earlier session.
    const offHealed = api.models.onHealed(() => reloadModels());
    return () => offHealed();
  }, [reloadModels]);

  const scan = async () => {
    setScanning(true);
    try { setModels(await api.models.scan()); await reloadExtras(); }
    catch (e) { await api.app.alert(`Rescan failed: ${e && e.message ? e.message : e}`); }
    finally { setScanning(false); }
  };

  // Pair (3.3.2): link a table already on disk as a split model's missing part.
  const openPair = async (m) => {
    const res = await api.models.pairCandidates(m.path);
    if (!res.ok) { await api.app.alert(`Nothing to pair for ${m.name}: ${res.detail || res.reason}`); return; }
    setPairing({ model: m, res });
  };
  const doPair = async (c) => {
    const { model, res } = pairing;
    const out = await api.models.pair({ path: model.path, table: c.path });
    if (!out.ok) { await api.app.alert(`Not paired: ${out.detail || out.reason}`); return; }
    pushNotice({ source: 'models', message: `Paired ${model.name}: part ${res.missingFileNo} is now a link to ${baseName(c.path)} — no extra disk space` });
    setPairing(null);
    await reloadModels();
  };

  const addDir = async () => {
    const next = await api.models.addDir();
    const added = next.find((d) => !dirs.includes(d) && isNetworkOrDevicePath(d));
    setDirs(next);
    if (added) await api.app.alert(`${added} is a network or device path.\n\n${NETWORK_DIR_NOTE}`);
    await scan();
    downloads.refresh();
  };
  const removeDir = async (d) => { setDirs(await api.models.setDirs(dirs.filter((x) => x !== d))); await scan(); downloads.refresh(); };

  // Delete a model's files. The plan comes from main and is shown whole before
  // anything is deleted. What the confirm listed goes back with the request:
  // main rebuilds the plan and deletes only when it is still that list (3.5.2).
  const removeModel = async (m) => {
    const plan = await api.models.removePlan(m.path);
    if (!plan.ok) { await api.app.alert(`Cannot delete this model: ${plan.detail || plan.reason}`); return; }
    if (plan.blockedBy.length) {
      await api.app.alert(`"${plan.name}" cannot be deleted right now:\n\n${plan.blockedBy.join('\n')}`);
      return;
    }
    const all = [...plan.files, ...plan.extras];
    // A file hard-linked under another name (a shared n-gram table, 3.3.2)
    // loses this name only; its bytes stay, and the total says so.
    const lines = [
      plan.totalBytes > 0
        ? `${all.length} file${all.length === 1 ? '' : 's'}, ${fmtBytes(plan.totalBytes)} freed, deleted for good — not sent to the Recycle Bin.`
        : `${all.length === 1 ? 'This name is' : 'These names are'} deleted, but nothing is freed: the bytes stay under another name (below).`,
      '', ...nameLines(plan.files),
    ];
    if (plan.extras.length) lines.push('', 'Leaving with it (this was the last model in its folder):', ...nameLines(plan.extras));
    if (plan.kept.length) lines.push('', 'Staying on disk:', ...plan.kept.map((k) => `    ${baseName(k.path)} — ${k.why}`));
    // Sindri deletes a model's own files and its projector, nothing else.
    if (plan.left.length) {
      lines.push('', `Not touched — the folder stays, with ${plan.left.length === 1 ? 'the other file' : `the ${plan.left.length} other files`} in it:`,
        ...nameLines(plan.left.map((name) => ({ path: name }))));
    }
    if (plan.profiles.length) {
      lines.push('', `${plan.profiles.length} profile${plan.profiles.length === 1 ? ' launches' : 's launch'} this model: ${plan.profiles.map((p) => p.name).join(', ')}.`,
        'Unless the box below is ticked they stay, flagged "missing model".');
    }
    if (plan.draftUsers.length) {
      lines.push('', `Used as the draft model by: ${plan.draftUsers.map((p) => p.name).join(', ')}. Those profiles will be flagged "missing drafter".`);
    }
    if (plan.backup) {
      const day = plan.backup.backedUpAt ? new Date(plan.backup.backedUpAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
      lines.push('', `A backup is in ${backups.dir || 'the backup folder'} (backed up ${day}) — Restore… brings it back, profiles included.`);
    }
    const answer = await api.app.confirmOption({
      message: `Delete ${plan.name}?`, detail: lines.join('\n'), okLabel: 'Delete',
      checkboxLabel: plan.profiles.length ? `Also delete ${plan.profiles.length === 1 ? 'that profile' : `those ${plan.profiles.length} profiles`}` : null,
    });
    if (!answer.ok) return;
    const out = await api.models.removeApply({
      path: m.path, deleteProfiles: answer.checked,
      confirmedFiles: all.map((f) => f.path), confirmedProfiles: plan.profiles.map((p) => p.id),
    });
    // 'delete-failed' is the one refusal that comes after some files went.
    if (!out.ok) await api.app.alert(`${out.reason === 'delete-failed' ? 'Delete failed' : 'Not deleted'}: ${out.detail || out.reason}`);
    else {
      pushNotice({
        source: 'models',
        message: `Deleted ${out.name}: ${fmtBytes(out.freedBytes)} freed${out.profilesDeleted ? `, ${out.profilesDeleted} profile${out.profilesDeleted === 1 ? '' : 's'} removed` : ''}`,
      });
    }
    await reloadModels();
    downloads.refresh();
  };

  const totalBytes = models.reduce((n, m) => n + ((m.meta && m.meta.sizeBytes) || 0), 0);

  return (
    <div className="h-full p-6 grid grid-cols-2 grid-rows-1 gap-6 overflow-hidden">
      {/* The library column holds its height and scrolls its own list (3.3.1:
          with 100+ models a 14rem list showed four at a time). */}
      <section className="flex flex-col min-h-0">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-lg">Local models</h2>
          <div className="flex gap-2">
            <button className="text-sm px-3 py-1.5 rounded bg-surface-700 hover:bg-surface-600" onClick={addDir}>
              Add folder…
            </button>
            <button className="text-sm px-3 py-1.5 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft"
              disabled={scanning} onClick={scan}>
              {scanning ? 'Scanning…' : 'Rescan'}
            </button>
          </div>
        </div>
        <div className="space-y-1 mb-3">
          {dirs.map((d) => {
            const target = dirInfo.dir === d;
            return (
              <div key={d} className="text-xs bg-surface-850 rounded px-2 py-1" data-model-dir={d}>
                <div className="flex items-center gap-2">
                  <span className="mono flex-1 truncate">{d}</span>
                  {target ? (
                    <span className="text-accent-soft whitespace-nowrap" data-download-dir={d}
                      title="new downloads are saved in this folder">
                      downloads go here{dirInfo.freeBytes != null && ` · ${fmtFree(dirInfo.freeBytes, dirInfo.floorBytes)}`}
                    </span>
                  ) : (
                    <button className="text-text-muted hover:text-text-primary whitespace-nowrap"
                      title="save new downloads in this folder instead" onClick={() => downloads.setDir(d)}>
                      download here
                    </button>
                  )}
                  <button className="text-text-muted hover:text-fail" title="remove this folder from the scan (nothing on disk is touched)" onClick={() => removeDir(d)}>✕</button>
                </div>
                {isNetworkOrDevicePath(d) && (
                  <div className="text-warn select-text mt-0.5" data-model-dir-network={d}>
                    {`A network or device path. ${NETWORK_DIR_NOTE}`}
                  </div>
                )}
              </div>
            );
          })}
          {dirs.length === 0 && (
            <p className="text-text-muted text-sm">No folders configured. Add the folder(s) holding your .gguf files.</p>
          )}
        </div>
        <BackupPanel backups={backups} onRestore={() => setRestoring(true)} />
        {restoring && (
          <RestorePanel onClose={() => { setRestoring(false); backups.reload(); }} onStarted={() => backups.reload()} />
        )}
        {pairing && (
          <PairPanel pairing={pairing} onPair={doPair} onClose={() => setPairing(null)} />
        )}
        <ModelPicker models={models} value={null} onPick={() => {}} fill sortable
          onToggleHidden={async (m) => {
            await api.models.setHidden(m.path, !m.hidden);
            reloadModels();
          }}
          onDelete={removeModel} onPair={openPair}
          onBackup={(m) => backups.start(m.path)} backupStates={backups.states} backupPending={backups.pending} />
        {notListed.length > 0 && (
          <div className="mt-2 text-xs" data-not-listed={notListed.length}>
            <button className="text-text-muted hover:text-text-primary" onClick={() => setShowNotListed(!showNotListed)}
              title="GGUF files in the scanned folders that are not models on their own — each with the reason">
              {`${notListed.length} file${notListed.length === 1 ? '' : 's'} not listed ${showNotListed ? '▾' : '▸'}`}
            </button>
            {showNotListed && (
              <div className="mt-1 space-y-1 max-h-48 overflow-y-auto">
                {notListed.map((x) => (
                  <div key={x.path} className="flex items-start gap-2 bg-surface-850 rounded px-2 py-1" data-not-listed-row={x.path}>
                    <div className="flex-1 min-w-0">
                      <div className="truncate select-text" title={x.path}>
                        {baseName(x.path)}
                        <span className="text-text-faint"> · {NOT_LISTED_KIND[x.kind] || x.kind} · {fmtBytes(x.size)}</span>
                      </div>
                      <div className="text-text-muted select-text">{x.reason}</div>
                    </div>
                    <button className="shrink-0 text-text-faint hover:text-fail" data-not-listed-delete={x.path}
                      title="delete this file — the confirm says what goes and what is freed"
                      onClick={() => removeModel({ path: x.path })}>
                      delete
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <p className="text-xs text-text-faint mt-2">
          {models.length} models{(summary ? summary.modelBytes : totalBytes) > 0 && ` · ${fmtBytes(summary ? summary.modelBytes : totalBytes)}`} · sharded files grouped
          {models.some((m) => m.kind === 'drafter') && ` · ${models.filter((m) => m.kind === 'drafter').length} companion drafters`}
          {models.some((m) => m.hidden) && ` · ${models.filter((m) => m.hidden).length} hidden`}
          {' · pick models from the Profiles page'}
        </p>
      </section>

      <section className="min-h-0 overflow-y-auto">
        <DownloadsPanel downloads={downloads} />
        <HfSearch dirInfo={dirInfo} onStarted={() => downloads.refresh()} />
      </section>
    </div>
  );
}

// The tables on the library that could complete a split model (3.3.2), the
// recommended one first (by the PC's RAM). Picking one hard-links it as the
// missing part: no copy, no download. A table on another drive, or one that
// does not fit, is shown with why and cannot be picked.
function PairPanel({ pairing, onPair, onClose }) {
  const { model, res } = pairing;
  const btn = 'text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600 disabled:opacity-40';
  return (
    <div className="mb-3 bg-surface-850 border border-accent/40 rounded p-3 text-sm" data-pair-panel>
      <div className="flex items-center gap-2 mb-1">
        <span className="flex-1 min-w-0 truncate">Pair <span className="text-text-primary">{model.name}</span> with its part {res.missingFileNo}</span>
        <button className={btn} onClick={onClose}>close</button>
      </div>
      <p className="text-xs text-text-muted mb-2">
        The table you pick stays where it is; part {res.missingFileNo} becomes a hard link to it — no extra disk space, and other quants can use the same table.
      </p>
      {res.recommendReason && <p className="text-xs text-accent-soft mb-2 select-text">Recommended: {res.recommendReason}</p>}
      {res.candidates.map((c) => {
        const usable = c.fit.ok && c.sameVolume;
        return (
          <div key={c.path} className="flex items-center gap-2 py-1 border-t border-surface-700" data-pair-candidate={c.path}>
            <div className="flex-1 min-w-0">
              <div className="truncate select-text" title={c.path}>
                {baseName(c.path)}
                {c.recommended && <span className="ml-2 text-[10px] text-ok">recommended</span>}
              </div>
              <div className="text-xs text-text-muted select-text">
                {c.precision || 'part'} · {fmtBytes(c.size)}
                {c.usedBy.length > 0 && ` · used by ${c.usedBy.length} model${c.usedBy.length === 1 ? '' : 's'}`}
                {!c.sameVolume && <span className="text-warn"> · on another drive — a link cannot cross drives</span>}
                {!c.fit.ok && <span className="text-warn"> · does not fit: {c.fit.reason}</span>}
              </div>
            </div>
            <button className={btn} disabled={!usable} onClick={() => onPair(c)}>Pair</button>
          </div>
        );
      })}
      {res.candidates.length === 0 && (
        <p className="text-xs text-warn select-text">
          No table on the library fits this model. Open its repo on the right (Files…) to download one with it.
        </p>
      )}
    </div>
  );
}
