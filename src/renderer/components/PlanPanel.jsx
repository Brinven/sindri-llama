import React from 'react';
import { SETTINGS } from '../../main/shared/settings-keys.js';
import { OTHER_GPU_APPS } from '../../main/shared/prose.js';

const api = window.sindri;

// The plan preview: knob, wall, budget, the coarse set, the draft dimension,
// and the Start / Cancel button.
export default function PlanPanel({ selected, plan, running, draftDim, setDraftDim, liveCompanions = [], unloadCompanions, setUnloadCompanions, ctxText, setCtxText, contextMissing, onStart, onCancel, onReplan }) {
  return (
    <div className="bg-surface-850 rounded p-3 space-y-2">
      <div className="flex items-center gap-3">
        <h2 className="text-sm">{selected.name}</h2>
        {plan && plan.ok && (
          <span className="text-xs text-text-muted">
            knob <code className="mono text-text-primary">{plan.knob}</code>
            <span className={`ml-1.5 px-1.5 py-0.5 rounded text-[10px] ${plan.isMoE ? 'bg-accent/20 text-accent' : 'bg-surface-700 text-text-muted'}`}>
              {plan.isMoE ? 'MoE' : 'dense'}
            </span>
            <span className="ml-2">domain {plan.domain[0]}–{plan.domain[1]}</span>
            {plan.currentValue != null && <span className="ml-2">current {plan.currentValue}</span>}
          </span>
        )}
        <div className="ml-auto flex gap-2">
          {!running ? (
            <button
              className={`px-4 py-1.5 rounded text-sm font-medium ${plan && plan.ok && !plan.wouldRefuse ? 'bg-accent text-surface-950 hover:bg-accent-soft'
                : plan && plan.ok && plan.wouldRefuse === 'foreign-vram' ? 'bg-warn/80 text-surface-950 hover:bg-warn'
                  : 'bg-surface-700 text-text-muted'}`}
              disabled={!plan || !plan.ok || contextMissing || (!!plan.wouldRefuse && plan.wouldRefuse !== 'foreign-vram')}
              data-sweep-start={plan && plan.ok && plan.wouldRefuse === 'foreign-vram' ? 'anyway' : 'normal'}
              onClick={onStart}>
              {plan && plan.ok && plan.wouldRefuse === 'foreign-vram' ? '⚡ Sweep anyway' : '⚡ Start sweep'}
            </button>
          ) : (
            <button className="px-4 py-1.5 rounded text-sm bg-fail/80 text-surface-950 hover:bg-fail" onClick={onCancel}>
              ■ Cancel
            </button>
          )}
        </div>
      </div>

      {plan && !plan.ok && (
        <p className="text-xs text-warn">{plan.message || plan.reason}</p>
      )}
      {plan && plan.ok && (
        <>
          <p className="text-xs text-text-muted flex items-center gap-1 flex-wrap">
            {/* Context is held fixed across the sweep but dominates speed and
                VRAM — without it, two sweeps of the same profile look
                comparable when they are not. */}
            <span className="text-text-muted"
              title="The context this sweep holds fixed. Every VRAM figure and t/s result below is for THIS context — sweeps at different contexts are not comparable.">
              ctx {plan.asksContext && !running ? (
                <input type="number" min="256" step="1024" data-sweep-ctx
                  className={`w-24 bg-surface-800 rounded px-1 py-0.5 mono text-text-primary ${contextMissing ? 'ring-1 ring-warn' : ''}`}
                  value={ctxText} onChange={(e) => setCtxText(e.target.value)} onBlur={onReplan}
                  onKeyDown={(e) => e.key === 'Enter' && onReplan()} />
              ) : (
                <span className="mono text-text-primary">{plan.ctx != null && !plan.asksContext ? plan.ctx.toLocaleString() : 'not set'}</span>
              )}
            </span>
            <span className="text-text-faint">·</span>
            wall <span className="mono">{plan.wallMb.toLocaleString()}</span> MB
            ({plan.vramTotalMb.toLocaleString()} total −
            <input type="number" min="256" step="128"
              className="w-16 bg-surface-800 rounded px-1 py-0.5 mono text-text-primary"
              title="VRAM headroom under the card's total (sweep_headroom_mb). Smaller = the sweep may pick faster configs closer to the spillover cliff — and less margin when the desktop grabs VRAM."
              key={`h${plan.headroomMb}`} defaultValue={plan.headroomMb}
              onBlur={async (e) => {
                const v = Math.max(256, Number(e.target.value) || plan.headroomMb);
                await api.settings.set(SETTINGS.sweepHeadroomMb, String(v));
                onReplan();
              }} />
            headroom)
            · in use now <span className="mono">{plan.baselineNowMb != null ? plan.baselineNowMb.toLocaleString() : '?'}</span> MB
            {plan.foreignMb != null && <> · foreign ≈ <span className="mono">{plan.foreignMb.toLocaleString()}</span> MB</>}
            · budget
            <input type="number" min="3" max="64"
              className="w-12 bg-surface-800 rounded px-1 py-0.5 mono text-text-primary"
              title="Max candidates per sweep (sweep_budget). Each candidate is a full load + measured generations."
              key={`b${plan.budget}`} defaultValue={plan.budget}
              onBlur={async (e) => {
                const v = Math.max(3, Math.min(64, Number(e.target.value) || plan.budget));
                await api.settings.set(SETTINGS.sweepBudget, String(v));
                onReplan();
              }} />
            candidates
          </p>
          {plan.asksContext && !running && (
            <p className="text-xs text-text-muted bg-surface-800 rounded px-2 py-1.5" data-sweep-asks-ctx>
              This profile has no context set. llama-server would choose another one at every step, and the results could not be
              compared. The box starts at about what it would take today{plan.trainedCtx ? <>, of the <span className="mono">{plan.trainedCtx.toLocaleString()}</span> the model was trained on</> : null}.
              A smaller one leaves more of the card for layers. <span className="text-text-primary">Start saves it to the profile.</span>
            </p>
          )}
          {plan.wouldRefuse === 'foreign-vram' && (
            <p className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5" data-foreign-warn>
              ⚠ ~{plan.foreignMb.toLocaleString()} MB of VRAM is held outside Sindri (threshold {plan.thresholdMb.toLocaleString()} MB) —
              another app ({OTHER_GPU_APPS}). Close it, or{' '}<span className="font-medium">Sweep anyway</span>:
              the wall already prices it, so the effective budget is{' '}
              <span className="mono">{plan.effectiveBudgetMb != null ? plan.effectiveBudgetMb.toLocaleString() : '?'}</span> MB and the
              winner is the fastest config that fits <em>beside</em> that app. Noisy if it is actively using the GPU.
            </p>
          )}
          {plan.wouldRefuse === 'nothing-fits' && (
            <p className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5">
              No knob value is predicted to fit under the wall — the model is too large for this card at this context.
            </p>
          )}
          {(!plan.wouldRefuse || plan.wouldRefuse === 'foreign-vram') && !running && (
            <div className="text-xs text-text-muted">
              coarse plan:{' '}
              {plan.candidates.map((c) => (
                <span key={c.k} className="inline-block mr-2 mono">
                  {c.k}<span className="text-text-faint"> ({c.predictedMb != null ? `~${c.predictedMb.toLocaleString()}MB` : '?'})</span>
                </span>
              ))}
              <span className="text-text-faint">— VRAM figures are ESTIMATES; the wall is enforced on measured attributable VRAM</span>
            </div>
          )}
          {(!plan.wouldRefuse || plan.wouldRefuse === 'foreign-vram') && !running && plan.draft && (
            <DraftDimRow draft={plan.draft} draftDim={draftDim} setDraftDim={setDraftDim} />
          )}
          {(!plan.wouldRefuse || plan.wouldRefuse === 'foreign-vram') && !running && liveCompanions.length > 0 && (
            <CompanionRow companions={liveCompanions} unload={unloadCompanions} setUnload={setUnloadCompanions} />
          )}
        </>
      )}
    </div>
  );
}

