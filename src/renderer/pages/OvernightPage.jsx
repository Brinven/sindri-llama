import React, { useEffect, useMemo, useState } from 'react';
import { LIVE_STATES, SWEEP_TERMINAL_STATES } from '../runStates';
import { TIER_CHOICES, DEFAULT_MIN_TIER, tierLabel } from '../../main/shared/tiers.js';
import { SETTINGS, SETTING_DEFAULTS } from '../../main/shared/settings-keys.js';
import { fmtDur, fmtTimeShort } from '../format.js';
import { useNow } from '../hooks/useNow.js';
import { liveStatusClass, liveStatusIcon, queueStatusClass } from '../statusStyles.js';
import { foreignVramWarning } from '../prose.js';
import { cutLinesFor } from '../cutWarning.js';
import { OTHER_GPU_APPS } from '../../main/shared/prose.js';

const api = window.sindri;

// v3 overnight frontier sweep (PRD §9.4). Pick profiles + a context-tier
// ladder + a timer, start, walk away. The queue runs offload sweeps per tier
// (plus estimator-pruned KV variants and thread polish), and the morning
// report is a frontier table per model. Nothing auto-applies (FD-4).
//
// The page owns the state and the two actions (start, apply); the four panels
// are presentational (session 8, 2026-09-06; one 340-line body before).

// The ladder and its floor come from shared/tiers.js — the same constants the
// queue runner resolves against (2026-09-05; this page used to retype them).
const FLOOR_LABEL = tierLabel(DEFAULT_MIN_TIER);
const RUNNING = ['snapshotting', 'running', 'restoring'];
const JOB_STYLE = {
  pending: 'text-text-faint', running: 'text-accent', done: 'text-ok',
  failed: 'text-fail', cancelled: 'text-text-muted', 'wont-fit': 'text-warn',
  'budget-exhausted': 'text-warn', 'no-winner': 'text-warn', 'below-floor': 'text-warn',
};

