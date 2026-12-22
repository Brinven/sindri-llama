import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { findUiConfigDef, readSystemMessage, withSystemMessage } from '../../main/shared/webui-config.js';

const api = window.sindri;

// System prompt for the BUILT-IN WEB UI — and, since 3.3.1, for proxy requests
// that send none of their own (proxy.js withProfileSystemPrompt, reading the
// same systemMessage key). llama-server has no server-side system
// prompt flag (verified b10068 + b8508, 2026-07-19); the webui's system message is
// client-side and, with ephemeral ports, resets every launch (new port = new
// browser origin = fresh settings). The supported mechanism is --webui-config
// '{"systemMessage":"…"}', which the server exposes at /props as
// ui_settings.systemMessage and the webui applies to new chats (live-verified).
// This field is sugar over that flag: it edits the systemMessage key inside the
// JSON, preserving any other keys. Resolved via the registry's alias sets —
// canonical name differs across builds (--ui-config vs --webui-config) and older
// builds may lack the flag entirely, in which case the field does not render.
export function SystemPromptField({ flags, args, setArg }) {
  const def = useMemo(() => findUiConfigDef(flags), [flags]);
  if (!def) return null;

  // The JSON surgery (parse, patch systemMessage, keep other keys, re-emit
  // valid JSON) is shared/webui-config.js — llama.cpp semantics, not JSX.
  const raw = args[def.name];
  const { text, invalid } = readSystemMessage(raw);
  const setText = (t) => setArg(def.name, withSystemMessage(raw, t));

  return (
    <div className="bg-surface-850 rounded p-3">
      <div className="flex items-center gap-2 mb-1.5">
        <span className="text-xs text-text-muted">System prompt</span>
        <span className="text-[10px] text-text-faint"
          title={`Seeded at launch via ${def.name}. Through the proxy (port 4610) a /v1/chat/completions or /v1/messages request that carries no system message gets this one; a request with its own keeps it. Changes take effect at the next launch.`}>
          built-in web UI, and apps calling through the proxy that send no system prompt of their own · applies from the next launch
        </span>
      </div>
      {invalid ? (
        <div className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-1.5">
          {def.name} contains JSON Sindri can't parse — fix it in the raw field or the arg string, then this box takes over.
        </div>
      ) : (
        <textarea
          className="w-full bg-surface-800 rounded px-2 py-1.5 text-xs resize-y"
          rows={3} spellCheck={false}
          placeholder="e.g. You are a creative writing partner. Vary tone, theme, and structure between drafts."
          value={text}
          onChange={(e) => setText(e.target.value)} />
      )}
    </div>
  );
}

