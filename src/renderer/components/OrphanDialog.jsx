import React, { useState } from 'react';

const api = window.sindri;

// Orphan reaping UI (M9): strays found at startup. Adopt or kill — foreign
// processes are never auto-killed.
export default function OrphanDialog({ orphans, onClose }) {
  const [busy, setBusy] = useState(null);
  const [list, setList] = useState(orphans);

  const act = async (pid, action) => {
    setBusy(pid);
    try {
      const res = action === 'adopt' ? await api.proc.adoptOrphan(pid) : await api.proc.killOrphan(pid);
      if (!res.ok) await api.app.alert(`${action} failed: ${res.reason || res.detail || 'unknown'}`);
      const rest = list.filter((o) => o.pid !== pid);
      setList(rest);
      if (!rest.length) onClose();
    } catch (e) {
      // The row stays (nothing happened to the process); say why.
      await api.app.alert(`${action} failed: ${e && e.message ? e.message : e}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 bg-surface-950/70 flex items-center justify-center z-50">
      <div className="bg-surface-900 border border-surface-600 rounded-lg p-5 max-w-2xl w-full mx-8 space-y-3">
        <h2 className="text-warn">Stray llama-server processes found</h2>
        <p className="text-xs text-text-muted">
          These were running before Sindri started. Strays from a previous Sindri session can be
          adopted (re-supervised) or killed; foreign processes you started yourself are listed for
          visibility and are never touched without your click.
        </p>
        <div className="space-y-2 max-h-72 overflow-y-auto">
          {list.map((o) => (
            <div key={o.pid} className="bg-surface-850 rounded p-2.5 text-xs space-y-1">
              <div className="flex items-center gap-2">
                <span className={`px-1.5 py-0.5 rounded text-[10px] ${o.classification === 'sindri-stray' ? 'bg-warn/20 text-warn' : 'bg-info/20 text-info'}`}>
                  {o.classification === 'sindri-stray' ? 'previous Sindri session' : 'foreign'}
                </span>
                <span className="mono">pid {o.pid}</span>
                {o.port && <span className="mono text-text-muted">port {o.port}</span>}
                <span className={`ml-auto ${o.health === 'ready' ? 'text-ok' : o.health === 'loading' ? 'text-warn' : 'text-text-faint'}`}>
                  {o.health}
                </span>
              </div>
              {o.cmdline && <div className="mono text-[10px] text-text-faint truncate" title={o.cmdline}>{o.cmdline}</div>}
              <div className="flex gap-2 pt-1">
                {o.classification === 'sindri-stray' && (
                  <button className="px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" disabled={busy === o.pid}
                    onClick={() => act(o.pid, 'adopt')}>
                    Adopt (re-supervise)
                  </button>
                )}
                <button className="px-2 py-1 rounded bg-surface-700 hover:bg-fail/50" disabled={busy === o.pid}
                  onClick={async () => { if (await api.app.confirm(`Kill pid ${o.pid}? It holds VRAM until it dies.`)) act(o.pid, 'kill'); }}>
                  Kill
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="flex justify-end">
          <button className="px-3 py-1.5 rounded bg-surface-700 text-sm hover:bg-surface-600" onClick={onClose}>
            Dismiss (leave them running)
          </button>
        </div>
      </div>
    </div>
  );
}
