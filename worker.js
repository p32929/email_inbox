// email_inbox: an inbox for every address on your domain, as one Cloudflare Worker. No npm packages.
// email() saves each mail in D1. fetch() serves the web page and the JSON API, and sends mail through Brevo. Database: schema.sql. Browser script: app.js.
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { env, waitUntil } from 'cloudflare:workers';
import APP_JS from './app.js';
import SCHEMA from './schema.sql';

const DB = env.DB, DAY30 = 30 * 86400;
const MAX = 25 * 1024 * 1024; // Cloudflare Email Routing's own limit
const CHUNK = 900000; // bytes per row. A byte over 127 takes two in the database, so a row stays under D1's 2 MB
const SMALL = 64 * 1024; // mails up to this size are parsed in memory; for bigger ones D1 does the searching
const BODY_MAX = 1000000; // the most of one text or HTML body that is shown
const sql = (q, ...v) => DB.prepare(q).bind(...v);
const rows = async (q, ...v) => (await sql(q, ...v).all()).results;

const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b)); // constant-time compare of two strings
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hex = s => /^[0-9a-f]+$/.test(s);

const retry = async f => { for (let i = 1; ; i++) try { return await f(); } catch (e) { if (i === 3) throw e; await new Promise(r => setTimeout(r, 200 * i)); } };

// ---- The database tables, from schema.sql. Made or updated before the first mail or page needs them.
// The database remembers which schema.sql it has, so a started Worker reads one row once, and nothing after that.
let tablesOk = false;
async function tables() {
  if (tablesOk) return;
  const version = sha(SCHEMA).toString('hex');
  const [have] = await rows("SELECT value FROM settings WHERE name = 'schema'").catch(() => []); // no tables yet
  if (have?.value !== version) { // one transaction: all of it or nothing
    const all = SCHEMA.replace(/^--.*$/gm, '').trim().split(/;\s*\n(?=[A-Z])(?!END)/);
    await DB.batch([...all.map(q => DB.prepare(q)), sql("INSERT OR REPLACE INTO settings VALUES ('schema', ?)", version)]);
  }
  tablesOk = true;
}

// ---- Saving mail. This runs when mail arrives, so it does almost nothing: the raw mail goes to D1 as it is.
// m: { id, received, from, to, headerFrom, subject, date, starred }. Throws if the mail is not safely stored.
// The message row is written last, in one transaction with the last piece, so a half-saved mail is never listed.
// last: the statement to run there instead, for a mail that is not a received one.
async function save(m, stream, last) {
  let buf = Buffer.allocUnsafe(CHUNK), len = 0, n = 0, start = 0;
  const piece = end => sql('INSERT OR REPLACE INTO chunks VALUES (?,?,?,?)', m.id, n, start, buf.toString('latin1', 0, end).replaceAll('\0', '\u0100')); // SQLite text functions stop at a zero byte; latin1 decoding turns U+0100 back into 0
  const flush = async () => {
    if (!n) { // a big mail: note that it is being saved, and clear what an earlier cut-off save left behind
      const old = Date.now() - 3600000;
      await retry(() => DB.batch([sql('DELETE FROM chunks WHERE id IN (SELECT id FROM saving WHERE at < ?)', old), sql('DELETE FROM saving WHERE at < ?', old),
        sql('INSERT OR REPLACE INTO saving VALUES (?,?)', m.id, Date.now())]));
    }
    const end = buf.lastIndexOf(10, len - 1) + 1 || len; // cut after a line, so a boundary line is never split
    await retry(() => piece(end).run());
    buf.copyWithin(0, end, len); len -= end; start += end; n++;
  };
  for await (const c of stream) {
    for (let p = 0; p < c.length;) {
      if (len === CHUNK) await flush();
      const k = Math.min(CHUNK - len, c.length - p);
      buf.set(c.subarray(p, p + k), len); len += k; p += k;
      if (start + len > MAX) throw new Error('too big');
    }
  }
  const cut = s => String(s || '').slice(0, 2000);
  await retry(() => DB.batch([piece(len),
    last || sql(`INSERT INTO messages (id, received, addr, sender, header_from, subject, date, size, starred) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING`,
      m.id, m.received, m.to, cut(m.from), cut(m.headerFrom), cut(m.subject), cut(m.date), start + len, m.starred ? 1 : 0),
    sql('DELETE FROM saving WHERE id = ?', m.id)]));
}

async function email(message) {
  if (message.rawSize > MAX) return message.setReject('Message too large.');
  const h = message.headers;
  // If saving fails this throws. Cloudflare then answers with a temporary error: the sender's server tries again later,
  // and tells the sender if it never works. So no mail is lost silently.
  await retry(tables);
  await save({ id: crypto.randomBytes(8).toString('hex'), received: new Date().toISOString(), from: message.from, to: message.to.trim().toLowerCase(),
    headerFrom: h.get('from'), subject: h.get('subject'), date: h.get('date') }, message.raw);
}

// ---- Reading a mail back. Places (s, e) are byte positions in the raw mail; text holds one character per byte.
async function slice(id, s, e) {
  if (e <= s) return '';
  return (await rows(`SELECT substr(data, max(?2 - start, 0) + 1, ?3 - max(start, ?2)) AS d FROM chunks
    WHERE id = ?1 AND start < ?3 AND n >= (SELECT max(n) FROM chunks WHERE id = ?1 AND start <= ?2) ORDER BY n`, id, s, e)).map(r => r.d).join('');
}
// Send a range of the raw mail piece by piece, decoded if enc is given, so a big file never sits in memory whole.
function stream(id, s, e, enc = '') {
  enc = enc.trim().toLowerCase();
  return ReadableStream.from((async function* () {
    let rest = '';
    for (; s < e; s += CHUNK) {
      let t = rest + await slice(id, s, Math.min(e, s + CHUNK)), keep = t.length;
      if (s + CHUNK < e) { // not the last piece: hold back what cannot be decoded yet
        if (enc === 'base64') { t = t.replaceAll('\r\n', ''); if (/[^A-Za-z0-9+/=]/.test(t)) t = t.replace(/[^A-Za-z0-9+/=]+/g, ''); keep = t.length - t.length % 4; }
        if (enc === 'quoted-printable') keep = t.lastIndexOf('\n') + 1;
      }
      rest = t.slice(keep);
      if (keep) yield decodeTE(t.slice(0, keep), enc);
    }
  })());
}
// Where the parser reads from. Both give text(s, e) and find(marker): every place of marker, with the 2 characters before it and the text after it.
const PEEK = 2000, HITS = 1000; // ponytail: a mail with over 1000 parts shows the first 1000
const inMemory = raw => ({ whole: true, text: async (s, e) => raw.slice(s, e), find: async mark => {
  const out = [];
  for (let i = raw.indexOf(mark); i >= 0 && out.length < HITS; i = raw.indexOf(mark, i + 1)) out.push({ at: i, pre: raw.slice(Math.max(i - 2, 0), i), after: raw.substr(i + mark.length, PEEK) });
  return out;
} });
const inDatabase = id => ({ text: (s, e) => slice(id, s, e), find: mark => rows(`WITH RECURSIVE f(n, p) AS (
  SELECT n, instr(data, ?2) FROM chunks WHERE id = ?1
  UNION ALL SELECT f.n, f.p + nullif(instr(substr(c.data, f.p + 1), ?2), 0) FROM f JOIN chunks c ON c.id = ?1 AND c.n = f.n WHERE f.p > 0 LIMIT ${HITS})
  SELECT c.start + f.p - 1 AS at, CASE f.p WHEN 1 THEN char(13, 10) ELSE substr(c.data, max(f.p - 2, 1), min(f.p - 1, 2)) END AS pre, substr(c.data, f.p + length(?2), ${PEEK}) AS after
  FROM f JOIN chunks c ON c.id = ?1 AND c.n = f.n WHERE f.p > 0 ORDER BY at`, id, mark) });

// ---- Parsing mail.
const THUMB = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']; // shown as a picture; the only images sent inline
const SAFE = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain|audio\/|video\/)/; // other types download as plain files
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf' };
const unfold = s => s.replace(/\r?\n[ \t]+/g, ' ');
const sizeText = n => (n < 1024 ? n + ' B' : n < 1048576 ? Math.round(n / 1024) + ' KB' : (n / 1048576).toFixed(1) + ' MB');

