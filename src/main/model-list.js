'use strict';
// Export model list (PRD §4.20, 3.5.0): one row per profile — the model, where
// it came from, its size and how fast it runs here — as Markdown or CSV, made
// to be sent to other people.
//
// Because it leaves this PC, a row is built from a short list of named fields
// and nothing else: no folder path, no launch flag, no system prompt, no API
// key, no proxy route. The `list` gate holds both formats to that.
//
// No network (hard rule 6): the Hugging Face link is read from the folder
// names and not checked, and the Markdown says so.

const fs = require('node:fs');
const { getModelDirs } = require('./models');
const profiles = require('./profiles');
const hardware = require('./hardware');
const { relPathFor } = require('./backup-files');
const { parseRepoId } = require('./model-download');
const { argsDraft } = require('./draft-dim');
const { draftModelPathOf } = require('./shared/draft-flag.js');
const { isEmbeddingArgs } = require('./shared/serving.js');
const { splitQuant, baseName } = require('./shared/model-names.js');

const GB = 1024 ** 3; // the app's "GB" everywhere (renderer/format.js fmtGb)

// --- rows ---------------------------------------------------------------------

// "publisher/repo" from where the file sits in a model folder, or null. The
// library's layout is publisher\repo\[subfolder\]file, so a file fewer than two
// folders deep (Unsorted\x.gguf) has no repo to name. Innermost model folder
// first, for a library that lists both a folder and one inside it.
function repoOf(modelPath, modelDirs) {
  const dirs = [...(modelDirs || [])].sort((a, b) => b.length - a.length);
  const { relPath, root } = relPathFor(modelPath, dirs);
  if (!root) return null;
  const segs = relPath.split(/[\\/]/);
  return segs.length >= 3 ? parseRepoId(`${segs[0]}/${segs[1]}`) : null;
}

function typesOf(p) {
  const args = p.args || {};
  const out = [];
  if (p.isMoE) out.push('MoE');
  if (args['--mmproj']) out.push('vision'); // the Profiles page's green eye
  if (argsDraft(args, { spec: '--spec-type' }) || draftModelPathOf(args)) out.push('drafter');
  if (isEmbeddingArgs(args)) out.push('embedding');
  return out;
}

// A profile whose model file is gone is not a model you have: left out, and
// counted so the page can say so.
const hasModelFile = (p) => !!p.modelPath && !(p.missingFiles || []).some((f) => f.flag === '--model');

// profiles: the listProfiles() shape. → { rows, models, totalBytes, omitted }
function buildList({ profiles: all, modelDirs }) {
  const kept = all.filter(hasModelFile);
  const sizes = new Map(); // one entry per model file: several profiles can share one
  const rows = kept.map((p) => {
    sizes.set(p.modelPath.toLowerCase(), p.sizeBytes || 0);
    const { model, quant } = splitQuant(baseName(p.modelPath));
    return {
      model,
      quant: quant || p.quant || null,
      sizeBytes: p.sizeBytes || null,
      ctx: p.ctx || null, // 0 = "the model's own context"
      tokS: p.lastTokS != null ? p.lastTokS : null,
      types: typesOf(p),
      repo: repoOf(p.modelPath, modelDirs),
      profile: p.name,
    };
  });
  rows.sort((a, b) => a.model.toLowerCase().localeCompare(b.model.toLowerCase()) || a.profile.localeCompare(b.profile));
  return {
    rows,
    models: sizes.size,
    totalBytes: [...sizes.values()].reduce((a, b) => a + b, 0),
    omitted: all.length - kept.length,
  };
}

function currentList() {
  return buildList({ profiles: profiles.listProfiles(), modelDirs: getModelDirs() });
}

// --- formats ------------------------------------------------------------------

const urlOf = (repo) => (repo ? `https://huggingface.co/${repo}` : null);

// 65536 -> "64k", 262144 -> "256k", 128000 -> "128k": both habits of writing a
// round number, each shown as the round number it was.
function fmtCtx(n) {
  if (!n) return null;
  if (n < 1000) return String(n);
  return n % 1000 === 0 ? `${n / 1000}k` : `${Math.round(n / 1024)}k`;
}

const fmtTokS = (v) => (v == null ? null : v >= 10 ? String(Math.round(v)) : v.toFixed(1));

