'use strict';
// IPC registration hub. Channels are `<namespace>:<entity>:<action>`, the
// namespace being the preload key, which is the owning module's name
// (CLAUDE.md §8; the m0 gate holds preload and main to a 1:1 bridge in that
// shape). All request/response via ipcMain.handle. Supervision channels live
// in supervisor.js (registerSupervisor) because they own live process state;
// the proxy, sweep, queue and updater register their own the same way.

const { dialog, shell } = require('electron');
const { handle } = require('./ipc-handle');
const builds = require('./builds');
const flagRegistry = require('./flag-registry');
const overlayMod = require('./overlay');
const argParser = require('./arg-parser');
const gguf = require('./gguf-meta');
const hardware = require('./hardware');
const { estimateWithObservations } = require('./kv-observations');
const validation = require('./validation');
const profiles = require('./profiles');
const loadMode = require('./load-mode');
const models = require('./models');
const llamaSwap = require('./llama-swap');
const orphans = require('./orphans');
const chatTemplate = require('./chat-template');
const { getSetting, setSetting } = require('./db');

// --- builds (M1) ---
function registerBuildsIpc(getWindow) {
  // The renderer gets the shaped build (camelCase), never the raw row.
  const shapeBuildResult = (r) => (r && r.build ? { ...r, build: builds.shapeBuild(r.build) } : r);
  handle('builds:list', () => builds.listBuilds());
  handle('builds:usage', (e, id) => builds.buildUsage(id));
  handle('builds:remove', (e, id) => {
    // Never let a removal fail invisibly: the renderer used to `await` this bare,
    // so a throw died as an unhandled rejection and the button just did nothing
    // (field report 2026-07-27).
    try {
      return builds.removeBuild(id);
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  });
  handle('builds:pick', async () => {
    const res = await dialog.showOpenDialog(getWindow(), {
      title: 'Select llama-server.exe',
      filters: [{ name: 'llama-server', extensions: ['exe'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    return shapeBuildResult(await builds.registerBuild(res.filePaths[0]));
  });
}

// --- flag registry (M2) ---
function registerRegistryIpc() {
  handle('registry:ensure', (e, buildId, opts) => flagRegistry.ensureRegistry(buildId, opts || {}));
  handle('registry:diff', async (e, buildIdA, buildIdB) => {
    const a = flagRegistry.loadRegistry(buildIdA);
    const b = flagRegistry.loadRegistry(buildIdB);
    return flagRegistry.diffRegistries(a, b);
  });
}

// --- chat template (H0) ---
function registerChatTemplateIpc() {
  // describe() is the whole picture for one profile: what the model ships, what
  // overrides it, what is in force, and whether the template can obey the
  // server's reasoning flag at all.
  handle('chat-template:describe', (e, { profileId, modelPath, args, buildId } = {}) => {
    const { overlay } = overlayMod.loadOverlay();
    chatTemplate.setGatesFromOverlay(overlay);
    try {
      return { ok: true, ...chatTemplate.describe({ profileId, modelPath, args: args || {}, buildId: buildId || null }) };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  });
  // Writes the override and hands back the path to put in --chat-template-file.
  handle('chat-template:save', (e, profileId, text) => {
    try { return { ok: true, path: chatTemplate.saveOverride(profileId, text) }; }
    catch (err) { return { ok: false, reason: err.message }; }
  });
}

// --- overlay (M2) ---
function registerOverlayIpc() {
  handle('overlay:load', (e, opts) => {
    const { overlay, error } = overlayMod.loadOverlay(opts || {});
    return { overlay, error };
  });
  handle('overlay:reset', () => overlayMod.resetToShipped());
  handle('overlay:open-file', () => shell.openPath(overlayMod.ensureUserOverlay()));
  handle('overlay:resolve', (e, buildId) => {
    const { overlay, error } = overlayMod.loadOverlay();
    const flags = flagRegistry.loadRegistry(buildId);
    const { byCanonical, unmatched } = overlayMod.resolveForRegistry(overlay, flags);
    return {
      overlayError: error,
      entries: Object.fromEntries(byCanonical),
      buildMismatchWarnings: unmatched,
      groups: overlay.groups,
      rules: overlay.rules,
      unrecognizedHints: overlay.unrecognizedHints,
    };
  });
}

// --- arg parse/generate (M4) ---
function registerArgsIpc() {
  handle('args:parse', (e, input, buildId) => {
    const flags = flagRegistry.loadRegistry(buildId);
    const { overlay } = overlayMod.loadOverlay();
    const parsed = argParser.parseString(input, flags, {
      unrecognizedHints: overlay.unrecognizedHints,
      repeatable: overlayMod.repeatableSet(overlay, flags),
    });
    return { ...parsed, generated: argParser.generateArgs(parsed, flags), diff: argParser.diffVsDefaults(parsed, flags) };
  });
  handle('args:generate', (e, parsed, buildId) => {
    const flags = flagRegistry.loadRegistry(buildId);
    return { generated: argParser.generateArgs(parsed, flags), diff: argParser.diffVsDefaults(parsed, flags) };
  });
}

// --- GGUF + estimator (M5) ---
function registerGgufAndEstimateIpc() {
  handle('gguf:meta', (e, absPath) => gguf.getModelMeta(absPath));
  handle('vram:estimate', async (e, { modelPath, args }) => {
    const meta = modelPath ? gguf.getModelMeta(modelPath) : null;
    const vramTotalMb = await hardware.vramTotalMB();
    return estimateWithObservations({ meta, args: args || {}, vramTotalMb });
  });
}

// --- profiles: validation (M6), CRUD + history (M10), the new-profile loadout ---
function registerProfilesIpc() {
  // `unrecognized` (3.5.3): the bucket goes along because a backup refuses a
  // model for a network path there as it does for one in the args, and the
  // editor says so (validation.js checkBackupReach).
  handle('profiles:validate', async (e, { args, modelPath, buildId, unrecognized }) => {
    const registryFlags = flagRegistry.loadRegistry(buildId);
    const { overlay } = overlayMod.loadOverlay();
    const meta = modelPath ? gguf.getModelMeta(modelPath) : null;
    const build = builds.getBuild(buildId);
    const vramTotalMb = await hardware.vramTotalMB();
    return validation.validate({
      args: args || {}, meta, registryFlags, overlay,
      buildNumber: build ? build.build_number : null, vramTotalMb, unrecognized,
    });
  });

  handle('profiles:save', (e, payload) => profiles.saveProfile(payload));
  handle('profiles:list', () => profiles.listProfiles());
  handle('profiles:get', (e, id, currentBuildId) => profiles.getProfile(id, currentBuildId));
  handle('profiles:duplicate', (e, id) => profiles.duplicateProfileAsked(id));
  handle('profiles:delete', (e, id) => profiles.deleteProfileAsked(id));
  handle('profiles:history', (e, id) => profiles.runHistory(id));
  handle('profiles:unique-name', (e, base, excludeId) => profiles.uniqueProfileName(base, { excludeId: excludeId || null }));

  // New-profile loadout (2026-07-27): resolved against the active build so a
  // loadout can never inject a flag this llama.cpp doesn't have (or has
  // retired) into every new profile.
  handle('profiles:defaults:get', (e, buildId) =>
    profiles.getProfileDefaults(buildId ? flagRegistry.loadRegistry(buildId) : null));
  handle('profiles:defaults:set', (e, args, buildId) =>
    profiles.setProfileDefaults(args, buildId ? flagRegistry.loadRegistry(buildId) : null));
  handle('profiles:defaults:reset', () => profiles.resetProfileDefaults());
}

// --- the --load-mode convert (2026-09-06) ---
// Plan is read-only; apply re-plans, backs up, writes. Both on a click.
function registerLoadModeIpc() {
  handle('load-mode:convert:plan', () => loadMode.planConvert());
  handle('load-mode:convert:apply', () => loadMode.applyConvert());
}

// --- models (M12) ---
function registerModelsIpc(getWindow) {
  handle('models:dirs:get', () => models.getModelDirs());
  handle('models:dirs:add', async () => {
    const res = await dialog.showOpenDialog(getWindow(), { properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths.length) return models.getModelDirs();
    return models.setModelDirs([...models.getModelDirs(), res.filePaths[0]]);
  });
  handle('models:dirs:set', (e, dirs) => models.setModelDirs(dirs));
  handle('models:scan', () => models.scanModels());
  handle('models:list', () => models.listModels());
  handle('models:pick-file', async () => {
    const res = await dialog.showOpenDialog(getWindow(), {
      title: 'Select GGUF model',
      filters: [{ name: 'GGUF', extensions: ['gguf'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return models.getModelByPath(res.filePaths[0]);
  });
  handle('models:mmproj-siblings', (e, modelPath) => models.findMmprojSiblings(modelPath));
  handle('models:draft-candidates', (e, modelPath) => models.findDraftCandidates(modelPath));
  handle('models:set-hidden', (e, modelPath, hidden) => models.setModelHidden(modelPath, hidden));
  // A split model's missing part (3.3.2): what could complete it, and the
  // hard link that does.
  handle('models:pair:candidates', (e, modelPath) => models.pairCandidates(modelPath));
  handle('models:pair:apply', (e, spec) => models.pairPart(spec || {}));
  // What the scan does not list, and why; the library's size with shared
  // files counted once (3.3.2).
  handle('models:not-listed:list', () => models.listNotListed());
  handle('models:library:summary', () => models.librarySummary());
  handle('models:hf-search', (e, query) => models.searchHuggingFace(query));
  // Delete a model from disk (3.3.0): the plan is read-only and is what the
  // confirm shows; apply rebuilds it before touching a file. A throw becomes
  // a reason — a delete that fails must never look like a button that did
  // nothing.
  handle('models:remove:plan', async (e, modelPath) => {
    try { return await models.planRemoveAsked(modelPath); }
    catch (err) { return { ok: false, reason: 'plan-failed', detail: err.message }; }
  });
  handle('models:remove:apply', async (e, spec) => {
    try { return await models.applyRemoveAsked(spec || {}); }
    catch (err) { return { ok: false, reason: 'delete-failed', detail: err.message }; }
  });
  handle('models:open-url', async (e, url) => {
    // Refused URLs and failed launches used to be indistinguishable from
    // success: nothing happened, nothing said so.
    if (!/^https:\/\/huggingface\.co\//.test(url)) return { ok: false, reason: 'refused-url', detail: 'only huggingface.co pages are opened' };
    try { await shell.openExternal(url); return { ok: true }; }
    catch (err) { return { ok: false, reason: 'open-failed', detail: err.message }; }
  });
}

// --- llama-swap (M11) ---
function registerLlamaSwapIpc(getWindow) {
  handle('llama-swap:import', async (e, buildId) => {
    const res = await dialog.showOpenDialog(getWindow(), {
      title: 'Import llama-swap YAML',
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const text = require('node:fs').readFileSync(res.filePaths[0], 'utf8');
    return llamaSwap.importYaml(text, buildId);
  });
  handle('llama-swap:export', async (e, profileIds, buildId) => {
    // `said`: what the file's first lines say about flags this build does not
    // list — the page says the same when the file is saved (3.5.4, review B9).
    const { text, said } = llamaSwap.exportYaml(profileIds, buildId);
    const res = await dialog.showSaveDialog(getWindow(), {
      title: 'Export llama-swap YAML',
      defaultPath: 'llama-swap.yaml',
      filters: [{ name: 'YAML', extensions: ['yaml', 'yml'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true, text };
    require('node:fs').writeFileSync(res.filePath, text);
    return { ok: true, path: res.filePath, said };
  });
}

// --- orphans (M9) ---
function registerOrphansIpc() {
  handle('proc:orphans:adopt', (e, pid) => orphans.adoptOrphan(pid));
  handle('proc:orphans:kill', (e, pid) => orphans.killOrphan(pid));
}

// --- settings ---
function registerSettingsIpc() {
  handle('settings:get', (e, key, fallback) => getSetting(key, fallback));
  handle('settings:set', (e, key, value) => { setSetting(key, value); return { ok: true }; });
}

// --- app: the browser hand-off, the native dialogs, the generic file picker ---
function registerAppIpc(getWindow) {
  // Open a supervised server's web UI in the default browser. Localhost only —
  // Sindri makes no network calls beyond HF search and local llama-servers.
  handle('app:open-local', async (e, url) => {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url)) return { ok: false, reason: 'refused-url', detail: 'only http://127.0.0.1:<port>/ is opened' };
    try { await shell.openExternal(url); return { ok: true }; }
    catch (err) { return { ok: false, reason: 'open-failed', detail: err.message }; }
  });

  // Native window.confirm()/alert() break keyboard input on Windows: after the
  // modal closes, text fields ignore typing until the window is blurred and
  // refocused (long-standing Electron bug; bit the profile-name box live,
  // 2026-07-23). Renderer dialogs therefore go through the main process —
  // dialog.showMessageBox does not wound renderer focus. Renderer code must
  // never call bare alert()/confirm(); the m0 smoke greps for regressions.
  handle('app:confirm', async (e, message) => {
    const res = await dialog.showMessageBox(getWindow(), {
      type: 'question', message: String(message),
      buttons: ['OK', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
    });
    return res.response === 0;
  });
  // A confirm for something that cannot be undone: the OK button names the
  // act, Cancel is the default, and an optional checkbox carries one choice
  // (delete a model: "also delete the profiles that use it"). → { ok, checked }
  handle('app:confirm-option', async (e, opts) => {
    const o = opts || {};
    const res = await dialog.showMessageBox(getWindow(), {
      type: 'warning', message: String(o.message || ''), detail: o.detail ? String(o.detail) : undefined,
      buttons: [String(o.okLabel || 'OK'), 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
      ...(o.checkboxLabel ? { checkboxLabel: String(o.checkboxLabel), checkboxChecked: false } : {}),
    });
    return { ok: res.response === 0, checked: !!res.checkboxChecked };
  });
  handle('app:alert', async (e, message) => {
    await dialog.showMessageBox(getWindow(), {
      type: 'info', message: String(message), buttons: ['OK'], noLink: true,
    });
  });

  // Generic file picker for path-type flag fields (--mmproj, --grammar-file, ...).
  // defaultPath: start in a useful folder (current value, else the model's dir) —
  // adjunct files like mmproj live next to the model in practice.
  handle('app:pick-file', async (e, opts) => {
    const res = await dialog.showOpenDialog(getWindow(), {
      title: (opts && opts.title) || 'Select file',
      defaultPath: (opts && opts.defaultPath) || undefined,
      filters: (opts && opts.filters) || [{ name: 'All files', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
}

// One registrar per domain since session 8 (2026-09-06) — a grouping only,
// in the order the milestones were built. getWindow reaches the registrars
// that open native dialogs.
function registerIpc(getWindow) {
  registerBuildsIpc(getWindow);
  registerRegistryIpc();
  registerChatTemplateIpc();
  registerOverlayIpc();
  registerArgsIpc();
  registerGgufAndEstimateIpc();
  registerProfilesIpc();
  registerLoadModeIpc();
  registerModelsIpc(getWindow);
  registerLlamaSwapIpc(getWindow);
  registerOrphansIpc();
  registerSettingsIpc();
  registerAppIpc(getWindow);
}

module.exports = { registerIpc };
