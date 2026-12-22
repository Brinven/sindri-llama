import React from 'react';

const CAND_STATE_STYLE = {
  pending: 'text-text-faint', skipped: 'text-text-faint line-through',
  spawning: 'text-warn', loading: 'text-warn', warmup: 'text-accent', measuring: 'text-accent',
  done: 'text-text-muted',
};
const VERDICT_STYLE = {
  ok: 'text-ok', 'over-wall': 'text-warn', collapsed: 'text-fail', failed: 'text-fail',
  'no-spec': 'text-warn', // draft variant with no proof speculation ran (§9.5 SD-3)
};

// Shared candidate table — the live view and stored rows carry the same shape
// (result_json is written from progressPayload().candidates verbatim).
// Winner match prefers runId (exact) and falls back to k.
// The near miss (a candidate rejected by a hair that was materially faster
// than anything that fit — sweep 270, 2026-08-21) and each row's overByMb /
// marginal are judged in MAIN (sweep.js nearMissOf / marginOf) for the live
// payload and for stored rows alike; this table only renders them. Until
// 2026-09-05 it re-derived them with its own 51 MB band and 1.02 tie.
export default function CandidateTable({ knob, candidates, winner, headroomMb, nearMiss, sweepId, onApplyOverWall, appliedRunId }) {
  if (!candidates.length) return null;
  const isWinner = (c) => !!winner && (winner.runId != null && c.runId != null
    ? c.runId === winner.runId : c.k === winner.k);
  const hasVariants = candidates.some((c) => c.variant);
  return (
    <>
    {nearMiss && (
      <div className="mb-2 rounded bg-warn/10 border border-warn/30 px-2 py-1.5 text-xs text-warn">
        <span className="font-medium">Near miss:</span>{' '}
        {knob} = <span className="mono">{nearMiss.k}</span> measured{' '}
        <span className="mono">{nearMiss.tokS.toFixed(1)}</span> tok/s
        {' — '}<span className="mono">{nearMiss.gainPct.toFixed(0)}%</span> faster than the best config that fit
        {' — '}and missed the wall by only <span className="mono">{nearMiss.overByMb.toLocaleString()}</span> MB.
        <div className="text-text-muted mt-0.5">
          It was rejected, and the wall is deliberately a hard line. But the foreign-VRAM
          baseline it is measured against moves by more than this between runs, so a miss
          this small is not evidence the config does not fit. Lowering the sweep headroom
          by ≥{nearMiss.overByMb.toLocaleString()} MB
          {headroomMb ? <> (<span className="mono">{headroomMb.toLocaleString()}</span> → <span className="mono">{(Math.floor((headroomMb - nearMiss.overByMb) / 10) * 10).toLocaleString()}</span>)</> : null}
          {' '}would admit it — at the cost of that much margin against the spillover cliff.
        </div>
        {onApplyOverWall && sweepId != null && nearMiss.runId != null && (
          <button className="mt-1.5 px-2 py-1 rounded bg-warn/20 hover:bg-warn/30 text-warn text-xs font-medium"
            title="Write this candidate's exact config into the profile, wall notwithstanding. Same undo as any other apply."
            onClick={() => onApplyOverWall(sweepId, nearMiss, knob)}>
            Use this anyway — apply {knob} = {nearMiss.k}
          </button>
        )}
      </div>
    )}
    <table className="w-full text-xs">
      <thead>
        <tr className="text-text-faint text-left border-b border-surface-700">
          <th className="font-normal py-1.5">{knob}</th>
          {hasVariants && <th className="font-normal" title="speculative-decoding variant measured at the winner's setting (§9.5); acceptance is measured on the benchmark prompt — real workloads may differ. 'confirmation' is a finalist's second launch: its reading folds into that finalist's mean.">Variant</th>}
          <th className="font-normal">State</th>
          <th className="font-normal text-right" title="estimator prediction — an ESTIMATE">Est. MB</th>
          <th className="font-normal text-right" title="first generation is JIT warmup — shown struck through, excluded from the score">Gens (tok/s)</th>
          <th className="font-normal text-right">tok/s</th>
          <th className="font-normal text-right" title="llama-server's own device allocation (from its logs) plus the foreign VRAM measured before the sweep. THIS is what the wall gates on.">Attributable</th>
          <th className="font-normal text-right" title="peak nvidia-smi device usage while this candidate was resident. Evidence, not the gate: near the card's ceiling this saturates, because Windows evicts the desktop under pressure and the driver reserves opaquely.">VRAM peak</th>
          <th className="font-normal text-right" title="llama-server's own allocation, from its logs">VRAM actual</th>
          <th className="font-normal pl-3">Verdict</th>
        </tr>
      </thead>
      <tbody>
        {candidates.map((c) => {
          const win = isWinner(c);
          return (
            <tr key={`${c.order}-${c.k}`} data-cand-k={c.k} data-cand-run={c.runId == null ? '' : c.runId}
              className={`border-b border-surface-800 ${win ? 'bg-ok/10' : ''}`}>
              <td className="py-1.5 mono">
                {c.k}
                {win && <span className="text-ok ml-1.5" title="Fastest candidate that fit under the wall">★</span>}
                {/* The applied config is not always the winner (schema v10), and
                    the star alone made it look as though it were. */}
                {appliedRunId != null && c.runId === appliedRunId && (
                  <span className="ml-1.5 px-1 py-0.5 rounded bg-accent/20 text-accent text-[10px] font-sans"
                    title="This is the config currently written into the profile">
                    applied
                  </span>
                )}
              </td>
              {hasVariants && (
                <td className="mono text-accent-soft" title={c.note || undefined}>
                  {c.variant || <span className="text-text-faint">—</span>}
                  {c.draftAccept && c.draftAccept.rate != null && (
                    <span className="text-text-faint ml-1" title="draft acceptance on the benchmark prompt — workload-dependent">
                      {(c.draftAccept.rate * 100).toFixed(0)}% acc
                    </span>
                  )}
                </td>
              )}
              <td className={CAND_STATE_STYLE[c.state] || ''}>{c.state}</td>
              <td className="mono text-right text-text-faint">{c.predictedMb != null ? `~${c.predictedMb.toLocaleString()}` : '—'}</td>
              <td className="mono text-right">
                {(c.gens || []).length
                  ? c.gens.map((g, i) => (
                    <span key={i} className={i === 0 ? 'line-through text-text-faint' : ''}>
                      {i > 0 && ' / '}{g.toFixed(1)}
                    </span>
                  ))
                  : '—'}
              </td>
              <td className="mono text-right"
                title={Array.isArray(c.readings) && c.readings.length > 1
                  ? `mean of ${c.readings.length} launches: ${c.readings.map((r) => r.toFixed(1)).join(' / ')} — the confirmation round relaunched every finalist inside the noise band`
                  : undefined}>
                {c.tokS != null ? c.tokS.toFixed(1) : '—'}
                {Array.isArray(c.readings) && c.readings.length > 1 && <span className="text-text-faint ml-0.5">×{c.readings.length}</span>}
              </td>
              <td className="mono text-right">{c.attributableMb != null ? c.attributableMb.toLocaleString() : '—'}</td>
              <td className="mono text-right text-text-faint">{c.vramPeakMb != null ? c.vramPeakMb.toLocaleString() : '—'}</td>
              <td className="mono text-right">{c.vramActualMb != null ? c.vramActualMb.toLocaleString() : '—'}</td>
              <td className={`pl-3 ${VERDICT_STYLE[c.verdict] || 'text-text-faint'}`}>
                {c.verdict || (c.state === 'skipped' ? 'pruned' : '')}
                {c.verdict === 'over-wall' && c.overByMb != null && (
                  <span className={c.marginal ? 'ml-1 mono font-medium' : 'ml-1 mono text-text-faint'}
                    title={c.marginal
                      ? 'A near miss — smaller than the run-to-run movement in the foreign-VRAM baseline this is measured against. Lower the headroom to admit it.'
                      : 'How far over the wall this candidate landed.'}>
                    +{c.overByMb.toLocaleString()} MB
                  </span>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
    </>
  );
}