export default function OvernightPage({ ctx }) {
  const [profiles, setProfiles] = useState([]);
  const [checked, setChecked] = useState(() => new Set());
  const [tiers, setTiers] = useState(() => new Set(TIER_CHOICES.map((t) => t.value)));
  const [budgetH, setBudgetH] = useState(8);
  const [plan, setPlan] = useState(null);
  const [prog, setProg] = useState({ state: 'idle' });
  const [past, setPast] = useState([]);
  const [viewQueueId, setViewQueueId] = useState(null);
  // Run beside a foreign VRAM tenant (2026-08-28): persisted, because an app
  // that holds the card one night is likely to hold it the next. The gate still
  // measures per job; ticked, it records instead of refusing.
  const [allowForeign, setAllowForeign] = useState(false);
  // Unload companions too (2026-10-17): unlike the tenant box this is NOT
  // persisted — an embedder may be serving other apps, so taking it away is a
  // per-queue choice. Shown only while a companion is loaded.
  const [unloadCompanions, setUnloadCompanions] = useState(false);
  const liveCompanions = ctx.runs.filter((r) => r.companion && LIVE_STATES.includes(r.state));

  const running = RUNNING.includes(prog.state);

  useEffect(() => {
    api.profiles.list().then(setProfiles);
    api.queue.status().then(setProg);
    api.queue.list().then(setPast);
    api.settings.get(SETTINGS.sweepQueueBudgetMin, String(SETTING_DEFAULTS.sweepQueueBudgetMin)).then((v) => setBudgetH(Math.round((Number(v) / 60) * 10) / 10));
    api.settings.get(SETTINGS.sweepQueueAllowForeign, '0').then((v) => setAllowForeign(v === '1'));
    return api.queue.onProgress((p) => {
      setProg(p);
      if (SWEEP_TERMINAL_STATES.includes(p.state)) api.queue.list().then(setPast);
    });
  }, []);

  const now = useNow(1000, running); // repaint the remaining-time display

  // Plan preview follows the selection.
  const tierList = useMemo(() => TIER_CHOICES.filter((t) => tiers.has(t.value)).map((t) => t.value), [tiers]);
  useEffect(() => {
    if (!checked.size || !tierList.length) { setPlan(null); return; }
    const items = [...checked].map((profileId) => ({ profileId, tiers: tierList }));
    // Only the newest request's plan may land (checkbox toggles race).
    let stale = false;
    api.queue.plan({ items, budgetMin: budgetH * 60 }).then((p) => { if (!stale) setPlan(p); });
    return () => { stale = true; };
  }, [checked, tierList, budgetH]);

  const start = async () => {
    if (!checked.size || !tierList.length) return;
    await api.settings.set(SETTINGS.sweepQueueBudgetMin, String(Math.round(budgetH * 60)));
    // Companions stay loaded through the queue (residency.js) unless the box
    // says otherwise: only what is actually stopped is named as stopped.
    const live = ctx.runs.filter((r) => LIVE_STATES.includes(r.state));
    const resident = live.filter((r) => !r.companion || unloadCompanions);
    const companions = live.filter((r) => r.companion && !unloadCompanions);
    const cut = await cutLinesFor(resident.map((r) => r.runId));
    const warn = (resident.length
      ? `The running server (${resident.map((r) => r.profileName).join(', ')}) will be stopped for the whole queue and restarted when it finishes.\n\n`
      : '')
      + (cut ? `${cut}\n\n` : '')
      + (unloadCompanions && liveCompanions.length
        ? 'Apps that use these companion servers get no answer from them until the queue ends.\n\n'
        : '')
      + (companions.length
        ? `Staying loaded beside the queue (beside others): ${companions.map((r) => r.profileName).join(', ')}.\n\n`
        : '');
    // Beside a foreign tenant (2026-08-28): say it in the same confirm when the
    // box is ticked AND the card is actually holding one right now.
    const foreignNow = plan && plan.foreignMb != null && plan.thresholdMb != null && plan.foreignMb > plan.thresholdMb;
    const foreignWarn = allowForeign && foreignNow
      ? foreignVramWarning({ foreignMb: plan.foreignMb, thresholdMb: plan.thresholdMb, subject: 'The queue' }) + '\n\n'
      : '';
    if (!(await api.app.confirm(`${warn}${foreignWarn}Run ${plan ? plan.jobCount : '?'} tier sweeps over ${checked.size} profile(s) with a ${budgetH}h budget${allowForeign && foreignNow ? ' beside that app' : ''}?\n` +
      'The queue stops between candidates when the timer runs out — partial results are kept.'))) return;
    let res;
    try {
      res = await api.queue.start({
        items: [...checked].map((profileId) => ({ profileId, tiers: tierList })),
        budgetMin: budgetH * 60,
        allowForeign,
        unloadCompanions: unloadCompanions && liveCompanions.length > 0,
      });
    } catch (e) {
      await api.app.alert(`Queue could not start: ${e && e.message ? e.message : e}`);
      return;
    }
    if (!res.ok) await api.app.alert(`Queue refused: ${res.message || res.reason}`);
    else setUnloadCompanions(false);
  };

  const applyRow = async (sweepId) => {
    const res = await api.queue.apply(sweepId);
    if (!res.ok) { await api.app.alert(`Apply failed: ${res.reason}`); return; }
    if (res.mode === 'duplicated') await api.app.alert(`Saved as new profile "${res.name}" — the tier is part of the profile's identity.`);
    api.profiles.list().then(setProfiles);
    api.queue.status().then(setProg);
  };

  const setAllowForeignPersisted = async (on) => {
    setAllowForeign(on);
    await api.settings.set(SETTINGS.sweepQueueAllowForeign, on ? '1' : '0');
  };

  // Which report to show: the live/last queue's, or a selected past one.
  const viewed = viewQueueId != null ? past.find((q) => q.id === viewQueueId) : null;
  const report = viewed ? viewed.report : prog.report;
  const reportLabel = viewed
    ? `queue #${viewed.id} · ${viewed.status} · ${fmtTimeShort(viewed.createdAt)}`
    : (prog.state !== 'idle' ? `queue #${prog.queueId} · ${prog.state}` : null);

  const remainingS = running && prog.deadline ? Math.max(0, Math.round((prog.deadline - now) / 1000)) : null;

  return (
    <div className="h-full flex">
      <ProfilePicker profiles={profiles} checked={checked} setChecked={setChecked} running={running} />

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        <QueueConfig
          tiers={tiers} setTiers={setTiers} budgetH={budgetH} setBudgetH={setBudgetH}
          allowForeign={allowForeign} setAllowForeign={setAllowForeignPersisted}
          liveCompanions={liveCompanions} unloadCompanions={unloadCompanions} setUnloadCompanions={setUnloadCompanions}
          running={running} canStart={!!checked.size && !!tierList.length}
          plan={plan} onStart={start} onCancel={() => api.queue.cancel()} />

        {prog.state !== 'idle' && !viewed && (
          <LiveQueueTable prog={prog} running={running} remainingS={remainingS} />
        )}

        {report && report.models && report.models.length > 0 && (
          <FrontierReport report={report} reportLabel={reportLabel} onApply={applyRow} />
        )}

        {past.length > 0 && (
          <PastQueues past={past} viewQueueId={viewQueueId} setViewQueueId={setViewQueueId} />
        )}
      </div>
    </div>
  );
}

