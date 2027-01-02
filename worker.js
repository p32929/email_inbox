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

// How the reader can show a file inside the page: kind is image, pdf, audio, video, text, or '' (download only).
// Many mails call everything application/octet-stream, so the name counts then. SVG and HTML are only ever text.
const BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
const TEXT_EXT = /^(txt|text|md|markdown|csv|tsv|json|log|xml|ya?ml|toml|ini|conf|js|mjs|ts|jsx|tsx|css|html?|svg|py|rb|go|rs|java|c|h|cpp|sh|sql|php|swift|kt|diff|patch|ics|vcf)$/;
const extOf = name => (/\.([A-Za-z0-9]{1,8})$/.exec(name) || [, ''])[1].toLowerCase();
function viewAs(a) {
  const ext = extOf(a.name), mime = THUMB.includes(a.type) || /^(application\/pdf$|audio\/|video\/)/.test(a.type) ? a.type : BY_EXT[ext] || '';
  const kind = THUMB.includes(mime) ? 'image' : mime === 'application/pdf' ? 'pdf' : /^(audio|video)\//.test(mime) ? mime.split('/')[0]
    : /^text\/|[/+](json|xml)$/.test(a.type) || TEXT_EXT.test(ext) ? 'text' : '';
  return { kind, mime };
}
// The attachments a reader shows: every part that is not the mail body, minus pictures the HTML already shows.
const attachmentsOf = m => (m.meta?.atts || []).filter(a => !a.hidden).map(a => ({ n: a.n, name: a.name, type: a.type, size: a.size, sizeText: sizeText(a.size), image: a.image, ...viewAs(a),
  url: `/api/message/${m.id}/attachment/${a.n}`,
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
const CSP = `default-src 'none'; script-src 'self' https://cdn.jsdelivr.net ${NO_LAYER_HASH} ${sriHash(THEME_HEAD)} ${sriHash(THEME_TOGGLE)}; style-src https://cdn.jsdelivr.net 'unsafe-inline'; img-src 'self' data:; media-src blob:; frame-src 'self'; connect-src 'self'; form-action 'self'`;

const send = (code, body, type = 'text/html; charset=utf-8', extra = {}) => new Response(body, { status: code, headers: { 'Content-Type': type, 'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP, ...extra } });
const json = (code, o) => send(code, JSON.stringify(o), 'application/json; charset=utf-8');

const FUI = 'https://cdn.jsdelivr.net/npm/franken-ui@2.1.0/dist'; // Franken UI from its official CDN
// Colours, buttons, fields, menus and windows are Franken UI's own (theme "zinc", its default). This is layout only.
// Sizes are Fibonacci steps (golden ratio): 5 8 13 21 34 55 89 144 233 377 610.
const CSS = `body{margin:0;-webkit-font-smoothing:antialiased}
.ico{width:18px;height:18px;flex:none}
.i-sun{display:none}
html.dark .i-sun{display:block}
html.dark .i-moon{display:none}
.center{position:relative;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:21px;box-sizing:border-box}
.login-top{position:absolute;top:13px;right:13px}
.card-narrow{width:100%;max-width:377px;box-sizing:border-box}
.app{display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr);height:100vh;height:100dvh;overflow:hidden}
.topbar{grid-row:1;display:flex;align-items:center;gap:8px;padding:0 2px;height:55px;box-sizing:border-box}
.menu-head{display:flex;flex:none;align-items:center;gap:8px;height:55px;box-sizing:border-box;margin:-13px -13px 13px;padding:0 13px;border-bottom:1px solid hsl(var(--border))}
.menu-head>:last-child{margin-right:2px}
.side{display:none}
.side,.menu-bar{flex-direction:column;overflow:auto}
.menu-bar.uk-offcanvas-bar{display:flex;width:233px;padding:13px}
.side-nav .uk-nav{font-size:14px;--uk-nav-item-padding:8px 13px}
.side-nav .uk-nav a{min-width:0}
.txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.side-nav .uk-nav>li>a,.side-nav .uk-nav-header{margin-inline:0}
.side-nav .no-addr{padding-inline:13px}
.logout{margin-top:auto;justify-content:flex-start;padding-inline:12px}
.list-pane{grid-row:2;min-height:0;display:flex;flex-direction:column}
.reader-pane{grid-row:2;display:none;min-height:0;overflow:auto}
.app.is-open .list-pane{display:none}
.app.is-open .reader-pane{display:block}
.app.loading .list-pane,.app.loading .reader-pane{opacity:.5;transition:opacity .15s}
.flash{margin:13px 13px 0}
.pane-head,.reader-bar,.toolbar{display:flex;flex:none;align-items:center;gap:8px;padding:0 13px;height:55px;box-sizing:border-box}
.pane-head{justify-content:space-between}
.toolbar{flex-wrap:wrap;height:auto;min-height:55px;padding-block:8px}
.pane-head h2{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.list-form{flex:1;min-height:0;display:flex;flex-direction:column;margin:0}
form:not(:has(input:checked)) .sel-bar{display:none}
.msgs{margin:0;padding:0;list-style:none;overflow:auto;flex:1;min-height:0}
.mrow{display:flex;align-items:flex-start;gap:8px;padding:13px}
.mrow:hover,.mrow.current{background:hsl(var(--accent))}
.mcol{display:flex;flex-direction:column;align-items:center;width:16px;flex:none}
.mcol input{margin:2px 0}
.mcol .star{position:relative;width:20px;height:20px;min-height:0;padding:0}
.mcol .star::after{content:"";position:absolute;inset:-5px}
.mlink{display:block;min-width:0;flex:1;color:inherit;text-decoration:none}
.row-top{display:flex;align-items:center;justify-content:space-between;gap:13px}
.row-right,.clip{display:flex;align-items:center;gap:5px;flex:none}
.clip .ico{width:13px;height:13px}
.sender,.subj,.prev,.att-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.time,.fdate{flex:none;white-space:nowrap}
.addr-line,.fmeta,.fname{overflow-wrap:anywhere}
.empty{padding:55px 21px;text-align:center}
.empty-reader{height:calc(100% - 55px);display:grid;place-items:center;text-align:center}
.reader-pane:has(.empty-reader)::before{content:"";display:block;height:55px;box-sizing:border-box;border-bottom:1px solid hsl(var(--border))}
.empty-reader .ico{width:34px;height:34px;display:block;margin:0 auto 8px}
.reader-bar{position:sticky;top:0;z-index:1}
.reader-back{padding-left:0;margin-left:-1px}
.more-btn,.att>a{margin-right:-7px}
.sp{flex:1}
.reader-inner{padding:21px 13px 55px;box-sizing:border-box}
.reader-inner h1{margin:0 0 21px;overflow-wrap:anywhere}
.from{display:flex;align-items:flex-start;gap:13px;margin-bottom:21px;min-width:0}
.from-main{flex:1;min-width:0}
.fline,.from-main>.fmeta,.fdate{line-height:17px}
.avatar{width:34px;height:34px;flex:none;display:inline-grid;place-items:center}
.body{max-width:68ch;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.618}
.mail-frame{display:block;width:100%;height:377px;box-sizing:border-box;border:0;color-scheme:light;visibility:hidden}
.mail-frame.read{visibility:visible}
.mail-frame.rich{background:#fff;border:1px solid hsl(var(--border));border-radius:8px}
html.dark .mail-frame.rich{background:#111113}
.img-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 13px;margin-bottom:13px}
.atts{margin-top:34px;padding-top:21px}
.att-list{margin:8px 0 0;padding:0;list-style:none}
.att{display:flex;align-items:center;gap:8px}
.att-open:hover .att-name{text-decoration:underline}
.att-open{display:flex;align-items:center;gap:8px;flex:1;min-width:0;padding:8px 0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.att-open .att-name{flex:1}
.att-size{flex:none;white-space:nowrap}
.preview-box.uk-modal-dialog{width:987px;max-width:100%}
.preview .uk-modal-header{display:flex;align-items:center;gap:8px;padding:8px 10px 8px 21px}
.preview .uk-modal-header h2{margin:0;flex:1;min-width:0}
.preview .uk-modal-body{padding:13px 21px;max-height:75vh;max-height:75dvh;overflow:auto;text-align:center}
.preview img,.preview video{display:block;max-width:100%;max-height:calc(75dvh - 26px);margin:0 auto}
.preview audio{display:block;width:100%}
.preview iframe{display:block;width:100%;height:calc(75dvh - 26px);border:0}
.preview pre{margin:0;text-align:left;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.618}
.preview p{margin:0;padding:21px}
body:has(.reader-bar .uk-dropdown.uk-open) .uk-tooltip{display:none}
.compose-box.uk-modal-dialog{width:610px;max-width:100%}
.compose-box form{display:flex;flex-direction:column;max-height:85vh;max-height:85dvh;margin:0}
.compose-box .uk-modal-header{display:flex;align-items:center;justify-content:space-between;padding:8px 10px 8px 21px}
.compose-box .uk-modal-header h2{margin:0}
.compose-box .uk-modal-body{flex:1;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:8px;padding:13px 21px}
.compose-box .uk-modal-footer{display:flex;align-items:center;gap:8px;padding:13px 21px}
.cf{display:flex;align-items:center;gap:8px}
.cf[hidden],.c-note[hidden]{display:none}
.cf label{width:89px;flex:none}
.cf input{flex:1;min-width:0;width:100%}
.cf-box{position:relative;flex:1;min-width:0;display:flex}
.c-drop{max-height:233px;overflow:auto;box-sizing:border-box;width:100%}
.c-drop a{overflow-wrap:anywhere}
.compose textarea{flex:1 0 auto;height:233px;min-height:144px;resize:vertical;line-height:1.618}
.c-note{margin:0;overflow-wrap:anywhere}
.c-files{display:flex;flex-direction:column;gap:5px;margin:0;padding:0;list-style:none}
.c-files li{display:flex;align-items:center;gap:8px;padding-left:13px}
.c-files .att-name{flex:1}
.c-attach input:focus-visible+button{outline:2px solid hsl(var(--ring));outline-offset:2px}
.confirm-box.uk-modal-dialog{width:377px;max-width:100%}
@media (max-width:1023px){.reply-btn span{display:none}
.list-pane{border-right:0}}
@media (max-width:639px){
.compose.uk-modal{padding:0}
.compose-box.uk-modal-dialog{width:100%;height:100vh;height:100dvh;margin:0;border:0;border-radius:0}
.compose-box form{height:100%;max-height:none}
.compose input,.compose textarea{font-size:16px}
.preview.uk-modal{padding:0}
.preview-box.uk-modal-dialog{width:100%;height:100vh;height:100dvh;margin:0;border:0;border-radius:0;display:flex;flex-direction:column}
.preview .uk-modal-body{flex:1;min-height:0;max-height:none}
}
@media (min-width:1024px){
.app{grid-template-columns:233px 377px minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
.topbar,.reader-back{display:none}
.side{display:flex;grid-column:1;grid-row:1;min-height:0;padding:13px}
.list-pane{grid-column:2;grid-row:1}
.reader-pane{display:block;grid-column:3;grid-row:1}
.app.is-open .list-pane{display:flex}
.reader-bar{padding:0 34px}
.reader-inner{padding:34px 34px 55px}
}`;
// Icons: plain SVG drawn in the current text colour, so nothing extra is loaded.
const ico = (d, cls = '', fill = 'none') => `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const I = {
  mail: ico('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  menu: ico('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  x: ico('<path d="M18 6 6 18M6 6l12 12"/>'),
  get: ico('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>'),
  pen: ico('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  out: ico('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>'),
  sun: ico('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', 'i-sun'),
  moon: ico('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>', 'i-moon'),
};
// Franken UI's tooltip. For text written here only; app.js has its own helper that escapes mail text.
const tip = t => `data-uk-tooltip="title: ${t}"`;
const THEME_BTN = `<button type="button" class="uk-btn uk-btn-ghost uk-btn-icon theme-btn" aria-label="Switch light or dark mode" ${tip('Light or dark')}>${I.sun}${I.moon}</button>`;
const page = (title, body, script = '') => `<!doctype html><html lang="en" class="uk-theme-zinc"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title>
<script>${THEME_HEAD}</script>
<link rel="stylesheet" href="${FUI}/css/core.min.css"><link rel="stylesheet" href="${FUI}/css/utilities.min.css">
<script>${NO_LAYER_SCRIPT}</script>
<style>${CSS}</style><script defer src="${FUI}/js/core.iife.js"></script></head>
<body class="bg-background text-foreground">${body}<script>${THEME_TOGGLE}</script>${script}</body></html>`;
const logo = `<span class="uk-avatar uk-avatar-rounded avatar bg-muted">${I.mail}</span>`;
const loginForm = msg => `<main class="center"><div class="login-top">${THEME_BTN}</div>
<form class="uk-card uk-card-body card-narrow" method="post" action="/login">
${logo}
<h1 class="uk-card-title mt-4">Sign in to Inbox</h1><p class="text-sm text-muted-foreground m-0">Enter your password to read your mail.</p>
${msg ? `<div class="uk-alert uk-alert-destructive mt-4" role="alert"><p class="m-0">${esc(msg)}</p></div>` : ''}
<label class="uk-form-label block mt-4" for="p">Password</label>
<input class="uk-input w-full mt-2" id="p" type="password" name="password" autocomplete="current-password" autofocus aria-required="true">
<button class="uk-btn uk-btn-primary w-full mt-4" type="submit">Log in</button></form></main>`;
const SETUP = `<main class="center"><div class="login-top">${THEME_BTN}</div><div class="uk-card uk-card-body card-narrow">${logo}
<h1 class="uk-card-title mt-4">Set STARTUP_PASSWORD</h1><p class="m-0 mt-4">This inbox is locked until it has a password. New mail is still being saved.</p>
<p class="m-0 mt-4">In the Cloudflare dashboard, open <b>Workers &amp; Pages</b>, then this Worker, then <b>Settings</b>. Under <b>Variables and Secrets</b>, add a <b>Secret</b> named <code>STARTUP_PASSWORD</code>, type the password you want as its value, and press <b>Deploy</b>.</p>
<p class="text-sm text-muted-foreground m-0 mt-4">Then reload this page.</p></div></main>`;
// The window to write a mail in; app.js opens and fills it. The checks are the server's, shown inside the window.
const MAILS = 'inputmode="email" autocapitalize="off" spellcheck="false"';
const field = (name, label, attrs = '', more = '', input = `<input class="uk-input" id="c-${name}" name="${name}" autocomplete="off" ${attrs}>`) =>
  `<div class="cf"${/^b?cc$/.test(name) ? ' hidden' : ''}><label class="uk-form-label" for="c-${name}">${label}</label>${input}${more}</div>`;
// From: a text field with a Franken dropdown of the addresses this inbox knows.
const FROM = `<div class="cf-box"><input class="uk-input" id="c-from" name="from" autocomplete="off" ${MAILS} role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="c-known" aria-required="true">
<div class="uk-drop uk-dropdown c-drop"><ul class="uk-nav uk-dropdown-nav" id="c-known" role="listbox" aria-label="Your addresses"></ul></div></div>`;
const COMPOSE = `<div class="uk-modal compose" data-uk-modal="bg-close: false"><div class="uk-modal-dialog uk-margin-auto-vertical compose-box" aria-labelledby="c-title"><form novalidate>
<div class="uk-modal-header"><h2 class="uk-modal-title" id="c-title">New message</h2><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon c-close" aria-label="Close and keep the draft" ${tip('Close and keep the draft')}>${I.x}</button></div>
<div class="uk-modal-body"><div class="uk-alert c-note" tabindex="-1" hidden></div>
${field('from', 'From', '', '', FROM)}
${field('name', 'Your name', 'placeholder="Optional" maxlength="70"')}
${field('to', 'To', MAILS + ' aria-required="true"', '<button type="button" class="uk-btn uk-btn-ghost uk-btn-sm c-more">Cc, Bcc</button>')}
${field('cc', 'Cc', MAILS)}${field('bcc', 'Bcc', MAILS)}
${field('subject', 'Subject', 'maxlength="500" aria-required="true"')}
<textarea class="uk-textarea" name="text" aria-label="Message" rows="8"></textarea><ul class="c-files"></ul></div>
<div class="uk-modal-footer"><button type="submit" class="uk-btn uk-btn-primary c-send">Send</button>
<div class="c-attach" data-uk-form-custom><input type="file" multiple aria-label="Attach files"><button type="button" class="uk-btn uk-btn-secondary" tabindex="-1">Attach files</button></div><span class="sp"></span>
<button type="button" class="uk-btn uk-btn-ghost c-discard">Discard</button></div></form></div></div>`;
// One window for every "are you sure?".
const CONFIRM = `<div class="uk-modal confirm" data-uk-modal="stack: true"><div class="uk-modal-dialog uk-margin-auto-vertical confirm-box" aria-labelledby="confirm-title" aria-describedby="confirm-text">
<div class="uk-modal-header"><h2 class="uk-modal-title m-0" id="confirm-title"></h2></div><div class="uk-modal-body"><p class="m-0" id="confirm-text"></p></div>
<div class="uk-modal-footer flex justify-end gap-2"><button type="button" class="uk-btn uk-btn-default uk-modal-close confirm-no">Cancel</button><button type="button" class="uk-btn uk-btn-destructive confirm-yes"></button></div></div></div>`;
// One window to look at an attached file; app.js fills it.
const PREVIEW = `<div class="uk-modal preview" data-uk-modal><div class="uk-modal-dialog uk-margin-auto-vertical preview-box" aria-labelledby="p-title">
<div class="uk-modal-header"><h2 class="uk-modal-title text-base att-name" id="p-title"></h2><a class="uk-btn uk-btn-ghost uk-btn-icon p-get" download aria-label="Download">${I.get}</a><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon uk-modal-close" aria-label="Close preview">${I.x}</button></div>
<div class="uk-modal-body"></div></div></div>`;
// The side menu: a column on a wide screen, a Franken offcanvas on a phone. app.js fills .side-nav in both.
const menu = more => `<div class="menu-head">${logo}<span class="text-lg font-semibold">Inbox</span><span class="sp"></span>${THEME_BTN}${more}</div>
${CAN_SEND ? `<button type="button" class="uk-btn uk-btn-primary compose-btn flex-none mb-4">${I.pen}<span>Compose</span></button>` : ''}<div class="side-nav mb-4"></div><a class="uk-btn uk-btn-ghost logout" href="/logout">${I.out}<span>Log out</span></a>`;
// The app page is empty; app.js fills it from the JSON API.
const APP = `<div class="app loading"${CAN_SEND ? ' data-send' : ''}>
<div class="topbar border-b border-border"><button type="button" class="uk-btn uk-btn-ghost uk-btn-icon" aria-label="Open menu" data-uk-toggle="target: #menu">${I.menu}</button><span class="sp font-semibold">Inbox</span>${CAN_SEND ? `<button type="button" class="uk-btn uk-btn-ghost uk-btn-icon compose-btn" aria-label="Compose" ${tip('Compose')}>${I.pen}</button>` : ''}${THEME_BTN}</div>
<aside class="side">${menu('')}</aside>
<section class="list-pane border-r border-border"><noscript><div class="empty">Please turn on JavaScript to read your mail.</div></noscript></section><section class="reader-pane"></section></div>
<div class="uk-offcanvas" id="menu" data-uk-offcanvas="overlay: true"><div class="uk-offcanvas-bar menu-bar">${menu(`<button type="button" class="uk-btn uk-btn-ghost uk-btn-icon uk-offcanvas-close" aria-label="Close menu">${I.x}</button>`)}</div></div>
${CAN_SEND ? COMPOSE : ''}${PREVIEW}${CONFIRM}`;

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
  if (!pw.trim()) return send(401, page('Login', loginForm('Enter your password.'))); // not counted as a try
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
    const v = viewAs(a), inline = q.get('inline') === '1' && (v.kind === 'image' || v.kind === 'pdf'); // only these two are ever shown by their own address
    const type = inline ? v.mime : SAFE.test(a.type) ? a.type : 'application/octet-stream'; // anything else is sent as bytes, never as a page
    return send(200, stream(id, a.s, a.e, a.enc), type, { 'Content-Disposition': disposition(inline ? 'inline' : 'attachment', a.name),
      ...(inline && { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'" }) });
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
// app.js marks the loaded mail: "plain" (no colours of its own) takes the app's colours; "rich" (designed) keeps its
// own on white. In dark mode app.js's darker backgrounds and lighter texts apply; pictures are never touched.
const FRAME_THEME = `html[data-kind=plain] body{padding:0;color:var(--fg);font-family:var(--font);font-size:var(--size);line-height:1.618}
html[data-kind=plain] body,html[data-kind=plain] body *{background-color:transparent!important}
html[data-kind=plain] [data-n]{color:var(--fg)!important}
html[data-kind=rich]{background:#fff}
html[data-kind=rich][data-dark]{background:#111113}
html[data-dark] [data-f]{color:var(--f)!important}
html[data-kind=rich][data-dark] [data-b]{background-color:var(--b)!important}
html[data-kind=rich][data-dark] [data-g]{background-image:var(--g)!important}
html[data-kind=rich][data-dark] [data-l]{border-color:var(--l)!important}
html[data-kind=plain] body a[href],html[data-kind=plain] body a[href] *{color:var(--link)!important}`;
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
<style>body{margin:0;padding:16px;font:15px/1.5 system-ui,-apple-system,sans-serif;color:#111;overflow-wrap:anywhere}img{max-width:100%;height:auto}
${FRAME_THEME}</style></head><body>${h}</body></html>`;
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
