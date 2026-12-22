import { useCallback, useEffect, useRef, useState } from 'react';
import { pushError, pushNotice } from '../errorBus.js';

const api = window.sindri;

// The model backup (model-backup.js, 3.4.0): the backup folder, the mark per
// backed-up model, the copy jobs and how many backed-up models are missing
// from disk. Kept current from main's pushes; onChanged fires when a job ends
// (a restore adds models, so the page re-reads its list).
export function useBackups({ onChanged } = {}) {
  const [dirInfo, setDirInfo] = useState({ dir: null, reachable: false, freeBytes: null });
  const [states, setStates] = useState({});
  const [jobs, setJobs] = useState([]);
  const [missingCount, setMissingCount] = useState(0);
  const [hidden, setHidden] = useState(() => new Set());
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; }, [onChanged]);

  const reload = useCallback(async () => {
    try {
      const [d, s, j] = await Promise.all([api.modelBackup.getDir(), api.modelBackup.states(), api.modelBackup.jobs()]);
      setDirInfo(d);
      setStates((s && s.states) || {});
      setJobs(j.slice().reverse());
      if (d.dir && d.reachable) {
        const list = await api.modelBackup.restoreList();
        // A listing that failed is { ok: false, error } with no items.
        setMissingCount(list && Array.isArray(list.items) ? list.items.filter((x) => x.state === 'missing').length : 0);
      } else {
        setMissingCount(0);
      }
    } catch (e) {
      pushError({ source: 'backup', message: e && e.message ? e.message : String(e) });
    }
  }, []);

  useEffect(() => {
    reload();
    const offProgress = api.modelBackup.onProgress((job) => {
      setJobs((prev) => (prev.some((x) => x.id === job.id) ? prev.map((x) => (x.id === job.id ? job : x)) : [job, ...prev]));
    });
    const offChanged = api.modelBackup.onChanged(() => {
      reload();
      if (onChangedRef.current) onChangedRef.current();
    });
    return () => { offProgress(); offChanged(); };
  }, [reload]);

  const chooseDir = useCallback(async () => {
    const r = await api.modelBackup.chooseDir();
    if (r && !r.ok && r.reason !== 'canceled') await api.app.alert(r.detail || r.reason);
    await reload();
    return r;
  }, [reload]);

  // Back up one model. With no folder yet, the first click asks for one.
  const start = useCallback(async (modelPath) => {
    if (!dirInfo.dir) {
      const picked = await chooseDir();
      if (!picked || !picked.ok) return picked;
    }
    const r = await api.modelBackup.start(modelPath);
    if (!r.ok) await api.app.alert(`Cannot back up this model: ${r.detail || r.reason}`);
    else if (r.skipped && r.skipped.length) {
      pushNotice({ source: 'backup', message: `Not in the backup: ${r.skipped.map((s) => `${s.path} (${s.why})`).join('; ')}` });
    }
    await reload();
    return r;
  }, [dirInfo.dir, chooseDir, reload]);

  const cancel = useCallback(async (id) => {
    await api.modelBackup.cancel(id);
    await reload();
  }, [reload]);

  // What a model's row says while its backup waits or runs, by path (3.5.4):
  // 'queued' | 'running'. A restore is not a backup.
  const pending = {};
  for (const j of jobs) {
    if (j.kind === 'backup' && j.path && ['queued', 'running'].includes(j.state)) pending[j.path.toLowerCase()] = j.state;
  }

  return {
    dir: dirInfo.dir, reachable: dirInfo.reachable, freeBytes: dirInfo.freeBytes, floorBytes: dirInfo.floorBytes,
    states, pending, missingCount, reload, chooseDir, start, cancel,
    jobs: jobs.filter((j) => !hidden.has(j.id)),
    // Hide finished rows from the list (the files are not touched).
    clearFinished: () => setHidden(new Set([...hidden, ...jobs.filter((j) => !['queued', 'running'].includes(j.state)).map((j) => j.id)])),
  };
}