function decodeBytes(cs, buf) { // bytes in a charset -> text; an unknown charset reads as UTF-8
  try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return buf.toString('utf8'); }
}
// RFC 2047 words (=?UTF-8?B?...?=, =?ISO-8859-1?Q?...?=) in names and subjects.
// Words that touch are decoded together, so a character split across two words comes out right.
const EW = /(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/;
function words(s) {
  const parts = unfold(String(s || '')).split(EW);
  let out = '', run = null; // run: the bytes of the encoded words in a row, and their charset
  const flush = () => { if (run) out += decodeBytes(run.cs, Buffer.concat(run.bytes)); run = null; };
  parts.forEach((p, i) => {
    if (i % 2) { // an encoded word (the odd pieces of the split)
      const [, cs, e, t] = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/.exec(p), charset = cs.split('*')[0].toLowerCase();
      const bytes = e.toLowerCase() === 'b' ? Buffer.from(t, 'base64')
        : Buffer.from(t.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      if (run && run.cs !== charset) flush();
      if (!run) run = { cs: charset, bytes: [] };
      run.bytes.push(bytes);
    } else if (run && /^\s*$/.test(p) && i + 1 < parts.length) return; // a space between two encoded words is not shown
    else { flush(); out += p; }
  });
  flush();
  return out.trim();
}
// "a/b; name=value; name*=utf-8''..." -> { type: 'a/b', p: { name: 'value' } }. Quoted values and RFC 2231 (name*=, name*0*=) are decoded.
function params(v = '') {
  const type = v.split(';')[0].trim().toLowerCase(), p = Object.create(null), cont = Object.create(null);
  const re = /;\s*([^\s=;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g;
  let m;
  while ((m = re.exec(v))) {
    const k = m[1].toLowerCase(), c = /^(.+?)\*(\d*)\*?$/.exec(k);
    let val = m[2].trim();
    if (val[0] === '"') val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    if (c) (cont[c[1]] = cont[c[1]] || []).push({ i: +(c[2] || 0), enc: k.endsWith('*'), v: val });
    else p[k] = val;
  }
  for (const [k, segs] of Object.entries(cont)) {
    segs.sort((a, b) => a.i - b.i);
    let cs = 'utf-8';
    const bytes = segs.map((s, j) => {
      if (!s.enc) return Buffer.from(s.v, 'utf8');
      let x = s.v;
      if (j === 0) { const q = /^([^']*)'[^']*'(.*)$/.exec(x); if (q) { cs = q[1] || cs; x = q[2]; } }
      return Buffer.from(x.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    });
    p[k] = decodeBytes(cs, Buffer.concat(bytes));
  }
  return { type, p };
}
// Header block -> { name: value }. Names are lower-case; the first value wins (Received repeats). Raw UTF-8 in a header is read too.
function headers(block) {
  const h = Object.create(null), u = Buffer.from(block, 'latin1').toString('utf8');
  for (const l of unfold(u.includes('\ufffd') ? block : u).split(/\r?\n/)) {
    const i = l.indexOf(':');
    if (i > 0) { const k = l.slice(0, i).trim().toLowerCase(); if (!(k in h)) h[k] = l.slice(i + 1).trim(); }
  }
  return h;
}
// Split the start of one entity into its header block and where its body starts. Text with no header block is all body.
function splitHead(t) {
  const lead = /^\r?\n/.exec(t);
  if (lead) return { head: '', skip: lead[0].length };
  const m = /\r?\n\r?\n/.exec(t), head = m ? t.slice(0, m.index) : t;
  if (!unfold(head).split(/\r?\n/).every(l => !l || /^[!-9;-~]+[ \t]*:/.test(l))) return { head: '', skip: 0 };
  return { head, skip: m ? m.index + m[0].length : t.length };
}
// Undo Content-Transfer-Encoding: base64 or quoted-printable. Anything else is the bytes as they are.
function decodeTE(raw, enc) {
  enc = String(enc || '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(raw, 'base64'); // skips line breaks by itself
  if (enc === 'quoted-printable') {
    const src = Buffer.from(raw, 'latin1'), out = Buffer.alloc(src.length);
    let n = 0;
    for (let i = 0; i < src.length; i++) {
      if (src[i] !== 0x3d) { out[n++] = src[i]; continue; } // not '='
      if (src[i + 1] === 0x0d && src[i + 2] === 0x0a) { i += 2; continue; } // soft line break
      if (src[i + 1] === 0x0a) { i += 1; continue; }
      const h = src.toString('latin1', i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(h)) { out[n++] = parseInt(h, 16); i += 2; } else out[n++] = src[i];
    }
    return out.subarray(0, n);
  }
  return Buffer.from(raw, 'latin1');
}
// One MIME entity: the whole message or one part, from s to e. peek is the start of its text, if already known.
// Multipart entities hold `parts`; the rest hold the place of their body, still encoded.
async function entity(src, s, e, peek = '', depth = 0) {
  let win = peek.slice(0, e - s);
  if (!/(^|\n)\r?\n/.test(win) && win.length < e - s) win = await src.text(s, Math.min(e, s + 4 * SMALL));
  const { head, skip } = splitHead(win), h = headers(head), ct = params(h['content-type']), cd = params(h['content-disposition']);
  const x = { h, type: ct.type || 'text/plain', ct: ct.p, disp: cd.type, cdp: cd.p, enc: h['content-transfer-encoding'] || '', s: s + skip, e, peek: win.slice(skip) };
  if (!x.type.startsWith('multipart/') || !ct.p.boundary || depth > 11) return x;
  const mark = '--' + ct.p.boundary, parts = [];
  let open = null; // the part being read: { s, peek }
  for (const f of await src.find(mark)) {
    const line = /^(--)?[ \t]*(\r?\n|$)/.exec(f.after);
    if (f.at < x.s || f.at >= e || !line || (f.at > x.s && !f.pre.endsWith('\n'))) continue; // not a boundary line of this entity
    if (open) parts.push({ ...open, e: Math.max(open.s, f.at - (f.pre === '\r\n' ? 2 : 1)) });
    open = line[1] ? null : { s: f.at + mark.length + line[0].length, peek: f.after.slice(line[0].length) };
    if (line[1]) break; // the closing --boundary-- line
  }
  if (open && open.s < e) parts.push({ ...open, e }); // the mail was cut off: keep what came
  if (!parts.length) return { ...x, type: 'text/plain' }; // no parts found: show it as text
  x.parts = [];
  for (const p of parts) x.parts.push(await entity(src, p.s, p.e, p.peek, depth + 1));
  return x;
}
const leaves = (e, out = []) => { if (e.parts) e.parts.forEach(p => leaves(p, out)); else out.push(e); return out; };
const fileName = e => words(e.cdp.filename || e.ct.name || '');
// A body part is text that is not a file: the text or HTML the mail shows.
const isBody = e => (e.type === 'text/plain' || e.type === 'text/html') && e.disp !== 'attachment' && !fileName(e);
// Size in bytes. Exact for small mails. For big ones base64 is counted from the length of its first line (at most a few bytes off).
async function sizeOf(src, x) {
  const n = x.e - x.s;
  if (src.whole) return decodeTE(await src.text(x.s, x.e), x.enc).length;
  if (x.enc.trim().toLowerCase() !== 'base64') return n;
  const l = /^([^\r\n]+)(\r?\n)/.exec(x.peek);
  return Math.floor((l ? n - Math.floor(n / l[0].length) * l[2].length : n) * 3 / 4);
}
const bodyText = async (src, b) => decodeBytes(b.cs, decodeTE(await src.text(b.s, Math.min(b.e, b.s + BODY_MAX)), b.enc));
// HTML codes (&amp; &#39; &#x2019; &zwnj;) -> the characters. One pass, so "&amp;lt;" reads as "&lt;". Unknown names stay as they are.
const NAMED = new Map(Object.entries({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ensp: ' ', emsp: ' ', thinsp: ' ', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', lsaquo: '‹', rsaquo: '›', bull: '•', hellip: '…', euro: '€', trade: '™', minus: '−',
  larr: '←', uarr: '↑', rarr: '→', darr: '↓', check: '✓', star: '☆', starf: '★', hearts: '♥', OElig: 'Œ', oelig: 'œ', Scaron: 'Š', scaron: 'š', Yuml: 'Ÿ' }));
// The names of characters 160 to 255, in order.
`nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest
Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig
agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml`
  .split(/\s+/).forEach((name, i) => NAMED.set(name, String.fromCharCode(160 + i)));
const decodeEntities = t => t.replace(/&(?:#(\d+|x[\da-f]+);?|([a-z][a-z\d]*);)/gi, (all, num, name) => {
  if (name) return NAMED.get(name) ?? all;
  const c = Number(/^x/i.test(num) ? '0' + num : num);
  if (c > 127 && c < 160) return decodeBytes('windows-1252', Buffer.from([c])); // old mail programs mean Windows characters here, as browsers read it
  return !c || c > 0x10ffff || (c >= 0xd800 && c < 0xe000) ? '\ufffd' : String.fromCodePoint(c);
}).replace(/\u00a0/g, ' ');
const htmlText = h => decodeEntities(h.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n').replace(/<[^>]+>/g, ''));
const tidy = t => t.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
// Spaces, and the invisible characters newsletters pad their first line with, become one space. Inside a word (Bangla, emoji) they stay.
const preview = t => tidy(t.replace(/[\s\u00ad\u034f\u200b-\u200f\u2060\ufeff]+/g, r => (/\s/.test(r) ? ' ' : r))).slice(0, 140);
function sender(f) { // From header -> { name, addr }
  f = words(f); const r = /^"?(.*?)"?\s*<([^>]+)>$/.exec(f);
  return r ? { name: r[1].trim(), addr: r[2] } : { name: '', addr: f };
}
// Everything the list and the reader need to know about a mail, kept in messages.meta so a mail is parsed only once.
// text and html say where the bodies are; atts is every other part as an attachment (n = its place in the list).
async function parseMail(m) {
  const src = m.size <= SMALL ? inMemory(await slice(m.id, 0, m.size)) : inDatabase(m.id);
  const root = await entity(src, 0, m.size), all = leaves(root), out = { ...basics(m, root.h), text: null, html: null, atts: [], remote: false };
  const first = async type => { // the first body of this type that is not empty
    for (const x of all.filter(x => x.type === type && isBody(x)).slice(0, 5)) {
      const at = { s: x.s, e: x.e, enc: x.enc, cs: x.ct.charset }, t = await bodyText(src, at);
      if (t) return { at, t };
    }
    return { at: null, t: '' };
  };
  const text = await first('text/plain'), html = await first('text/html');
  out.text = text.at; out.html = html.at; out.preview = preview(text.t ? decodeEntities(text.t) : htmlText(html.t)); // some senders leave HTML codes in the plain text too
  const cids = new Set([...html.t.matchAll(/\bcid:([^"'\s>)]+)/gi)].map(x => x[1]));
  out.remote = /<img[^>]+\bsrc\s*=\s*["']?https?:/i.test(html.t) || /url\(\s*["']?https?:/i.test(html.t);
  for (const x of all.filter(x => !isBody(x))) {
    const cid = (x.h['content-id'] || '').replace(/^\s*<|>\s*$/g, ''), name = fileName(x) || (cid ? 'image' : 'attachment') + (EXT[x.type] || '');
    // an inline picture the HTML already shows is kept (its route still works) but not listed again
    out.atts.push({ n: out.atts.length, name, type: x.type, size: await sizeOf(src, x), s: x.s, e: x.e, enc: x.enc, image: THUMB.includes(x.type), cid, hidden: !!cid && x.disp !== 'attachment' && cids.has(cid) });
  }
  return out;
}
// What a list row shows, from the headers alone.
const basics = (m, h = {}) => ({ ...sender(h.from || m.header_from || m.from), title: words(h.subject || m.subject), date: h.date || m.date, preview: '' });
// A mail that cannot be parsed still opens: its headers, the start of its source as text, and "Show original".
const broken = m => ({ ...basics(m), text: { s: 0, e: Math.min(m.size, SMALL), enc: '', cs: '' }, html: null, atts: [], remote: false, unreadable: true });

// Fill in meta for mails that have none yet, a few per request to stay inside the CPU limit; app.js asks again for the rest.
// `tries` is counted before parsing. A mail that was tried before is done alone, and after 3 tries (a crash, or the CPU limit) it counts as broken.
async function ready(list, table) {
  let todo = list.filter(m => !m.meta);
  const again = todo.find(m => m.tries > 0);
  todo = again ? [again] : todo.slice(0, 8);
  if (todo.length) {
    await sql(`UPDATE ${table} SET tries = tries + 1 WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(todo.map(m => m.id))).run();
    await DB.batch(await Promise.all(todo.map(async m => {
      try { if (m.tries < 3) m.meta = await parseMail(m); } catch (e) { console.error('parse failed', m.id, e); }
      if (m.meta) return sql(`UPDATE ${table} SET meta = ? WHERE id = ?`, JSON.stringify(m.meta), m.id);
      m.meta = broken(m); // kept only after the last try: the database may just have been busy
      return sql(`UPDATE ${table} SET meta = ? WHERE id = ? AND meta IS NULL AND tries > 2`, JSON.stringify(m.meta), m.id);
    })));
  }
  return list;
}
const COLS = 'id, received, sender AS "from", addr AS "to", header_from, subject, date, size, starred, tries, meta';
const loadFrom = async (table, where, ...v) => ready((await rows(`SELECT ${COLS}${table === 'sent' ? ', state' : ''} FROM ${table} ${where}`, ...v)).map(m => ({ ...m, starred: !!m.starred, meta: m.meta && JSON.parse(m.meta) })), table);
const load = (where, ...v) => loadFrom('messages', where, ...v);
const tableOf = id => (id.length === 32 ? 'sent' : 'messages'); // the ids of sent mail are longer

// The attachments a reader shows: every part that is not the mail body, minus pictures the HTML already shows.
const attachmentsOf = m => (m.meta?.atts || []).filter(a => !a.hidden).map(a => ({ n: a.n, name: a.name, type: a.type, size: a.size, sizeText: sizeText(a.size), image: a.image,
  ext: (/\.([A-Za-z0-9]{1,5})$/.exec(a.name) || [, ''])[1].toUpperCase(), url: `/api/message/${m.id}/attachment/${a.n}`,
  thumb: a.image ? `/api/message/${m.id}/attachment/${a.n}?inline=1` : '' }));
// Everything a list row shows, ready to print, so the page script never parses mail itself.
const card = m => { const b = m.meta || basics(m); return { id: m.id, received: m.received, from: m.from, to: m.to, subject: m.subject, date: b.date, raw_size: m.size, starred: m.starred,
  name: b.name, addr: b.addr, title: b.title, preview: b.preview, clips: attachmentsOf(m).length, ready: !!m.meta,
  ...(m.state && { sent: true, state: m.state === 'sending' && m.received < cutOff() ? 'unsure' : m.state }) }; };

// ---- Sending mail, through Brevo. Off until the secret BREVO_API_KEY is set.
const BREVO_KEY = (env.BREVO_API_KEY || '').trim(), CAN_SEND = !!BREVO_KEY;
const FILES_MAX = 5 * 1024 * 1024; // all files of one mail. Brevo takes 20 MB, but encoding that much costs far more than the free plan's 10 ms
const TEXT_MAX = 500000, PEOPLE_MAX = 99; // 99 is Brevo's limit
const cutOff = () => new Date(Date.now() - 120000).toISOString(); // "sending" for longer than this: the Worker was cut off, so nobody knows
const EMAIL = /^(?=.{3,254}$)[\w.!#$%&'*+/=?^`{|}~-]{1,64}@(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d][a-z\d-]{0,61}[a-z\d]$/i;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/; // line breaks and the like, which could add a header
const domainOf = a => a.toLowerCase().split('@').pop();
// Our own domains: those that mail came in for. Cloudflare only hands over mail for domains in the owner's account.
// Older setups named one domain in SEND_DOMAIN; then only that one counts.
const ONLY = (env.SEND_DOMAIN || '').trim().toLowerCase().replace(/^@/, '');
const ourDomains = async () => (ONLY ? [ONLY] : [...new Set((await rows('SELECT addr FROM inboxes')).map(r => domainOf(r.addr)))]);

// 'Ann <a@x.test>, "Doe, Bob" <b@x.test>' -> [{ name, addr }], and back.
const people = s => (unfold(String(s || '')).slice(0, 20000).match(/(?:"(?:[^"\\]|\\.)*"|<[^<>]*>|[^,;"<])+/g) || []).filter(x => x.trim())
  .map(x => sender(x.trim())).map(x => ({ name: x.name.replace(/\\(.)/g, '$1'), addr: x.addr.trim() }));
const person = ({ name, addr }, enc = n => n) => (!name ? addr : `${/^[\w .'-]*$/.test(name) ? name : /[^\x20-\x7e]/.test(name) && enc(name) !== name ? enc(name) : `"${name.replace(/["\\]/g, '\\$&')}"`} <${addr}>`);
const uniq = list => [...new Map(list.map(x => [x.addr.toLowerCase(), x]).reverse()).values()].reverse(); // the first of each address stays

const headersOf = async (id, size) => headers(splitHead(await slice(id, 0, Math.min(size, 4 * SMALL))).head);
// What Reply and Reply all fill in. Every address on our domain is the owner, so Reply all leaves those out.
async function replyTo(m, h) {
  const domains = await ourDomains(), ours = a => domains.includes(domainOf(a));
  const good = v => uniq(people(v).filter(x => EMAIL.test(x.addr) && !CONTROL.test(x.name))), b = m.meta;
  let to = good(h['reply-to']);
  if (!to.length) to = [{ name: b.name, addr: b.addr }].filter(x => EMAIL.test(x.addr));
  const all = uniq([...to, ...good(h.to).filter(x => !ours(x.addr))]), has = new Set(all.map(x => x.addr.toLowerCase()));
  const cc = good(h.cc).filter(x => !ours(x.addr) && !has.has(x.addr.toLowerCase())), text = l => l.map(x => person(x)).join(', ');
  return { from: ours(m.to) ? m.to : '', to: text(to), all: text(all), cc: text(cc), more: all.length + cc.length > to.length, subject: /^\s*re\s*:/i.test(b.title) ? b.title : ('Re: ' + b.title).trim() };
}
// In-Reply-To and References, so the answer lands in the same thread. Taken from the stored mail, never from the page. {} if that mail is gone.
async function thread(id) {
  const [m] = hex(id) ? await rows('SELECT size FROM messages WHERE id = ?', id) : [];
  if (!m) return {};
  const h = await headersOf(id, m.size), ids = v => (v || '').match(/<[!-;=?-~]{1,250}>/g) || [], [parent] = ids(h['message-id']);
  if (!parent) return {};
  const refs = [...new Set([...(ids(h.references).length ? ids(h.references) : ids(h['in-reply-to']).slice(0, 1)), parent])];
  while (refs.join(' ').length > 900) refs.splice(refs.length > 2 ? 1 : 0, 1); // keep the first and the newest; a header line holds 998 characters
  return { 'In-Reply-To': parent, References: refs.join(' ') };
}

// Check what was typed, and turn it into the mail for Brevo and the copy we keep.
async function compose(j) {
  const str = (k, label) => {
    const v = Array.isArray(j[k]) ? j[k].join(',') : j[k] ?? '';
    if (typeof v !== 'string') throw new Bad(400, `${label} must be text.`);
    if (CONTROL.test(v)) throw new Bad(400, `${label} cannot contain line breaks.`);
    return v.trim();
  };
  const list = (k, label) => uniq(people(str(k, label)).map(x => {
    if (!EMAIL.test(x.addr)) throw new Bad(400, `${label}: "${x.addr.slice(0, 100)}" is not an email address.`);
    if (CONTROL.test(x.name)) throw new Bad(400, `${label} cannot contain line breaks.`);
    return { addr: x.addr, name: Array.from(x.name).slice(0, 70).join('') }; // Brevo takes 70 characters
  }));
  const from = list('from', 'From'), to = list('to', 'To'), cc = list('cc', 'Cc'), bcc = list('bcc', 'Bcc'), subject = str('subject', 'Subject'), name = str('name', 'Your name');
  if (from.length !== 1) throw new Bad(400, 'From: write one address.');
  const domains = await ourDomains();
  if (!domains.includes(domainOf(from[0].addr))) throw new Bad(403, domains.length ? `From must be an address on ${domains.join(' or ')}.` : 'Receive a mail first: that is how the inbox learns which domain is yours.');
  if (name) from[0].name = Array.from(name).slice(0, 70).join('');
  if (!to.length) throw new Bad(400, 'To: write at least one address.');
  if (to.length + cc.length + bcc.length > PEOPLE_MAX) throw new Bad(400, `At most ${PEOPLE_MAX} people per mail.`);
  if (!subject) throw new Bad(400, 'Write a subject.');
  if (subject.length > 500) throw new Bad(400, 'The subject is too long (500 characters at most).');
  if (typeof (j.text ?? '') !== 'string') throw new Bad(400, 'text must be text.');
  const text = (j.text ?? '').replace(/\r\n?/g, '\n');
  if (text.length > TEXT_MAX) throw new Bad(413, `The message is too long (${TEXT_MAX} characters at most).`);
  if (!Array.isArray(j.attachments ?? [])) throw new Bad(400, 'attachments must be a list.');
  let total = 0;
  const files = (j.attachments ?? []).map(a => {
    const file = String(a?.name || '').replace(new RegExp(CONTROL, 'g'), '_').replace(/[\\/]/g, '_').trim().slice(-200), c = a?.content;
    if (!file) throw new Bad(400, 'Every file needs a name.');
    if (typeof c !== 'string' || !c || c.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(c)) throw new Bad(400, `${file}: the file is empty or not base64.`);
    total += c.length / 4 * 3;
    return { name: file, content: c };
  });
  if (total > FILES_MAX + 2 * files.length) throw new Bad(413, `The files are too big: ${sizeText(FILES_MAX)} together at most.`);
  if (!text.trim() && !files.length) throw new Bad(400, 'Write a message.');
  const reply = typeof j.reply === 'string' ? j.reply : '', refs = reply ? await thread(reply) : {};

  // Brevo fills in {{...}} and {%...%} as template codes, also in quoted mail. An invisible character between the two signs keeps them as text.
  const plain = s => s.replace(/\{(?=[{%#])/g, '{\u200b');
  // Brevo garbles names that mix other alphabets with marks like a comma.
  const box = x => ({ email: x.addr, ...(x.name && { name: plain(/[^\x20-\x7e]/.test(x.name) ? x.name.replace(/[,;:<>()[\]"\\@]+/g, ' ').trim() || x.addr : x.name) }) });
  const htmlBody = esc(text).replaceAll('{', '&#123;').replace(/ {2}/g, ' &nbsp;').replaceAll('\n', '<br>\n');
  const body = { sender: box(from[0]), to: to.map(box), ...(cc.length && { cc: cc.map(box) }), ...(bcc.length && { bcc: bcc.map(box) }), subject: plain(subject),
    htmlContent: `<html><body><div>${htmlBody}</div></body></html>`, textContent: plain(text) || ' ', ...(files.length && { attachment: files }), headers: refs };

  const enc = s => (/^[\x20-\x7e]*$/.test(s) && !s.includes('=?') ? s : s.match(/.{1,10}/gsu).map(w => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join('\r\n '));
  const lines = s => { const o = []; for (let i = 0; i < s.length; i += 988) o.push(s.slice(i, i + 988)); return o.join('\r\n'); }; // the longest line mail allows: quicker than the usual 76
  const all = l => l.map(x => person(x, enc)).join(',\r\n '), mark = 'b' + crypto.randomBytes(16).toString('hex'), date = new Date().toUTCString();
  const head = [`From: ${all(from)}`, `To: ${all(to)}`, cc.length && `Cc: ${all(cc)}`, bcc.length && `Bcc: ${all(bcc)}`, `Subject: ${enc(subject)}`, `Date: ${date}`,
    ...Object.entries(refs).map(([k, v]) => `${k}: ${v}`), 'MIME-Version: 1.0'].filter(Boolean).join('\r\n');
  const part = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(Buffer.from(text).toString('base64'))}\r\n`;
  const raw = Buffer.from(!files.length ? `${head}\r\n${part}` : `${head}\r\nContent-Type: multipart/mixed; boundary="${mark}"\r\n\r\n--${mark}\r\n${part}` + files.map(f =>
    `--${mark}\r\nContent-Type: ${TYPES[(/\.(\w+)$/.exec(f.name) || [])[1]?.toLowerCase()] || 'application/octet-stream'}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${disposition('attachment', f.name)}\r\n\r\n${lines(f.content)}\r\n`).join('') + `--${mark}--\r\n`, 'latin1');
  // Two requests are the same mail when this is the same.
  const hash = sha(JSON.stringify([from, to, cc, bcc, subject, text, reply, files.map(f => [f.name, sha(f.content).toString('hex')])])).toString('hex');
  return { body, raw, hash, from: from[0], to: to.map(x => x.addr).join(', '), subject, date };
}
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', zip: 'application/zip' };

// { id, from, name, to, cc, bcc, subject, text, attachments: [{ name, content }], reply, again }
// id is chosen by the page, once per mail: the same id never sends twice, however often it comes in.
async function sendMail(req, q, url) {
  if (!CAN_SEND) throw new Bad(503, 'Sending is not set up. It needs the secret BREVO_API_KEY.');
  const j = await jsonBody(req, 12 * 1024 * 1024), id = j.id === undefined ? crypto.randomBytes(16).toString('hex') : String(j.id).replaceAll('-', '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Bad(400, 'id must be a UUID.');
  const job = deliver(id, await compose(j), j.again === true, url);
  waitUntil(job.catch(() => {})); // finish and note the result, also when the page is closed meanwhile
  return job;
}
const UNSURE = 'It may have been sent. Look in the log in Brevo, or ask the other side, before you send it again.';
async function deliver(id, m, again, url) {
  const now = new Date().toISOString(), state = s => retry(() => sql('UPDATE sent SET state = ? WHERE id = ?', s, id).run()).catch(e => console.error('state not saved', id, s, e));
  const drop = () => retry(() => sql('DELETE FROM sent WHERE id = ?', id).run()).catch(e => console.error('not dropped', id, e));
  // The row is the lock: only the request that adds it may send. A row with no mail in it (size 0) never got as far as sending.
  const [, added] = await DB.batch([sql('DELETE FROM sent WHERE id = ? AND size = 0 AND received < ?', id, cutOff()),
    sql(`INSERT INTO sent (id, received, addr, sender, header_from, subject, date, hash, key) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING RETURNING key`,
      id, now, m.to, m.from.addr, person(m.from), m.subject, m.date, m.hash, crypto.randomUUID())]);
  let [row] = added.results;
  const first = !!row;
  if (first) {
    // Kept before it is sent, so nothing goes out that is not in Sent.
    try { await save({ id }, [m.raw], sql('UPDATE sent SET size = ? WHERE id = ?', m.raw.length, id)); }
    catch (e) { console.error('not stored', id, e); await drop(); throw new Bad(500, 'The mail could not be saved, so it was not sent. Please try again.'); }
  } else {
    const [old] = await rows('SELECT state, hash, received FROM sent WHERE id = ?', id);
    if (old && old.hash !== m.hash) throw new Bad(409, `An earlier version of this mail ${old.state === 'sent' ? 'was already sent' : 'may have been sent'}. This version was not sent.`, { changed: true });
    if (old?.state === 'sent') return { ok: true, id, already: true };
    if (again) [row] = await rows(`UPDATE sent SET state = 'sending', received = ? WHERE id = ? AND size > 0 AND (state = 'unsure' OR received < ?) RETURNING key`, now, id, cutOff());
    if (!row) throw new Bad(409, old && (old.state === 'unsure' || old.received < cutOff()) ? 'There was no clear answer the first time. ' + UNSURE : 'This mail is being sent right now. Look in Sent in a minute.', { unsure: true });
  }
  // Another address only for tests on this computer: both the setting and the page itself must be local.
  const local = url.hostname === '127.0.0.1' && /^http:\/\/127\.0\.0\.1:\d+$/.test(env.BREVO_TEST_URL || '');
  let r, b;
  try {
    r = await fetch((local ? env.BREVO_TEST_URL : 'https://api.brevo.com') + '/v3/smtp/email', { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { 'api-key': BREVO_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ ...m.body, headers: { ...m.body.headers, idempotencyKey: row.key } }) }); // Brevo refuses the same key for 30 minutes, so "Send again" is safe too
    b = await r.json().catch(() => null);
  } catch (e) { console.error('no answer from Brevo', id, e.name); }
  if (r?.ok) { await state('sent'); return { ok: true, id, messageId: b?.messageId }; }
  const code = String(b?.code || ''), said = b?.message ? ` Brevo said: "${String(b.message).slice(0, 300)}"` : '';
  if (/^duplicate_/.test(code)) { await state('unsure'); throw new Bad(409, 'Brevo already got this mail before, so it was not sent a second time. Look in the log in Brevo to see if it arrived.', { unsure: true }); }
  if (r?.status >= 400 && r.status < 500 && r.status !== 408) { // a clear no
    const why = code === 'not_enough_credits' || r.status === 402 ? 'Your Brevo sending allowance is used up.' : r.status === 401 || r.status === 403 ? 'Brevo did not accept the API key, or it blocks this server\'s IP address.'
      : r.status === 429 ? 'Brevo got too many requests. Wait a little and try again.' : 'Brevo refused the mail.';
    if (first) { await drop(); throw new Bad(422, `Not sent. ${why}${said}`); }
    await state('unsure'); // this try failed, but an earlier one may have worked
    throw new Bad(422, `Not sent this time. ${why}${said} The first try may still have been sent.`, { unsure: true });
  }
  await state('unsure');
  throw new Bad(409, `Brevo gave no clear answer.${said} ${UNSURE}`, { unsure: true });
}

// ---- Pages.
// Franken UI 2.1 wraps all its CSS in @layer, which browsers older than ~2022 ignore (the page then looks unstyled).
// For those browsers only, load Franken 2.0.0 (no @layer). The one inline script is allowed by hash, nothing else.
const FUI_OLD = 'https://cdn.jsdelivr.net/npm/franken-ui@2.0.0/dist';
const NO_LAYER_SCRIPT = `if(!window.CSSLayerBlockRule){document.write('<link rel="stylesheet" href="${FUI_OLD}/css/core.min.css"><link rel="stylesheet" href="${FUI_OLD}/css/utilities.min.css">')}`;
const NO_LAYER_HASH = `'sha256-${crypto.createHash('sha256').update(NO_LAYER_SCRIPT).digest('base64')}'`;
// Theme scripts. Inline scripts are allowed only by hash in the CSP. The first runs in <head>, before the page paints,
// so there is no flash of the wrong mode: it uses the saved choice, else the system setting.
const THEME_HEAD = "try{var t=localStorage.getItem('inbox-theme');if(t?t==='dark':matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.classList.add('dark')}catch(e){}";
// Every theme button flips the mode and saves the choice.
const THEME_TOGGLE = "document.querySelectorAll('.theme-btn').forEach(function(b){b.addEventListener('click',function(){var d=document.documentElement.classList.toggle('dark');try{localStorage.setItem('inbox-theme',d?'dark':'light')}catch(e){}})});";
const sriHash = s => `'sha256-${crypto.createHash('sha256').update(s).digest('base64')}'`;
const CSP = `default-src 'none'; script-src 'self' https://cdn.jsdelivr.net ${NO_LAYER_HASH} ${sriHash(THEME_HEAD)} ${sriHash(THEME_TOGGLE)}; style-src https://cdn.jsdelivr.net 'unsafe-inline'; font-src https://cdn.jsdelivr.net; img-src 'self' data:; frame-src 'self'; connect-src 'self'; form-action 'self'`;

const send = (code, body, type = 'text/html; charset=utf-8', extra = {}) => new Response(body, { status: code, headers: { 'Content-Type': type, 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, ...extra } });
const json = (code, o) => send(code, JSON.stringify(o), 'application/json; charset=utf-8');

const FUI = 'https://cdn.jsdelivr.net/npm/franken-ui@2.1.0/dist'; // Franken UI from its official CDN
const FONT = 'https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5/index.css'; // Inter, a free font, from the same CDN
const CSS = `:root{--uk-global-font-family-sans:"Inter Variable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
--background:210 20% 98%;--card:0 0% 100%;--muted:220 14% 96%;--muted-foreground:220 9% 42%;--border:220 13% 91%;--input:220 13% 88%}
html.dark{color-scheme:dark;--background:225 6% 7%;--card:225 5% 10%;--muted:225 5% 16%;--muted-foreground:225 6% 62%;--border:225 4% 19%;--input:225 4% 27%;
--foreground:0 0% 93%;--card-foreground:0 0% 93%;--popover:225 5% 12%;--popover-foreground:0 0% 93%;--secondary:225 5% 16%;--secondary-foreground:0 0% 93%;--accent:225 5% 18%;--accent-foreground:0 0% 93%;--primary:217 91% 62%;--ring:217 91% 62%}
html{color-scheme:light}
body{margin:0;font-family:var(--uk-global-font-family-sans);-webkit-font-smoothing:antialiased;background:hsl(var(--background));color:hsl(var(--foreground))}
.menu-check{display:none}
.ico{width:18px;height:18px;flex:none}
.i-sun{display:none}
html.dark .i-sun{display:block}
html.dark .i-moon{display:none}
.center{position:relative;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:24px;box-sizing:border-box}
.login-top{position:absolute;top:12px;right:12px}
.card-narrow{width:100%;max-width:380px;box-sizing:border-box}
.login-title{margin:14px 0 4px;font-size:22px;font-weight:650;letter-spacing:-.01em}
.login-label{display:block;margin-top:20px}
.logo{width:28px;height:28px;border-radius:8px;background:hsl(var(--primary));color:hsl(var(--primary-foreground));display:grid;place-items:center;flex:none}
.logo .ico{width:16px;height:16px}
.logo-lg{width:44px;height:44px;border-radius:12px;margin-bottom:10px}
.logo-lg .ico{width:22px;height:22px}
.actions{display:flex;flex-wrap:wrap;gap:8px}
.app{display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);height:100vh;height:100dvh;overflow:hidden}
.topbar{grid-row:1;display:flex;align-items:center;gap:8px;padding:8px 12px;background:hsl(var(--card));border-bottom:1px solid hsl(var(--border))}
.topbar .title{flex:1;font-size:16px;font-weight:650}
.side{position:fixed;top:0;bottom:0;left:0;z-index:20;width:280px;max-width:85%;box-sizing:border-box;display:flex;flex-direction:column;padding:14px 12px;overflow:auto;background:hsl(var(--background));border-right:1px solid hsl(var(--border));transform:translateX(-105%);visibility:hidden;transition:transform .2s ease,visibility .2s}
#menu:checked~.app .side{transform:none;visibility:visible;box-shadow:0 0 40px rgb(0 0 0 / .25)}
.scrim{display:none;position:fixed;inset:0;z-index:15;background:rgb(0 0 0 / .4)}
#menu:checked~.scrim{display:block}
.theme-btn{display:inline-flex}
.side .theme-btn{display:none}
.brand{display:flex;align-items:center;gap:10px;padding:4px 6px 12px;font-size:17px;font-weight:700;letter-spacing:-.01em}
.brand .sp{flex:1}
.side-label{padding:18px 10px 6px;font-size:12px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:hsl(var(--muted-foreground))}
.side .uk-nav{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:2px}
.side .uk-nav a{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;color:inherit;text-decoration:none;font-size:14px;min-width:0}
.side .uk-nav a:hover{background:hsl(var(--muted))}
.side .uk-nav li.uk-active a{background:hsl(var(--primary) / .12);color:hsl(var(--primary));font-weight:600}
.side .txt{flex:1;min-width:0;overflow-wrap:anywhere}
.logout{margin-top:auto;justify-content:flex-start}
.list-pane{grid-row:2;min-height:0;display:flex;flex-direction:column;background:hsl(var(--card))}
.reader-pane{grid-row:2;display:none;min-height:0;overflow:auto;background:hsl(var(--card))}
.app.is-open .list-pane{display:none}
.app.is-open .reader-pane{display:block}
.app.loading .list-pane,.app.loading .reader-pane{opacity:.5;transition:opacity .15s}
.flash{margin:12px 16px 0}
.flash .uk-text-meta{color:inherit}
.pane-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:16px 16px 12px;border-bottom:1px solid hsl(var(--border))}
.pane-head h2{margin:0;font-size:18px;font-weight:650;letter-spacing:-.01em;min-width:0;overflow-wrap:anywhere}
.pane-head .uk-text-meta{flex:none;white-space:nowrap}
.list-form{flex:1;min-height:0;display:flex;flex-direction:column;margin:0}
.toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:10px 16px;border-bottom:1px solid hsl(var(--border))}
.check-all{display:flex;align-items:center;gap:8px;font-size:13px;color:hsl(var(--muted-foreground))}
.sel-bar{display:flex;gap:8px}
form:not(:has(input:checked)) .sel-bar{display:none}
.delete-all{margin-left:auto}
.msgs{margin:0;padding:0;overflow:auto;flex:1;min-height:0}
.mrow{position:relative;display:flex;align-items:flex-start;gap:8px;padding:12px 16px 12px 12px;border-bottom:1px solid hsl(var(--border))}
.mrow:hover{background:hsl(var(--muted))}
.mrow.current{background:hsl(var(--primary) / .1)}
.mrow.current::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:hsl(var(--primary))}
.mcol{display:flex;flex-direction:column;align-items:center;gap:4px;width:32px;flex:none}
.mlink{display:block;min-width:0;flex:1;color:inherit;text-decoration:none}
.row-top{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.sender{min-width:0;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.time{flex:none;font-size:12px;color:hsl(var(--muted-foreground));white-space:nowrap}
.subj{margin-top:2px;font-size:14px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.prev{margin-top:1px;font-size:13px;color:hsl(var(--muted-foreground));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.addr-line{margin-top:2px;font-size:12px;color:hsl(var(--muted-foreground));overflow-wrap:anywhere}
.star{color:hsl(var(--muted-foreground))}
.star.on{color:#f59e0b}
.empty{padding:48px 24px;text-align:center;font-size:14px;color:hsl(var(--muted-foreground))}
.empty-reader{height:100%;display:grid;place-items:center;text-align:center;font-size:15px;color:hsl(var(--muted-foreground))}
.empty-reader .ico{width:32px;height:32px;display:block;margin:0 auto 8px}
.reader-bar{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:6px;padding:8px 12px;background:hsl(var(--card));border-bottom:1px solid hsl(var(--border))}
.reader-bar .sp{flex:1}
.reader-bar form{display:flex;margin:0}
.reader-back{display:inline-flex}
.reader-inner{max-width:760px;margin:0 auto;padding:20px 20px 56px;box-sizing:border-box}
.reader-inner h1{margin:0 0 20px;font-size:24px;line-height:1.3;font-weight:650;letter-spacing:-.015em;overflow-wrap:anywhere}
.from{display:flex;align-items:flex-start;gap:12px;margin-bottom:22px;min-width:0}
.from-main{flex:1;min-width:0}
.fline{font-size:15px;line-height:1.4;overflow-wrap:anywhere}
.fline .fname{font-weight:600}
.fdate{flex:none;padding-top:2px;font-size:12px;color:hsl(var(--muted-foreground));white-space:nowrap}
.more-menu{inset:auto;top:52px;right:12px;margin:0;min-width:220px;padding:4px;border:1px solid hsl(var(--border));border-radius:10px;background:hsl(var(--popover));color:hsl(var(--popover-foreground));box-shadow:0 12px 32px rgb(0 0 0 / .18)}
.more-item{display:block;padding:8px 12px;border-radius:6px;font-size:14px;color:inherit;text-decoration:none;white-space:nowrap}
.more-item:hover{background:hsl(var(--muted))}
.from>div{min-width:0}
.avatar{width:40px;height:40px;color:#fff;font-size:16px;font-weight:600;flex:none}
.fname{font-size:15px;font-weight:600;overflow-wrap:anywhere}
.fmeta{font-size:13px;color:hsl(var(--muted-foreground));overflow-wrap:anywhere}
.body{max-width:68ch;white-space:pre-wrap;overflow-wrap:anywhere;font-size:16px;line-height:1.7}
.mail-frame{display:block;width:100%;height:360px;border:1px solid hsl(var(--border));border-radius:10px;background:#fff;color-scheme:light}
.img-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:0 0 14px;padding:10px 12px;border-radius:8px;background:hsl(var(--muted));font-size:13px;color:hsl(var(--muted-foreground))}
.atts{margin-top:28px;padding-top:16px;border-top:1px solid hsl(var(--border))}
.atts-head{display:flex;align-items:center;gap:6px;margin-bottom:12px;font-size:13px;font-weight:600;color:hsl(var(--muted-foreground))}
.att-list{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px}
.att{display:flex;align-items:center;gap:10px;max-width:100%;min-width:0;padding:8px 14px 8px 8px;border:1px solid hsl(var(--border));border-radius:10px;color:inherit;text-decoration:none}
.att:hover{background:hsl(var(--muted))}
.att-ico{position:relative;display:grid;place-items:center;width:36px;height:40px;flex:none;border-radius:6px;background:hsl(var(--muted));color:hsl(var(--muted-foreground))}
.att-ico .ico{width:20px;height:20px}
.att-ext{position:absolute;left:0;right:0;bottom:3px;text-align:center;font-size:9px;font-weight:700;letter-spacing:.03em;line-height:1}
.att-txt{display:flex;flex-direction:column;min-width:0}
.att-name{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600}
.att-size{font-size:12px;color:hsl(var(--muted-foreground))}
.att-img{flex-direction:column;align-items:stretch;gap:4px;width:200px;padding:6px}
.att-img .att-name{max-width:none;padding:0 4px}
.att-img .att-size{padding:0 4px 2px}
.att-thumb{display:grid;place-items:center;height:120px;overflow:hidden;border-radius:6px;background:hsl(var(--muted))}
.att-thumb img{width:100%;height:100%;object-fit:cover}
.row-right{display:flex;align-items:center;gap:6px;flex:none}
.clip{display:inline-flex;align-items:center;gap:2px;font-size:12px;color:hsl(var(--muted-foreground))}
.clip .ico{width:14px;height:14px}
.side>.compose-btn{margin:0 0 12px;flex:none}
.state{flex:none;font-size:12px;font-weight:600;color:hsl(var(--destructive))}
html.dark .state{color:#fca5a5}
.compose{width:680px;max-width:100vw;height:fit-content;max-height:92dvh;margin:auto;padding:0;border:1px solid hsl(var(--border));border-radius:14px;overflow:hidden;background:hsl(var(--card));color:hsl(var(--card-foreground));box-shadow:0 24px 64px rgb(0 0 0 / .3)}
.compose::backdrop{background:rgb(0 0 0 / .45)}
.compose form{display:flex;flex-direction:column;max-height:92dvh;margin:0}
.compose-head{display:flex;align-items:center;justify-content:space-between;padding:8px 8px 8px 16px;border-bottom:1px solid hsl(var(--border))}
.compose-head h2{margin:0;font-size:16px;font-weight:650}
.compose-body{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:12px 16px}
.cf{display:flex;align-items:center;gap:8px}
.cf[hidden],.c-note[hidden]{display:none}
.cf label{width:76px;flex:none;font-size:13px;color:hsl(var(--muted-foreground))}
.cf input{flex:1;min-width:0}
.compose textarea{flex:1 0 auto;min-height:220px;resize:vertical;line-height:1.6}
.c-note{margin:0;padding:10px 12px;font-size:14px;overflow-wrap:anywhere}
.c-files{display:flex;flex-direction:column;gap:4px;margin:0;padding:0;list-style:none;font-size:13px}
.c-files li{display:flex;align-items:center;gap:8px;padding-left:10px;border-radius:8px;background:hsl(var(--muted))}
.c-files .att-name{flex:1;max-width:none;min-width:0}
.compose-foot{display:flex;align-items:center;gap:8px;padding:10px 16px;border-top:1px solid hsl(var(--border))}
.compose-foot .sp{flex:1}
.c-attach{position:relative;cursor:pointer}
.c-attach input{position:absolute;inset:0;opacity:0;width:100%;font-size:0;cursor:pointer}
.c-attach:focus-within{outline:2px solid hsl(var(--ring));outline-offset:2px}
@media (max-width:1023px){.reply-btn span{display:none}}
@media (max-width:639px){
.compose{width:100vw;height:100dvh;max-height:none;border:0;border-radius:0}
.compose form{height:100%;max-height:none}
.compose input,.compose textarea{font-size:16px}
}
@media (min-width:1024px){
.app{grid-template-columns:248px minmax(300px,380px) minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
.topbar,.scrim,.close-btn,.reader-back{display:none}
.side{position:static;transform:none;visibility:visible;width:auto;max-width:none;box-shadow:none;grid-column:1;grid-row:1;min-height:0}
.side .theme-btn{display:inline-flex}
.list-pane{grid-column:2;grid-row:1;border-right:1px solid hsl(var(--border))}
.reader-pane{display:block;grid-column:3;grid-row:1}
.app.is-open .list-pane{display:flex}
.reader-inner{padding:32px 40px 64px}
}`;
// Icons: plain SVG drawn in the current text colour, so nothing extra is loaded.
const ico = (d, cls = '', fill = 'none') => `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  mail: ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  menu: ico('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  x: ico('<path d="M18 6 6 18M6 6l12 12"/>'),
  pen: ico('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  out: ico('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  sun: ico('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', 'i-sun'),
  moon: ico('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>', 'i-moon'),
};
const THEME_BTN = `<button type="button" class="uk-btn uk-btn-ghost uk-btn-icon theme-btn" aria-label="Switch light or dark mode" title="Switch light or dark mode">${I.sun}${I.moon}</button>`;
const page = (title, body, script = '') => `<!doctype html><html lang="en" class="uk-theme-blue"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title>
<script>${THEME_HEAD}</script>
<link rel="stylesheet" href="${FONT}">
<link rel="stylesheet" href="${FUI}/css/core.min.css"><link rel="stylesheet" href="${FUI}/css/utilities.min.css">
<script>${NO_LAYER_SCRIPT}</script>
<style>${CSS}</style><script defer src="${FUI}/js/core.iife.js"></script></head>
<body class="bg-background text-foreground">${body}<script>${THEME_TOGGLE}</script>${script}</body></html>`;
const loginForm = msg => `<main class="center"><div class="login-top">${THEME_BTN}</div>
<form class="uk-card uk-card-default uk-card-body card-narrow" method="post" action="/login">
<span class="logo logo-lg">${I.mail}</span>
<h1 class="login-title">Sign in to Inbox</h1><p class="uk-text-meta m-0">Enter your password to read your mail.</p>
${msg ? `<div class="uk-alert uk-alert-destructive mt-4" role="alert"><p class="m-0">${esc(msg)}</p></div>` : ''}
<label class="uk-form-label login-label" for="p">Password</label>
<input class="uk-input w-full mt-2" id="p" type="password" name="password" autocomplete="current-password" autofocus required>
<button class="uk-btn uk-btn-primary w-full mt-4" type="submit">Log in</button></form></main>`;
const SETUP = `<main class="center"><div class="login-top">${THEME_BTN}</div><div class="uk-card uk-card-default uk-card-body card-narrow"><span class="logo logo-lg">${I.mail}</span>
<h1 class="login-title">Set STARTUP_PASSWORD</h1><p class="m-0 mt-4">This inbox is locked until it has a password. New mail is still being saved.</p>
<p class="m-0 mt-4">In the Cloudflare dashboard, open <b>Workers &amp; Pages</b>, then this Worker, then <b>Settings</b>. Under <b>Variables and Secrets</b>, add a <b>Secret</b> named <code>STARTUP_PASSWORD</code>, type the password you want as its value, and press <b>Deploy</b>.</p>
<p class="uk-text-meta m-0 mt-4">Then reload this page.</p></div></main>`;
// The window to write a mail in; app.js opens and fills it.
const field = (name, label, attrs = '', more = '') => `<div class="cf"${/^b?cc$/.test(name) ? ' hidden' : ''}><label for="c-${name}">${label}</label><input class="uk-input" id="c-${name}" name="${name}" autocomplete="off" ${attrs}>${more}</div>`;
const COMPOSE = `<dialog class="compose" aria-labelledby="c-title"><form method="dialog" novalidate>
<div class="compose-head"><h2 id="c-title">New message</h2><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon c-close" aria-label="Close and keep the draft" title="Close and keep the draft">${I.x}</button></div>
<div class="compose-body"><div class="uk-alert c-note" tabindex="-1" hidden></div>
${field('from', 'From', 'list="c-known" inputmode="email" autocapitalize="off" spellcheck="false" required')}<datalist id="c-known"></datalist>
${field('name', 'Your name', 'placeholder="Optional" maxlength="70"')}
${field('to', 'To', 'inputmode="email" autocapitalize="off" spellcheck="false" required', '<button type="button" class="uk-btn uk-btn-ghost uk-btn-sm c-more">Cc, Bcc</button>')}
${field('cc', 'Cc', 'inputmode="email" autocapitalize="off" spellcheck="false"')}${field('bcc', 'Bcc', 'inputmode="email" autocapitalize="off" spellcheck="false"')}
${field('subject', 'Subject', 'maxlength="500" required')}
<textarea class="uk-textarea" name="text" aria-label="Message" rows="12"></textarea><ul class="c-files"></ul></div>
<div class="compose-foot"><button type="submit" class="uk-btn uk-btn-primary c-send">Send</button>
<label class="uk-btn uk-btn-secondary c-attach">Attach files<input type="file" multiple></label><span class="sp"></span>
<button type="button" class="uk-btn uk-btn-ghost c-discard">Discard</button></div></form></dialog>`;
// The app page is empty; app.js fills it from the JSON API.
const APP = `<input id="menu" class="menu-check" type="checkbox"><label for="menu" class="scrim"></label>
<div class="app loading"${CAN_SEND ? ' data-send' : ''}>
<div class="topbar"><label for="menu" class="uk-btn uk-btn-ghost uk-btn-icon" aria-label="Open menu">${I.menu}</label><span class="title">Inbox</span>${CAN_SEND ? `<button type="button" class="uk-btn uk-btn-ghost uk-btn-icon compose-btn" aria-label="Compose" title="Compose">${I.pen}</button>` : ''}${THEME_BTN}</div>
<aside class="side">
<div class="brand"><span class="logo">${I.mail}</span><span>Inbox</span><span class="sp"></span>${THEME_BTN}<label for="menu" class="uk-btn uk-btn-ghost uk-btn-icon close-btn" aria-label="Close menu">${I.x}</label></div>
${CAN_SEND ? `<button type="button" class="uk-btn uk-btn-primary compose-btn">${I.pen}<span>Compose</span></button>` : ''}<div class="side-nav"></div><a class="uk-btn uk-btn-ghost logout" href="/logout">${I.out}<span>Log out</span></a></aside>
<section class="list-pane"><noscript><div class="empty">Please turn on JavaScript to read your mail.</div></noscript></section><section class="reader-pane"></section></div>${CAN_SEND ? COMPOSE : ''}`;

// ---- Sign-in. The cookie is signed with a random key from D1 plus the password, so a new password signs everyone out.
let cookieKey;
async function sign(v) {
  cookieKey ??= (await rows("SELECT value FROM settings WHERE name = 'cookie-key'"))[0].value;
  return crypto.createHmac('sha256', cookieKey + '|' + env.STARTUP_PASSWORD).update(v).digest('hex');
}
async function cookieOk(req) {
  const m = /(?:^|;\s*)s=(\d+)\.([0-9a-f]+)/.exec(req.headers.get('cookie') || '');
  return !!m && +m[1] > Date.now() / 1000 && same(await sign(m[1]), m[2]);
}
const keyOk = req => { const a = req.headers.get('authorization') || ''; return !!env.API_KEY && a.startsWith('Bearer ') && same(a.slice(7).trim(), env.API_KEY.trim()); };
const cookie = (v, age) => ({ Location: '/', 'Set-Cookie': `s=${v}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}` });

async function login(req) {
  const pw = new URLSearchParams(await readBody(req, 4096)).get('password') || '', now = Date.now(), since = now - 600000;
  const ip = (req.headers.get('cf-connecting-ip') || '').split(':').slice(0, 4).join(':'); // IPv6: the whole /64 network counts as one
  // Wrong tries are counted in D1, so the limit holds across all copies of the Worker. Counting and adding is one statement,
  // so many tries at once cannot slip past. 10 per address, and 100 in total, in 10 minutes. A refused try writes nothing.
  const [, ok] = await DB.batch([sql('DELETE FROM tries WHERE at < ?', since),
    sql('INSERT INTO tries SELECT ?1, ?2 WHERE (SELECT count(*) FROM tries WHERE ip = ?1) < 10 AND (SELECT count(*) FROM tries) < 100 RETURNING at', ip, now)]);
  if (!ok.results.length) return send(429, page('Login', loginForm('Too many tries. Wait a few minutes.')));
  if (!same(pw.trim(), env.STARTUP_PASSWORD.trim())) return send(401, page('Login', loginForm('Wrong password.')));
  await sql('DELETE FROM tries WHERE ip = ?', ip).run();
  const exp = String(Math.floor(now / 1000) + DAY30);
  return send(303, '', 'text/plain', cookie(`${exp}.${await sign(exp)}`, DAY30));
}

// ---- JSON API (login cookie or API key).
class Bad extends Error { constructor(code, msg, more) { super(msg); this.code = code; this.more = more; } } // more: extra fields for the answer
async function readBody(req, max) { // stops early past max
  const parts = []; let n = 0;
  for await (const c of req.body || []) { n += c.length; if (n > max) throw new Bad(413, 'too big'); parts.push(c); }
  return Buffer.concat(parts).toString('utf8');
}
async function jsonBody(req, max = 64 * 1024) {
  let j; const t = await readBody(req, max);
  try { j = JSON.parse(t); } catch { throw new Bad(400, 'bad json'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Bad(400, 'body must be an object');
  return j;
}
const API_POST = {
  '/api/send': sendMail,
  '/api/star': async req => {
    const j = await jsonBody(req), id = String(j.id || '');
    if (!hex(id) || typeof j.starred !== 'boolean') throw new Bad(400, 'need id and starred (true or false)');
    if (!(await rows('UPDATE messages SET starred = ? WHERE id = ? RETURNING id', j.starred ? 1 : 0, id)).length) throw new Bad(404, 'not found');
    return { ok: true, id, starred: j.starred };
  },
  '/api/delete': async req => {
    const j = await jsonBody(req), ids = Array.isArray(j.ids) ? j.ids.map(String) : [];
    if (!ids.length || ids.length > 1000 || !ids.every(hex)) throw new Bad(400, 'need ids: a list of message ids (1 to 1000)');
    const gone = await DB.batch(['messages', 'sent'].map(t => sql(`DELETE FROM ${t} WHERE id IN (SELECT value FROM json_each(?)) RETURNING id`, JSON.stringify(ids))));
    return { ok: true, deleted: gone[0].results.length + gone[1].results.length }; // ids that were not found are not counted
  },
  '/api/delete-all': async req => {
    const to = String((await jsonBody(req)).to || '').trim().toLowerCase();
    if (!to) throw new Bad(400, 'need to: the address');
    return { ok: true, to, deleted: (await rows('DELETE FROM messages WHERE addr = ? RETURNING id', to)).length };
  },
  // One old mail: the body is the raw mail. The id comes from its content (import.mjs), so sending it again adds nothing.
  '/api/import': async (req, q) => {
    const id = q.get('id') || '', to = (q.get('to') || '').trim().toLowerCase(), t = new Date(q.get('received') || NaN);
    if (!/^[0-9a-f]{16}$/.test(id) || !to || to.length > 320 || isNaN(t)) throw new Bad(400, 'need id, to and received');
    if (+req.headers.get('content-length') > MAX) throw new Bad(413, 'too big');
    if (!req.body) throw new Bad(400, 'empty mail');
    if ((await rows('SELECT id FROM messages WHERE id = ?', id)).length) { await req.body.cancel(); return { ok: true, id, added: false }; }
    await save({ id, received: t.toISOString(), from: q.get('from'), to, starred: q.get('starred') === '1' }, req.body);
    await load('WHERE id = ?', id); // parse it now, so the lists are complete right after an import
    return { ok: true, id, added: true };
  },
};
async function apiGet(p, q) {
  if (p === '/api/inboxes') return json(200, await rows('SELECT addr AS "to", count, last FROM inboxes ORDER BY last DESC, addr'));
  if (p === '/api/messages') {
    const to = (q.get('to') || '').toLowerCase(), lim = Math.min(Math.max(parseInt(q.get('limit')) || 50, 1), 200), off = Math.max(parseInt(q.get('offset')) || 0, 0);
    const order = 'ORDER BY received DESC, rowid DESC LIMIT ? OFFSET ?';
    return json(200, (await (to ? load(`WHERE addr = ? ${order}`, to, lim, off) : load(order, lim, off))).map(card));
  }
  if (p === '/api/sent') {
    const lim = Math.min(Math.max(parseInt(q.get('limit')) || 50, 1), 200), off = Math.max(parseInt(q.get('offset')) || 0, 0);
    return json(200, (await loadFrom('sent', 'WHERE size > 0 ORDER BY received DESC, rowid DESC LIMIT ? OFFSET ?', lim, off)).map(card));
  }
  if (p === '/api/starred') return json(200, (await load('WHERE starred = 1 ORDER BY received DESC LIMIT 200')).map(card));
  const f = /^\/api\/message\/([0-9a-f]+)(?:\/(?:attachment\/(\d+)|(html|original|eml)))?$/.exec(p);
  if (!f) throw new Bad(404, 'not found');
  const [, id, n, what] = f;
  if (what === 'original' || what === 'eml') { // these two never need the parser
    const m = (await rows(`SELECT size, subject, meta FROM ${tableOf(id)} WHERE id = ?`, id))[0];
    if (!m) throw new Bad(404, 'not found');
    const title = m.meta ? JSON.parse(m.meta).title : words(m.subject);
    return send(200, stream(id, 0, m.size), what === 'eml' ? 'message/rfc822' : 'text/plain; charset=utf-8', what === 'eml' ? { 'Content-Disposition': disposition('attachment', (title || 'message') + '.eml') } : {});
  }
  const m = (await loadFrom(tableOf(id), tableOf(id) === 'sent' ? 'WHERE id = ? AND size > 0' : 'WHERE id = ?', id))[0];
  if (!m) throw new Bad(404, 'not found');
  const x = m.meta, src = inDatabase(id);
  if (what === 'html') {
    if (!x.html) throw new Bad(404, 'no html part');
    const images = q.get('images') === '1'; // remote pictures only when the reader asks for them
    return send(200, mailDoc(await bodyText(src, x.html), x.atts, id), 'text/html; charset=utf-8', { 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; img-src 'self' data:${images ? ' https: http:' : ''}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'` });
  }
  if (n) {
    const a = x.atts[+n];
    if (!a) throw new Bad(404, 'no such attachment');
    const inline = a.image && q.get('inline') === '1', type = SAFE.test(a.type) ? a.type : 'application/octet-stream'; // anything else is sent as bytes, never as a page
    return send(200, stream(id, a.s, a.e, a.enc), type, { 'Content-Disposition': disposition(inline ? 'inline' : 'attachment', a.name) });
  }
  const body = tidy(x.text ? await bodyText(src, x.text) : x.html ? htmlText(await bodyText(src, x.html)) : '');
  const h = m.state || CAN_SEND ? await headersOf(id, m.size) : {};
  return json(200, { ...card(m), ...(m.state ? { cc: words(h.cc), bcc: words(h.bcc) } : CAN_SEND && { reply: await replyTo(m, h) }), body, attachments: attachmentsOf(m),
    htmlUrl: x.html ? `/api/message/${id}/html` : '', remote: x.remote, unreadable: !!x.unreadable });
}

// Mail files for the reader. File names from mail go through disposition(), so a name cannot add a header or a path.
function disposition(kind, name) {
  const n = String(name).replace(/[\x00-\x1f\x7f\\/]/g, '_').trim().slice(0, 200) || 'file';
  const ascii = n.replace(/[^\x20-\x7e]|["';]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(n).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}
// The mail's HTML, cleaned for the sandboxed frame: no scripts, frames, forms or on* handlers; cid: pictures point at their attachment.
function mailDoc(html, atts, id) {
  const h = html
    .replace(/<script[\s\S]*?<\/script\s*>|<script[^>]*>/gi, '')
    .replace(/<\/?(iframe|object|embed|frame|frameset|applet|base|link|meta|form|input|button|textarea|select)\b[^>]*>/gi, '')
    .replace(/\s(on[a-z]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(\b(?:href|src|action|formaction|xlink:href)\s*=\s*["']?\s*)javascript:/gi, '$1blocked:')
    .replace(/(\bsrc\s*=\s*["']?)cid:([^"'\s>]+)/gi, (_, pre, c) => {
      const a = atts.find(x => x.cid === c);
      return pre + (a ? `/api/message/${id}/attachment/${a.n}?inline=1` : 'about:blank');
    });
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base target="_blank">
<style>html{background:#fff}body{margin:0;padding:16px;font:15px/1.5 system-ui,-apple-system,sans-serif;color:#111;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style></head><body>${h}</body></html>`;
}

async function handle(req) {
  const url = new URL(req.url), p = url.pathname, get = req.method === 'GET', isApi = p.startsWith('/api/');
  if (!env.STARTUP_PASSWORD?.trim()) return send(503, page('Set STARTUP_PASSWORD', SETUP));
  if (p === '/logout') return send(303, '', 'text/plain', cookie('', 0));
  await retry(tables);
  if (p === '/login' && req.method === 'POST') return login(req);
  if (!(isApi && keyOk(req)) && !await cookieOk(req)) return isApi ? json(401, { error: 'unauthorized' }) : send(p === '/' ? 200 : 401, page('Login', loginForm('')));
  if (API_POST[p]) {
    if (get) return json(405, { error: 'method' });
    // Sending with the cookie only from this site's own page. A browser always says where a POST comes from.
    if (p === '/api/send' && !keyOk(req) && req.headers.get('origin') !== url.origin) throw new Bad(403, 'Sending is only allowed from the inbox page itself.');
    return json(200, await API_POST[p](req, url.searchParams, url));
  }
  if (!get) return json(405, { error: 'method' });
  if (isApi) return apiGet(p, url.searchParams);
  if (p === '/app.js') return send(200, APP_JS, 'application/javascript; charset=utf-8');
  if (p === '/') return send(200, page('Inbox', APP, '<script defer src="/app.js"></script>'));
  return send(404, page('Not found', '<main class="center"><p>Not found. <a href="/">Back to inbox</a></p></main>'));
}

export default {
  email,
  fetch: req => handle(req).catch(e => {
    if (e instanceof Bad) return json(e.code, { error: e.message, ...e.more });
    console.error(e);
    return json(500, { error: 'server error' });
  }),
};
