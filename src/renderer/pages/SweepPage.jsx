import React from 'react';
import { fmtTime, fmtMmSs, secondsBetween } from '../format.js';
import { sweepStatusClass, sweepStatusIcon, liveStatusClass, liveStatusIcon, verdictClass } from '../statusStyles.js';
import ProfileList from '../components/ProfileList.jsx';
import WinnerBanner, { NoWinnerNote } from '../components/WinnerBanner.jsx';
import PlanPanel from '../components/PlanPanel.jsx';
import CandidateTable from '../components/CandidateTable.jsx';
import useSweep from '../hooks/useSweep.js';

// v2 integrated tuning sweep (PRD §9.2, S4). Pick a profile, preview the plan
// (knob, wall, candidates — all VRAM numbers are ESTIMATES until measured),
// start, watch the live table, cancel any time. The winner is applied to the
// profile only on an explicit click (user decision 2026-07-22); Undo restores.
//
// Shape (2026-09-05): useSweep owns the state and the actions; PlanPanel,
// LivePanel and PastSweepsTable render it. One 490-line component before.
// By file since 2026-09-06 (session 9): the hook in hooks/useSweep.js, the
// plan panel and the candidate table (shared by the live and stored panels)
// in components/.

export default function SweepPage({ ctx }) {
  const s = useSweep(ctx);

  return (
    <div className="h-full flex">
      <ProfileList profiles={s.profiles} selectedId={s.selectedId} onSelect={s.setSelectedId} />

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* Plan preview */}
        {s.selected && (
          <PlanPanel selected={s.selected} plan={s.plan} running={s.running}
            draftDim={s.draftDim} setDraftDim={s.setDraftDim}
            liveCompanions={s.liveCompanions} unloadCompanions={s.unloadCompanions} setUnloadCompanions={s.setUnloadCompanions}
            ctxText={s.ctxText} setCtxText={s.setCtxText} contextMissing={s.contextMissing}
            onStart={s.start} onCancel={s.cancel} onReplan={s.replan} />
        )}

        {/* Live sweep (running, or just-finished until its stored row lands) */}
        {s.showLive && (
          <LivePanel prog={s.prog} running={s.running} isTest={s.isTest} elapsedS={s.elapsedS}
            doneSweepRow={s.doneSweepRow} onApply={s.apply} onRevert={s.revert} onApplyOverWall={s.applyOverWall} />
        )}

        {/* A sweep finished on a profile other than the selected one — point, don't sandwich */}
        {s.finishedElsewhere && (
          <p className="text-xs text-text-faint">
            Last sweep ran on <span className="text-text-muted">{s.prog.profileName}</span> — {s.prog.state}
            {s.prog.winner && <> · winner {s.prog.knob} = <span className="mono">{s.prog.winner.k}</span> @ {s.prog.winner.tokS.toFixed(1)} tok/s</>}
            {' '}— select that profile to review it
          </p>
        )}

        {/* Selected profile's sweep, from its stored row (newest, or a clicked Past row) */}
        {!s.showLive && s.viewedSweep && (
          <StoredSweepPanel sweep={s.viewedSweep} onApply={s.apply} onRevert={s.revert} onApplyOverWall={s.applyOverWall} />
        )}

        {/* Past sweeps for the selected profile — click a row to view it above */}
        {s.sweeps.length > 0 && (
          <PastSweepsTable sweeps={s.sweeps} viewedSweep={s.viewedSweep} onView={s.setViewSweepId}
            onApply={s.apply} onRevert={s.revert} />
        )}

        {!s.selected && (
          <div className="h-full flex items-center justify-center text-text-faint text-sm">
            Select a profile to plan a sweep
          </div>
        )}
      </div>
    </div>
  );
}

