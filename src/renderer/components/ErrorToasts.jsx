import React, { useEffect, useState } from 'react';
import { subscribe } from '../errorBus.js';

// The visible end of errorBus: a bottom-right stack of failures nobody
// handled. Persistent until dismissed (what fails in an overnight queue is
// read the next morning, not the moment it happened), deduplicated by
// source + message with a count so a polling call that fails every second
// is one card, not sixty.
const MAX_SHOWN = 6;

export default function ErrorToasts() {
  const [items, setItems] = useState([]);

  useEffect(() => subscribe((e) => {
    setItems((prev) => {
      const same = prev.find((x) => x.source === e.source && x.message === e.message);
      if (same) return prev.map((x) => (x === same ? { ...x, count: x.count + 1, at: e.at } : x));
      return [{ ...e, count: 1 }, ...prev].slice(0, MAX_SHOWN);
    });
  }), []);

  if (!items.length) return null;
  const dismiss = (id) => setItems((prev) => prev.filter((x) => x.id !== id));

  return (
    <div className="fixed bottom-3 right-3 z-50 w-[26rem] max-w-[90vw] space-y-2" data-error-toasts>
      {items.map((e) => (
        <div key={e.id} data-error-toast data-toast-level={e.level || 'error'}
          className={`bg-surface-900 border rounded p-2.5 text-xs shadow-lg ${e.level === 'info' ? 'border-info/50' : 'border-fail/50'}`}>
          <div className="flex items-start gap-2">
            <span className={`font-medium shrink-0 mono ${e.level === 'info' ? 'text-info' : 'text-fail'}`}>{e.source}</span>
            <span className="flex-1 text-text-primary break-words">{e.message}</span>
            {e.count > 1 && <span className="text-text-faint mono shrink-0">×{e.count}</span>}
            <button className="text-text-faint hover:text-text-primary shrink-0" title="dismiss"
              onClick={() => dismiss(e.id)}>✕</button>
          </div>
          <div className="text-[10px] text-text-faint mt-1">
            {new Date(e.at).toLocaleTimeString()}
            {e.level === 'info'
              ? ' · notice'
              : ` · unhandled failure — whatever this belonged to did not complete${e.source.startsWith('main:') ? '; details in logs/main-errors.log' : ''}`}
          </div>
        </div>
      ))}
      {items.length > 1 && (
        <button className="w-full text-[10px] text-text-faint hover:text-text-primary text-right pr-1"
          onClick={() => setItems([])}>
          dismiss all
        </button>
      )}
    </div>
  );
}
