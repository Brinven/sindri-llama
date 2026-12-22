import React from 'react';

// The one switch control. `on` is what it shows; `unset` dims it (a flag the
// profile does not carry, showing the build default). Carries the ARIA
// switch role so the state is readable, not just visible.
export default function Toggle({ on, unset = false, title, onClick, ...rest }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!!on}
      className={`w-9 h-5 rounded-full relative transition-colors ${on ? 'bg-accent' : 'bg-surface-700'} ${unset ? 'opacity-40' : ''}`}
      title={title}
      onClick={onClick}
      {...rest}>
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-surface-950 transition-all ${on ? 'left-[18px]' : 'left-0.5'}`} />
    </button>
  );
}
