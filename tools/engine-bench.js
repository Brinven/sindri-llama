#!/usr/bin/env node
// Engine-agnostic throughput benchmark for an OpenAI-compatible endpoint (zero deps, Node 22).
// Not a gate. Written to compare llama.cpp with other engines (2026-11-14,
// tasks/todo.md item 13): it times Sindri's proxy, a bare llama-server and any
// other engine the same way, from the client.
//   node tools/engine-bench.js --base http://127.0.0.1:4610 --model <route> [--label text] [--max 256]
//        [--prefill 4000] [--nothink] [--quick] [--repeat] [--no-prefill] [--key K] [--out file.json]
// A model the proxy has to load is loaded by the warmup request, which is discarded.
// Method (Sindri's sweep rules, PRD 9.2): one warmup generation discarded; N measured generations at a
// fixed max_tokens, greedy (temperature 0), streaming; decode tok/s = (completion_tokens - 1) / (t_last - t_first)
// measured at the client, so every engine is timed the same way. A short completion invalidates the sample.
// Prefill: a long prompt with a unique first line (defeats prefix caches), 16 new tokens, prompt tok/s = prompt_tokens / ttft.
'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > -1 ? process.argv[i + 1] : dflt; };
const BASE = arg('base', 'http://127.0.0.1:4610').replace(/\/$/, '');
const MODEL = arg('model', 'default');
const LABEL = arg('label', MODEL);
const RUNS = Number(arg('runs', 5));
const MAX = Number(arg('max', 256));
const KEY = arg('key', '');
const OUT = arg('out', '');
const NOTHINK = process.argv.includes('--nothink');
const PREFILL_TOK = Number(arg('prefill', 6000));
const SKIP_PREFILL = process.argv.includes('--no-prefill');

const PROSE = 'Write a detailed technical essay on the history of metallurgy, from bloomery furnaces to modern electric arc steelmaking. Keep writing until you are cut off. Do not summarize or conclude.';
const CODE = 'Write a complete, well-commented Python module that implements an LRU cache class with get, put, delete, resize and iteration, followed by a thorough unittest suite for it. Output only code, and keep going until you are cut off.';
// Default mode: every measured generation is a DIFFERENT prompt, run once. Engines that cache experts on the GPU
// answer a repeated prompt from a fully warm cache, which is an upper bound, not a
// workload; --repeat measures that bound on purpose (the same prompt RUNS times).
const TAIL = ' Keep writing until you are cut off. Do not summarize or conclude.';
const PROSE_SET = [
  'Write a detailed essay on the history of cartography, from Babylonian clay maps to satellite geodesy.',
  'Explain in depth how a turbofan jet engine works, stage by stage, including the thermodynamics.',
  'Describe the life cycle of stars of different masses, from molecular cloud to remnant, in detail.',
  'Write a detailed account of how medieval trade guilds worked and how they shaped town economies.',
  'Explain thoroughly how vaccines train the adaptive immune system, down to the cells involved.',
  'Write a long short story about a lighthouse keeper who discovers a message in a bottle.',
].map((p) => p + TAIL);
const CODE_SET = [
  'Write a complete Rust module implementing a binary search tree with insert, delete, in-order iteration and tests.',
  'Write a complete TypeScript typed event emitter class with on, off, once and emit, followed by a test suite.',
  'Write a complete C implementation of a lock-free single-producer single-consumer ring buffer, header first.',
  'Write the full SQL schema and twenty example queries for a public library management system.',
  'Write a complete Go HTTP server with logging and auth middleware, routing and graceful shutdown.',
  'Write a complete Python command-line tool that deduplicates files by content hash, with argparse and tests.',
].map((p) => p + ' Output only code, and keep going until you are cut off.');
const REPEAT = process.argv.includes('--repeat');

function vramMB() {
  try { return Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).trim().split('\n')[0]); } catch { return null; }
}

