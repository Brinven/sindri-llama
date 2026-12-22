import { useCallback, useEffect, useRef, useState } from 'react';
import { setArg as sharedSetArg, removeUnrecognized as sharedRemoveUnrecognized } from '../../main/shared/arg-ops.js';
import { nameFromModelPath } from '../../main/shared/model-names.js';
import { draftSnapshot } from '../../main/shared/draft-guard.js';

const api = window.sindri;

// The draft: name, args and their bookkeeping, the per-change regen chain
// (arg string / diff / validation / estimate / meta), the profile-level
// toggles, and save. `nameTouched` is a ref, not state: it must not re-run
// the auto-name effect, only gate it.
export default function useProfileDraft({ profileId, buildId, onSaved }) {
  const [name, setName] = useState('');
  const [parsed, setParsed] = useState({ args: {}, boolAliases: {}, order: null, unrecognized: [] });
  const [generated, setGenerated] = useState('');
  const [diff, setDiff] = useState([]);
  const [findings, setFindings] = useState([]);
  const [estimate, setEstimate] = useState(null);
  const [meta, setMeta] = useState(null);
  const [restartOnCrash, setRestartOnCrash] = useState(false);
  // New profiles default to proxy ON (2026-08-27): the tick is easy to forget, and an
  // un-routed profile is invisible to every client, as if the model were not there.
  // Existing profiles still load their saved flag below.
  const [proxyEnabled, setProxyEnabled] = useState(true);
  const [proxyRoute, setProxyRoute] = useState('');
  const [proxyPinned, setProxyPinned] = useState(false);
  const [companion, setCompanion] = useState(false);
  const [buildMismatch, setBuildMismatch] = useState(null);
  const [saveState, setSaveState] = useState('idle');
  const [loadoutNote, setLoadoutNote] = useState(null);
  const debounceRef = useRef(null);
  // Text typed into the command-line box and not yet parsed into the form.
  // Save used to drop it without a word, so a typed flag never reached the
  // command line (2026-10-15). appliedAt tells the box that save
  // parsed it in, so the box can follow the form again.
  const pendingArgText = useRef(null);
  const setPendingArgText = useCallback((t) => { pendingArgText.current = t; }, []);
  const [argsAppliedAt, setArgsAppliedAt] = useState(0);
  // Once the user types a name, stop suggesting one. A ref, not state: this must
  // not re-run the auto-name effect, only gate it.
  const nameTouched = useRef(false);
  // Typing is the one touch that comes from the user rather than from a load.
  const typeName = (v) => { nameTouched.current = true; setName(v); };

  // Unsaved work (3.5.2, review B2). `baseline` is the draft as it was loaded
  // or last saved — null until the load lands, when there is nothing to lose
  // yet. The page asks isDirty() before it lets the editor go. Text typed into
  // the command-line box and not yet parsed counts: a switch drops it the same.
  const baseline = useRef(null);
  const latest = useRef(null);
  useEffect(() => {
    latest.current = draftSnapshot({ name, parsed, restartOnCrash, proxyEnabled, proxyRoute, proxyPinned, companion });
  });
  const isDirty = useCallback(
    () => pendingArgText.current != null || (baseline.current != null && latest.current !== baseline.current), []);

  // load existing profile — or, for a new one, open on the saved loadout instead
  // of an empty form (field ask 2026-07-27). Resolved against the active build in
  // the main process, so a flag this llama.cpp lacks is dropped and REPORTED
  // rather than silently thinning the loadout.
  useEffect(() => {
    if (!profileId) {
      setName('');
      nameTouched.current = false;
      api.profiles.defaults(buildId).then((d) => {
        // An untouched new profile: the loadout, or nothing, and the toggles as they start.
        baseline.current = draftSnapshot({
          name: '', parsed: { args: d ? { ...d.args } : {}, boolAliases: {}, order: null, unrecognized: [] },
          restartOnCrash: false, proxyEnabled: true, proxyRoute: '', proxyPinned: false, companion: false,
        });
        if (!d) return;
        setParsed((prev) => (
          Object.keys(prev.args).length ? prev : { args: { ...d.args }, boolAliases: {}, order: null, unrecognized: [] }
        ));
        setLoadoutNote({ count: Object.keys(d.args).length, dropped: d.dropped || [] });
      });
      return;
    }
    nameTouched.current = true; // an existing profile already has a chosen name
    api.profiles.get(profileId, buildId).then((p) => {
      if (!p) return;
      setName(p.name);
      setParsed({ args: p.args, boolAliases: p.boolAliases, order: p.order, unrecognized: p.unrecognized });
      setRestartOnCrash(p.restartOnCrash);
      setProxyEnabled(p.proxyEnabled);
      setProxyRoute(p.proxyRoute || '');
      setProxyPinned(p.proxyPinned);
      setCompanion(!!p.companion);
      setBuildMismatch(p.buildMismatch);
      baseline.current = draftSnapshot({
        name: p.name, parsed: { args: p.args, boolAliases: p.boolAliases, order: p.order, unrecognized: p.unrecognized },
        restartOnCrash: p.restartOnCrash, proxyEnabled: p.proxyEnabled, proxyRoute: p.proxyRoute || '',
        proxyPinned: p.proxyPinned, companion: !!p.companion,
      });
    });
  }, [profileId, buildId]);

  // Name follows the model until the user types one of their own. Uniquified in
  // the main process so the common "two quants of the same model" case doesn't
  // land on the UNIQUE constraint.
  const modelPath = parsed.args['--model'] ? String(parsed.args['--model']) : null;
  useEffect(() => {
    if (nameTouched.current || !modelPath) return;
    const suggested = nameFromModelPath(modelPath);
    if (!suggested) return;
    let cancelled = false;
    api.profiles.uniqueName(suggested, profileId || null).then((unique) => {
      if (!cancelled && !nameTouched.current) setName(unique || suggested);
    });
    return () => { cancelled = true; };
  }, [modelPath, profileId]);

  // regenerate arg string + diff + validation + estimate on any change.
  // The four IPCs are independent, so they run in parallel; and a chain that
  // started for an OLDER `parsed` must not land after a newer one — the
  // debounce timer is cleared on change, an in-flight chain is not, so a slow
  // GGUF read could leave findings/estimate stale relative to the form
  // (hygiene review 2026-09-05). A rejection here is unhandled on purpose:
  // the global toast names the channel.
  const regenGen = useRef(0);
  useEffect(() => {
    clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      const gen = ++regenGen.current;
      const [g, f, e, m] = await Promise.all([
        api.args.generate(parsed, buildId),
        api.profiles.validate({ args: parsed.args, modelPath, buildId, unrecognized: parsed.unrecognized }),
        api.vram.estimate({ modelPath, args: parsed.args }),
        modelPath ? api.gguf.meta(modelPath) : Promise.resolve(null),
      ]);
      if (gen !== regenGen.current) return; // a newer edit superseded this chain
      setGenerated(g.generated);
      setDiff(g.diff);
      setFindings(f);
      setEstimate(e);
      setMeta(m);
    }, 250);
    return () => clearTimeout(debounceRef.current);
  }, [parsed, buildId, modelPath]);

  const parseString = async (text) => {
    const res = await api.args.parse(text, buildId);
    const next = { args: res.args, boolAliases: res.boolAliases, order: res.order, unrecognized: res.unrecognized };
    setParsed(next);
    pendingArgText.current = null;
    return next;
  };

  // The order / boolAliases bookkeeping (AD-4's lossless round-trip) lives in
  // shared/arg-ops.js beside main's parser; the editor only threads state.
  const setArg = useCallback((flagName, v) => setParsed((prev) => sharedSetArg(prev, flagName, v)), []);
  const removeUnrecognized = (idx) => setParsed((prev) => sharedRemoveUnrecognized(prev, idx));

  const save = async () => {
    let draftArgs = parsed;
    if (pendingArgText.current != null) {
      if (!(await api.app.confirm(
        'The command line box has edits that are not in the form yet.\n\n' +
        'Parse them into the form and save? (Cancel to go back to the editor.)'))) return null;
      draftArgs = await parseString(pendingArgText.current);
      setArgsAppliedAt((n) => n + 1);
    }
    const finalName = name.trim() || `profile ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    // What is being saved: the new baseline, if it lands.
    const sent = draftSnapshot({ name, parsed: draftArgs, restartOnCrash, proxyEnabled, proxyRoute, proxyPinned, companion });
    setSaveState('saving');
    let res;
    try {
      res = await api.profiles.save({
        id: profileId || undefined,
        name: finalName,
        buildId,
        args: draftArgs.args,
        order: draftArgs.order,
        boolAliases: draftArgs.boolAliases,
        unrecognized: draftArgs.unrecognized,
        restartOnCrash,
        proxyEnabled,
        proxyRoute: proxyRoute.trim() || null,
        proxyPinned,
        companion,
      });
    } finally {
      // A save that rejects — a handler that threw in main — used to leave the
      // Save button disabled for good. The rejection still reaches the toast.
      setSaveState('idle');
    }
    if (res.ok) { baseline.current = sent; onSaved(res.id); return res.id; }
    // A duplicate name is an ordinary mistake, not a crash — say so plainly.
    await api.app.alert(res.message || ('save failed: ' + JSON.stringify(res)));
    return null;
  };

  // Capture this profile's args as the starting point for new profiles. The main
  // process strips model identity, ports and path-shaped flags — a loadout that
  // carried a stale --mmproj into every new profile would be worse than none.
  const saveAsDefaults = async () => {
    if (!(await api.app.confirm(
      'Use this profile\'s settings as the starting point for every new profile?\n\n' +
      'The model, ports and file paths are not included.'))) return;
    const res = await api.profiles.setDefaults(parsed.args, buildId);
    if (!res || !res.ok) { await api.app.alert('could not save the loadout: ' + JSON.stringify(res)); return; }
    const kept = Object.keys(res.args).length;
    await api.app.alert(
      `Saved — new profiles will start with these ${kept} setting${kept === 1 ? '' : 's'}.` +
      (res.skipped && res.skipped.length ? `\n\nNot included (model-specific): ${res.skipped.join(', ')}` : ''));
  };

  return {
    name, setName, typeName, parsed, generated, diff, findings, estimate, meta, modelPath,
    restartOnCrash, setRestartOnCrash, proxyEnabled, setProxyEnabled, proxyRoute, setProxyRoute,
    proxyPinned, setProxyPinned, companion, setCompanion, buildMismatch, saveState, loadoutNote,
    parseString, setArg, removeUnrecognized, save, saveAsDefaults, setPendingArgText, argsAppliedAt, isDirty,
  };
}
