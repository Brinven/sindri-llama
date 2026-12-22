import { useEffect, useMemo, useRef, useState } from 'react';
import { LIVE_STATES, SWEEP_RUNNING_STATES, SWEEP_TERMINAL_STATES } from '../runStates';
import { STORAGE } from '../storageKeys.js';
import { useNow } from './useNow.js';
import { foreignVramWarning } from '../prose.js';
import { cutLinesFor } from '../cutWarning.js';
import { isSweepContext } from '../../main/shared/tiers.js';

const api = window.sindri;

// The page's state and actions: profiles + selection, the plan, the live
// progress, stored sweeps, and start / cancel / apply / revert.
export default function useSweep(ctx) {
  const [profiles, setProfiles] = useState([]);
  const [selectedId, setSelectedId] = useState(ctx.sweepProfileId || null);
  const [plan, setPlan] = useState(null);
  const [prog, setProg] = useState({ state: 'idle' });
  const [sweeps, setSweeps] = useState([]);
  const [viewSweepId, setViewSweepId] = useState(null); // null = newest for the selected profile
  const refreshSweeps = (id) => api.sweep.list(id).then(setSweeps);
  // Draft dimension (§9.5): on by default, per-sweep opt-out, remembered like
  // the other sweep prefs.
  const [draftDim, setDraftDim] = useState(() => localStorage.getItem(STORAGE.sweepDraftDim) !== '0');
  useEffect(() => { localStorage.setItem(STORAGE.sweepDraftDim, draftDim ? '1' : '0'); }, [draftDim]);
  // Unload companions too (2026-10-17): off by default and NOT remembered —
  // the embedder serves other apps, so taking it away is a per-sweep choice.
  const [unloadCompanions, setUnloadCompanions] = useState(false);
  const liveCompanions = useMemo(
    () => ctx.runs.filter((r) => r.companion && LIVE_STATES.includes(r.state)),
    [ctx.runs],
  );

  const running = SWEEP_RUNNING_STATES.includes(prog.state);

  useEffect(() => {
    api.profiles.list().then((p) => {
      setProfiles(p);
      setSelectedId((cur) => cur && p.some((x) => x.id === cur) ? cur : (ctx.sweepProfileId && p.some((x) => x.id === ctx.sweepProfileId) ? ctx.sweepProfileId : (p[0] ? p[0].id : null)));
    });
    api.sweep.status().then(setProg);
    const off = api.sweep.onProgress(setProg);
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-only load; ctx.sweepProfileId is followed by the effect below
  }, []);

  // Preselect follows the Profiles-page "Sweep" button even if this page is mounted.
  useEffect(() => { if (ctx.sweepProfileId) setSelectedId(ctx.sweepProfileId); }, [ctx.sweepProfileId]);

  // Plan loads are slow (estimator over every knob value) and the selection
  // moves on: only the newest request's answer may land, or a quick profile
  // switch shows A's plan under B's name (hygiene review 2026-09-05).
  // `ctxText` is the context box of a profile that has none set (3.5.5): what
  // the plan offers until something is typed. Start reads the box and not the
  // plan: a number typed just before the click has not been planned at yet.
  const planReq = useRef(0);
  const [ctxText, setCtxText] = useState('');
  const loadPlan = (id, typed) => {
    const n = ++planReq.current;
    const own = isSweepContext(typed ?? '') ? Number(typed) : null;
    api.sweep.plan(id, own ? { ctx: own } : {}).then((p) => {
      if (n !== planReq.current) return;
      setPlan(p);
      if (p.asksContext && !own) setCtxText(p.ctx == null ? '' : String(p.ctx));
    });
  };
  const asksContext = !!(plan && plan.ok && plan.asksContext);
  const contextMissing = asksContext && !isSweepContext(ctxText);

  useEffect(() => {
    if (!selectedId) { planReq.current++; setPlan(null); return; }
    setPlan(null);
    setCtxText('');
    setViewSweepId(null);
    loadPlan(selectedId);
    refreshSweeps(selectedId);
  }, [selectedId]);

  // Refresh plan + history when a sweep reaches a terminal state.
  const lastStateRef = useRef(prog.state);
  useEffect(() => {
    if (SWEEP_RUNNING_STATES.includes(lastStateRef.current) && SWEEP_TERMINAL_STATES.includes(prog.state)) {
      if (selectedId) { setViewSweepId(null); refreshSweeps(selectedId); loadPlan(selectedId); }
    }
    lastStateRef.current = prog.state;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires on the state transition only; selectedId is read at that moment
  }, [prog.state]);

  const now = useNow(1000, running); // repaint the elapsed-time display

  const selected = useMemo(() => profiles.find((p) => p.id === selectedId) || null, [profiles, selectedId]);

  const start = async () => {
    if (!selectedId || !plan || !plan.ok) return;
    if (plan.wouldRefuse && plan.wouldRefuse !== 'foreign-vram') return;
    if (contextMissing) return;
    const ctxWanted = asksContext ? Number(ctxText) : null;
    // Companions stay loaded through a sweep (residency.js) unless the box
    // says otherwise: only what is actually stopped belongs in "will be stopped".
    const live = ctx.runs.filter((r) => LIVE_STATES.includes(r.state));
    const resident = live.filter((r) => !r.companion || unloadCompanions);
    const companions = live.filter((r) => r.companion && !unloadCompanions);
    const cut = await cutLinesFor(resident.map((r) => r.runId));
    const warn = (resident.length
      ? `The running server (${resident.map((r) => r.profileName).join(', ')}) will be stopped for the sweep and restarted when it finishes.\n\n`
      : '')
      + (cut ? `${cut}\n\n` : '')
      + (unloadCompanions && liveCompanions.length
        ? 'Apps that use these companion servers get no answer from them until the sweep ends.\n\n'
        : '')
      + (companions.length
        ? `Staying loaded beside the sweep (beside others): ${companions.map((r) => r.profileName).join(', ')}.\n\n`
        : '');
    // Foreign tenant (2026-08-28): the gate becomes a warning the user accepts
    // per sweep. The flag is passed ONLY when the plan showed the tenant — one
    // that appears between plan and start still refuses, so the gate is never
    // silently bypassed.
    const beside = plan.wouldRefuse === 'foreign-vram';
    const foreignWarn = beside
      ? foreignVramWarning({ foreignMb: plan.foreignMb, thresholdMb: plan.thresholdMb, effectiveBudgetMb: plan.effectiveBudgetMb, subject: 'The sweep' }) + '\n\n'
      : '';
    const ctxLine = ctxWanted ? `The context ${ctxWanted.toLocaleString()} is saved to this profile first, and every candidate runs at it.\n\n` : '';
    if (!(await api.app.confirm(`${warn}${foreignWarn}${ctxLine}Sweep "${selected ? selected.name : ''}" over ${plan.knob}${beside ? ' anyway' : ''}?\n` +
      `Each candidate is a full model load + measured generations — this can take a while on big models.`))) return;
    let res;
    try { res = await api.sweep.start(selectedId, { draftDim, allowForeign: beside, unloadCompanions: unloadCompanions && liveCompanions.length > 0, ...(ctxWanted ? { ctx: ctxWanted } : {}) }); }
    catch (e) { await api.app.alert(`Sweep could not start: ${e && e.message ? e.message : e}`); return; }
    if (!res.ok) await api.app.alert(`Sweep refused: ${res.message || res.reason}`);
    else {
      setUnloadCompanions(false);
      if (ctxWanted) setPlan((p) => (p && p.ok ? { ...p, asksContext: false, ctx: ctxWanted } : p)); // it is the profile's now
    }
  };

  const cancel = () => api.sweep.cancel();

  const apply = async (sweepId, runId = null) => {
    let res;
    try {
      res = await api.sweep.apply(sweepId, runId);
    } catch (e) {
      // A rejected invoke used to vanish here, leaving a click that looked like
      // it worked and did nothing.
      await api.app.alert(`Apply failed: ${e && e.message ? e.message : e}`);
      return;
    }
    if (!res || !res.ok) {
      await api.app.alert(`Apply failed: ${(res && (res.message || res.reason)) || 'no response'}`);
      return;
    }
    // Version skew is the one failure this cannot detect from ok/reason alone:
    // a main process older than this renderer accepts sweep:apply(sweepId) and
    // silently DROPS the second argument, applying the winner instead of the
    // candidate that was asked for. It reports success, and if the winner is
    // already the profile's value nothing appears to happen at all. Observed
    // live 2026-08-21 (schema v9 main process, v10 renderer). Compare what came
    // back against what was asked for.
    if (runId != null && res.runId !== runId) {
      await api.app.alert(
        'Sindri applied the sweep WINNER, not the candidate you picked.\n\n'
        + 'The running app is older than this window — a full restart is needed, '
        + 'not just a reload. (Applying a specific candidate needs schema v10.)');
    }
    if (selectedId) refreshSweeps(selectedId);
  };

  // Applying a candidate the wall REJECTED. Confirmed explicitly and with the
  // numbers in the prompt: this is the user knowingly spending headroom, and the
  // wall exists because past that margin throughput collapses ~20x rather than
  // degrading. Undo is the same as any other apply.
  const applyOverWall = async (sweepId, nm, knob) => {
    const okd = await api.app.confirm(
      `Apply ${knob} = ${nm.k} even though it missed the wall?\n\n`
      + `It measured ${nm.tokS.toFixed(1)} tok/s (${nm.gainPct.toFixed(0)}% faster than the best config that fit) `
      + `and landed ${nm.overByMb.toLocaleString()} MB over.\n\n`
      + `That is smaller than the run-to-run movement in the foreign-VRAM baseline, so it is not evidence `
      + `the config does not fit — but it does spend headroom you set aside against the spillover cliff. `
      + `Undo is available on this sweep.`);
    if (!okd) return;
    await apply(sweepId, nm.runId);
  };
  const revert = async (sweepId) => {
    const res = await api.sweep.revert(sweepId);
    if (!res.ok) await api.app.alert(`Undo failed: ${res.reason}`);
    if (selectedId) refreshSweeps(selectedId);
  };

  const elapsedS = prog.startedAt && running
    ? Math.max(0, Math.round((now - new Date(prog.startedAt).getTime()) / 1000))
    : null;

  // The live sweep is global (one at a time) — while RUNNING it always shows,
  // whatever the sidebar selection. Once terminal, the panel follows the
  // selection instead: it renders the selected profile's sweep from the stored
  // rows (same candidate shape), so a finished run no longer squats between an
  // unrelated selection and its history. liveBridge covers the moment between
  // 'done' and the refreshed list landing, so the table never flickers away.
  const liveBridge = !running && prog.state !== 'idle' && prog.profileId === selectedId
    && !sweeps.some((s) => s.id === prog.sweepId);
  const showLive = running || liveBridge;
  // A test is a one-candidate sweep (mode='test'): same engine, same measurement,
  // no search — so the plan, the winner banner and Apply are all meaningless for it.
  const isTest = prog.mode === 'test';
  const doneSweepRow = sweeps.find((s) => s.id === prog.sweepId);
  const viewedSweep = showLive ? null : (sweeps.find((s) => s.id === viewSweepId) || sweeps[0] || null);
  const finishedElsewhere = !running && prog.state !== 'idle' && selectedId && prog.profileId !== selectedId;

  return {
    profiles, selectedId, setSelectedId, plan, prog, sweeps, setViewSweepId, draftDim, setDraftDim,
    unloadCompanions, setUnloadCompanions, liveCompanions,
    running, selected, elapsedS, showLive, isTest, doneSweepRow, viewedSweep, finishedElsewhere,
    ctxText, setCtxText, contextMissing,
    replan: () => loadPlan(selectedId, asksContext ? ctxText : null), start, cancel, apply, applyOverWall, revert,
  };
}
