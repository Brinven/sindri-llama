import React from 'react';

// Hard rule 3: unrecognized tokens are never swallowed. Each shows verbatim
// tokens + a reason, plus an overlay-supplied explanation when we know the story
// (e.g. --reasoning on older builds).
export default function UnrecognizedBucket({ unrecognized, onRemove }) {
  if (!unrecognized || unrecognized.length === 0) return null;
  return (
    <div className="border border-warn/40 bg-warn/10 rounded p-3 space-y-2">
      <div className="text-warn text-xs font-medium">
        Unrecognized ({unrecognized.length}) — kept verbatim, launched as-is
      </div>
      {unrecognized.map((u, i) => (
        <div key={i} className="text-xs flex items-start gap-2">
          <code className="mono bg-surface-900 rounded px-1.5 py-0.5 whitespace-nowrap">{u.tokens.join(' ')}</code>
          <div className="flex-1">
            <div className="text-text-muted">{u.reason}</div>
            {u.hint && <div className="text-text-primary mt-0.5">{u.hint}</div>}
          </div>
          {onRemove && (
            <button className="text-text-faint hover:text-fail" title="remove from profile"
              onClick={() => onRemove(i)}>✕</button>
          )}
        </div>
      ))}
    </div>
  );
}