// Chat template panel (H0). The model's own template is a config surface that
// used to be invisible: some Gemma 4 merges hardcode
// `enable_thinking = true` on line 1, which makes --reasoning a dead control and
// sends the model into an unclosed thinking channel it never exits (597 script
// lines against a 225-word budget, measured 2026-08-02). This panel names that
// and offers the one-click cure. Flags resolve through the registry's alias
// sets — a build without them simply renders less, never a broken page.
export default function ChatTemplateField({ flags, args, setArg, profileId, buildId }) {
  const [desc, setDesc] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const byAlias = useCallback(
    (alias) => flags.find((f) => (f.aliases || []).includes(alias)) || null, [flags]);
  const tmplDef = byAlias('--chat-template-file');
  const modelPath = args['--model'] ? String(args['--model']) : null;
  const tmplValue = args[tmplDef ? tmplDef.name : '--chat-template-file'];

  useEffect(() => {
    if (!tmplDef || !modelPath) { setDesc(null); return; }
    let alive = true;
    api.chatTemplate.describe({ profileId: profileId || null, modelPath, args, buildId: buildId || null })
      .then((d) => { if (alive) setDesc(d && d.ok ? d : null); })
      .catch(() => { if (alive) setDesc(null); });
    return () => { alive = false; };
    // args identity changes on every keystroke; the template only depends on
    // the model and the override flag's value (tmplValue).
    // eslint-disable-next-line react-hooks/exhaustive-deps -- args, tmplDef: deliberate, see above
  }, [modelPath, tmplValue, profileId, buildId]);

  if (!tmplDef || !modelPath) return null;

  const dead = desc && desc.embeddedAnalysis && desc.embeddedAnalysis.deadKnob;
  // Which template and which flags the preset sets is decided in main
  // (chat-template.js scriptPreset, resolved against this build's registry).
  const preset = (desc && desc.preset) || null;
  const pick = preset ? preset.template : null;
  const effective = desc && (desc.isOverridden ? desc.overrideText : desc.embedded);

  const applyTemplate = () => { if (pick) setArg(tmplDef.name, pick.path); };
  // The measured cure, as one action: apply main's patch. Nothing here is
  // applied without the click.
  const applyPreset = () => {
    if (pick) setArg(tmplDef.name, pick.path);
    for (const p of (preset ? preset.patch : [])) {
      if (p.onlyIfUnset && args[p.name] !== undefined) continue;
      setArg(p.name, p.value);
    }
  };
  const clearOverride = () => setArg(tmplDef.name, undefined);

  return (
    <div className="bg-surface-850 rounded p-3">
      <div className="flex items-center gap-2 mb-1.5">
        <span className="text-xs text-text-muted">Chat template</span>
        <span className="text-[10px] text-text-faint">
          how your messages are turned into the prompt the model actually sees
        </span>
        {desc && desc.isOverridden && (
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-accent/15 text-accent">overridden</span>
        )}
      </div>

      {desc && desc.overrideMissing && (
        <div className="text-xs text-fail bg-fail/10 border border-fail/30 rounded px-2 py-1.5 mb-2">
          {tmplDef.name} points at a file that isn't there — llama-server will exit at startup.
        </div>
      )}

      {dead && !desc.isOverridden && (
        <div className="text-xs text-warn bg-warn/10 border border-warn/30 rounded px-2 py-2 mb-2 space-y-1.5">
          <div>
            This model's own template sets <code>{dead.name} = {String(dead.value)}</code> as a
            constant (line {dead.line}) and then branches on it — so{' '}
            <code>--reasoning</code> and{' '}
            <code>--reasoning-budget</code> <strong>cannot take effect</strong>. llama-server will
            report the state you asked for and render the opposite.
          </div>
          {/* Measured on Gemma 4 merges, and said of no other family (3.5.5). */}
          {desc.architecture === 'gemma4' ? (
            <div className="text-text-muted">
              On the gemma-4 thinking merges this makes the model reason inside its answer and never
              end its turn, so it generates until it hits max_tokens — the runaway-script failure.
              {!pick && (
                <>
                  {' '}Google publishes a current template as <code>chat_template.jinja</code> in its own
                  repository (huggingface.co/google/gemma-4-26B-A4B-it): save the file and pick it
                  for <code>{tmplDef.name}</code>.
                </>
              )}
            </div>
          ) : (
            <div className="text-text-muted">
              If that matters here, point <code>{tmplDef.name}</code> at a template written for this
              model: the model it was made from usually has one. Another family's template would
              speak to it in markers it was never taught.
            </div>
          )}
          {pick && (
            <div className="flex flex-wrap gap-2 pt-0.5">
              <button className="text-xs px-2 py-1 rounded bg-accent text-surface-950 font-medium hover:bg-accent-soft" onClick={applyPreset} disabled={busy}>
                Apply script preset
              </button>
              <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={applyTemplate} disabled={busy}>
                Swap template only
              </button>
            </div>
          )}
          {pick && (
            <div className="text-[10px] text-text-faint">
              Preset = {pick.name}{preset.patch.map((p) => ` + ${p.name}${p.value === true ? '' : ` ${p.value}`}`).join('')}.
              {preset.patch.filter((p) => p.note).map((p) => ` ${p.note}`).join('')}
              {preset.missing.length ? ` (not in this build: ${preset.missing.join(', ')})` : ''}
            </div>
          )}
        </div>
      )}

      {desc && !dead && !desc.isOverridden && desc.embedded && (
        <div className="text-[11px] text-text-faint mb-1.5">
          The model's embedded template respects the server's reasoning flag. Nothing to fix.
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={() => setOpen((v) => !v)} disabled={!effective}>
          {open ? 'Hide' : 'View'} template{desc && desc.isOverridden ? ' (override)' : ''}
        </button>
        {desc && desc.isOverridden && (
          <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={clearOverride}>Revert to the model's own</button>
        )}
        {!desc?.isOverridden && pick && !dead && (
          <button className="text-xs px-2 py-1 rounded bg-surface-700 hover:bg-surface-600" onClick={applyTemplate}>Use {pick.name}</button>
        )}
        {desc && desc.effectiveAnalysis && desc.effectiveAnalysis.thinkMarkers.length > 0 && (
          <span className="text-[10px] text-text-faint">
            emits {desc.effectiveAnalysis.thinkMarkers.slice(0, 3).join(' ')}
          </span>
        )}
      </div>

      {open && effective && (
        <textarea
          className="w-full bg-surface-800 rounded px-2 py-1.5 text-[11px] font-mono resize-y mt-2"
          rows={12} spellCheck={false} readOnly={!profileId}
          value={effective}
          onChange={async (e) => {
            if (!profileId) return;
            const text = e.target.value;
            setDesc((d) => (d ? { ...d, overrideText: text, isOverridden: true } : d));
            setBusy(true);
            const r = await api.chatTemplate.save(profileId, text);
            setBusy(false);
            if (r && r.ok) setArg(tmplDef.name, r.path);
          }} />
      )}
      {open && effective && !profileId && (
        <div className="text-[10px] text-text-faint mt-1">Save the profile to edit this template.</div>
      )}
    </div>
  );
}

// --- the editor ----------------------------------------------------------------------
// ProfileEditor = useProfileDraft (the profile being edited and the four IPCs
// that follow every change) + EditorToolbar + ModelRow + FlagGroups + the
// findings column (2026-09-05; one 480-line component before).
