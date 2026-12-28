#!/usr/bin/env node
// Import old mail. Safe to run again: a mail that is already there is skipped.
//   API_KEY=... node import.mjs https://your-inbox.workers.dev mail/*.eml messages.jsonl [--to hello@example.com]
// .eml: one raw mail per file. Its address is --to, else the Delivered-To, X-Original-To, Envelope-To or To header.
// .jsonl: one mail per line: { to, received, from, starred, text }. `text` is the raw mail; use `base64` instead for exact bytes.
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2), i = args.indexOf('--to'), forced = i >= 0 ? args.splice(i, 2)[1] : '';
const [site, ...files] = args, key = process.env.API_KEY;
if (!site || !files.length || !key || (i >= 0 && !forced)) { console.error('Use: API_KEY=... node import.mjs <inbox address> <files .eml or .jsonl> [--to address]'); process.exit(2); }

const count = { added: 0, 'already there': 0, failed: 0 };
function header(raw, name) { // one header from the raw mail, unfolded
  const head = raw.toString('latin1', 0, 262144).split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
  return (head.split(/\r?\n/).find(l => l.toLowerCase().startsWith(name + ':')) || '').slice(name.length + 1).trim();
}
const address = s => (/<([^<>\s]+@[^<>\s]+)>/.exec(s) || /([^\s,;<>"]+@[^\s,;<>"]+)/.exec(s) || [, ''])[1].toLowerCase();

async function add(label, m) {
  let result = 'failed', why = '';
  try {
    if (!m.raw.length) throw new Error('empty mail');
    if (!m.to) throw new Error('no address found; use --to');
    // The id comes from the address and the content (line endings do not matter), so the same mail always gets the same id.
    const id = createHash('sha256').update(m.to + '\n').update(m.raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').digest('hex').slice(0, 16);
    const q = new URLSearchParams({ id, to: m.to, from: m.from || '', received: m.received, starred: m.starred ? '1' : '0' });
    const r = await fetch(new URL('/api/import?' + q, site), { method: 'POST', body: m.raw, headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'message/rfc822' } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error(j.error || 'HTTP ' + r.status);
    result = j.added ? 'added' : 'already there';
  } catch (e) { why = ': ' + (e.cause?.code || e.message); }
  count[result]++;
  console.log(`${result}  ${label}  ${m.to || ''}${why}`);
}
const iso = (...dates) => new Date(dates.find(d => d && !isNaN(new Date(d))) ?? Date.now()).toISOString();

for (const file of files) {
  try {
    if (!file.endsWith('.jsonl')) {
      const raw = readFileSync(file);
      const to = forced.toLowerCase() || ['delivered-to', 'x-original-to', 'envelope-to', 'to'].map(h => address(header(raw, h))).find(Boolean);
      await add(file, { raw, to, from: address(header(raw, 'return-path')) || address(header(raw, 'from')),
        received: iso(header(raw, 'received').split(';').pop(), header(raw, 'date'), statSync(file).mtime) });
      continue;
    }
    let n = 0;
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      n++;
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch { count.failed++; console.log(`failed  ${file}:${n}  not JSON`); continue; }
      const raw = Buffer.from(j.base64 || j.text || '', j.base64 ? 'base64' : 'utf8');
      await add(`${file}:${n}`, { raw, to: forced.toLowerCase() || address(String(j.to || '')), from: j.from, starred: j.starred, received: iso(j.received, j.date) });
    }
  } catch (e) { count.failed++; console.log(`failed  ${file}: ${e.message}`); }
}
console.log(`\n${count.added} added, ${count['already there']} already there, ${count.failed} failed.`);
process.exit(count.failed ? 1 : 0);
