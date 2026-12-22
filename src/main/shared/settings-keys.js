// The settings keys the RENDERER reads or writes, named once so a typo on
// either side is a reference error rather than a silently-new key. Main-only
// tunables with one writer and one reader (proxy_*, llama_install_dir, …)
// stay as literals beside their readers.
export const SETTINGS = Object.freeze({
  activeBuildId: 'active_build_id',
  llamaUpdateChannel: 'llama_update_channel',
  // The updater's waiting period in whole days, '0' (off, the default) to
  // '30': only a build whose files have been public that long is offered
  // (llama-update.js, 3.5.3). Any other stored value stops the check.
  llamaUpdateMinAgeDays: 'llama_update_min_age_days',
  residencyMode: 'residency_mode',
  // '0' = the window's X quits Sindri; anything else (the default) hides the
  // window to the tray icon and Sindri keeps running (tray.js, 3.3.0).
  closeToTray: 'close_to_tray',
  // The graphics-card notice that was dismissed: its id, which names the cards
  // it was about, so other cards bring it back (gpu-notices.js, 3.5.5).
  gpuNoticeDismissed: 'gpu_notice_dismissed',
  // '0' = the exported model list leaves out the profile-name column (3.5.0).
  modelListNames: 'model_list_names',
  sweepBudget: 'sweep_budget',
  sweepHeadroomMb: 'sweep_headroom_mb',
  sweepQueueAllowForeign: 'sweep_queue_allow_foreign',
  sweepQueueBudgetMin: 'sweep_queue_budget_min',
  // JSON array of llama-server.exe paths the updater installed that the user
  // has not yet confirmed adding to the NVIDIA driver's sysmem-fallback list.
  sysmemPolicyPending: 'sysmem_policy_pending',
  // Main-only, but read in three places (sweep ×2, queue) — named here so
  // the default beside it is the only default (2026-09-05).
  sweepForeignVramMb: 'sweep_foreign_vram_mb',
  sweepMarginalMb: 'sweep_marginal_mb',
});

// What an UNSET setting means, beside its key. The sweep, the queue and the
// Overnight page each carried these numbers by hand (1024 twice, 2048 three
// times, 480 twice) until 2026-09-05.
export const SETTING_DEFAULTS = Object.freeze({
  sweepBudget: 16,           // candidates per sweep: 10 was exhausted twice with the curve still rising (2026-07-23)
  sweepHeadroomMb: 1024,     // the wall sits this far under the card (~1 GB on 16 GB)
  sweepQueueBudgetMin: 480,  // an overnight queue's wall clock, minutes (FD-3; no upper cap)
  sweepForeignVramMb: 2048,  // VRAM held outside Sindri above which a sweep asks before running beside it
});
