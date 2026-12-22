import React from 'react';

// The narrow profile sidebar the History and Sweep pages share: one button per
// profile, the selected one highlighted, a MoE tag where the scan knows.
export default function ProfileList({ profiles, selectedId, onSelect, emptyText = 'no profiles yet' }) {
  return (
    <aside className="w-64 border-r border-surface-700 overflow-y-auto p-3 space-y-1">
      {profiles.map((p) => (
        <button key={p.id}
          data-profile-id={p.id} data-profile-name={p.name}
          className={`w-full text-left rounded px-2 py-1.5 text-sm truncate ${selectedId === p.id ? 'bg-surface-700' : 'hover:bg-surface-850'}`}
          onClick={() => onSelect(p.id)}>
          {p.name}
          {p.isMoE && <span className="ml-1.5 text-[10px] text-accent">MoE</span>}
        </button>
      ))}
      {profiles.length === 0 && <p className="text-xs text-text-faint p-2">{emptyText}</p>}
    </aside>
  );
}
