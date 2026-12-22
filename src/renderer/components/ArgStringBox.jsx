import React, { useEffect, useState } from 'react';

// The signature feature's mouth (AD-4): paste a raw command line here and the
// form populates; edit the form and this regenerates live. Both directions,
// losslessly. An edit not yet parsed is reported up (onPending) so saving
// the profile cannot drop it silently; appliedAt changes when save parsed it.
export default function ArgStringBox({ generated, onParse, onPending, appliedAt }) {
  const [text, setText] = useState(generated || '');
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!dirty) setText(generated || '');
  }, [generated, dirty]);

  useEffect(() => {
    if (!onPending) return undefined;
    onPending(dirty ? text : null);
    return () => onPending(null);
  }, [dirty, text, onPending]);
  useEffect(() => { if (appliedAt) setDirty(false); }, [appliedAt]);

  const apply = () => {
    onParse(text);
    setDirty(false);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs text-text-muted">Command line — paste or edit, both directions are lossless</span>
        <div className="flex gap-2">
          <button className="text-xs px-2 py-0.5 rounded bg-surface-700 hover:bg-surface-600"
            onClick={() => navigator.clipboard.writeText(text)}>Copy</button>
          {dirty && (
            <button className="text-xs px-2 py-0.5 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft"
              onClick={apply}>Parse → form</button>
          )}
        </div>
      </div>
      <textarea
        className="w-full h-24 bg-surface-900 border border-surface-700 rounded p-2 mono text-xs leading-relaxed resize-y focus:border-accent/60 outline-none"
        spellCheck={false}
        placeholder="llama-server -m model.gguf -ngl 99 --n-cpu-moe 24 -c 170000 ..."
        value={text}
        onChange={(e) => { setText(e.target.value); setDirty(true); }}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) apply(); }}
      />
      {dirty && <div className="text-[10px] text-text-faint">Ctrl+Enter to parse into the form</div>}
    </div>
  );
}
