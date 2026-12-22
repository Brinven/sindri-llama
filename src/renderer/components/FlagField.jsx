import React from 'react';
import Toggle from './Toggle.jsx';
import { occurrencesOf, isDefaultOn } from '../../main/shared/arg-ops.js';
import { resolveMax } from '../../main/shared/overlay-bounds.js';
import { dirName } from '../../main/shared/model-names.js';
import { fmtMb } from '../format.js';

// One flag -> one control, dispatched on registry type + overlay widget hint.
// AD-3: every bounded numeric renders slider AND numeric box — users transcribe
// exact values from posted configs; a slider alone is infuriating.
//
// Values are RAW STRINGS end to end (lossless round-trip beats typed comfort);
// widgets render the string and emit strings back.

export default function FlagField({ def, entry, value, meta, modelPath, onChange, onClear, forceSuggest = false }) {
  const label = (entry && entry.label) || def.name;
  const tooltip = [(entry && entry.tooltip) || def.helpText, def.envVar ? `env: ${def.envVar}` : null]
    .filter(Boolean).join('\n');
  const isSet = value !== undefined;
  const widget = (entry && entry.widget) || defaultWidget(def);

  // One-click suggestions for file flags, instead of making the user browse:
  //   --mmproj       projector files live next to the model (overlay: mmprojSuggest)
  //   --model-draft  siblings, then the drafter other profiles of this model
  //                  family already use, then companion heads the scan knows
  //                  (2026-08-22 — a browse dialog is what picked an imatrix
  //                  calibration file as a drafter). On by default for the flag
  //                  whose alias set carries --model-draft; the overlay entry's
  //                  `draftSuggest: false` turns it off.
  const suggestKind = entry && entry.mmprojSuggest ? 'mmproj'
    : (entry && entry.draftSuggest === false) ? null
    : ((entry && entry.draftSuggest) || (def.aliases || []).includes('--model-draft')) ? 'draft'
    : null;
  // Normally only while unset (a set field is clutter-free); `forceSuggest` is
  // the page saying the current value is a blocked file — show the fix beside
  // the complaint instead of making the user clear the field to discover it.
  const wantSiblings = !!suggestKind && !!modelPath && (!isSet || forceSuggest);
  const [siblings, setSiblings] = React.useState([]);
  React.useEffect(() => {
    if (!wantSiblings) { setSiblings([]); return; }
    let alive = true;
    const fetchList = suggestKind === 'draft' ? window.sindri.models.draftCandidates : window.sindri.models.mmprojSiblings;
    fetchList(String(modelPath)).then((list) => { if (alive) setSiblings(list || []); }).catch(() => { if (alive) setSiblings([]); });
    return () => { alive = false; };
  }, [wantSiblings, suggestKind, modelPath]);
  const WHY_TAG = { sibling: 'next to model', family: 'this family', arch: 'same arch', 'on-disk': 'on disk' };

  return (
    <div className={`py-1.5 px-2 rounded ${isSet ? 'bg-surface-850' : ''}`} title={tooltip}>
      <div className="flex items-center gap-2">
        <span className={`text-xs flex-1 truncate ${isSet ? 'text-text-primary' : 'text-text-muted'}`}>
          {label}
          {entry && entry.danger && <span className="text-warn ml-1" title={entry.danger}>▲</span>}
          {entry && entry.managedBySindri && <span className="text-info ml-1" title={entry.tooltip}>⚙</span>}
        </span>
        <div className="flex items-center gap-1.5">
          <Control widget={widget} def={def} entry={entry} value={value} meta={meta} modelPath={modelPath} onChange={onChange} />
          {isSet && (
            <button className="text-text-faint hover:text-fail text-xs px-1" title="unset (use build default)"
              onClick={onClear}>✕</button>
          )}
        </div>
      </div>
      {isSet && def.defaultValue != null && String(value) !== String(def.defaultValue) && (
        <div className="text-[10px] text-text-faint mt-0.5 text-right">default: {String(def.defaultValue) || '(empty)'}</div>
      )}
      {wantSiblings && siblings.length > 0 && (
        <div className="flex flex-wrap gap-1 mt-1 justify-end items-center" data-suggest-for={def.name}>
          {isSet && <span className="text-[10px] text-text-faint mr-1">replace with:</span>}
          {siblings.map((s) => (
            <button key={s.path} data-suggest-why={s.why || 'sibling'}
              className="text-[10px] mono px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600 text-info"
              title={`${s.path}${s.sizeBytes != null ? ` (${fmtMb(s.sizeBytes)})` : ''} — ${s.detail || 'found next to the model'}`}
              onClick={() => onChange(s.path)}>
              + {s.name}
              {s.why && WHY_TAG[s.why] && <span className="text-text-faint ml-1">· {WHY_TAG[s.why]}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// A flag llama-server accepts repeatedly (overlay `repeatable: true`): one row
// per occurrence, add / remove, browse for path types. The newline chip stores
// the real character — the command line cannot type it, but the tokenizer keeps
// whitespace inside quotes and the spawn passes argv without a shell, so it
// reaches llama-server intact (DRY's default breaker set includes one).
const NEWLINE = '\n';
function RepeatList({ def, entry, value, modelPath, onChange, commonInput }) {
  const n = def.nValues || 1;
  const occ = occurrencesOf(def, value);
  const isPath = def.valueType === 'path';
  const metavars = String(def.metavar || '').split(/\s+/);
  const emit = (list) => onChange(list.length === 0 ? undefined : (n === 1 ? list.map((o) => o[0]) : list));
  const setTok = (i, j, v) => { const next = occ.map((o) => [...o]); next[i][j] = v; emit(next); };
  const remove = (i) => emit(occ.filter((_, k) => k !== i));
  const add = (o) => emit([...occ, o || Array.from({ length: n }, () => '')]);
  const browse = async (i) => {
    const picked = await window.sindri.app.pickFile({
      title: `Select file for ${def.name}`,
      defaultPath: occ[i][0] ? String(occ[i][0]) : (modelPath ? dirName(modelPath) : undefined),
      filters: [{ name: 'GGUF', extensions: ['gguf'] }, { name: 'All files', extensions: ['*'] }],
    });
    if (picked) setTok(i, 0, picked);
  };
  return (
    <div className="flex flex-col items-end gap-1" data-repeat-for={def.name}>
      {occ.map((o, i) => (
        <div key={i} className="flex items-center gap-1">
          {o.map((tok, j) => (tok === NEWLINE
            ? <span key={j} className="text-[10px] mono px-1.5 py-0.5 rounded bg-surface-700 text-text-muted" title="a literal newline character">⏎ newline</span>
            : <input key={j} type="text" className={`${commonInput} ${isPath ? 'w-56' : 'w-40'} text-left`} spellCheck={false}
                placeholder={n > 1 ? (metavars[j] || '') : (def.metavar || '')}
                value={String(tok)} onChange={(e) => setTok(i, j, e.target.value)} />))}
          {isPath && (
            <button className="text-xs px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600" title="browse for a file"
              onClick={() => browse(i)}>…</button>
          )}
          <button className="text-text-faint hover:text-fail text-xs px-1" title="remove this occurrence" onClick={() => remove(i)}>✕</button>
        </div>
      ))}
      <div className="flex items-center gap-1">
        <button className="text-[10px] px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600 text-info"
          title={`add another ${def.name} — llama-server takes this flag repeatedly`} onClick={() => add()}>+ add</button>
        {entry.newlineChip && (
          <button className="text-[10px] px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600 text-info"
            title="add a literal newline as a value" onClick={() => add([NEWLINE])}>+ newline</button>
        )}
      </div>
    </div>
  );
}

function defaultWidget(def) {
  switch (def.valueType) {
    case 'enum': return def.enumValues && def.enumValues.length <= 4 ? 'segmented' : 'dropdown';
    case 'bool': return 'toggle';
    case 'flag': return 'toggle';
    case 'int': return 'int';
    case 'float': return 'float';
    case 'path': return 'path';
    default: return 'text';
  }
}

// One component per widget (session 8, 2026-09-06; one 150-line switch
// before). Every control takes the same props, renders the same DOM it did
// as a switch case, and emits raw strings back through onChange.
const commonInput = 'bg-surface-800 rounded px-2 py-0.5 text-xs mono text-right';

function ToggleControl({ def, value, onChange }) {
  const on = value === true;
  const defaultOn = isDefaultOn(def);
  const shown = value === undefined ? defaultOn : on;
  return (
    <Toggle on={shown} unset={value === undefined}
      title={value === undefined ? `unset (default: ${def.defaultValue || 'off'})` : (on ? 'on' : 'off')}
      onClick={() => onChange(value === undefined ? !defaultOn : !on)} />
  );
}

function SegmentedControl({ def, entry, value, onChange }) {
  const opts = def.enumValues || (entry && entry.choices) || [];
  return (
    <div className="flex rounded overflow-hidden border border-surface-700">
      {opts.map((o) => (
        <button key={o}
          className={`px-2 py-0.5 text-xs mono ${String(value) === String(o) ? 'bg-accent text-surface-950' : 'bg-surface-800 text-text-muted hover:text-text-primary'}`}
          onClick={() => onChange(String(o))}>
          {o}
        </button>
      ))}
    </div>
  );
}

function DropdownControl({ def, entry, value, onChange }) {
  const opts = def.enumValues || (entry && entry.choices) || [];
  return (
    <select className="bg-surface-800 rounded px-2 py-0.5 text-xs mono"
      value={value === undefined ? '' : String(value)}
      onChange={(e) => e.target.value === '' ? onChange(undefined) : onChange(e.target.value)}>
      <option value="">(default{def.defaultValue != null ? `: ${def.defaultValue}` : ''})</option>
      {opts.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

// AD-3: slider AND numeric box, always.
function SliderControl({ widget, def, entry, value, meta, onChange }) {
  const isFloat = widget === 'slider-float';
  const min = entry && entry.min != null ? entry.min : 0;
  const max = resolveMax(entry, meta);
  const step = (entry && entry.step) || (isFloat ? 0.01 : 1);
  const numeric = value !== undefined && /^-?\d*\.?\d+$/.test(String(value)) ? Number(value) : null;
  const sliderMax = max != null ? max : (entry && entry.max != null ? entry.max : (isFloat ? 2 : 100));
  // Sentinel default below the slider's range (e.g. -np: -1 = auto): once the
  // slider has been dragged, the default is typing-only — give it a chip.
  const defNum = def.defaultValue != null ? Number(def.defaultValue) : NaN;
  const sentinel = Number.isFinite(defNum) && defNum < min;
  return (
    <div className="flex items-center gap-1.5">
      {sentinel && (
        <button
          className={`text-[10px] mono px-1.5 py-0.5 rounded ${numeric === defNum ? 'bg-accent text-surface-950' : 'bg-surface-700 hover:bg-surface-600 text-text-muted'}`}
          title={`set ${defNum} (the build default${/auto/i.test(def.helpText || '') ? ' — auto' : ''})`}
          onClick={() => onChange(String(defNum))}>
          {String(defNum)}
        </button>
      )}
      <input type="range" min={min} max={sliderMax} step={step}
        className="w-28"
        value={numeric != null ? Math.min(numeric, sliderMax) : min}
        onChange={(e) => onChange(e.target.value)} />
      <input type="text" inputMode="decimal"
        className={`${commonInput} w-20`}
        placeholder={def.defaultValue != null ? String(def.defaultValue) : ''}
        value={value === undefined ? '' : String(value)}
        onChange={(e) => e.target.value === '' ? onChange(undefined) : onChange(e.target.value)} />
      {max != null && <span className="text-[10px] text-text-faint whitespace-nowrap">/ {sliderMax.toLocaleString()}{entry && entry.softMax ? '+' : ''}</span>}
    </div>
  );
}

function Pow2Control({ def, entry, value, onChange }) {
  const choices = (entry && entry.choices) || [128, 256, 512, 1024, 2048, 4096];
  const isCustom = value !== undefined && !choices.some((c) => String(c) === String(value));
  return (
    <div className="flex items-center gap-1.5">
      <select className="bg-surface-800 rounded px-2 py-0.5 text-xs mono"
        value={isCustom ? '__custom' : (value === undefined ? '' : String(value))}
        onChange={(e) => {
          if (e.target.value === '') onChange(undefined);
          else if (e.target.value === '__custom') onChange(String(value || choices[0]));
          else onChange(e.target.value);
        }}>
        <option value="">(default{def.defaultValue != null ? `: ${def.defaultValue}` : ''})</option>
        {choices.map((c) => <option key={c} value={String(c)}>{c}</option>)}
        <option value="__custom">custom…</option>
      </select>
      {isCustom && (
        <input type="text" inputMode="numeric" className={`${commonInput} w-16`}
          value={String(value)} onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );
}

function PathControl({ def, value, modelPath, onChange }) {
  return (
    <div className="flex items-center gap-1">
      <input type="text" className={`${commonInput} w-56 text-left`} spellCheck={false}
        placeholder="path to file…"
        value={value === undefined ? '' : String(value)}
        onChange={(e) => e.target.value === '' ? onChange(undefined) : onChange(e.target.value)} />
      <button className="text-xs px-1.5 py-0.5 rounded bg-surface-700 hover:bg-surface-600"
        title="browse for a file"
        onClick={async () => {
          const picked = await window.sindri.app.pickFile({
            title: `Select file for ${def.name}`,
            // Start at the current value, else the model's folder — adjunct
            // files (mmproj etc.) live next to the model in practice.
            defaultPath: value !== undefined ? String(value)
              : (modelPath ? dirName(modelPath) : undefined),
            filters: /mmproj|model|gguf/i.test(def.name) || /FNAME/i.test(def.metavar || '')
              ? [{ name: 'GGUF', extensions: ['gguf'] }, { name: 'All files', extensions: ['*'] }]
              : [{ name: 'All files', extensions: ['*'] }],
          });
          if (picked) onChange(picked);
        }}>…</button>
    </div>
  );
}

function NumberControl({ def, value, onChange }) {
  return (
    <input type="text" inputMode="decimal" className={`${commonInput} w-24`}
      placeholder={def.defaultValue != null ? String(def.defaultValue) : ''}
      value={value === undefined ? '' : String(value)}
      onChange={(e) => e.target.value === '' ? onChange(undefined) : onChange(e.target.value)} />
  );
}

function TextControl({ def, value, onChange }) {
  return (
    <input type="text" className={`${commonInput} w-48 text-left`} spellCheck={false}
      placeholder={def.metavar || ''}
      value={value === undefined ? '' : (Array.isArray(value) ? value.join(' ') : String(value))}
      onChange={(e) => e.target.value === '' ? onChange(undefined) : onChange(e.target.value)} />
  );
}

const CONTROLS = {
  toggle: ToggleControl,
  segmented: SegmentedControl,
  dropdown: DropdownControl,
  'slider-int': SliderControl,
  'slider-float': SliderControl,
  pow2: Pow2Control,
  path: PathControl,
  int: NumberControl,
  float: NumberControl,
};

// A repeatable flag gets its list control whatever its widget; anything the
// table does not name renders as text — the same fallback the switch had.
function Control({ widget, def, entry, value, meta, modelPath, onChange }) {
  if (entry && entry.repeatable) {
    return <RepeatList def={def} entry={entry} value={value} modelPath={modelPath} onChange={onChange} commonInput={commonInput} />;
  }
  const Widget = CONTROLS[widget] || TextControl;
  return <Widget widget={widget} def={def} entry={entry} value={value} meta={meta} modelPath={modelPath} onChange={onChange} />;
}
