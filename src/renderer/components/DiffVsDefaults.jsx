import React from 'react';

// "This profile differs from llama-server defaults in N ways" — how you read
// someone else's config at a glance (PRD §4.4).
export default function DiffVsDefaults({ diff }) {
  if (!diff) return null;
  return (
    <div className="bg-surface-850 rounded p-3">
      <div className="text-xs text-text-muted mb-2">
        Differs from build defaults in <span className="text-text-primary">{diff.length}</span> way{diff.length === 1 ? '' : 's'}
      </div>
      <div className="space-y-0.5 max-h-48 overflow-y-auto">
        {diff.map((d) => (
          <div key={d.name} className="text-xs mono flex gap-2">
            <span className="text-accent-soft w-44 truncate">{d.name}</span>
            <span className="text-text-primary">{d.value}</span>
            <span className="text-text-faint">(default: {String(d.default) || '(empty)'})</span>
          </div>
        ))}
        {diff.length === 0 && <div className="text-xs text-text-faint">stock defaults</div>}
      </div>
    </div>
  );
}
