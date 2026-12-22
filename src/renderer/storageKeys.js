// localStorage keys the renderer keeps per-viewer preferences under, named
// once (ModelPicker already had its own map; the pages inlined theirs).
export const STORAGE = Object.freeze({
  profileSort: 'sindri.profileSort',
  profileFilterMoe: 'sindri.profileFilterMoe',
  profileFilterVlm: 'sindri.profileFilterVlm',
  profileSidebarW: 'sindri.profileSidebarW',
  sweepDraftDim: 'sindri.sweepDraftDim',
  proxyCallersOpen: 'sindri.proxyCallersOpen',
  proxyRoutesOpen: 'sindri.proxyRoutesOpen',
});
