import React, { useEffect, useState } from 'react';
import ProfileList from '../components/ProfileList.jsx';
import { fmtTime } from '../format.js';

const api = window.sindri;

// Run history per profile (M10). These rows are the future sweep's input (AD-6).
export default function HistoryPage() {
  const [profiles, setProfiles] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [history, setHistory] = useState([]);

  useEffect(() => { api.profiles.list().then((p) => { setProfiles(p); if (p[0]) setSelectedId(p[0].id); }); }, []);
  useEffect(() => { if (selectedId) api.profiles.history(selectedId).then(setHistory); }, [selectedId]);

  return (
    <div className="h-full flex">
      <ProfileList profiles={profiles} selectedId={selectedId} onSelect={setSelectedId} />
      <div className="flex-1 overflow-y-auto p-4">
        {history.length === 0 ? (
          <p className="text-text-faint text-sm">no runs recorded for this profile</p>
        ) : (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-text-faint text-left border-b border-surface-700">
                <th className="font-normal py-1.5">Started</th>
                <th className="font-normal">Status</th>
                <th className="font-normal">Exit</th>
                <th className="font-normal text-right">Load (s)</th>
                <th className="font-normal text-right">VRAM est → actual (MB)</th>
                <th className="font-normal text-right">tok/s</th>
                <th className="font-normal">Notes</th>
              </tr>
            </thead>
            <tbody>
              {history.map((r) => (
                <tr key={r.id} className="border-b border-surface-800">
                  <td className="py-1.5 mono">{fmtTime(r.startedAt)}</td>
                  <td className={
                    r.status === 'stopped' ? 'text-text-muted' :
                    r.status === 'running' ? 'text-ok' :
                    ['crashed', 'failed'].includes(r.status) ? 'text-fail' : ''
                  }>{r.status}{r.restartOf ? ' (restart)' : ''}</td>
                  <td className="mono">{r.exitCode != null ? r.exitCode : '—'}</td>
                  <td className="mono text-right">{r.loadTimeMs != null ? (r.loadTimeMs / 1000).toFixed(1) : '—'}</td>
                  <td className="mono text-right">
                    {r.vramEstimateMb != null ? r.vramEstimateMb.toLocaleString() : '—'}
                    {' → '}
                    {r.vramActualMb != null ? r.vramActualMb.toLocaleString() : '—'}
                    {r.vramEstimateMb != null && r.vramActualMb != null && (
                      <span className={r.vramDriftWarn ? ' text-warn' : ' text-text-faint'}
                        title={r.vramDriftWarn ? 'the estimate missed by more than the estimator\'s own tolerance' : undefined}>
                        {' '}({r.vramActualMb > r.vramEstimateMb ? '+' : ''}{(r.vramActualMb - r.vramEstimateMb).toLocaleString()})
                      </span>
                    )}
                  </td>
                  <td className="mono text-right">{r.tokS != null ? r.tokS.toFixed(1) : '—'}</td>
                  <td className="text-text-faint">{r.failureMode || r.stopReason || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
