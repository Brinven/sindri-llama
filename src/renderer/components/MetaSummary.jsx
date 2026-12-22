import React from 'react';
import { fmtGb } from '../format.js';

// One GGUF metadata summary row. `detail` adds the editor's extras (experts
// used, the MTP head, "on disk"); the picker shows the compact form.
export default function MetaSummary({ meta, detail = false, className = '' }) {
  if (!meta) return null;
  return (
    <div className={`flex gap-3 ${className}`}>
      <span>{meta.numLayers} layers</span>
      {meta.isMoE && (
        <span className="text-accent-soft">
          {detail ? `MoE: ${meta.expertCount} experts, ${meta.expertUsedCount} used` : `${meta.expertCount} experts`}
        </span>
      )}
      {detail
        ? (meta.trainedCtx ? <span>trained ctx {meta.trainedCtx.toLocaleString()}</span> : null)
        : null}
      {meta.quantName && <span>{meta.quantName}</span>}
      {!detail && meta.trainedCtx ? <span>ctx {meta.trainedCtx.toLocaleString()}</span> : null}
      {!detail && meta.shardCount > 1 && <span>{meta.shardCount} shards</span>}
      {detail && meta.hasMtp && (
        <span className="text-accent-soft"
          title="This model carries its own multi-token-prediction head, so --spec-type draft-mtp needs no separate draft model.">
          MTP head ({meta.nextnPredictLayers})
        </span>
      )}
      {meta.sizeBytes != null && <span>{fmtGb(meta.sizeBytes)}{detail ? ' on disk' : ''}</span>}
    </div>
  );
}