// The live sweep: status line, the foreign-tenant note, the candidate table,
// and the outcome (test readout, winner banner, or no winner).
function LivePanel({ prog, running, isTest, elapsedS, doneSweepRow, onApply, onRevert, onApplyOverWall }) {
  return (
    <div className="bg-surface-850 rounded p-3 space-y-2">
      {isTest && (
        <div className="text-xs text-text-faint">
          Single measurement of the profile as configured — no search, nothing pruned,
          and nothing to apply. Same measurement a sweep candidate gets: warmup
          generation discarded, the rest averaged.
        </div>
      )}
      <div className="flex items-center gap-3 text-sm">
        <span className={liveStatusClass(running, prog.state)}>
          {liveStatusIcon(running, prog.state)} {isTest ? 'test' : 'sweep'} {prog.state}
          {prog.phase && running && <span className="text-text-muted"> · {prog.phase}</span>}
        </span>
        <span className="text-xs text-text-muted">{prog.profileName} · {prog.knob}</span>
        {elapsedS != null && <span className="text-xs text-text-faint mono">{fmtMmSs(elapsedS)}</span>}
        {prog.error && <span className="text-xs text-fail">{prog.error}</span>}
        {prog.note && <span className="text-xs text-text-faint">{prog.note}</span>}
        <GenLength tokens={prog.genTokens} />
      </div>
      {/* Beside a foreign tenant (2026-08-28): every verdict below is for
          this config running BESIDE that app — the wall priced it. */}
      {prog.besideForeignMb != null && (
        <div className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1" data-foreign-note
          title="VRAM held outside Sindri while this ran (desktop included). The wall already prices it: every verdict here is for this config running beside that tenant. Numbers are noisier if that app was actively using the GPU.">
          ⚠ beside ~<span className="mono">{prog.besideForeignMb.toLocaleString()}</span> MB held outside Sindri
          {prog.wallMb != null && prog.baselineMb != null && (
            <> · effective budget <span className="mono">{(prog.wallMb - prog.baselineMb).toLocaleString()}</span> MB</>
          )}
          {' '}— results fit <em>beside</em> that app, not on an empty card
        </div>
      )}

      <CandidateTable knob={prog.knob} candidates={prog.candidates || []} winner={prog.winner}
        headroomMb={prog.headroomMb} nearMiss={prog.nearMiss}
        sweepId={prog.sweepId} onApplyOverWall={onApplyOverWall}
        appliedRunId={doneSweepRow && doneSweepRow.applied
          ? (doneSweepRow.appliedRunId != null ? doneSweepRow.appliedRunId : null) : null} />

      {prog.state === 'done' && isTest && <TestReadout prog={prog} />}

      {prog.state === 'done' && !isTest && prog.winner && (
        <WinnerBanner knob={prog.knob} winner={prog.winner} tie={prog.tie}
          applied={!!(doneSweepRow && doneSweepRow.applied)}
          appliedRunId={doneSweepRow && doneSweepRow.applied && doneSweepRow.appliedRunId != null ? doneSweepRow.appliedRunId : null}
          onApply={() => onApply(prog.sweepId)} onRevert={() => onRevert(prog.sweepId)}
          onApplyCandidate={(runId) => onApply(prog.sweepId, runId)} />
      )}
      {prog.state === 'done' && !prog.winner && <NoWinnerNote candidates={prog.candidates || []} />}
    </div>
  );
}

// A finished test's one-line answer: the measured config and its verdict.
function TestReadout({ prog }) {
  const c = (prog.candidates || [])[0];
  return (
    <div className="flex items-center gap-3 text-xs bg-surface-800 border border-surface-700 rounded px-2 py-1.5">
      {!c ? <span className="text-text-muted">no measurement recorded</span> : (
        <span className={verdictClass(c.verdict)}>
          {prog.knob} = <span className="mono">{c.k}</span>
          {c.tokS != null ? <> · <span className="mono">{c.tokS.toFixed(1)}</span> tok/s</> : ' · no throughput measured'}
          {c.attributableMb != null && <> · <span className="mono">{c.attributableMb.toLocaleString()}</span> MB attributable</>}
          {' · '}{c.verdict}
          {c.note && <span className="text-text-faint"> ({c.note})</span>}
        </span>
      )}
    </div>
  );
}

