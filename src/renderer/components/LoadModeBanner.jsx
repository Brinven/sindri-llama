import React, { useEffect, useState } from 'react';

const api = window.sindri;

// The one-click --load-mode convert (2026-09-06). Shown above the profile list
// only while some profile still passes --mmap / --mlock / --direct-io on a
// build that has --load-mode; main plans, the confirm lists the counts per
// value and the skips with their reasons, main backs up and writes. The open
// editor is remounted afterwards so it shows the converted flags.
function summarize(rows) {
  const per = new Map();
  for (const r of rows) {
    if (r.action === 'set') per.set(r.to, (per.get(r.to) || 0) + 1);
  }
  const lines = [...per].sort((a, b) => b[1] - a[1]).map(([v, n]) => `  ${String(n).padStart(3)} → --load-mode ${v}`);
  const keep = rows.filter((r) => r.action === 'keep').length;
  const clear = rows.filter((r) => r.action === 'clear').length;
  if (keep) lines.push(`  ${String(keep).padStart(3)} already set --load-mode; only the old flags are dropped`);
  if (clear) lines.push(`  ${String(clear).padStart(3)} stored only an off toggle (nothing was passed); the stale key is dropped`);
  const skips = rows.filter((r) => r.action === 'skip');
  for (const s of skips) lines.push(`  skip  ${s.name} — ${s.reason}`);
  return lines.join('\n');
}

export default function LoadModeBanner({ profiles, onConverted }) {
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);

  // Re-plan whenever the list changes (a save, a delete, the convert itself).
  useEffect(() => {
    let live = true;
    api.loadMode.plan().then((p) => { if (live) setPlan(p); });
    return () => { live = false; };
  }, [profiles]);

  if (!plan || !plan.actionable) return null;
  const rows = plan.rows;
  const n = plan.actionable;

  const convert = async () => {
    const fresh = await api.loadMode.plan();
    if (!fresh.actionable) { setPlan(fresh); return; }
    const go = await api.app.confirm(
      `Convert ${fresh.actionable} profile${fresh.actionable === 1 ? '' : 's'} from --mmap / --mlock to --load-mode?\n\n` +
      `${summarize(fresh.rows)}\n\n` +
      `Every profile about to change is written to a backup first:\n${fresh.backupDir}\n\n` +
      'The open editor is reloaded afterwards (unsaved edits there are lost).');
    if (!go) return;
    setBusy(true);
    try {
      const res = await api.loadMode.apply();
      const failed = res.rows.filter((r) => r.error);
      await api.app.alert(
        `Converted ${res.changed} profile${res.changed === 1 ? '' : 's'}.` +
        (failed.length ? `\n\n${failed.length} failed:\n${failed.map((r) => `  ${r.name} — ${r.error}`).join('\n')}` : '') +
        (res.backupPath ? `\n\nBackup: ${res.backupPath}` : ''));
      await onConverted();
    } catch (e) {
      await api.app.alert(`Convert failed: ${e && e.message ? e.message : e}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-load-mode-banner className="mx-3 mb-2 rounded bg-warn/10 border border-warn/30 px-2 py-1.5 text-[11px] text-warn space-y-1">
      <div>
        {`${n} profile${n === 1 ? '' : 's'} still pass${n === 1 ? 'es' : ''} `}
        <span className="mono">--mmap</span> / <span className="mono">--mlock</span>
        {' (deprecated since b10107; the pair lands on ONE mode, by argv order).'}
      </div>
      <button data-load-mode-convert
        className="text-[11px] px-2 py-0.5 rounded bg-warn/20 hover:bg-warn/30 border border-warn/40 disabled:opacity-50"
        disabled={busy} onClick={convert}
        title={`Plan, confirm, back up, then rewrite each profile's old flags as one --load-mode value for the build it launches on.\n\n${summarize(rows)}`}>
        {busy ? 'Converting…' : 'Convert to --load-mode…'}
      </button>
    </div>
  );
}
