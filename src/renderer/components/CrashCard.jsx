import React, { useState } from 'react';

// Readable crash card (PRD §4.10): plain-English title + message, exit code in
// decimal and hex, the last stderr lines behind a disclosure, suggestions.
export default function CrashCard({ card }) {
  const [showLog, setShowLog] = useState(false);
  if (!card) return null;
  return (
    <div className="border border-fail/40 bg-fail/10 rounded p-3 space-y-2">
      <div className="flex items-baseline gap-2">
        <span className="text-fail font-medium text-sm">{card.title}</span>
        <span className="text-xs text-text-faint mono">
          exit {card.exitCode}{card.exitCodeHex ? ` (${card.exitCodeHex})` : ''}
        </span>
      </div>
      <p className="text-xs text-text-primary">{card.message}</p>
      {card.suggestions && card.suggestions.length > 0 && (
        <ul className="text-xs text-text-muted list-disc pl-4 space-y-0.5">
          {card.suggestions.map((s, i) => <li key={i}>{s}</li>)}
        </ul>
      )}
      {card.lastStderr && card.lastStderr.length > 0 && (
        <div>
          <button className="text-xs text-text-faint hover:text-text-primary"
            onClick={() => setShowLog((s) => !s)}>
            {showLog ? '▾ hide' : '▸ show'} last {card.lastStderr.length} log lines
          </button>
          {showLog && (
            <pre className="mt-1 bg-surface-900 rounded p-2 mono text-[10px] max-h-48 overflow-y-auto whitespace-pre-wrap">
              {card.lastStderr.join('\n')}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
