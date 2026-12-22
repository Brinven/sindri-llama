import React from 'react';
import { fmtBytes, fmtFree, fmtRate } from '../format.js';

const btn = 'text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600 disabled:opacity-40';

const KIND = { backup: 'Backing up', restore: 'Restoring' };
const PHASE = { hashing: 'reading', copying: 'copying', checking: 'checking the copy' };
const STATE_CLASS = { running: 'text-info', queued: 'text-text-muted', done: 'text-ok', failed: 'text-fail', cancelled: 'text-text-faint' };

function summary(job) {
  const r = job.result || {};
  if (job.kind === 'backup') {
    const parts = [];
    if (r.written && r.written.length) parts.push(`${r.written.length} copied (${fmtBytes(r.bytesWritten)})`);
    if (r.linked && r.linked.length) parts.push(`${r.linked.length} linked`);
    if (r.unchanged && r.unchanged.length) parts.push(`${r.unchanged.length} already in the backup`);
    // A profile pointed at a network path while the files were copied (3.5.3):
    // the copies are recorded, the profile is not, and the row says so.
    if (r.profilesKept && r.profilesKept.length) {
      parts.push(`profile ${r.profilesKept.join(', ')} kept as the backup had it — a backup cannot hold what it points at now`);
    }
    return parts.join(' · ') || 'nothing to copy';
  }
  const parts = [];
  if (r.placed && r.placed.length) parts.push(`${r.placed.length} file${r.placed.length === 1 ? '' : 's'} restored`);
  if (r.linked && r.linked.length) parts.push(`${r.linked.length} linked`);
  if (r.alreadyThere && r.alreadyThere.length) parts.push(`${r.alreadyThere.length} already on disk`);
  if (r.profilesAdded && r.profilesAdded.length) parts.push(`${r.profilesAdded.length} profile${r.profilesAdded.length === 1 ? '' : 's'} added`);
  if (r.profilesSkipped && r.profilesSkipped.length) parts.push(`${r.profilesSkipped.length} skipped`);
  return parts.join(' · ') || 'nothing to restore';
}

// The backup folder row and the copy jobs (3.4.0). Backups are copies of the
// models that matter, on another drive; Restore… lists what is there.
export default function BackupPanel({ backups, onRestore }) {
  const { dir, reachable, freeBytes, floorBytes, missingCount, jobs, chooseDir, cancel, clearFinished } = backups;
  const finished = jobs.filter((j) => !['queued', 'running'].includes(j.state)).length;
  return (
    <div className="mb-3" data-backup-panel>
      <div className="flex items-center gap-2 text-xs bg-surface-850 rounded px-2 py-1" data-backup-dir={dir || ''}>
        <span className="text-text-muted shrink-0">Backups</span>
        {dir ? (
          <span className={`mono flex-1 truncate select-text ${reachable ? '' : 'text-warn'}`} title={dir}>
            {dir}
            {reachable
              ? freeBytes != null && <span className="text-text-faint"> · {fmtFree(freeBytes, floorBytes)}</span>
              : ' — backup folder not reachable (is its drive connected?)'}
          </span>
        ) : (
          <span className="flex-1 text-text-faint">no backup folder yet — the first “back up” asks for one</span>
        )}
        <button className={btn} title="pick the folder backups go to — on another drive than your models" onClick={chooseDir}>
          {dir ? 'Change…' : 'Choose…'}
        </button>
        <button className={btn} disabled={!dir || !reachable} data-restore-open
          title="list the models in the backup folder and put any of them back" onClick={onRestore}>
          {`Restore…${missingCount ? ` (${missingCount} missing)` : ''}`}
        </button>
      </div>
      {jobs.length > 0 && (
        <div className="mt-1.5 space-y-1">
          {finished > 0 && (
            <div className="text-right">
              <button className={btn} title="remove the finished rows from this list — no file is touched" onClick={clearFinished}>
                Clear finished ({finished})
              </button>
            </div>
          )}
          {jobs.map((job) => {
            const pct = job.bytesTotal ? Math.min(100, (job.bytesDone / job.bytesTotal) * 100) : 0;
            const live = job.state === 'running' || job.state === 'queued';
            return (
              <div key={job.id} className="bg-surface-850 rounded px-2 py-1.5 text-xs" data-backup-job={job.id} data-backup-job-state={job.state}>
                <div className="flex items-center gap-2">
                  <span className="flex-1 truncate">{KIND[job.kind] || job.kind} {job.model}</span>
                  <span className={STATE_CLASS[job.state] || 'text-text-muted'}>{job.state === 'queued' ? 'waiting its turn' : job.state}</span>
                  {live && <button className={btn} onClick={() => cancel(job.id)}>Cancel</button>}
                </div>
                {job.state === 'running' && (
                  <>
                    <div className="h-1 bg-surface-700 rounded mt-1 overflow-hidden">
                      <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="text-text-muted mt-0.5 truncate select-text">
                      {job.file && `${job.file} · `}{PHASE[job.phase] || job.phase || 'starting'}
                      {job.bytesTotal > 0 && ` · ${fmtBytes(job.bytesDone)} of ${fmtBytes(job.bytesTotal)}`}
                      {job.bps > 0 && ` · ${fmtRate(job.bps)}`}
                    </div>
                  </>
                )}
                {job.state === 'done' && <div className="text-text-muted mt-0.5 select-text">{summary(job)}</div>}
                {job.error && <div className="text-fail mt-0.5 select-text">{job.error}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