// Companions ("beside others") stay loaded through a sweep and count in its
// baseline. The box takes them away for this one sweep and brings them back
// first when it ends (2026-10-17) — off by default, never remembered.
function CompanionRow({ companions, unload, setUnload }) {
  const names = companions.map((r) => r.profileName).join(', ');
  return (
    <div className="text-xs text-text-muted flex items-center gap-2 flex-wrap" data-unload-companions={unload ? 'on' : 'off'}>
      <label className="flex items-center gap-1.5"
        title="Stop the companion profiles for this sweep and restart them first when it ends. Off: they stay loaded beside every candidate and their VRAM is part of the baseline. Apps that use them get no answer while they are stopped.">
        <input type="checkbox" checked={!!unload} onChange={(e) => setUnload(e.target.checked)} />
        unload companions too
      </label>
      {unload
        ? <span className="text-warn">{names} — stopped for this sweep, restarted first when it ends</span>
        : <span className="text-text-faint">{names} stays loaded beside the sweep</span>}
    </div>
  );
}

// The draft-dimension line of the plan: the opt-out, the variants, the depth
// ladder — or why none applies.
function DraftDimRow({ draft, draftDim, setDraftDim }) {
  return (
    <div className="text-xs text-text-muted flex items-center gap-2 flex-wrap">
      <label className="flex items-center gap-1.5"
        title="After the offload winner is found, measure applicable speculative-decoding variants at its setting, then re-measure the best drafting config at each draft depth (2-6 extra candidates). The wall is re-checked — a drafter adds its own VRAM.">
        <input type="checkbox" checked={draftDim} onChange={(e) => setDraftDim(e.target.checked)}
          disabled={draft.variants.length === 0} />
        drafting variants
      </label>
      {draft.variants.length > 0 ? (
        draftDim ? (
          <>
            {draft.variants.map((v) => (
              <span key={v.label} className="mono text-accent-soft">{v.label}</span>
            ))}
            {draft.depth && (draft.depth.flag ? (
              <span className="text-text-faint"
                title="The best drafting config found is re-measured at each draft depth (--spec-draft-n-max); the depth it already ran at is skipped.">
                + depth ladder {draft.depth.ladder.join('/')} on the best drafting config
              </span>
            ) : (
              <span className="text-text-faint">depth ladder n/a — {draft.depth.skipText}</span>
            ))}
          </>
        ) : (
          <span className="text-text-faint">off for this sweep</span>
        )
      ) : (
        <span className="text-text-faint">not applicable — {draft.skipText || draft.skipReason}</span>
      )}
    </div>
  );
}
