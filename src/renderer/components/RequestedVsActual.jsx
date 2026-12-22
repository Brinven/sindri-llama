import React from 'react';
import { PANEL_ROWS } from '../../main/shared/panel-rows.js';

// The requested-vs-actual panel (PRD §4.9): what you asked for vs what llama-server
// actually did, straight from its own logs. The rows, their order and their
// labels are the shared list — the supervisor stores exactly those ids.

export default function RequestedVsActual({ requested, actuals }) {
  const rows = PANEL_ROWS.filter((r) => actuals[r.id]);
  if (!rows.length) return <div className="text-xs text-text-faint">no parsed log events yet</div>;
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="text-text-faint text-left">
          <th className="font-normal pb-1 w-28"></th>
          <th className="font-normal pb-1">Requested</th>
          <th className="font-normal pb-1">Actual</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const a = actuals[r.id];
          const req = a.key && requested && requested[a.key] !== undefined
            ? String(requested[a.key]) : '—';
          return (
            <tr key={r.id} className="border-t border-surface-800" title={a.raw}>
              <td className="py-1 text-text-muted">{r.label}</td>
              <td className="py-1 mono">{req}</td>
              <td className={`py-1 mono ${a.warn ? 'text-warn' : 'text-accent-soft'}`}>{a.actual}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
