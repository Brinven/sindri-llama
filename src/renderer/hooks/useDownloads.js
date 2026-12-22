import { useCallback, useEffect, useRef, useState } from 'react';
import { pushError } from '../errorBus.js';

const api = window.sindri;

// The downloads list and the download folder, kept current from the main
// process's pushes (model-download.js). onDone fires once per job, when it
// reaches 'done' — the page uses it to re-read the model list.
export function useDownloads({ onDone } = {}) {
  const [jobs, setJobs] = useState([]);
  const [dirInfo, setDirInfo] = useState({ dir: null, dirs: [], freeBytes: null, floorBytes: null });
  const onDoneRef = useRef(onDone);
  useEffect(() => { onDoneRef.current = onDone; }, [onDone]);
  const lastState = useRef(new Map());

  const refresh = useCallback(async () => {
    try {
      const r = await api.modelDownload.list();
      setJobs(r.jobs);
      setDirInfo({ dir: r.dir, dirs: r.dirs, freeBytes: r.freeBytes, floorBytes: r.floorBytes });
      for (const j of r.jobs) lastState.current.set(j.id, j.state);
    } catch (e) {
      pushError({ source: 'downloads', message: e && e.message ? e.message : e });
    }
  }, []);

  useEffect(() => {
    refresh();
    return api.modelDownload.onProgress((job) => {
      const was = lastState.current.get(job.id);
      lastState.current.set(job.id, job.state);
      setJobs((prev) => (prev.some((j) => j.id === job.id) ? prev.map((j) => (j.id === job.id ? job : j)) : [job, ...prev]));
      if (job.state !== was && ['done', 'cancelled', 'failed', 'paused'].includes(job.state)) {
        refresh(); // free space moved
        if (job.state === 'done' && onDoneRef.current) onDoneRef.current(job);
      }
    });
  }, [refresh]);

  // Every action answers { ok, reason?, detail? }; a refusal is shown, never dropped.
  const act = useCallback(async (fn, arg) => {
    const r = await fn(arg);
    if (r && !r.ok) await api.app.alert(r.detail || r.reason || 'that did not work');
    await refresh();
    return r;
  }, [refresh]);

  return {
    jobs, dirInfo, refresh,
    pause: (id) => act(api.modelDownload.pause, id),
    resume: (id) => act(api.modelDownload.resume, id),
    cancel: (id) => act(api.modelDownload.cancel, id),
    dismiss: (id) => act(api.modelDownload.dismiss, id),
    // Drop every finished row (done or cancelled) from the list; files stay.
    clearFinished: async () => {
      for (const j of jobs.filter((x) => x.state === 'done' || x.state === 'cancelled')) await api.modelDownload.dismiss(j.id);
      await refresh();
    },
    setDir: (dir) => act(api.modelDownload.setDir, dir),
  };
}
