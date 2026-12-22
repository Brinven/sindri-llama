import React, { useEffect, useRef, useState } from 'react';

// Not following = paused: the view holds the lines it had when follow was
// turned off, so a busy server (an embedder logs a dozen lines per text) does
// not scroll or trim them away while they are being read. Scrolling up pauses
// by itself; ticking follow again catches up (2026-10-15).
export default function LogView({ lines }) {
  const [filter, setFilter] = useState('');
  const [follow, setFollow] = useState(true);
  const [frozen, setFrozen] = useState(null);
  const boxRef = useRef(null);
  const programmatic = useRef(false);

  const setFollowing = (on) => {
    setFollow(on);
    setFrozen(on ? null : lines);
  };

  useEffect(() => {
    if (follow && boxRef.current) {
      programmatic.current = true;
      boxRef.current.scrollTop = boxRef.current.scrollHeight;
    }
  }, [lines, follow]);

  const onScroll = () => {
    const el = boxRef.current;
    if (programmatic.current) { programmatic.current = false; return; }
    if (follow && el && el.scrollHeight - el.scrollTop - el.clientHeight > 40) setFollowing(false);
  };

  const shown = frozen || lines;
  const visible = filter
    ? shown.filter((l) => l.line.toLowerCase().includes(filter.toLowerCase()))
    : shown;
  // How far the live buffer has moved on since the pause, by its last line.
  const behind = frozen ? (() => {
    const last = frozen[frozen.length - 1];
    const at = last ? lines.lastIndexOf(last) : -1;
    return at < 0 ? null : lines.length - 1 - at;
  })() : 0;

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex gap-2 items-center pb-1.5">
        <input type="search" placeholder="filter…" value={filter} onChange={(e) => setFilter(e.target.value)}
          className="flex-1 bg-surface-800 rounded px-2 py-1 text-xs placeholder:text-text-faint" />
        {frozen && (
          <span className="text-[10px] text-warn whitespace-nowrap">
            paused{behind == null ? ' — the live view has moved past these lines' : behind ? ` — ${behind} new line${behind === 1 ? '' : 's'}` : ''}
          </span>
        )}
        <label className="text-xs text-text-muted flex items-center gap-1">
          <input type="checkbox" checked={follow} onChange={(e) => setFollowing(e.target.checked)} /> follow
        </label>
        <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600"
          onClick={() => navigator.clipboard.writeText(visible.map((l) => l.line).join('\n'))}>
          Copy
        </button>
      </div>
      <div ref={boxRef} onScroll={onScroll}
        className="flex-1 min-h-0 overflow-y-auto bg-surface-900 rounded p-2 mono text-[11px] leading-snug whitespace-pre-wrap">
        {visible.map((l, i) => <div key={i} className={l.stream === 'stdout' ? 'text-text-muted' : ''}>{l.line}</div>)}
        {visible.length === 0 && <div className="text-text-faint">no log output{filter ? ' matches' : ' yet'}</div>}
      </div>
    </div>
  );
}
