'use strict';
// Model list export gate (PRD §4.20, 3.5.0). The list is made to be sent to
// other people, so the leg that matters most is what is NOT in it: no folder
// path, no launch flag, no system prompt, no API key, no proxy route. The rest
// proves the rows against the Profiles page's own reader, the links, the quant
// read from the file name, and both formats' escaping. No network, no
// llama-server: every model here is a small dummy file with a scan row.
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert } = require('./_smoke-helpers');

const USER_DATA = setupSmokeEnv('LIST');
const GB = 1024 ** 3;

app.whenReady().then(async () => {
  try {
    const db = require('../src/main/db').getDb();
    const profiles = require('../src/main/profiles');
    const models = require('../src/main/models');
    const { splitQuant } = await import('../src/main/shared/model-names.js');
    const ml = require('../src/main/model-list');

    // --- the quant comes from the file name ---------------------------------
    // Made-up names in the shapes real ones have. On the first eight the GGUF
    // header names another quant, or a shorter one.
    const NAMES = [
      ['Aurora-4-E2B-Instruct-SomeMaker-Balanced-Q8_K_P.gguf', 'Aurora-4-E2B-Instruct-SomeMaker-Balanced', 'Q8_K_P'],
      ['Harbor-Light-26B-A4B.i1-IQ4_XS.gguf', 'Harbor-Light-26B-A4B.i1', 'IQ4_XS'],
      ['Aurora-4-26B-A4B-Writer-V2-QAT-UD-Q4_K_XL.gguf', 'Aurora-4-26B-A4B-Writer-V2-QAT', 'UD-Q4_K_XL'],
      ['aurora4-12b-longctx-1.5M-Q4.gguf', 'aurora4-12b-longctx-1.5M', 'Q4'],
      ['Borealis2.5-24B-A2B-TMaker-MAX-IQ4_XS.gguf', 'Borealis2.5-24B-A2B-TMaker-MAX', 'IQ4_XS'],
      ['NVIDIA-Borealis-3.5-Bolt-E4B-Instruct-AD-Q4_K_M-00001-of-00001.gguf', 'NVIDIA-Borealis-3.5-Bolt-E4B-Instruct', 'AD-Q4_K_M'],
      ['Borealis3-Omni-2B-XT-maker-BF16.gguf', 'Borealis3-Omni-2B-XT-maker', 'BF16'],
      ['medgemma-2-26B-A4B-it-UD-Q4_K_XL.gguf', 'medgemma-2-26B-A4B-it', 'UD-Q4_K_XL'],
      ['Meadow-Borealis-3.5-Bolt-74B-A9B-24GB-Instruct-edited-F16.gguf', 'Meadow-Borealis-3.5-Bolt-74B-A9B-24GB-Instruct-edited', 'F16'],
      ['Aurora4-35B-A3B-Instruct-GSQ-RCO-IQ3_S-00001-of-00002.gguf', 'Aurora4-35B-A3B-Instruct-GSQ-RCO', 'IQ3_S'],
      ['LFM2-1.2B-RAG.Q8_0.gguf', 'LFM2-1.2B-RAG', 'Q8_0'],
      ['gemma-4-12b-it-q4_0.gguf', 'gemma-4-12b-it', 'Q4_0'],
      // a tag that is not at the end names the quant and stays in the name
      ['PaperKite-20B-Q4_K_M-imat.gguf', 'PaperKite-20B-Q4_K_M-imat', 'Q4_K_M'],
      // no tag at all, and a name that is nothing but one
      ['Qwen3.8-27B-QAT.gguf', 'Qwen3.8-27B-QAT', null],
      ['Q4_K_M.gguf', 'Q4_K_M', 'Q4_K_M'],
    ];
    for (const [file, model, quant] of NAMES) {
      const r = splitQuant(file);
      assert(r.model === model && r.quant === quant, `${file} -> ${JSON.stringify(r)}, expected ${model} / ${quant}`);
    }
    ok(`quant from the file name: ${NAMES.length} names`);

    // --- the fixture ----------------------------------------------------------
    const lib = path.join(USER_DATA, 'lib');
    const outside = path.join(USER_DATA, 'elsewhere', 'deep', 'er');
    models.setModelDirs([path.join(USER_DATA, 'lib')]);
    const put = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); return p; };
    const scan = (p, meta) => db.prepare("INSERT OR REPLACE INTO models (path, sha_or_mtime, metadata_json, last_scanned) VALUES (?, '1', ?, '2026-12-13T00:00:00.000Z')").run(p, JSON.stringify(meta));
    const save = async (name, modelPath, args = {}, extra = {}) => {
      const r = await profiles.saveProfile({ name, buildId: null, args: { '--model': modelPath, ...args }, ...extra });
      assert(r.ok !== false && r.id, `profile ${name} saved: ${JSON.stringify(r)}`);
      return r.id;
    };
    const speed = (id, tokS) => db.prepare("INSERT INTO runs (profile_id, started_at, status, args_json, tok_s) VALUES (?, '2026-12-12T10:00:00.000Z', 'stopped', '{}', ?)").run(id, tokS);

    const harbor = put(path.join(lib, 'somemaker', 'Harbor-Light-26B-A4B-i1-GGUF', 'Harbor-Light-26B-A4B.i1-IQ4_XS.gguf'));
    scan(harbor, { quantName: 'BF16', sizeBytes: 13 * GB, isMoE: true });
    const nested = put(path.join(lib, 'othermaker', 'Winter-Field-35B-GGUF', 'Q4_K_M', 'Winter-Field-35B-Q4_K_M.gguf'));
    scan(nested, { quantName: 'Q4_K_M', sizeBytes: 2 * GB, isMoE: true });
    const unsorted = put(path.join(lib, 'Unsorted', 'Bolt-E4B-AD-Q4_K_M.gguf'));
    scan(unsorted, { quantName: 'Q8_0', sizeBytes: 1 * GB, isMoE: false });
    const away = put(path.join(outside, 'Private-Thing-Q6_K.gguf'));
    scan(away, { quantName: 'Q6_K', sizeBytes: 1 * GB, isMoE: false });
    const embed = put(path.join(lib, 'unsloth', 'embeddinggemma-2-GGUF', 'embeddinggemma-2-Q8_0.gguf'));
    scan(embed, { quantName: 'Q8_0', sizeBytes: GB / 2, isMoE: false, poolingType: 1 });
    const unscanned = put(path.join(lib, 'someone', 'Never-Scanned-GGUF', 'Never-Scanned-Q5_K_M.gguf'));
    const gone = path.join(lib, 'someone', 'Gone-GGUF', 'Gone-Q4_0.gguf');

    const SECRETS = { prompt: 'You are Robin and the vault code is tangerine', key: 'sk-local-9f3b77', route: 'private-route-name' };
    const pipe = await save('Harbor | night shift \u2014 64k', harbor, {
      '--ctx-size': '65536', '--mmproj': put(path.join(lib, 'somemaker', 'Harbor-Light-26B-A4B-i1-GGUF', 'mmproj-f16.gguf')),
      '--spec-type': 'none', '--api-key': SECRETS.key, '--webui-config': JSON.stringify({ systemMessage: SECRETS.prompt }),
    }, { proxyEnabled: true, proxyRoute: SECRETS.route });
    speed(pipe, 110.15);
    const draft = await save('Harbor_drafting', harbor, { '--ctx-size': '128000', '--model-draft': put(path.join(lib, 'a', 'b', 'drafter-Q8_0.gguf')) });
    speed(draft, 7.26);
    await save('=HYPERLINK("http://x","click")', nested, { '--ctx-size': '200000', '--spec-type': 'draft-mtp' });
    await save('Bolt', unsorted, { '--ctx-size': '0' });
    await save('Away', away);
    await save('Embedder', embed, { '--embeddings': true, '--ctx-size': '262144' });
    await save('Fresh', unscanned);
    await save('Gone', gone, { '--ctx-size': '4096' });

    // --- the rows ---------------------------------------------------------------
    const list = ml.currentList();
    const row = (name) => list.rows.find((r) => r.profile === name);
    assert(list.rows.length === 7 && !row('Gone'), `a profile whose model file is gone is left out: ${list.rows.map((r) => r.profile).join()}`);
    assert(list.omitted === 1, `and counted: ${list.omitted}`);
    assert(list.models === 6, `each model counted once: ${list.models}`);
    assert(list.totalBytes === 17.5 * GB, `each model's bytes counted once: ${list.totalBytes / GB}`);
    const p = row('Harbor | night shift \u2014 64k');
    assert(p.model === 'Harbor-Light-26B-A4B.i1' && p.quant === 'IQ4_XS', `the file name beats the header's BF16: ${p.model} / ${p.quant}`);
    const shown = profiles.listProfiles().find((x) => x.id === pipe);
    assert(p.tokS === shown.lastTokS && p.tokS === 110.15 && p.sizeBytes === shown.sizeBytes, "t/s and size are the Profiles page's own");
    assert(p.types.join() === 'MoE,vision', `--spec-type none is not a drafter: ${p.types.join()}`);
    assert(row('Harbor_drafting').types.join() === 'MoE,drafter', `a draft model is: ${row('Harbor_drafting').types.join()}`);
    assert(row('=HYPERLINK("http://x","click")').types.join() === 'MoE,drafter', 'an in-model MTP head is');
    assert(row('Embedder').types.join() === 'embedding' && row('Embedder').tokS === null, 'an embedder is named and has no t/s');
    assert(row('Bolt').ctx === null, '--ctx-size 0 is "the model\'s own", not a context of 0');
    assert(row('Fresh').sizeBytes === null && row('Fresh').quant === 'Q5_K_M', 'a never-scanned model still lists, without a size');
    const order = list.rows.map((r) => r.model.toLowerCase());
    assert(order.join() === [...order].sort((a, b) => a.localeCompare(b)).join(), `sorted by model: ${order.join()}`);
    ok('rows: one per profile, the Profiles page\'s numbers, totals per model file');

    // --- the links --------------------------------------------------------------
    assert(p.repo === 'somemaker/Harbor-Light-26B-A4B-i1-GGUF', `publisher/repo: ${p.repo}`);
    assert(row('=HYPERLINK("http://x","click")').repo === 'othermaker/Winter-Field-35B-GGUF', 'a subfolder inside the repo still names the repo');
    assert(row('Bolt').repo === null, `a file one folder deep has no repo: ${row('Bolt').repo}`);
    assert(row('Away').repo === null, `nor one outside the model folders: ${row('Away').repo}`);
    const sibling = ml.buildList({ profiles: [{ name: 's', modelPath: 'X:\\lib2\\pub\\repo\\m-Q4_0.gguf', args: {}, missingFiles: [] }], modelDirs: ['X:\\lib'] });
    assert(sibling.rows[0].repo === null, 'X:\\lib2 is not inside X:\\lib');
    const twoRoots = ml.buildList({ profiles: [{ name: 's', modelPath: 'X:\\lib\\models\\pub\\repo\\m-Q4_0.gguf', args: {}, missingFiles: [] }], modelDirs: ['X:\\lib', 'X:\\lib\\models'] });
    assert(twoRoots.rows[0].repo === 'pub/repo', `the innermost model folder decides: ${twoRoots.rows[0].repo}`);
    ok('links: publisher/repo from the folders, and none where there is none');

    // --- Markdown --------------------------------------------------------------
    const now = new Date(2026, 11, 13, 21, 30); // local evening: already the 14th in UTC
    const md = ml.toMarkdown(list, { includeNames: true, gpu: 'NVIDIA GeForce RTX 5080, 16 GB', now });
    const lines = md.split('\n');
    const table = lines.filter((l) => l.startsWith('|'));
    const cells = (l) => l.replace(/\\\|/g, '\u0001').split('|').length - 2;
    assert(table.length === 9 && table.every((l) => cells(l) === 7), `7 columns on every line: ${table.map(cells).join()}`);
    assert(md.includes('2026-12-13') && !md.includes('2026-12-14'), 'the date is the local one');
    assert(md.includes('NVIDIA GeForce RTX 5080, 16 GB') && /7 profiles/.test(md) && /6 models/.test(md) && /17\.5 GB/.test(md), `the header: ${lines.slice(0, 8).join(' / ')}`);
    assert(/were not checked/.test(md), 'the header says the links are not checked');
    const harborLine = table.find((l) => l.includes('night shift'));
    assert(harborLine === '| [Harbor-Light-26B-A4B.i1](https://huggingface.co/somemaker/Harbor-Light-26B-A4B-i1-GGUF) | IQ4_XS | 13.0 GB | 64k | 110 | MoE, vision | Harbor \\| night shift \u2014 64k |', `the row: ${harborLine}`);
    assert(table.find((l) => l.includes('Harbor_drafting')).includes('| 128k | 7.3 | MoE, drafter |'), '128000 reads 128k; a slow speed keeps a decimal');
    assert(table.find((l) => l.includes('Embedder')).includes('| 256k | \u2014 | embedding |'), '262144 reads 256k; no speed is a dash');
    const unknownGpu = ml.toMarkdown(list, { includeNames: true, gpu: null, now });
    assert(!/null|undefined|NaN/.test(md + unknownGpu), 'nothing unknown leaks as a word');
    ok('Markdown: header, columns, escaping, local date');

    // --- CSV ----------------------------------------------------------------------
    const csv = ml.toCsv(list, { includeNames: true });
    assert(csv.charCodeAt(0) === 0xFEFF, 'a UTF-8 BOM, or Excel mangles the dash');
    const csvLines = csv.slice(1).trimEnd().split('\r\n');
    assert(csvLines.length === 8, `a header and 7 rows: ${csvLines.length}`);
    assert(csvLines[0] === '"Model","Quant","Size (GB)","Context","t/s","Type","Hugging Face","Profile"', csvLines[0]);
    const csvHarbor = csvLines.find((l) => l.includes('night shift'));
    assert(csvHarbor === '"Harbor-Light-26B-A4B.i1","IQ4_XS","13.0","65536","110.2","MoE, vision","https://huggingface.co/somemaker/Harbor-Light-26B-A4B-i1-GGUF","Harbor | night shift \u2014 64k"', csvHarbor);
    assert(csvLines.some((l) => l.endsWith('"\'=HYPERLINK(""http://x"",""click"")"')), 'a name that starts like a formula stays text in a spreadsheet');
    assert(!/null|undefined|NaN/.test(csv), 'an unknown is an empty field');
    ok('CSV: BOM, quoting, a formula-shaped name kept as text');

    // --- what is never in it --------------------------------------------------
    for (const includeNames of [true, false]) {
      const texts = { markdown: ml.toMarkdown(list, { includeNames, gpu: 'GPU', now }), csv: ml.toCsv(list, { includeNames }) };
      for (const [fmt, text] of Object.entries(texts)) {
        const at = `${fmt}, names ${includeNames ? 'on' : 'off'}`;
        assert(!/[A-Za-z]:\\/.test(text) && !text.includes(USER_DATA) && !text.includes('elsewhere'), `no folder path (${at})`);
        assert(!/(^|[\s"|])--[a-z]/.test(text), `no launch flag (${at})`);
        for (const [what, s] of Object.entries(SECRETS)) assert(!text.includes(s), `no ${what} (${at})`);
        if (!includeNames) assert(!/night shift|Harbor_drafting|HYPERLINK|Embedder|Profile/.test(text.replace(/\d+ profiles/, '')), `no profile name or column (${at})`);
      }
    }
    ok('never in it: paths, flags, system prompt, API key, route; names only when asked');

    // --- writing the file -------------------------------------------------------
    const out = path.join(USER_DATA, 'list.md');
    const w = ml.writeList(out, md);
    assert(w.ok && w.path === out && fs.readFileSync(out, 'utf8') === md, 'the file holds the text');
    const bad = ml.writeList(path.join(USER_DATA, 'no-such-folder', 'list.md'), md);
    assert(bad.ok === false && bad.reason === 'write-failed' && /no-such-folder/.test(bad.detail), `a refused write says so: ${JSON.stringify(bad)}`);
    db.prepare('DELETE FROM profiles').run();
    assert(ml.currentList().rows.length === 0, 'no profiles, no rows');
    ok('writing: the file, a refused write in words, an empty library');

    pass();
  } catch (e) {
    fail(e.stack || String(e));
  }
});
