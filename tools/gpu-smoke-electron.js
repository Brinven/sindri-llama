'use strict';
// Which graphics card this PC has, and what Sindri says about it (3.5.5,
// review B19 and C10; PRD §4.22). Two things must hold above the rest: "no
// NVIDIA card" is said only when the driver's own tool was asked and answered
// so, and the updater's warning names the case this PC is in — a new driver
// helps two of the three and not the third.
//
// The answers of other PCs come from a stand-in nvidia-smi (_standin-smi.js),
// run as a real child process. Where each comes from:
//   - the RTX 5080's table, its csv line, "No devices were found" with exit 6
//     and the unknown field's exit 2 are this PC's own, 2026-12-17
//   - the 580.65.06 table is NVIDIA's, from its CUDA compatibility guide
//   - every other card and driver is made up from those shapes. No second
//     card, no GTX and no RTX 20 has been in front of Sindri.
// The compute capabilities are NVIDIA's; what each needs is worked by hand
// from NVIDIA's table 3 and the contents of b13359's ggml-cuda.dll.
const path = require('node:path');
const { app } = require('electron');
const { setupSmokeEnv, fail, pass, ok, assert } = require('./_smoke-helpers');

setupSmokeEnv('GPU');

const STANDIN = [process.execPath, path.join(__dirname, '_standin-smi.js')];
const HEADER_621 = [
  'Wed Dec 16 18:49:36 2026       ',
  '+-----------------------------------------------------------------------------------------+',
  '| NVIDIA-SMI 621.24                 KMD Version: 621.24        CUDA UMD Version: 13.5     |',
  '+-----------------------------------------+------------------------+----------------------+',
].join('\r\n');
const HEADER_580 = [
  '+-----------------------------------------------------------------------------+',
  '| NVIDIA-SMI 580.65.06 Driver Version: 580.65.06 CUDA Version: 13.0 |',
  '|-------------------------------+----------------------+----------------------+',
].join('\n');
const header = (driver, cuda) => HEADER_580.replaceAll('580.65.06', driver).replace('13.0', cuda);