function ProfilePicker({ profiles, checked, setChecked, running }) {
  return (
    <aside className="w-72 border-r border-surface-700 overflow-y-auto p-3">
      <div className="text-xs text-text-muted mb-2">Profiles to sweep</div>
      {profiles.map((p) => (
        <label key={p.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-surface-850 cursor-pointer">
          <input type="checkbox" checked={checked.has(p.id)} disabled={running}
            onChange={() => setChecked((prev) => {
              const next = new Set(prev);
              next.has(p.id) ? next.delete(p.id) : next.add(p.id);
              return next;
            })} />
          <span className="truncate flex-1">{p.name}</span>
          {p.isMoE && <span className="text-[10px] text-accent">MoE</span>}
        </label>
      ))}
      {profiles.length === 0 && <p className="text-xs text-text-faint p-2">no profiles yet</p>}
    </aside>
  );
}

// Config + start: the tier ladder, the budget, the beside-a-tenant switch,
// the start/cancel button, and the plan preview's per-profile notes.
function QueueConfig({ tiers, setTiers, budgetH, setBudgetH, allowForeign, setAllowForeign, liveCompanions = [], unloadCompanions, setUnloadCompanions, running, canStart, plan, onStart, onCancel }) {
  return (
    <div className="bg-surface-850 rounded p-3 space-y-2">
      <div className="flex items-center gap-4 flex-wrap text-sm">
        <span className="text-text-muted text-xs">Context tiers</span>
        {TIER_CHOICES.map((t) => (
          <label key={t.value} className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input type="checkbox" checked={tiers.has(t.value)} disabled={running}
              onChange={() => setTiers((prev) => {
                const next = new Set(prev);
                next.has(t.value) ? next.delete(t.value) : next.add(t.value);
                return next;
              })} />
            <span className="mono">{t.label}</span>
          </label>
        ))}
        <span className="text-text-muted text-xs ml-4">Budget</span>
        <input type="number" min="0.1" step="0.5" value={budgetH} disabled={running}
          className="w-16 bg-surface-800 rounded px-1.5 py-0.5 mono text-sm"
          title="Wall-clock budget in hours — no upper cap; the queue stops between candidates when it expires and keeps everything measured."
          onChange={(e) => setBudgetH(Math.max(0.1, Number(e.target.value) || 8))} />
        <span className="text-xs text-text-muted">hours</span>
        <label className="flex items-center gap-1.5 text-xs cursor-pointer ml-4" data-allow-foreign
          title={`Run the queue even while another app holds VRAM (${OTHER_GPU_APPS}). The wall already prices that tenant, so every frontier row is the fastest config that fits BESIDE it — and the report says so. Numbers are noisier if that app is actively using the GPU. Off: each job refuses (one retry) while the tenant is resident.`}>
          <input type="checkbox" checked={allowForeign} disabled={running}
            onChange={(e) => setAllowForeign(e.target.checked)} />
          <span className={allowForeign ? 'text-warn' : 'text-text-muted'}>run beside a foreign VRAM tenant</span>
        </label>
        {liveCompanions.length > 0 && (
          <label className="flex items-center gap-1.5 text-xs cursor-pointer ml-4" data-unload-companions={unloadCompanions ? 'on' : 'off'}
            title={`Stop the companion profiles (${liveCompanions.map((r) => r.profileName).join(', ')}) for the whole queue and restart them first when it ends. Off: they stay loaded beside every candidate and count in the baseline. Apps that use them get no answer while they are stopped.`}>
            <input type="checkbox" checked={unloadCompanions} disabled={running}
              onChange={(e) => setUnloadCompanions(e.target.checked)} />
            <span className={unloadCompanions ? 'text-warn' : 'text-text-muted'}>unload companions too</span>
          </label>
        )}
        <div className="ml-auto">
          {!running ? (
            <button
              className={`px-4 py-1.5 rounded text-sm font-medium ${canStart ? 'bg-accent text-surface-950 hover:bg-accent-soft' : 'bg-surface-700 text-text-muted'}`}
              disabled={!canStart}
              onClick={onStart}>
              🌙 Start overnight queue
            </button>
          ) : (
            <button className="px-4 py-1.5 rounded text-sm bg-fail/80 text-surface-950 hover:bg-fail"
              onClick={onCancel}>
              ■ Cancel queue
            </button>
          )}
        </div>
      </div>
      {plan && !running && (
        <div className="text-xs text-text-muted">
          {plan.jobCount} tier sweeps planned · roughly ~{Math.round(plan.estMin / 60 * 10) / 10}h <span className="text-text-faint">(ESTIMATE — KV variants and thread polish add to it)</span>
          {plan.items.filter((i) => i.dropped && i.dropped.length).map((i) => (
            <div key={i.profileId} className={i.belowFloor ? 'text-warn' : 'text-text-faint'}>
              {i.belowFloor
                ? `${i.name}: trained context ${i.trained ? i.trained.toLocaleString() : '?'} cannot reach the ${FLOOR_LABEL} floor — not measured (it just doesn't fit)`
                : `${i.name}: tiers ${i.dropped.join(', ')} below the ${FLOOR_LABEL} floor — dropped${i.trained ? ` · trained max ${i.trained.toLocaleString()}` : ''}`}
            </div>
          ))}
          {plan.items.filter((i) => i.unresolved && i.unresolved.length).map((i) => (
            <div key={`u-${i.profileId}`} className="text-warn">
              {i.name}: "max" means the trained context, and this model's metadata does not say what that is — not measured at max
            </div>
          ))}
          {plan.items.filter((i) => i.error).map((i) => (
            <div key={i.profileId} className="text-warn">{i.name}: {i.error}</div>
          ))}
          {/* A foreign VRAM tenant right now: say what the night will do about it. */}
          {plan.foreignMb != null && plan.thresholdMb != null && plan.foreignMb > plan.thresholdMb && (
            <div className="text-warn mt-1" data-foreign-plan={allowForeign ? 'beside' : 'refuse'}>
              ⚠ ~{plan.foreignMb.toLocaleString()} MB of VRAM is held outside Sindri right now (threshold {plan.thresholdMb.toLocaleString()} MB) —{' '}
              {allowForeign
                ? 'the queue will run beside it: every row is the fastest config that fits with that app loaded, and the report says so.'
                : 'every job will refuse (one retry each) unless that app is closed or "run beside a foreign VRAM tenant" is ticked.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// The live/last queue: state line, then one row per job.
function LiveQueueTable({ prog, running, remainingS }) {
  return (
    <div className="bg-surface-850 rounded p-3 space-y-2">
      <div className="flex items-center gap-3 text-sm">
        <span className={liveStatusClass(running, prog.state)}>
          {liveStatusIcon(running, prog.state)} queue {prog.state}
        </span>
        {remainingS != null && <span className="text-xs text-text-faint mono" title="time left on the budget">{fmtDur(remainingS)} left</span>}
        {prog.note && <span className="text-xs text-text-faint">{prog.note}</span>}
        {prog.error && <span className="text-xs text-fail">{prog.error}</span>}
        {running && <span className="text-xs text-text-faint ml-auto">candidate detail is on the Sweep page</span>}
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-text-faint text-left border-b border-surface-700">
            <th className="font-normal py-1">Profile</th>
            <th className="font-normal">Tier</th>
            <th className="font-normal">Variant</th>
            <th className="font-normal">Status</th>
            <th className="font-normal text-right">Winner</th>
            <th className="font-normal">Note</th>
          </tr>
        </thead>
        <tbody>
          {(prog.jobs || []).map((j) => (
            <tr key={j.idx} className="border-b border-surface-800">
              <td className="py-1">{j.profileName}</td>
              <td className="mono">{j.tierLabel}</td>
              <td className="mono text-text-muted">
                {j.kind === 'kv' ? 'KV q8_0' : j.kind === 'polish' ? `threads ${j.threads}` : 'base'}
              </td>
              <td className={JOB_STYLE[j.status] || ''}>{j.status}</td>
              <td className="mono text-right">
                {j.winner ? `${j.winner.k} @ ${j.winner.tokS != null ? j.winner.tokS.toFixed(1) : '?'} t/s` : '—'}
              </td>
              <td className="text-text-faint">{j.note || ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The frontier table per model (the product of a night), with its caveats.
function FrontierReport({ report, reportLabel, onApply }) {
  return (
    <div className="bg-surface-850 rounded p-3 space-y-3">
      <div className="flex items-center gap-3">
        <h3 className="text-sm">Frontier report</h3>
        {reportLabel && <span className="text-xs text-text-muted">{reportLabel}</span>}
        <span className="text-[10px] text-text-faint ml-auto" title={report.driftCaveat}>±4% cross-sweep drift</span>
      </div>
      {/* Drafting stacks on top of the offload knob (Gemma4 26B: 60 -> 71
          t/s), so a frontier measured without it understates the ceiling.
          Derived from each winner's frozen args, so old reports say it too. */}
      {report.speculationCaveat && (
        <div className="text-[11px] text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5">
          ⚠ No speculative decoding in this run — {report.speculationDetail || report.speculationCaveat}
        </div>
      )}
      {/* Ran beside a foreign VRAM tenant (2026-08-28): derived from the
          sweeps' own notes, so it appears only when it really happened. */}
      {report.foreignCaveat && (
        <div className="text-[11px] text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5" data-foreign-caveat>
          ⚠ Beside a foreign VRAM tenant — {report.foreignCaveat}
        </div>
      )}
      {report.models.map((m) => (
        <div key={m.profileId}>
          <div className="text-xs text-accent mb-1">{m.name}</div>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-text-faint text-left border-b border-surface-700">
                <th className="font-normal py-1">Context</th>
                <th className="font-normal text-right">Best tok/s</th>
                <th className="font-normal text-right">Winner</th>
                <th className="font-normal">KV cache</th>
                <th className="font-normal">Drafting</th>
                <th className="font-normal">Threads</th>
                <th className="font-normal text-right"></th>
              </tr>
            </thead>
            <tbody>
              {m.rows.map((r) => (
                <tr key={`${m.profileId}-${r.tier}`} className="border-b border-surface-800">
                  <td className="py-1 mono" title={r.note || ''}>
                    {r.tierLabel}
                    {r.besideForeign && (
                      <span className="ml-1 text-warn font-sans" title={r.note}>⚠</span>
                    )}
                  </td>
                  <td className="mono text-right">
                    {r.status === 'wont-fit' ? <span className="text-warn">won't fit</span>
                      : r.status === 'below-floor' ? <span className="text-warn" title={r.note || ''}>below {FLOOR_LABEL} floor</span>
                      : r.bestTokS != null ? r.bestTokS.toFixed(1)
                        : <span className={JOB_STYLE[r.status] || 'text-text-faint'}>{r.status}</span>}
                  </td>
                  <td className="mono text-right">{r.winner ? r.winner.k : '—'}</td>
                  <td className="text-text-muted">
                    {r.bestVariant === 'kv-q8'
                      ? <span className="text-warn" title={r.kv && r.kv.quality}>q8_0 ⚠</span>
                      : r.kv && r.kv.status === 'pruned'
                        ? <span className="text-text-faint" title={`q8_0 variant pruned: ${r.kv.note}`}>f16</span>
                        : 'f16'}
                  </td>
                  <td className="text-text-muted">
                    {r.speculation == null
                      ? <span className="text-text-faint" title="this run predates per-run arg snapshots — cannot tell">?</span>
                      : r.speculation.drafting
                        ? <span className="text-ok" title={r.speculation.label}>{r.speculation.mode}</span>
                        : <span className="text-text-faint"
                            title="measured with speculative decoding off — an MTP head or companion drafter could beat this number">off</span>}
                  </td>
                  <td className="text-text-muted mono">
                    {r.threadsRec ? `→ ${r.threadsRec.threads} (${r.threadsRec.tokS.toFixed(1)})` : (r.polishChecked ? 'kept' : '')}
                  </td>
                  <td className="text-right py-0.5">
                    {r.bestSweepId && r.status === 'done' && (
                      <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600"
                        title="Same context applies in place (undoable); a different tier saves a new profile — context is part of profile identity."
                        onClick={() => onApply(r.threadsRec ? r.threadsRec.sweepId : r.bestSweepId)}>
                        Apply
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function PastQueues({ past, viewQueueId, setViewQueueId }) {
  return (
    <div className="bg-surface-850 rounded p-3">
      <h3 className="text-xs text-text-muted mb-2">Past queues — click to view its report above</h3>
      <div className="space-y-0.5 text-xs">
        <button className={`block w-full text-left rounded px-2 py-1 ${viewQueueId == null ? 'bg-surface-800' : 'hover:bg-surface-800/50'}`}
          onClick={() => setViewQueueId(null)}>
          current / latest
        </button>
        {past.map((q) => (
          <button key={q.id}
            className={`block w-full text-left rounded px-2 py-1 ${viewQueueId === q.id ? 'bg-surface-800' : 'hover:bg-surface-800/50'}`}
            onClick={() => setViewQueueId(q.id)}>
            <span className="mono">#{q.id}</span>
            <span className="text-text-muted ml-2">{fmtTimeShort(q.createdAt)}</span>
            <span className={`ml-2 ${queueStatusClass(q.status)}`}>{q.status}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
