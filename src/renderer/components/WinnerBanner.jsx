import React from 'react';

// The "winner: knob = k at N tok/s" strip with Apply / Undo, shared by the live
// sweep panel and the stored-sweep panel. `winner` is a candidate-shaped
// object ({k, tokS, vramPeakMb, variant, draftAccept, readings}); `winnerRunId`
// covers a stored row whose candidate list no longer resolves.
// `tie` (2026-09-07) is what sweep.js tieOf judged: the contenders the winner
// could not be told apart from inside the noise band, with their readings,
// and which one the headroom rule chose. Each other contender applies through
// the same apply(sweepId, runId) the near miss uses.
export default function WinnerBanner({
  knob, winner, winnerRunId = null, applied, onApply, onRevert,
  tie = null, onApplyCandidate = null, appliedRunId = null,
}) {
  const twoLaunches = (r) => Array.isArray(r) && r.length > 1;
  return (
    <div className="text-xs bg-ok/10 border border-ok/30 rounded px-2 py-1.5 space-y-1">
      <div className="flex items-center gap-3">
        <span className="text-ok">
          {winner ? (
            <>
              winner: {knob} = <span className="mono">{winner.k}</span>
              {winner.tokS != null && <> at {winner.tokS.toFixed(1)} tok/s</>}
              {twoLaunches(winner.readings) && (
                <span className="text-text-muted" title="the mean of two launches — the confirmation round relaunched every finalist inside the noise band">
                  {' '}({winner.readings.map((r) => r.toFixed(1)).join(' / ')})
                </span>
              )}
              {winner.vramPeakMb != null && <> ({winner.vramPeakMb.toLocaleString()} MB peak)</>}
              {winner.variant && (
                <span className="text-accent-soft"> · {winner.variant}
                  {winner.draftAccept && winner.draftAccept.rate != null &&
                    <> ({(winner.draftAccept.rate * 100).toFixed(0)}% accepted on the benchmark prompt — workload-dependent)</>}
                </span>
              )}
            </>
          ) : (
            <>winner: run {winnerRunId}</>
          )}
        </span>
        {applied ? (
          <button className="ml-auto px-3 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={onRevert}>
            Undo apply
          </button>
        ) : (
          <button className="ml-auto px-3 py-1 rounded bg-ok/80 text-surface-950 font-medium hover:bg-ok" onClick={onApply}>
            Apply to profile
          </button>
        )}
      </div>
      {tie && tie.contenders && tie.contenders.length > 1 && (
        <div className="text-text-muted flex flex-wrap items-center gap-x-3 gap-y-1" data-tie>
          <span title="How far a same-config relaunch moves, measured over the run history on 2026-09-07: 4% without a drafter, 7% with one, less once a candidate is confirmed by a second launch. Candidates inside the band cannot be told apart by one sweep; the one with the most headroom is chosen.">
            ≈ tied within the <span className="mono">{tie.bandPct}%</span> noise band:
          </span>
          {tie.contenders.map((c) => {
            const chosen = c.k === tie.chosenK && c.runId === tie.chosenRunId;
            const isApplied = appliedRunId != null && c.runId === appliedRunId;
            return (
              <span key={`${c.k}-${c.runId}`} className={chosen ? 'text-ok' : ''} data-tie-k={c.k}>
                {knob} = <span className="mono">{c.k}</span>
                {c.variant ? <span className="text-accent-soft"> · {c.variant}</span> : null}
                {' '}<span className="mono">{c.tokS != null ? c.tokS.toFixed(1) : '?'}</span>
                {twoLaunches(c.readings) && (
                  <span className="text-text-faint" title="two launches, the mean shown"> ({c.readings.map((r) => r.toFixed(1)).join(' / ')})</span>
                )}
                {chosen
                  ? <span className="text-text-faint"> — chosen for headroom</span>
                  : (onApplyCandidate && c.runId != null && (
                    <button className="ml-1.5 px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600 text-text"
                      title="Write this candidate's exact config into the profile instead of the winner's. Same undo as any other apply."
                      onClick={() => onApplyCandidate(c.runId)}>
                      {isApplied ? 'applied' : `apply ${c.k} instead`}
                    </button>
                  ))}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

// The sibling line for a finished sweep that found no winner. "Nothing under
// the wall" is only true when something was measured over it: a sweep whose
// every candidate FAILED (2026-10-07: an embedding model answering HTTP 500 to
// each benchmark request, 826–959 MB on a 15 GB wall) used to say the wall.
export function NoWinnerNote({ candidates = [] }) {
  const ran = candidates.filter((c) => c.state === 'done' && c.kind !== 'confirm');
  const overWall = ran.some((c) => c.verdict === 'over-wall' || c.verdict === 'collapsed');
  const failed = ran.filter((c) => c.verdict === 'failed');
  if (!overWall && failed.length) {
    const why = (failed.find((c) => c.note) || {}).note;
    return (
      <p className="text-xs text-warn">
        no candidate could be measured — {failed.length === ran.length ? 'every one' : `${failed.length} of ${ran.length}`} failed
        {why ? <> (<span className="mono">{why}</span>)</> : null}. This is not the VRAM wall — nothing to apply
      </p>
    );
  }
  return <p className="text-xs text-warn">no feasible candidate stayed under the wall — nothing to apply</p>;
}