app.whenReady().then(async () => {
  try {
    require('../src/main/db').getDb();
    const hardware = require('../src/main/hardware');
    const notices = require('../src/main/gpu-notices');
    const { setSetting } = require('../src/main/db');
    process.env.ELECTRON_RUN_AS_NODE = '1'; // for the stand-in; this process is already up

    const onPc = async (answers, { timeoutMs } = {}) => {
      process.env.SINDRI_SMOKE_SMI = JSON.stringify(answers);
      hardware.configure({ smiCommand: STANDIN, smiTimeoutMs: timeoutMs || 15_000 });
      return hardware.gpuSurvey();
    };

    // --- what the driver's tool says ----------------------------------------
    const mine = { cards: { out: 'NVIDIA GeForce RTX 5080, 16303\r\n' }, caps: { out: '12.0\r\n' }, header: { out: HEADER_621 } };
    let gpu = await onPc(mine);
    assert(gpu.status === 'ok' && gpu.cards.length === 1, `one card: ${JSON.stringify(gpu)}`);
    assert(gpu.cards[0].name === 'NVIDIA GeForce RTX 5080' && gpu.cards[0].totalMb === 16303 && gpu.cards[0].computeCap === 12, `its name, memory and generation: ${JSON.stringify(gpu.cards)}`);
    assert(gpu.driver === '621.24' && gpu.driverCuda === '13.5', `the driver and its CUDA, from the newer table: ${gpu.driver} / ${gpu.driverCuda}`);
    gpu = await onPc({ ...mine, header: { out: HEADER_580 } });
    assert(gpu.driver === '580.65.06' && gpu.driverCuda === '13.0', `and from the older one, NVIDIA's own example: ${gpu.driver} / ${gpu.driverCuda}`);
    ok('one card: name, memory, generation, driver and its CUDA, from both shapes of the table');

    const two = { cards: { out: 'NVIDIA GeForce RTX 5080, 16303\r\nNVIDIA GeForce RTX 4060, 8188\r\n' }, caps: { out: '12.0\r\n8.9\r\n' }, header: { out: HEADER_621 } };
    gpu = await onPc(two);
    assert(gpu.status === 'ok' && gpu.cards.length === 2 && gpu.cards[1].name === 'NVIDIA GeForce RTX 4060' && gpu.cards[1].totalMb === 8188 && gpu.cards[1].computeCap === 8.9,
      `two cards, each with its own generation: ${JSON.stringify(gpu.cards)}`);
    ok('two cards are two cards, Windows line endings and all');

    // The tool may print a line that is no card beside the cards (a warning of
    // its own about one of them). It made a second card out of one, and the
    // strip said so. A card whose memory is not told is still a card.
    const WARNS = 'WARNING: infoROM is corrupted at gpu 0000:01:00.0\r\n';
    gpu = await onPc({ cards: { out: mine.cards.out + WARNS }, caps: { out: mine.caps.out + WARNS }, header: mine.header });
    assert(gpu.status === 'ok' && gpu.cards.length === 1 && gpu.cards[0].totalMb === 16303 && gpu.cards[0].computeCap === 12,
      `a warning beside one card is not a second card, and costs it nothing: ${JSON.stringify(gpu.cards)}`);
    gpu = await onPc({ cards: { out: WARNS }, caps: { out: WARNS }, header: mine.header });
    assert(gpu.status === 'no-answer' && gpu.detail.includes('infoROM'), `a warning and no card is no answer, in the tool's words: ${JSON.stringify(gpu)}`);
    gpu = await onPc({ cards: { out: 'NVIDIA RTX PRO 6000, [N/A]\r\nNVIDIA GeForce RTX 4060, 8188\r\n' }, caps: { out: '[N/A]\r\n8.9\r\n' }, header: mine.header });
    assert(gpu.cards.length === 2 && hardware.cardLabel(gpu.cards[0]) === 'NVIDIA RTX PRO 6000' && gpu.cards[0].computeCap === null && gpu.cards[1].computeCap === 8.9,
      `a card whose memory and generation are not told is still a card: ${JSON.stringify(gpu.cards)}`);
    ok('a line that is no card is not counted as one; a card with a field not told is');

    // An old nvidia-smi may not know compute_cap, and answers the whole query
    // with exit 2: the card and the driver must still be read.
    gpu = await onPc({ cards: { out: 'NVIDIA GeForce GTX 1660, 6144\n' }, header: { out: header('456.71', '11.1') } });
    assert(gpu.status === 'ok' && gpu.cards.length === 1 && gpu.cards[0].computeCap === null && gpu.driver === '456.71',
      `a field the tool does not know costs that field and nothing else: ${JSON.stringify(gpu)}`);
    gpu = await onPc({ cards: mine.cards, caps: mine.caps, header: { out: 'something else\n', code: 0 } });
    assert(gpu.status === 'ok' && gpu.driver === null && gpu.driverCuda === null, `a table that cannot be read is an unknown driver: ${JSON.stringify(gpu)}`);
    ok('an unknown field or an unreadable table leaves that one thing unknown');

    // Asked, and there is none — against: could not ask.
    gpu = await onPc({ cards: { out: 'No devices were found\r\n', code: 6 }, header: { out: 'No devices were found\r\n', code: 6 } });
    assert(gpu.status === 'none' && gpu.cards.length === 0, `exit 6, "No devices were found": ${JSON.stringify(gpu)}`);
    hardware.configure({ smiCommand: ['sindri-no-such-tool'] });
    gpu = await hardware.gpuSurvey();
    assert(gpu.status === 'no-tool' && gpu.cards.length === 0, `no nvidia-smi to be found is its own answer: an old driver may keep it where nothing looks: ${JSON.stringify(gpu)}`);
    const noTool = gpu;
    ok('no card, by the tool\'s own word; and no tool to ask, which is not the same');

    const COMM = "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.";
    gpu = await onPc({ cards: { out: COMM + '\r\n', code: 9 } });
    assert(gpu.status === 'no-answer' && gpu.detail.includes('communicate with the NVIDIA driver'), `exit 9 is not "no card", and its own words are kept: ${JSON.stringify(gpu)}`);
    gpu = await onPc({ cards: { out: '', code: 0 } });
    assert(gpu.status === 'no-answer', `an empty answer is no answer: ${JSON.stringify(gpu)}`);
    const t0 = Date.now();
    gpu = await onPc({ cards: { hang: true }, caps: { hang: true }, header: { hang: true } }, { timeoutMs: 1500 });
    assert(gpu.status === 'no-answer' && /1\.5 s|2 s/.test(gpu.detail) && Date.now() - t0 < 6000, `a tool that hangs is given up on, and is not "no card": ${JSON.stringify(gpu)} after ${Date.now() - t0} ms`);
    const hung = gpu;
    ok('could not ask: exit 9, an empty answer and a hang are none of them "no card"');

    // --- the strip ----------------------------------------------------------
    const one = await onPc(mine);
    const pair = await onPc(two);
    const none = { status: 'none', cards: [], driver: null, driverCuda: null, detail: null };
    assert(notices.stripFor(one) === null, 'one card: nothing is said');
    assert(notices.stripFor(hung) === null, 'a driver that did not answer: nothing is claimed');
    const noCard = notices.stripFor(none);
    assert(noCard && /No NVIDIA/.test(noCard.text) && /sweep/.test(noCard.text) && /processor/.test(noCard.text), `no card: said, with what it costs: ${JSON.stringify(noCard)}`);
    assert(!/install/i.test(noCard.text) && !/nvidia-smi/.test(noCard.text), `the tool was asked: nobody is sent for a driver: ${noCard.text}`);
    const unfound = notices.stripFor(noTool);
    assert(unfound && unfound.id !== noCard.id && /nvidia-smi/.test(unfound.text) && /If this PC has/.test(unfound.text) && /newest driver/.test(unfound.text) && /sweep/.test(unfound.text),
      `no tool to ask: what was looked for, what to do if there is a card, and what it costs: ${JSON.stringify(unfound)}`);
    const twoCards = notices.stripFor(pair);
    assert(twoCards && twoCards.text.includes('2 NVIDIA') && twoCards.text.includes('NVIDIA GeForce RTX 5080, 16 GB') && twoCards.text.includes('--device'),
      `two cards: which one Sindri reads, and the way to keep a model on one: ${JSON.stringify(twoCards)}`);
    assert(/spreads/.test(twoCards.text) && !/(ignore|unused|not used)/i.test(twoCards.text), `and never that llama.cpp leaves the second alone — it does not: ${twoCards.text}`);
    assert(/keep a model on that card/.test(twoCards.text), `the card to keep it on is the one the numbers are from: ${twoCards.text}`);
    ok('the strip: no card, no tool and two cards; silent for one card and for no answer');

    // Dismissed means this state of this PC, not for ever.
    const stateOn = async (answers) => { await onPc(answers); return notices.currentState(); };
    let st = await stateOn(two);
    assert(st.strip && st.strip.id === twoCards.id, `shown: ${JSON.stringify(st.strip)}`);
    notices.dismissStrip(st.strip.id);
    st = await stateOn(two);
    assert(st.strip === null, `dismissed, and not shown again: ${JSON.stringify(st.strip)}`);
    st = await stateOn({ ...two, cards: { out: 'NVIDIA GeForce RTX 5080, 16303\r\nNVIDIA GeForce RTX 5090, 32607\r\n' } });
    assert(st.strip && st.strip.text.includes('2 NVIDIA'), `other cards are news: ${JSON.stringify(st.strip)}`);
    st = await stateOn({ cards: { out: 'No devices were found\r\n', code: 6 } });
    assert(st.strip && /No NVIDIA/.test(st.strip.text), `and so is no card: ${JSON.stringify(st.strip)}`);
    ok('Dismiss is remembered for the cards it was pressed for, and for no others');

    // --- the Setup page's line ----------------------------------------------
    assert((await stateOn(mine)).line === 'NVIDIA GeForce RTX 5080, 16 GB · driver 621.24, CUDA 13.5', `one card: ${(await stateOn(mine)).line}`);
    const pairLine = (await stateOn(two)).line;
    assert(pairLine.includes('RTX 5080, 16 GB') && pairLine.includes('RTX 4060, 8 GB') && /reads the first/.test(pairLine), `two: both named, and which is read: ${pairLine}`);
    assert(/No NVIDIA/.test((await stateOn({ cards: { out: 'No devices were found', code: 6 } })).line), 'none: said');
    const lost = notices.lineFor(noTool);
    assert(/No NVIDIA card found/.test(lost) && /nvidia-smi/.test(lost), `no tool: said, with what was looked for: ${lost}`);
    const silent = (await stateOn({ cards: { out: COMM, code: 9 } })).line;
    assert(/did not answer/.test(silent) && silent.includes('communicate') && !/No NVIDIA/.test(silent), `no answer: said as that, with the tool's words: ${silent}`);
    ok('the Setup line names the cards and the driver, dismissed or not');

    // --- what the updater's builds need (C10) -------------------------------
    // Worked by hand. NVIDIA, release notes, table 3: 13.x needs driver 580 or
    // newer. b13359's ggml-cuda.dll: compiled code for 8.6, 8.9, 10.3, 12.0
    // and 12.1; PTX alone for 7.5, 8.0 and 9.0, which an older driver than the
    // toolkit's cannot finish; nothing below 7.5.
    const pc = (cap, driver, driverCuda, name = 'NVIDIA Card') => ({ status: 'ok', driver, driverCuda, detail: null, cards: [{ name, totalMb: 8192, computeCap: cap }] });
    const offered = { major: 13, minor: 5 };  // a checked release: cuda-13.5
    const beforeCheck = { major: 13, minor: null }; // the setting alone: cuda-13
    const rows = [
      // what, the PC, the build, then what must be in the one sentence (null: nothing is said)
      ['RTX 5080 on 621.24', pc(12, '621.24', '13.5'), offered, null],
      ['RTX 4060 on 580.88: ready-made code, 13.0 is enough', pc(8.9, '580.88', '13.0'), offered, null],
      ['RTX 3060 on 579.99: one under', pc(8.6, '579.99', '12.9'), offered, ['580', '579.99']],
      ['RTX 3060 on 566.36, before any check', pc(8.6, '566.36', '12.7'), beforeCheck, ['580', '566.36']],
      ['a driver number of four digits', pc(8.6, '1002.10', '15.0'), offered, null],
      ['RTX 2070 on 591.44: the driver must finish the code', pc(7.5, '591.44', '13.1', 'NVIDIA GeForce RTX 2070'), offered, ['13.5', '13.1', '591.44', 'RTX 2070']],
      ['the same before any check: the build is not known yet', pc(7.5, '591.44', '13.1'), beforeCheck, null],
      ['RTX 2070 on 621.24', pc(7.5, '621.24', '13.5'), offered, null],
      ['RTX 2070, 13.10 is newer than 13.5', pc(7.5, '660.10', '13.10'), offered, null],
      ['RTX 2070 on a CUDA 14 driver', pc(7.5, '700.10', '14.0'), offered, null],
      ['RTX 2070 on 566.36: the plainer reason', pc(7.5, '566.36', '12.7'), offered, ['580', '566.36']],
      ['GTX 1080 Ti on the last driver it gets', pc(6.1, '582.28', '13.0', 'NVIDIA GeForce GTX 1080 Ti'), offered, ['GTX 1080 Ti', 'no driver', 'CUDA 12']],
      ['GTX 1080 on an old driver: still the card', pc(6.1, '566.36', '12.7', 'NVIDIA GeForce GTX 1080'), beforeCheck, ['GTX 1080', 'no driver', 'CUDA 12']],
      ['GTX 780: not in the CUDA 12 build either', pc(3.5, '475.14', '11.4', 'NVIDIA GeForce GTX 780'), offered, ['GTX 780', 'no driver']],
      ['generation unknown, driver old', pc(null, '456.71', '11.1'), offered, ['580', '456.71']],
      ['generation unknown, driver new enough for most', pc(null, '591.44', '13.1'), offered, null],
      ['driver unknown', pc(8.6, null, null), offered, null],
      ['driver known, its CUDA not', pc(7.5, '591.44', null), offered, null],
      ['a CUDA 12 build chosen by hand', pc(6.1, '566.36', '12.7'), { major: 12, minor: 4 }, null],
      ['a build that is not a CUDA one', pc(6.1, '566.36', '12.7'), null, null],
      ['no card: the strip and the line say it', none, offered, null],
      ['no tool to ask', noTool, offered, null],
      ['no answer', hung, offered, null],
    ];
    for (const [what, on, build, says] of rows) {
      const got = notices.buildWarnings(on, build);
      if (!says) assert(got.length === 0, `${what}: nothing to say, got ${JSON.stringify(got)}`);
      else assert(got.length === 1 && says.every((s) => got[0].includes(s)), `${what}: one sentence with ${JSON.stringify(says)}, got ${JSON.stringify(got)}`);
    }
    const gtx780 = notices.buildWarnings(pc(3.5, '475.14', '11.4', 'NVIDIA GeForce GTX 780'), offered)[0];
    assert(!gtx780.includes('CUDA 12'), `no way out is named where there is none: ${gtx780}`);
    const gtx1080 = notices.buildWarnings(pc(6.1, '566.36', '12.7', 'NVIDIA GeForce GTX 1080'), offered)[0];
    assert(!/install/i.test(gtx1080), `and nobody is sent for a driver that cannot help: ${gtx1080}`);
    // Two cards: the one that cannot is named, the one that can is not.
    const mixed = { ...pair, cards: [pair.cards[0], { name: 'NVIDIA GeForce GTX 1080', totalMb: 8192, computeCap: 6.1 }] };
    const said = notices.buildWarnings(mixed, offered);
    assert(said.length === 1 && said[0].includes('GTX 1080') && !said[0].includes('RTX 5080'), `an RTX 5080 beside a GTX 1080: ${JSON.stringify(said)}`);
    // Two of the same card are one thing to say.
    const twice = (g) => ({ ...g, cards: [g.cards[0], { ...g.cards[0] }] });
    const twoOld = notices.buildWarnings(twice(pc(6.1, '566.36', '12.7', 'NVIDIA GeForce GTX 1080')), offered);
    assert(twoOld.length === 1, `two GTX 1080: the sentence once, got ${twoOld.length}`);
    const twoPtx = notices.buildWarnings(twice(pc(7.5, '591.44', '13.1', 'NVIDIA GeForce RTX 2070')), offered);
    assert(twoPtx.length === 1 && twoPtx[0].split('RTX 2070').length === 2, `two RTX 2070: named once: ${JSON.stringify(twoPtx)}`);
    ok(`what a CUDA 13 build needs: ${rows.length} PCs, a mixed pair, and two of the same card`);

    // --- the build a warning is about ---------------------------------------
    const build = (s) => JSON.stringify(notices.cudaBuildOf(s));
    assert(build('cuda-13') === '{"major":13,"minor":null}' && build('llama-b13359-bin-win-cuda-13.5-x64.zip') === '{"major":13,"minor":5}'
      && build('cuda-12.4') === '{"major":12,"minor":4}' && build('vulkan') === 'null' && build(null) === 'null', 'the setting and an asset name read alike');
    st = await stateOn({ cards: { out: 'NVIDIA GeForce RTX 3060, 12288\n' }, caps: { out: '8.6\n' }, header: { out: header('566.36', '12.7') } });
    assert(st.updater.length === 1 && st.updater[0].includes('566.36'), `an old driver is said before any check: ${JSON.stringify(st.updater)}`);
    setSetting('llama_update_variant', 'cuda-12.4');
    st = await notices.currentState();
    assert(st.updater.length === 0, `and not to someone who set the CUDA 12 pair: ${JSON.stringify(st.updater)}`);
    setSetting('llama_update_variant', 'cuda-13');
    ok('the page is told before a check, from the setting');

    // --- this PC ------------------------------------------------------------
    delete process.env.ELECTRON_RUN_AS_NODE;
    hardware.configure({ smiCommand: ['nvidia-smi'], smiTimeoutMs: 5000 });
    const real = await hardware.gpuSurvey();
    const totalMb = await hardware.vramTotalMB();
    if (real.status === 'ok') {
      assert(real.cards[0].totalMb === totalMb, `the first card is the one every number comes from: ${JSON.stringify(real.cards)} against ${totalMb}`);
      // Every nvidia-smi prints its driver: one that is not read here is a shape
      // of the table hardware.js does not know. The rest may honestly be null.
      assert(real.driver, `the driver's version, from the real table: ${JSON.stringify(real)}`);
      ok(`this PC: ${notices.lineFor(real)}; compute ${real.cards.map((c) => c.computeCap === null ? 'not read' : c.computeCap).join(', ')}`);
    } else {
      assert(totalMb === null, `no card here, and yet ${totalMb} MB were read`);
      ok(`this PC: ${notices.lineFor(real)} (the live leg needs a card)`);
    }
    pass();
  } catch (e) {
    if (!String(e.message).startsWith('smoke-assert')) fail(e.stack || e.message);
  }
});