async function gen(prompt, maxTokens, { think = !NOTHINK } = {}) {
  const body = { model: MODEL, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, temperature: 0, stream: true, stream_options: { include_usage: true } };
  if (!think) body.chat_template_kwargs = { enable_thinking: false };
  const headers = { 'Content-Type': 'application/json' };
  if (KEY) headers.Authorization = 'Bearer ' + KEY;
  const t0 = performance.now();
  const res = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) { const text = await res.text(); const e = new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`); e.status = res.status; throw e; }
  let tFirst = null, tLast = null, chunks = 0, chars = 0, usage = null, timings = null, text = '', reasoningChars = 0, buf = '';
  const dec = new TextDecoder();
  for await (const part of res.body) {
    buf += dec.decode(part, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) > -1) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') continue;
      let obj; try { obj = JSON.parse(payload); } catch { continue; }
      if (obj.usage) usage = obj.usage;
      if (obj.timings) timings = obj.timings;
      const d = (obj.choices && obj.choices[0] && obj.choices[0].delta) || {};
      const c = d.content || '', r = d.reasoning_content || d.reasoning || '';
      if (c || r) {
        const now = performance.now();
        if (tFirst === null) tFirst = now;
        tLast = now; chunks += 1; chars += c.length + r.length; reasoningChars += r.length; text += c || r;
      }
    }
  }
  const tEnd = performance.now();
  const completion = usage && usage.completion_tokens;
  const decodeS = tFirst !== null ? (tLast - tFirst) / 1000 : 0;
  return {
    ttftS: tFirst !== null ? (tFirst - t0) / 1000 : null,
    totalS: (tEnd - t0) / 1000,
    decodeS, chunks, chars, reasoningChars,
    promptTokens: usage && usage.prompt_tokens, completionTokens: completion,
    tokS: completion && decodeS > 0 ? (completion - 1) / decodeS : null,
    tokSChunks: decodeS > 0 ? (chunks - 1) / decodeS : null,
    serverTokS: timings && timings.predicted_per_second, serverPromptTokS: timings && timings.prompt_per_second,
    draftN: timings && timings.draft_n, draftAccepted: timings && timings.draft_n_accepted,
    head: text.slice(0, 90).replace(/\s+/g, ' '),
  };
}

const median = (xs) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const f = (x, d = 1) => (x == null ? '   n/a' : x.toFixed(d).padStart(6));

async function series(name, prompts, maxTokens, runs) {
  const rows = [];
  if (!Array.isArray(prompts)) prompts = Array.from({ length: runs }, () => prompts);
  for (let i = 0; i < prompts.length; i++) {
    const r = await gen(prompts[i], maxTokens);
    const short = r.completionTokens != null ? r.completionTokens < maxTokens * 0.9 : r.chunks < maxTokens * 0.4;
    r.valid = !short;
    rows.push(r);
    console.log(`  [${name} ${i + 1}] ttft=${f(r.ttftS, 2)}s decode=${f(r.decodeS, 2)}s tokens=${r.completionTokens ?? '?'} chunks=${r.chunks} tok/s=${f(r.tokS)} (chunk-basis ${f(r.tokSChunks)}) server=${f(r.serverTokS)}${r.draftN ? ` draft ${r.draftAccepted}/${r.draftN}` : ''}${r.valid ? '' : '  SHORT - excluded'}`);
  }
  const ok = rows.filter((r) => r.valid);
  const out = { name, n: ok.length, tokS: median(ok.map((r) => r.tokS)), tokSMin: Math.min(...ok.map((r) => r.tokS ?? Infinity)), tokSMax: Math.max(...ok.map((r) => r.tokS ?? -Infinity)), tokSChunks: median(ok.map((r) => r.tokSChunks)), serverTokS: median(ok.map((r) => r.serverTokS)), ttftS: median(ok.map((r) => r.ttftS)), draftAcc: median(ok.map((r) => (r.draftN ? r.draftAccepted / r.draftN : null))), head: rows[0] && rows[0].head, reasoning: rows.some((r) => r.reasoningChars > 0), rows };
  console.log(`  => ${name}: median ${f(out.tokS)} tok/s (min ${f(out.tokSMin)}, max ${f(out.tokSMax)}; n=${out.n})${out.serverTokS ? `, server-reported ${f(out.serverTokS)}` : ''}${out.draftAcc != null ? `, draft acceptance ${(out.draftAcc * 100).toFixed(0)}%` : ''}${out.reasoning ? ', thinking tokens present' : ''}`);
  return out;
}

(async () => {
  console.log(`== ${LABEL} == base=${BASE} model=${MODEL} max_tokens=${MAX} runs=${RUNS} think=${!NOTHINK}`);
  const result = { label: LABEL, base: BASE, model: MODEL, max: MAX, startedAt: new Date().toISOString(), vramBeforeMB: vramMB() };
  const tLoad = performance.now();
  console.log('warmup (discarded; includes any on-demand load):');
  const w = await gen(PROSE, 48);
  result.firstRequestS = (performance.now() - tLoad) / 1000;
  console.log(`  warmup done in ${result.firstRequestS.toFixed(1)}s, tokens=${w.completionTokens ?? '?'}, usage=${w.completionTokens != null ? 'yes' : 'NO (chunk-basis only)'}`);
  await gen(PROSE, 48);
  result.mode = REPEAT ? 'repeat' : 'varied';
  const QUICK = process.argv.includes('--quick');   // a sweep probe: three prose prompts, nothing else
  result.prose = await series('prose', REPEAT ? PROSE : (QUICK ? PROSE_SET.slice(0, 3) : PROSE_SET), MAX, RUNS);
  console.log(`  sample output: "${result.prose.head}"`);
  if (QUICK) { result.vramEndMB = vramMB(); console.log(`card memory used: ${result.vramEndMB} MB`); if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 1)); return; }
  result.code = await series('code', REPEAT ? CODE : CODE_SET, MAX, RUNS);
  result.vramAfterGenMB = vramMB();
  if (!SKIP_PREFILL) {
    const rows = [];
    for (let i = 0; i < 3; i++) {
      const filler = Array.from({ length: Math.floor(PREFILL_TOK / 22) }, (_, k) => `Entry ${k}: the forge log records hammer strike ${k * 7 + i} at temperature ${900 + k} degrees, quench ${k % 9}.`).join(' ');
      const prompt = `Run ${Date.now()}-${i}. You are reviewing a forge log.\n${filler}\nAnswer in one short sentence: what does entry 3 record?`;
      const r = await gen(prompt, 16);
      r.promptTokS = r.promptTokens && r.ttftS ? r.promptTokens / r.ttftS : null;
      rows.push(r);
      console.log(`  [prefill ${i + 1}] prompt_tokens=${r.promptTokens ?? '?'} ttft=${f(r.ttftS, 2)}s => ${f(r.promptTokS, 0)} prompt tok/s (server ${f(r.serverPromptTokS, 0)})`);
    }
    result.prefill = { promptTokens: rows[0].promptTokens, ttftS: median(rows.map((r) => r.ttftS)), promptTokS: median(rows.map((r) => r.promptTokS)), serverPromptTokS: median(rows.map((r) => r.serverPromptTokS)) };
    console.log(`  => prefill: ${result.prefill.promptTokens ?? '?'} tokens, median ttft ${f(result.prefill.ttftS, 2)}s, ${f(result.prefill.promptTokS, 0)} prompt tok/s`);
  }
  result.vramEndMB = vramMB();
  console.log(`card memory used: before ${result.vramBeforeMB} MB, after ${result.vramEndMB} MB`);
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 1));
})().catch((e) => { console.error('BENCH FAILED:', e.message); process.exit(1); });
