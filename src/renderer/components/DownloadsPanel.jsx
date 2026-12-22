import React from 'react';
import { fmtBytes, fmtEta, fmtRate } from '../format.js';

const api = window.sindri;

const STATE_LABEL = {
  queued: 'waiting its turn', downloading: 'downloading', verifying: 'checking SHA-256',
  paused: 'paused', failed: 'failed', done: 'done', cancelled: 'cancelled',
};
const STATE_CLASS = {
  downloading: 'text-info', verifying: 'text-info', queued: 'text-text-muted',
  paused: 'text-warn', failed: 'text-fail', done: 'text-ok', cancelled: 'text-text-faint',
};

const btn = 'text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600';

// The downloads list: one row per job, newest first. Nothing here starts on
// its own — a job cut off by an exit shows as paused until Resume is pressed.
export default function DownloadsPanel({ downloads }) {
  const { jobs, pause, resume, cancel, dismiss, clearFinished } = downloads;
  if (!jobs.length) return null;

  const finished = jobs.filter((j) => j.state === 'done' || j.state === 'cancelled').length;

  const confirmCancel = async (job) => {
    const partial = job.bytesDone > 0 ? ` The ${fmtBytes(job.bytesDone)} already downloaded is deleted.` : '';
    if (await api.app.confirm(`Cancel the download of ${job.name}?${partial}`)) cancel(job.id);
  };

  return (
    <div className="mb-5" data-downloads={jobs.length}>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-lg">Downloads</h2>
        {finished > 0 && (
          <button className={btn} title="remove the finished rows from this list — the files are not touched" onClick={clearFinished}>
            Clear finished ({finished})
          </button>
        )}
      </div>
      <div className="space-y-1.5 max-h-80 overflow-y-auto">
        {jobs.map((job) => {
          const pct = job.bytesTotal ? Math.min(100, (job.bytesDone / job.bytesTotal) * 100) : 0;
          const left = job.bytesTotal - job.bytesDone;
          const live = job.state === 'downloading' || job.state === 'verifying' || job.state === 'queued';
          return (
            <div key={job.id} className="bg-surface-850 rounded px-3 py-2 text-sm" data-download-job={job.id} data-download-state={job.state}>
              <div className="flex items-center gap-2">
                <span className="flex-1 truncate" title={job.folder}>{job.name}</span>
                <span className={`text-xs ${STATE_CLASS[job.state] || 'text-text-muted'}`}>{STATE_LABEL[job.state] || job.state}</span>
              </div>
              <div className="text-xs text-text-muted truncate">{job.repo}</div>
              {job.state !== 'done' && job.state !== 'cancelled' && (
                <div className="h-1.5 bg-surface-700 rounded mt-1.5 overflow-hidden">
                  <div className={`h-full ${job.state === 'failed' ? 'bg-fail' : job.state === 'paused' ? 'bg-warn' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
                </div>
              )}
              <div className="flex items-center gap-2 mt-1.5 text-xs text-text-muted">
                <span className="flex-1">
                  {job.state === 'done'
                    ? `${fmtBytes(job.bytesTotal)} · ${job.files.length} file${job.files.length === 1 ? '' : 's'}`
                    : `${fmtBytes(job.bytesDone)} of ${fmtBytes(job.bytesTotal)} (${pct.toFixed(pct < 10 ? 1 : 0)}%)`}
                  {job.state === 'downloading' && job.bps > 0 && ` · ${fmtRate(job.bps)} · ${fmtEta(left / job.bps)} left`}
                  {job.state === 'verifying' && job.verifying && ` · ${job.verifying.file}: ${Math.round((job.verifying.done / job.verifying.total) * 100)}%`}
                </span>
                {live && <button className={btn} onClick={() => pause(job.id)}>Pause</button>}
                {(job.state === 'paused' || job.state === 'failed') && <button className={btn} onClick={() => resume(job.id)}>Resume</button>}
                {job.state !== 'done' && job.state !== 'cancelled' && <button className={btn} onClick={() => confirmCancel(job)}>Cancel</button>}
                {(job.state === 'done' || job.state === 'cancelled') && (
                  <button className={btn} title="remove this row from the list — the files are not touched" onClick={() => dismiss(job.id)}>Clear</button>
                )}
              </div>
              {job.error && <div className="text-xs text-fail mt-1 select-text">{job.error}</div>}
              {job.note && <div className="text-xs text-warn mt-1 select-text">{job.note}</div>}
              {job.state === 'done' && job.unverified.length > 0 && (
                <div className="text-xs text-warn mt-1">
                  Not hash-checked (Hugging Face lists no SHA-256 for {job.unverified.join(', ')}); the size matched.
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