// A table cell: one line, with the characters Markdown would act on escaped.
// An underscore inside a word is left alone — it is literal there, and the
// list is also read as plain text.
function mdCell(v) {
  if (v == null || v === '') return '—';
  return String(v).replace(/\s+/g, ' ').trim()
    .replace(/[\\|`*[\]<>]/g, '\\$&')
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_');
}

// Local calendar date: an evening export must not carry tomorrow's UTC date.
function localDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function toMarkdown(list, { includeNames = true, gpu = null, now = new Date() } = {}) {
  const head = ['Model', 'Quant', 'Size', 'Context', 't/s', 'Type'];
  const align = ['---', '---', '---:', '---:', '---:', '---'];
  if (includeNames) { head.push('Profile'); align.push('---'); }
  const line = (cells) => `| ${cells.join(' | ')} |`;
  const body = list.rows.map((r) => {
    const name = mdCell(r.model);
    const cells = [
      r.repo ? `[${name}](${urlOf(r.repo)})` : name,
      mdCell(r.quant),
      mdCell(r.sizeBytes ? `${(r.sizeBytes / GB).toFixed(1)} GB` : null),
      mdCell(fmtCtx(r.ctx)),
      mdCell(fmtTokS(r.tokS)),
      mdCell(r.types.join(', ')),
    ];
    if (includeNames) cells.push(mdCell(r.profile));
    return line(cells);
  });
  return [
    '# Local model list',
    '',
    `${localDate(now)} · ${plural(list.models, 'model')} · ${plural(list.rows.length, 'profile')} · ${(list.totalBytes / GB).toFixed(1)} GB`,
    '',
    `Speeds (t/s) are the last one measured for each setup on one PC${gpu ? ` (${gpu})` : ''}; yours will differ. `
      + 'Links should lead to the Hugging Face repo each model came from, but they were not checked: a repo may be gone by now.',
    '',
    line(head),
    line(align),
    ...body,
    '',
  ].join('\n');
}

// Every field quoted; CRLF and a UTF-8 BOM for Excel. Names come from other
// people's repos, so one that starts like a formula is kept as text.
function csvField(v) {
  let s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

function toCsv(list, { includeNames = true } = {}) {
  const head = ['Model', 'Quant', 'Size (GB)', 'Context', 't/s', 'Type', 'Hugging Face'];
  if (includeNames) head.push('Profile');
  const rows = list.rows.map((r) => {
    const f = [
      r.model, r.quant, r.sizeBytes ? (r.sizeBytes / GB).toFixed(1) : null, r.ctx,
      r.tokS != null ? r.tokS.toFixed(1) : null, r.types.join(', '), urlOf(r.repo),
    ];
    if (includeNames) f.push(r.profile);
    return f;
  });
  return '﻿' + [head, ...rows].map((r) => r.map(csvField).join(',')).join('\r\n') + '\r\n';
}

// --- save and IPC ---------------------------------------------------------------

// A refused write comes back as a sentence, not a throw: the usual cause is the
// last export still open in Excel.
function writeList(filePath, text) {
  try {
    fs.writeFileSync(filePath, text, 'utf8');
    return { ok: true, path: filePath };
  } catch (e) {
    console.error('[model-list] writing the list failed:', e.message);
    const open = ['EBUSY', 'EPERM', 'EACCES'].includes(e.code) ? ' Is it open in another program?' : '';
    return { ok: false, reason: 'write-failed', detail: `Could not write ${filePath}: ${e.message}.${open}` };
  }
}

const FORMATS = {
  md: { title: 'Save the model list as Markdown', name: 'Markdown', render: toMarkdown },
  csv: { title: 'Save the model list as CSV', name: 'CSV', render: toCsv },
};

async function render(format, opts) {
  const list = currentList();
  const counts = { profiles: list.rows.length, models: list.models, omitted: list.omitted };
  if (!list.rows.length) return { ok: false, reason: 'empty', detail: 'No profile has a model file on disk, so there is nothing to list.', ...counts };
  const now = new Date();
  const text = FORMATS[format].render(list, { includeNames: !(opts && opts.includeNames === false), gpu: await hardware.gpuLabel(), now });
  return { ok: true, text, now, ...counts };
}

function registerModelList(getWindow) {
  const { handle } = require('./ipc-handle');
  // Markdown for the clipboard; the renderer does the copying.
  handle('model-list:text:get', async (e, opts) => {
    const { now, ...r } = await render('md', opts);
    void now;
    return r;
  });
  handle('model-list:file:save', async (e, opts) => {
    const format = opts && opts.format === 'csv' ? 'csv' : 'md';
    const { text, now, ...r } = await render(format, opts);
    if (!r.ok) return r;
    const { app, dialog } = require('electron');
    const path = require('node:path');
    const res = await dialog.showSaveDialog(getWindow(), {
      title: FORMATS[format].title,
      defaultPath: path.join(app.getPath('documents'), `model-list-${localDate(now)}.${format}`),
      filters: [{ name: FORMATS[format].name, extensions: [format] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, reason: 'canceled' };
    return { ...r, ...writeList(res.filePath, text) };
  });
}

module.exports = { registerModelList, currentList, buildList, toMarkdown, toCsv, writeList };
