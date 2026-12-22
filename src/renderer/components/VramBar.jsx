import React from 'react';

// VRAM budget bar. Hard rule 5: the number is an ESTIMATE and is labelled as one
// everywhere it appears.
export default function VramBar({ estimate }) {
  if (!estimate || !estimate.ok) {
    return (
      <div className="text-xs text-text-faint">
        VRAM estimate unavailable{estimate && estimate.notes && estimate.notes.length ? ` — ${estimate.notes[0]}` : ''}
      </div>
    );
  }
  const total = estimate.vramTotalMb;
  const pct = total ? Math.min(100, (estimate.totalMb / total) * 100) : null;
  const color = estimate.verdict === 'over' ? 'bg-fail' : estimate.verdict === 'tight' ? 'bg-warn' : 'bg-ok';

  const segs = [
    { label: 'weights', mb: estimate.weightsMb, cls: 'bg-accent-dim' },
    { label: 'KV cache', mb: estimate.kvMb, cls: 'bg-info/70' },
    { label: 'compute', mb: estimate.computeMb, cls: 'bg-surface-600' },
  ];

  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-xs">
        <span className="text-text-muted">
          VRAM <span className="uppercase tracking-wide text-[10px] border border-text-faint rounded px-1 text-text-faint">estimate</span>
        </span>
        <span className={estimate.verdict === 'over' ? 'text-fail' : estimate.verdict === 'tight' ? 'text-warn' : 'text-text-primary'}>
          ~{estimate.totalMb.toLocaleString()} MB{total ? ` / ${total.toLocaleString()} MB` : ''}
        </span>
      </div>
      {total && (
        <div className="h-2.5 rounded bg-surface-800 overflow-hidden flex">
          {segs.map((s) => (
            <div key={s.label} className={`${s.cls} h-full`}
              title={`${s.label}: ~${s.mb.toLocaleString()} MB`}
              style={{ width: `${Math.min(100, (s.mb / total) * 100)}%` }} />
          ))}
        </div>
      )}
      <div className="flex gap-3 text-[10px] text-text-faint">
        {segs.map((s) => <span key={s.label}>{s.label} ~{s.mb.toLocaleString()}</span>)}
        {pct != null && <span className={`ml-auto ${color === 'bg-fail' ? 'text-fail' : color === 'bg-warn' ? 'text-warn' : 'text-ok'}`}>{pct.toFixed(0)}%</span>}
      </div>
      {estimate.warning && (
        <div className={`text-xs ${estimate.verdict === 'over' ? 'text-fail' : 'text-warn'}`}>{estimate.warning}</div>
      )}
      {estimate.notes && estimate.notes.map((n, i) => (
        <div key={i} className="text-[10px] text-text-faint">{n}</div>
      ))}
    </div>
  );
}
