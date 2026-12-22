'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const on = (channel) => (handler) => {
  const wrapped = (_e, payload) => handler(payload);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
};

contextBridge.exposeInMainWorld('sindri', {
  builds: {
    list: invoke('builds:list'),
    // Startup re-probe found a version change or a missing exe (index.js).
    onChanged: on('builds:changed'),
    usage: invoke('builds:usage'),
    remove: invoke('builds:remove'),
    pick: invoke('builds:pick'),
  },
  registry: {
    ensure: invoke('registry:ensure'),
    diff: invoke('registry:diff'),
  },
  overlay: {
    load: invoke('overlay:load'),
    reset: invoke('overlay:reset'),
    openFile: invoke('overlay:open-file'),
    resolve: invoke('overlay:resolve'),
  },
  args: {
    parse: invoke('args:parse'),
    generate: invoke('args:generate'),
  },
  gguf: { meta: invoke('gguf:meta') },
  chatTemplate: {
    describe: invoke('chat-template:describe'),
    save: invoke('chat-template:save'),
  },
  vram: { estimate: invoke('vram:estimate') },
  profiles: {
    save: invoke('profiles:save'),
    list: invoke('profiles:list'),
    get: invoke('profiles:get'),
    duplicate: invoke('profiles:duplicate'),
    remove: invoke('profiles:delete'),
    history: invoke('profiles:history'),
    validate: invoke('profiles:validate'),
    uniqueName: invoke('profiles:unique-name'),
    defaults: invoke('profiles:defaults:get'),
    setDefaults: invoke('profiles:defaults:set'),
    resetDefaults: invoke('profiles:defaults:reset'),
  },
  loadMode: {
    plan: invoke('load-mode:convert:plan'),
    apply: invoke('load-mode:convert:apply'),
  },
  models: {
    dirs: invoke('models:dirs:get'),
    addDir: invoke('models:dirs:add'),
    setDirs: invoke('models:dirs:set'),
    scan: invoke('models:scan'),
    list: invoke('models:list'),
    pickFile: invoke('models:pick-file'),
    mmprojSiblings: invoke('models:mmproj-siblings'),
    draftCandidates: invoke('models:draft-candidates'),
    setHidden: invoke('models:set-hidden'),
    pairCandidates: invoke('models:pair:candidates'),
    pair: invoke('models:pair:apply'),
    notListed: invoke('models:not-listed:list'),
    librarySummary: invoke('models:library:summary'),
    hfSearch: invoke('models:hf-search'),
    removePlan: invoke('models:remove:plan'),
    removeApply: invoke('models:remove:apply'),
    openUrl: invoke('models:open-url'),
    onHealed: on('models:healed'),
  },
  // Downloads from Hugging Face (model-download.js, 3.3.0).
  modelDownload: {
    repoFiles: invoke('model-download:repo:list'),
    start: invoke('model-download:job:start'),
    pause: invoke('model-download:job:pause'),
    resume: invoke('model-download:job:resume'),
    cancel: invoke('model-download:job:cancel'),
    dismiss: invoke('model-download:job:dismiss'),
    list: invoke('model-download:job:list'),
    setDir: invoke('model-download:dir:set'),
    onProgress: on('model-download:progress'),
  },
  // Model backup and restore (model-backup.js, 3.4.0).
  modelBackup: {
    getDir: invoke('model-backup:dir:get'),
    setDir: invoke('model-backup:dir:set'),
    chooseDir: invoke('model-backup:dir:choose'),
    states: invoke('model-backup:state:list'),
    start: invoke('model-backup:job:start'),
    cancel: invoke('model-backup:job:cancel'),
    jobs: invoke('model-backup:job:list'),
    restoreList: invoke('model-backup:restore:list'),
    restorePlan: invoke('model-backup:restore:plan'),
    restoreApply: invoke('model-backup:restore:apply'),
    onProgress: on('model-backup:progress'),
    onChanged: on('model-backup:changed'),
  },
  modelList: {
    text: invoke('model-list:text:get'),
    save: invoke('model-list:file:save'),
  },
  llamaSwap: {
    import: invoke('llama-swap:import'),
    export: invoke('llama-swap:export'),
  },
  proc: {
    start: invoke('proc:server:start'),
    stop: invoke('proc:server:stop'),
    restart: invoke('proc:server:restart'),
    list: invoke('proc:server:list'),
    getActual: invoke('proc:server:actual'),
    logTail: invoke('proc:server:log-tail'),
    applyTemplate: invoke('proc:server:apply-template'),
    cleanupStatus: invoke('proc:cleanup:status'),
    adoptOrphan: invoke('proc:orphans:adopt'),
    killOrphan: invoke('proc:orphans:kill'),
    onStatus: on('proc:server:status'),
    onLog: on('proc:server:log'),
    onActual: on('proc:server:actual'),
    onSpeed: on('proc:server:speed'),
    onOrphans: on('proc:orphans:found'),
    onDegraded: on('proc:cleanup:degraded'),
  },
  settings: {
    get: invoke('settings:get'),
    set: invoke('settings:set'),
  },
  app: {
    pickFile: invoke('app:pick-file'),
    openLocal: invoke('app:open-local'),
    confirm: invoke('app:confirm'),
    confirmOption: invoke('app:confirm-option'),
    alert: invoke('app:alert'),
    // Main-process failures nobody caught (unhandled rejections, uncaught
    // exceptions) — the renderer shows them as toasts.
    onMainError: on('app:main-error'),
    // The tray menu asks the window to show a page (tray.js).
    onNavigate: on('app:navigate'),
  },
  proxy: {
    status: invoke('proxy:status'),
    set: invoke('proxy:set'),
    onStatus: on('proxy:status'),
    callers: invoke('proxy:callers'),
    answers: invoke('proxy:answers'),
    externalSave: invoke('proxy:external-save'),
    externalRemove: invoke('proxy:external-remove'),
    externalProbe: invoke('proxy:external-probe'),
  },
  // The held GPU (hold.js); the state also rides on proxy:status as `hold`.
  hold: {
    get: invoke('hold:state:get'),
    release: invoke('hold:state:release'),
  },
  sweep: {
    plan: invoke('sweep:plan'),
    start: invoke('sweep:start'),
    test: invoke('sweep:test'),
    cancel: invoke('sweep:cancel'),
    status: invoke('sweep:status'),
    apply: invoke('sweep:apply'),
    revert: invoke('sweep:revert'),
    list: invoke('sweep:list'),
    onProgress: on('sweep:progress'),
  },
  queue: {
    plan: invoke('queue:plan'),
    start: invoke('queue:start'),
    cancel: invoke('queue:cancel'),
    status: invoke('queue:status'),
    list: invoke('queue:list'),
    apply: invoke('queue:apply'),
    onProgress: on('queue:progress'),
  },
  gpuNotices: {
    state: invoke('gpu-notices:state:get'),
    dismiss: invoke('gpu-notices:strip:dismiss'),
  },
  llamaUpdate: {
    check: invoke('llama-update:check'),
    download: invoke('llama-update:download'),
    install: invoke('llama-update:install'),
    installDir: invoke('llama-update:install-dir:get'),
    chooseInstallDir: invoke('llama-update:install-dir:choose'),
    onProgress: on('llama-update:progress'),
  },
});