// Past sweeps for the selected profile; a click views that row above.
function PastSweepsTable({ sweeps, viewedSweep, onView, onApply, onRevert }) {
  return (
    <div className="bg-surface-850 rounded p-3">
      <h3 className="text-xs text-text-muted mb-2">Past sweeps <span className="text-text-faint">— click a row to view it above</span></h3>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-text-faint text-left border-b border-surface-700">
            <th className="font-normal py-1">Started</th>
            <th className="font-normal text-right"
                title="The context that sweep ran at, read from the args its candidates froze at spawn. Results at different contexts are not comparable.">Context</th>
            <th className="font-normal">Knob</th>
            <th className="font-normal">Status</th>
            <th className="font-normal text-right">Winner</th>
            <th className="font-normal">Note</th>
            <th className="font-normal text-right"></th>
          </tr>
        </thead>
        <tbody>
          {sweeps.map((s) => (
            <PastSweepRow key={s.id} s={s} isViewed={!!(viewedSweep && viewedSweep.id === s.id)}
              onView={onView} onApply={onApply} onRevert={onRevert} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PastSweepRow({ s, isViewed, onView, onApply, onRevert }) {
  const winner = s.results ? s.results.find((c) => s.winnerRunId && c.runId === s.winnerRunId) || null : null;
  // Name the applied config when it was NOT the winner — otherwise "applied"
  // points at the winner and is wrong.
  const appliedOther = s.appliedRunId != null && s.winnerRunId != null
    && s.appliedRunId !== s.winnerRunId;
  return (
    <tr data-sweep-id={s.id}
      className={`border-b border-surface-800 cursor-pointer ${isViewed ? 'bg-surface-800' : 'hover:bg-surface-800/50'}`}
      onClick={() => onView(s.id)}>
      <td className="py-1 mono">
        {fmtTime(s.startedAt)}
        {s.mode === 'test' && (
          <span className="ml-1.5 px-1 py-0.5 rounded bg-surface-700 text-text-muted text-[10px] font-sans"
            title="A single measurement of the profile as configured — one candidate, no search.">
            test
          </span>
        )}
      </td>
      <td className="mono text-right">{s.ctx != null ? s.ctx.toLocaleString() : '—'}</td>
      <td className="mono">{s.knob}</td>
      <td className={sweepStatusClass(s.status)}>
        {s.status}{s.applied && (
          <span className="text-accent ml-1"
            title={appliedOther
              ? 'A candidate other than the winner was applied to the profile'
              : 'Winner applied to the profile'}>
            applied{appliedOther ? '*' : ''}
          </span>
        )}
      </td>
      <td className="mono text-right">
        {winner ? `${winner.k} @ ${winner.tokS != null ? winner.tokS.toFixed(1) : '?'} t/s` : (s.winnerRunId ? `run ${s.winnerRunId}` : '—')}
      </td>
      <td className="text-text-faint">{s.note || ''}</td>
      <td className="text-right">
        {s.status === 'done' && s.winnerRunId && (
          s.applied
            ? <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600" onClick={() => onRevert(s.id)}>Undo</button>
            : <button className="px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600" onClick={() => onApply(s.id)}>Apply</button>
        )}
      </td>
    </tr>
  );
}

// A finished sweep rendered from its stored row — same table as the live view,
// with Apply/Undo driven by the row's applied state.
// The generation length behind every tok/s on the panel. Shown only when it
// is not the long-standing 128: a sweep that measures drafting runs 256, and
// its numbers are not comparable with a 128-token sweep of the same profile.
function GenLength({ tokens }) {
  if (!tokens || tokens === 128) return null;
  return (
    <span className="text-xs text-text-faint" data-gen-tokens={tokens}
      title="Each measured generation ran this many tokens. A sweep that measures a drafting config uses 256 instead of 128, so the acceptance rate is averaged over more text. Not comparable with a 128-token sweep of the same profile.">
      {tokens}-token generations
    </span>
  );
}

function StoredSweepPanel({ sweep, onApply, onRevert, onApplyOverWall }) {
  const winnerRow = sweep.results && sweep.winnerRunId
    ? sweep.results.find((c) => c.runId === sweep.winnerRunId) || null : null;
  // Only when it DIFFERS from the winner — otherwise the winner line below
  // already says it and a second banner is noise.
  const appliedRow = sweep.applied && sweep.appliedRunId != null
    && sweep.appliedRunId !== sweep.winnerRunId && sweep.results
    ? sweep.results.find((c) => c.runId === sweep.appliedRunId) || null : null;
  const durS = secondsBetween(sweep.startedAt, sweep.endedAt);
  return (
    <div className="bg-surface-850 rounded p-3 space-y-2">
      <div className="flex items-center gap-3 text-sm">
        <span className={sweepStatusClass(sweep.status)}>{sweepStatusIcon(sweep.status)} sweep {sweep.status}</span>
        <span className="text-xs text-text-muted">
          {fmtTime(sweep.startedAt)} · {sweep.knob}
        </span>
        {durS != null && <span className="text-xs text-text-faint mono">{fmtMmSs(durS)}</span>}
        {sweep.note && <span className="text-xs text-text-faint">{sweep.note}</span>}
        <GenLength tokens={sweep.genTokens} />
      </div>

      <CandidateTable knob={sweep.knob} candidates={sweep.results || []}
        winner={winnerRow ? { k: winnerRow.k, runId: winnerRow.runId } : null}
        nearMiss={sweep.nearMiss} sweepId={sweep.id} onApplyOverWall={onApplyOverWall}
        appliedRunId={sweep.applied ? (sweep.appliedRunId != null ? sweep.appliedRunId : sweep.winnerRunId) : null} />

      {appliedRow && (
        <div className="flex items-center gap-2 text-xs bg-accent/10 border border-accent/30 rounded px-2 py-1.5 text-accent">
          <span>
            applied to the profile: {sweep.knob} = <span className="mono">{appliedRow.k}</span>
            {appliedRow.tokS != null && <> at <span className="mono">{appliedRow.tokS.toFixed(1)}</span> tok/s</>}
            {appliedRow.verdict === 'over-wall' && (
              <span className="text-warn"> · over the wall{appliedRow.overByMb != null ? ` by ${appliedRow.overByMb.toLocaleString()} MB` : ''}, chosen deliberately</span>
            )}
            {' — not the winner below.'}
          </span>
        </div>
      )}

      {sweep.status === 'done' && sweep.winnerRunId && (
        <WinnerBanner knob={sweep.knob} winner={winnerRow} winnerRunId={sweep.winnerRunId} tie={sweep.tie}
          applied={sweep.applied} appliedRunId={sweep.applied && sweep.appliedRunId != null ? sweep.appliedRunId : null}
          onApply={() => onApply(sweep.id)} onRevert={() => onRevert(sweep.id)}
          onApplyCandidate={(runId) => onApply(sweep.id, runId)} />
      )}
      {sweep.status === 'done' && !sweep.winnerRunId && <NoWinnerNote candidates={sweep.results || []} />}
    </div>
  );
}
