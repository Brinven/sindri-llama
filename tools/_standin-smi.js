'use strict';
// A stand-in nvidia-smi for a gate that needs a PC with other cards in it, or
// none (gpu, update). It is run as a real child process — the gate's own
// Electron binary running as Node, with this file as its first argument — so
// an exit code, a hang and a line ending reach Sindri the way the real tool's
// do. hardware.configure({ smiCommand }) puts it in the real one's place.
//
// What it answers is in SINDRI_SMOKE_SMI, JSON, one entry per question Sindri
// asks: `cards` (--query-gpu=name,memory.total), `caps`
// (--query-gpu=compute_cap) and `header` (no query: the table a person sees).
// Each is { out, code } or { hang: true }. A question with no entry is
// answered as the real tool answers a field it does not know: exit 2.
const wants = process.argv.slice(2).join(' ');
const answers = JSON.parse(process.env.SINDRI_SMOKE_SMI || '{}');
// The whole field list, not its beginning: the real tool fails a query for one
// field it does not know, however many it does.
const fields = (/--query-gpu=(\S+)/.exec(wants) || [])[1];
const asked = { 'name,memory.total': 'cards', compute_cap: 'caps' }[fields] || (wants === '' ? 'header' : null);
const a = (asked && answers[asked]) || { out: 'Field "x" is not a valid field to query.\r\n\r\n', code: 2 };
if (a.hang) setInterval(() => {}, 1000);
else process.stdout.write(a.out || '', () => process.exit(a.code || 0));
