// Runs the real Worker on this computer (wrangler dev, a throwaway database) and checks it from the outside.
//   node test.mjs            every group, side by side
//   node test.mjs big        one group: mail, big, access, actions or send
// Nothing here touches your Cloudflare account.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [cmd, ...pre] = process.env.WRANGLER ? [process.execPath, process.env.WRANGLER] : ['npx', '--yes', 'wrangler@4'];
// Free ports, so the test never talks to another program on this computer and the groups do not get in each other's way.
const freePort = () => new Promise(r => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const PORT = await freePort();
const SITE = `http://127.0.0.1:${PORT}`, KEY = 'test-key', dir = mkdtempSync(join(tmpdir(), 'email-inbox-'));
const nl = s => s.replace(/\r?\n/g, '\r\n'), b64 = b => Buffer.from(b).toString('base64').replace(/.{76}/g, '$&\r\n');
const sha = b => createHash('sha256').update(b).digest('hex'), sleep = ms => new Promise(r => setTimeout(r, ms));
writeFileSync(join(dir, 'empty.env'), ''); // so a .dev.vars file in this folder is not used

const logFile = join(dir, 'server.log'), log = openSync(logFile, 'a');
let server, jar = '';
async function start(password, db = 'db', ...more) {
  const vars = [...more.flatMap(v => ['--var', v]), '--var', `API_KEY:${KEY}`, ...(password ? ['--var', `STARTUP_PASSWORD:${password}`] : [])];
  server = spawn(cmd, [...pre, 'dev', '--port', PORT, '--inspector-port', await freePort(), '--ip', '127.0.0.1', '--persist-to', join(dir, db), '--env-file', join(dir, 'empty.env'), '--show-interactive-dev-session=false', ...vars],
    { env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, detached: true, stdio: ['ignore', log, log] });
  for (let i = 0; i < 120; i++) { if (server.exitCode !== null) break; try { await fetch(SITE + '/logout', { redirect: 'manual' }); return; } catch { await sleep(500); } }
  throw new Error('wrangler dev did not start:\n' + readFileSync(logFile, 'utf8').slice(-3000));
}
async function stop() { if (!server || server.exitCode !== null) return; const s = server; server = null; const gone = new Promise(r => s.once('exit', r)); try { process.kill(-s.pid, 'SIGTERM'); } catch {} await gone; await sleep(500); }

const get = (path, o = {}) => fetch(SITE + path, { redirect: 'manual', ...o, headers: { ...(jar ? { cookie: jar } : {}), ...o.headers } });
const api = async (path, body) => { const r = await get(path, body && { method: 'POST', body: JSON.stringify(body) }); assert.equal(r.status, 200, path + ' ' + r.status); return r.json(); };
const mail = (to, raw, from = 'ann@sender.test') => fetch(`${SITE}/cdn-cgi/local/email?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { method: 'POST', body: raw });
const login = pw => get('/login', { method: 'POST', body: new URLSearchParams({ password: pw }), headers: { cookie: '' } });
const signIn = async pw => { const r = await login(pw); assert.equal(r.status, 303); const c = r.headers.get('set-cookie'); jar = c.split(';')[0]; return c; };
const list = to => api('/api/messages?limit=200&to=' + encodeURIComponent(to));
const newest = async to => { const [m] = await list(to); return api('/api/message/' + m.id); };
const bytes = async path => Buffer.from(await (await get(path)).arrayBuffer());
let n = 0;
const head = (subject, more = '') => `From: Ann Sender <ann@sender.test>\nTo: x@inbox.test\nSubject: ${subject}\nMessage-ID: <${++n}@sender.test>\nDate: Tue, 01 Dec 2026 10:00:00 +0000\nMIME-Version: 1.0\n${more}`;
const withFile = (subject, name, type, file, extra = '') => nl(head(subject, 'Content-Type: multipart/mixed; boundary="b1"\n')) + nl(`\n--b1\nContent-Type: text/plain; charset=utf-8\n\nSee the file.\n--b1\nContent-Type: ${type}; name="${name}"\nContent-Transfer-Encoding: base64\nContent-Disposition: attachment; filename="${name}"\n${extra}\n`) + b64(file) + '\r\n--b1--\r\n';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function test(name, f) { try { await f(); console.log('ok    ' + name); } catch (e) { console.log('FAIL  ' + name); throw e; } }

const html = nl(head('Page', 'Content-Type: text/html; charset=utf-8\nContent-Transfer-Encoding: quoted-printable\n') + '\n<p onclick=3D"x()">Caf=C3=A9 <b>bold</b></p><script>alert(1)</script><img src=3D"https://pics.test/a.png">');
const PW = 'right horse';

const GROUPS = {
mail: async () => {
  await start(PW); await signIn(PW);
  await test('empty database, page opened first: signed in, no addresses yet', async () => assert.deepEqual(await api('/api/inboxes'), []));
  await test('plain mail; a new address appears in the sidebar by itself', async () => {
    assert.ok(!(await api('/api/inboxes')).some(i => i.to === 'never-seen@inbox.test'));
    await mail('Never-Seen@inbox.test', nl(head('Hello') + '\nFirst line\n\nSecond line\n'));
    const i = (await api('/api/inboxes')).find(i => i.to === 'never-seen@inbox.test');
    assert.equal(i.count, 1);
    const m = await newest('never-seen@inbox.test');
    assert.equal(m.body, 'First line\n\nSecond line'); assert.equal(m.name, 'Ann Sender'); assert.equal(m.title, 'Hello');
  });
  await test('HTML mail: cleaned, locked frame, outside pictures off until asked', async () => {
    await mail('html@inbox.test', html);
    const m = await newest('html@inbox.test'), r = await get(m.htmlUrl), h = await r.text(), csp = r.headers.get('content-security-policy');
    assert.match(m.body, /Café bold/); assert.equal(m.remote, true);
    assert.match(h, /Café <b>bold/); assert.doesNotMatch(h, /alert\(1\)|onclick/);
    assert.match(csp, /default-src 'none'; img-src 'self' data:;/);
    assert.doesNotMatch(h.split('<body>')[0], /html\{background/); // no forced white page: dark mode shows through
    assert.match(h, /data-kind=plain/); assert.match(h, /data-kind=rich\]\[data-dark\]/); assert.doesNotMatch(h, /invert\(/);
    assert.match(await (await get('/app.js')).text(), /new MutationObserver[\s\S]*attributeFilter: \['class'\]/);
    assert.match((await get(m.htmlUrl + '?images=1')).headers.get('content-security-policy'), /img-src 'self' data: https:/);
  });
  await test('HTML codes in a preview are shown as characters, from HTML and from plain text', async () => {
    const codes = 'It&#39;s me&#064;x.test &#x2019;&#146; &eacute;&copy;&hellip; &amp;lt; &unknown; &#0;', want = 'It\'s me@x.test ’’ é©… &lt; &unknown; \ufffd';
    for (const type of ['html', 'plain']) {
      await mail('codes@inbox.test', nl(head(type, `Content-Type: text/${type}; charset=utf-8\n`) + `\n&zwnj;&nbsp;&zwnj; &#8203; ${codes}`));
      const [m] = await list('codes@inbox.test');
      assert.equal(m.title, type); assert.equal(m.preview, want);
    }
  });
  await test('encoded names and subjects, raw UTF-8 headers, other charsets, unencoded 8-bit files', async () => {
    await mail('names@inbox.test', nl(`From: =?UTF-8?B?${Buffer.from('আনা খান').toString('base64')}?= <ana@sender.test>\nSubject: =?ISO-8859-1?Q?Caf=E9_?= =?UTF-8?Q?=E2=9C=93?=\nMessage-ID: <enc@x>\n\nx`));
    let m = await newest('names@inbox.test');
    assert.equal(m.name, 'আনা খান'); assert.equal(m.title, 'Café ✓');
    await mail('names@inbox.test', nl('From: Žofie <z@sender.test>\nSubject: Přání\nMessage-ID: <raw8@x>\nContent-Type: text/plain; charset=utf-8\nContent-Transfer-Encoding: 8bit\n\nžluťoučký'));
    m = await newest('names@inbox.test');
    assert.deepEqual([m.name, m.title, m.body], ['Žofie', 'Přání', 'žluťoučký']);
    const file = randomBytes(3000).map(b => (b === 10 || b === 13 ? 1 : b));
    const raw = Buffer.concat([Buffer.from(nl(head('8bit', 'Content-Type: multipart/mixed; boundary=q\n') + `\n--q\nContent-Type: text/plain; charset=iso-8859-1\nContent-Transfer-Encoding: 8bit\n\nna`)), Buffer.from([0xef]), Buffer.from(nl(`ve\n--q\nContent-Type: application/octet-stream\nContent-Transfer-Encoding: binary\nContent-Disposition: attachment; filename*=UTF-8''%E2%9C%93.bin\n\n`)), file, Buffer.from('\r\n--q--\r\n')]);
    await mail('names@inbox.test', raw);
    m = await newest('names@inbox.test');
    assert.equal(m.body, 'naïve'); assert.equal(m.attachments[0].name, '✓.bin');
    assert.equal(sha(await bytes(m.attachments[0].url)), sha(file));
    assert.equal(sha(await bytes(`/api/message/${m.id}/eml`)), sha(raw));
  });
  await test('attachment and picture preview', async () => {
    await mail('files@inbox.test', withFile('Photo', 'dot.png', 'image/png', png));
    const m = await newest('files@inbox.test'), [a] = m.attachments;
    assert.equal(m.clips, 1); assert.equal(a.size, png.length);
    const r = await get(a.thumb);
    assert.equal(r.headers.get('content-type'), 'image/png'); assert.match(r.headers.get('content-disposition'), /^inline/);
    assert.equal(sha(Buffer.from(await r.arrayBuffer())), sha(png));
    await mail('files@inbox.test', withFile('Danger', 'x.svg', 'image/svg+xml', '<svg onload="alert(1)"/>'));
    const s = await get((await newest('files@inbox.test')).attachments[0].url + '?inline=1');
    assert.equal(s.headers.get('content-type'), 'application/octet-stream'); assert.match(s.headers.get('content-disposition'), /^attachment/);
  });
  await test('in-page preview: the kind of each file; only pictures and PDFs are ever served inline', async () => {
    const cases = [['a.pdf', 'application/octet-stream', 'pdf', 'application/pdf', true], ['b.PNG', 'application/octet-stream', 'image', 'image/png', true],
      ['c.mp3', 'audio/mpeg', 'audio', 'audio/mpeg', false], ['d.mp4', 'application/octet-stream', 'video', 'application/octet-stream', false],
      ['e.html', 'text/html', 'text', 'application/octet-stream', false], ['f.svg', 'image/svg+xml', 'text', 'application/octet-stream', false],
      ['g.json', 'application/json', 'text', 'application/octet-stream', false], ['h.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '', 'application/octet-stream', false],
      ['i.zip', 'application/zip', '', 'application/octet-stream', false]];
    for (const [name, type, kind, served, inline] of cases) {
      await mail('view@inbox.test', withFile(name, name, type, '<b onclick=x()>hi</b>'));
      const [a] = (await newest('view@inbox.test')).attachments;
      assert.equal(a.kind, kind, name);
      const r = await get(a.url + '?inline=1');
      assert.equal(r.headers.get('content-type'), served, name); assert.match(r.headers.get('content-disposition'), inline ? /^inline/ : /^attachment/, name);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff'); assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
      assert.match((await get(a.url)).headers.get('content-disposition'), /^attachment/, name); // the download address
    }
    const csp = (await get('/')).headers.get('content-security-policy');
    assert.match(csp, /media-src blob:;/); assert.match(csp, /frame-src 'self';/); assert.doesNotMatch(csp, /object-src|frame-src[^;]*blob/);
  });
  await test('broken mails are listed and "Show original" works', async () => {
    const bad = ['From: a@sender.test\r\nMessage-ID: <cut@x>\r\nSubject: Cut\r\nContent-Type: multipart/mixed; boundary=zz\r\n\r\n--zz\r\nContent-Type: text/plain\r\n\r\ncut off he',
      'From: a@sender.test\r\nMessage-ID: <nob@x>\r\nSubject: No parts\r\nContent-Type: multipart/mixed; boundary=zz\r\n\r\njust words'];
    for (const raw of bad) {
      await mail('broken@inbox.test', raw);
      const m = await newest('broken@inbox.test');
      assert.match(m.body, /cut off he|just words/); assert.equal((await bytes(`/api/message/${m.id}/original`)).toString(), raw);
    }
    const junk = 'no headers at all\nonly text', r = await get(`/api/import?id=${'b'.repeat(16)}&to=broken@inbox.test&received=2020-01-01`, { method: 'POST', body: junk });
    assert.equal(r.status, 200);
    assert.equal((await api('/api/message/' + 'b'.repeat(16))).body, junk);
  });
  await stop();
  // A mail whose parsing was cut off three times (as the CPU limit would do) counts as unreadable.
  execFileSync(cmd, [...pre, 'd1', 'execute', 'email_inbox', '--local', '--persist-to', join(dir, 'db'), '--command', "UPDATE messages SET meta = NULL, tries = 3 WHERE addr = 'html@inbox.test'"], { stdio: 'ignore' });
  await start(PW);
  await test('a mail that cannot be parsed is still listed, with its source', async () => {
    const o = { headers: { authorization: 'Bearer ' + KEY } }, [m] = await (await get('/api/messages?to=html@inbox.test', o)).json();
    assert.equal(m.title, 'Page');
    const x = await (await get('/api/message/' + m.id, o)).json();
    assert.equal(x.unreadable, true); assert.match(x.body, /Subject: Page/);
    assert.match(await (await get(`/api/message/${m.id}/original`, o)).text(), /Caf=C3=A9/);
  });
},
big: async () => {
  await start(PW); await signIn(PW);
  await test('a mail of 24.9 MB: listed, opened, attachment and .eml come back byte for byte', async () => {
    const bigFile = randomBytes(19080000);
    const raw = withFile('Big one', 'big.bin', 'application/octet-stream', bigFile);
    assert.ok(raw.length > 24.8 * 1048576 && raw.length < 25 * 1048576, String(raw.length));
    const r = await mail('big@inbox.test', raw); assert.equal(r.status, 200, await r.text());
    const m = await newest('big@inbox.test');
    assert.equal(m.body, 'See the file.'); assert.equal(m.raw_size, raw.length);
    assert.ok(Math.abs(m.attachments[0].size - bigFile.length) < 4, m.attachments[0].size + ' ' + bigFile.length);
    assert.equal(sha(await bytes(m.attachments[0].url)), sha(bigFile));
    assert.equal(sha(await bytes(`/api/message/${m.id}/eml`)), sha(raw));
    await api('/api/delete', { ids: [m.id] });
    assert.equal((await get(`/api/message/${m.id}/eml`)).status, 404);
  });
  await test('a big mail with nested parts and several files', async () => {
    const f = [randomBytes(700000), randomBytes(900001), randomBytes(50)], lines = 'line of =3D text =E2=9C=93 that is long enough=\r\n'.repeat(40000);
    const raw = nl(head('Nested', 'Content-Type: multipart/mixed; boundary="out"\n')) + nl('\n--out\nContent-Type: multipart/alternative; boundary="out-in"\n\n--out-in\nContent-Type: text/plain\n\nplain body\n--out-in\nContent-Type: text/html\n\n<p>html body</p>\n--out-in--\n')
      + f.map((b, i) => nl(`--out\nContent-Type: application/zip; name=f${i}.zip\nContent-Transfer-Encoding: base64\nContent-Disposition: attachment\n\n`) + b64(b) + '\r\n').join('')
      + nl('--out\nContent-Type: text/csv; name=q.csv\nContent-Transfer-Encoding: quoted-printable\nContent-Disposition: attachment\n\n') + lines + '\r\n--out--\r\n';
    await mail('nested@inbox.test', raw);
    const m = await newest('nested@inbox.test');
    assert.equal(m.body, 'plain body'); assert.match(await (await get(m.htmlUrl)).text(), /html body/); assert.equal(m.attachments.length, 4);
    for (let i = 0; i < 3; i++) assert.equal(sha(await bytes(m.attachments[i].url)), sha(f[i]), 'file ' + i);
    assert.equal((await bytes(m.attachments[3].url)).toString(), 'line of = text ✓ that is long enough'.repeat(40000));
  });
},
access: async () => {
  await start(''); // the password is not set
  await test('empty database, password not set: the very first mail is saved, every page says so, nothing is readable', async () => {
    assert.equal((await mail('early@inbox.test', nl(head('Before the password') + '\nhi'))).status, 200);
    for (const p of ['/', '/app.js', '/api/inboxes', '/api/messages']) {
      const r = await get(p, { headers: { authorization: 'Bearer ' + KEY } }), t = await r.text();
      assert.equal(r.status, 503); assert.match(t, /Set STARTUP_PASSWORD/); assert.doesNotMatch(t, /early@/);
    }
    assert.equal((await login('')).status, 503);
  });
  await stop();
  await start(PW);
  await test('right password signs in with a safe cookie; mail saved earlier is there', async () => {
    const c = await signIn('right horse');
    for (const f of ['HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(c.includes(f), f);
    assert.match(await (await get('/')).text(), /class="side"/);
    assert.equal((await newest('early@inbox.test')).body, 'hi');
  });
  await test('no access when signed out, on every route', async () => {
    await mail('files@inbox.test', withFile('Photo', 'dot.png', 'image/png', png));
    const m = await newest('files@inbox.test'), id = m.id, keep = jar;
    const paths = ['/app.js', '/x', '/api/inboxes', '/api/messages', '/api/starred', '/api/sent', '/api/nothing', `/api/message/${id}`, `/api/message/${id}/html`, `/api/message/${id}/original`, `/api/message/${id}/eml`, m.attachments[0].url, m.attachments[0].url + '?inline=1'];
    const [exp, sig] = jar.slice(2).split('.');
    for (const c of ['', 's=1.00', `s=${+exp + 1}.${sig}`, `s=1.${sig}`]) {
      jar = c;
      for (const p of paths) assert.equal((await get(p)).status, 401, p);
      for (const p of ['/api/star', '/api/delete', '/api/delete-all', '/api/send', '/api/import?id=' + 'a'.repeat(16)]) assert.equal((await get(p, { method: 'POST', body: '{}' })).status, 401, p);
      const t = await (await get('/')).text();
      assert.match(t, /Enter your password/); assert.doesNotMatch(t, /inbox\.test|class="side"/);
      assert.equal((await get('/api/inboxes', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    }
    assert.equal((await get('/api/inboxes', { headers: { authorization: 'Bearer ' + KEY } })).status, 200);
    assert.equal((await get('/', { headers: { authorization: 'Bearer ' + KEY } }).then(r => r.text())).includes('class="side"'), false); // the key is for the API only
    jar = keep;
  });
  await test('an empty password is asked for again, without using up a try', async () => {
    for (let i = 0; i < 12; i++) { const r = await login(''); assert.equal(r.status, 401); assert.match(await r.text(), /Enter your password\./); }
  });
  await test('wrong password, then locked after 10 tries, even with many at once', async () => {
    const codes = (await Promise.all(Array.from({ length: 25 }, () => login('wrong')))).map(r => r.status);
    assert.equal(codes.filter(c => c === 401).length, 10); assert.equal(codes.filter(c => c === 429).length, 15);
    assert.equal((await login('right horse')).status, 429);
    assert.equal((await get('/api/inboxes')).status, 200); // whoever is signed in stays signed in
  });
  await stop();
  await start('new horse');
  await test('a new password signs everybody out; the lock survives a restart', async () => {
    assert.equal((await get('/api/inboxes')).status, 401);
    assert.equal((await login('new horse')).status, 429);
  });
},
actions: async () => {
  await start(PW); await signIn(PW);
  await test('star, delete, delete all', async () => {
    await mail('html@inbox.test', html);
    for (let i = 0; i < 3; i++) await mail('names@inbox.test', nl(head('Mail ' + i) + '\nx'));
    const { id } = await newest('html@inbox.test');
    await api('/api/star', { id, starred: true });
    assert.deepEqual((await api('/api/starred')).map(m => m.id), [id]);
    await api('/api/star', { id, starred: false });
    assert.equal((await api('/api/starred')).length, 0);
    const before = await list('names@inbox.test');
    assert.equal((await api('/api/delete', { ids: [before[0].id, 'abcdef'] })).deleted, 1);
    assert.equal((await list('names@inbox.test')).length, before.length - 1);
    assert.equal((await api('/api/inboxes')).find(i => i.to === 'names@inbox.test').count, before.length - 1);
    assert.equal((await api('/api/delete-all', { to: 'names@inbox.test' })).deleted, before.length - 1);
    assert.ok(!(await api('/api/inboxes')).some(i => i.to === 'names@inbox.test'));
  });
  await test('import .eml and .jsonl twice: no doubles; bad lines are reported', async () => {
    const eml = join(dir, 'a.eml'), jsonl = join(dir, 'old.jsonl');
    writeFileSync(eml, nl('Received: from x by y; Mon, 02 Nov 2026 08:00:00 +0000\n' + head('Old file').replace('x@inbox.test', 'Old <old@inbox.test>') + '\nold'));
    const rec = i => ({ id: 'aa' + i, received: `2026-10-0${i + 1}T09:00:00.000Z`, from: 'b@sender.test', to: 'old@inbox.test', starred: i === 0, text: nl(head('Line ' + i) + '\ngrüße ' + i) });
    writeFileSync(jsonl, [0, 1, 2].map(i => JSON.stringify(rec(i))).join('\n') + '\n');
    const run = (...f) => { try { return execFileSync(process.execPath, ['import.mjs', SITE, ...f], { env: { ...process.env, API_KEY: KEY } }).toString(); } catch (e) { return e.stdout.toString(); } };
    assert.match(run(eml, jsonl), /4 added, 0 already there, 0 failed/);
    assert.match(run(eml, jsonl), /0 added, 4 already there, 0 failed/);
    const all = await list('old@inbox.test');
    assert.deepEqual(all.map(m => m.title), ['Old file', 'Line 2', 'Line 1', 'Line 0']);
    assert.equal(all[0].received, '2026-11-02T08:00:00.000Z'); assert.equal(all[3].starred, true); assert.equal(all[3].preview, 'grüße 0');
    writeFileSync(jsonl, 'not json\n');
    assert.match(run(jsonl), /0 added, 0 already there, 1 failed/);
  });
  await test('lists come in pages', async () => {
    const a = await api('/api/messages?limit=2'), b = await api('/api/messages?limit=2&offset=2');
    assert.equal(new Set([...a, ...b].map(m => m.id)).size, 4);
  });
  await stop();
  const bad = (db, q) => execFileSync(cmd, [...pre, 'd1', 'execute', 'email_inbox', '--local', '--persist-to', join(dir, db), '--command', q], { stdio: 'ignore' });
  bad('db', "CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'database is full'); END");
  await start('x');
  await test('when saving fails the mail is refused, not lost silently', async () => {
    assert.notEqual((await mail('a@inbox.test', nl(head('Database full') + '\nx'))).status, 200);
  });
  await stop();
  bad('half', 'CREATE TABLE messages (x)');
  await start(PW, 'half');
  await test('when the tables cannot be made the mail is refused too', async () => {
    assert.notEqual((await mail('a@inbox.test', nl(head('No tables') + '\nx'))).status, 200);
  });
  await stop();
  bad('half', 'DROP TABLE messages');
  await start(PW, 'half'); await signIn(PW);
  await test('nothing half-made is left: once the tables can be made, the next mail is saved', async () => {
    assert.equal((await mail('a@inbox.test', nl(head('Second try') + '\nx'))).status, 200);
    assert.deepEqual((await list('a@inbox.test')).map(m => m.title), ['Second try']);
  });
},
send: async () => {
  // A stand-in for Brevo. The subject says how it answers. It never passes anything on.
  const got = [];
  const fake = createHttp((req, res) => {
    let t = ''; req.on('data', c => { t += c; }).on('end', () => {
      const b = JSON.parse(t), say = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      got.push({ url: req.url, key: req.headers['api-key'], ...b });
      if (/^Slow/.test(b.subject)) return setTimeout(() => say(201, { messageId: '<slow@brevo.test>' }), 1500);
      if (/^Silent/.test(b.subject) && !got.slice(0, -1).some(g => g.headers.idempotencyKey === b.headers.idempotencyKey)) return; // no answer at all
      if (/^Silent/.test(b.subject)) return say(400, { code: 'duplicate_parameter', message: 'idempotencyKey already used' });
      if (/^Crash/.test(b.subject)) return got.filter(g => g.subject === b.subject).length > 1 ? say(201, { messageId: '<again@brevo.test>' }) : say(500, {});
      if (/^Bad key/.test(b.subject)) return say(401, { code: 'unauthorized', message: 'Key not found' });
      if (/^Refused/.test(b.subject)) return say(400, { code: 'invalid_parameter', message: 'Unsupported file format: exe' });
      say(201, { messageId: '<ok@brevo.test>' });
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  const schema = readFileSync('schema.sql', 'utf8'), old = join(dir, 'old.sql'), d1 = (...a) => execFileSync(cmd, [...pre, 'd1', 'execute', 'email_inbox', '--local', '--persist-to', join(dir, 'up'), ...a], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  const on = ['BREVO_API_KEY:test-brevo-key', 'BREVO_TEST_URL:http://127.0.0.1:' + fake.address().port], bearer = { authorization: 'Bearer ' + KEY };
  const uuid = () => crypto.randomUUID(), ok = { from: 'shop@inbox.test', to: 'bob@else.test', subject: 'Hi', text: 'Hello' };
  const post = async (o, headers = { origin: SITE }) => { const r = await get('/api/send', { method: 'POST', body: JSON.stringify({ ...ok, ...o }), headers }); return { status: r.status, ...(await r.json()) }; };
  const sentList = () => api('/api/sent');
  try {
    const cut = schema.indexOf('-- Sent mail.'); assert.ok(cut > 0);
    writeFileSync(old, schema.slice(0, cut) + schema.slice(schema.indexOf('-- Wrong password tries')));
    d1('--file', old);
    d1('--command', "INSERT INTO messages (id, received, addr, sender, header_from, subject, date, size) VALUES ('0123456789abcdef', '2026-01-01T00:00:00.000Z', 'old@inbox.test', 'a@b.test', 'a@b.test', 'Old', '', 3); INSERT INTO chunks VALUES ('0123456789abcdef', 0, 0, 'a: ')");
    const key = () => JSON.parse(d1('--json', '--command', "SELECT value FROM settings WHERE name = 'cookie-key'"))[0].results[0].value, oldKey = key();
    await start(PW, 'up'); await signIn(PW);
    await test('an old database gets the missing tables by itself and keeps its mail', async () => {
      assert.deepEqual((await list('old@inbox.test')).map(m => m.title), ['Old']);
      assert.deepEqual(await api('/api/sent'), []);
      await api('/api/delete-all', { to: 'old@inbox.test' });
    });
    await mail('shop@inbox.test', nl(`From: "Doe, Ann" <ann@sender.test>\nTo: Shop <shop@inbox.test>, "Lee, Bo" <bo@third.test>\nCc: cy@third.test, me@inbox.test, not-an-address\nReply-To: Ann Desk <desk@sender.test>\nSubject: Order\nMessage-ID: <m2@sender.test>\nIn-Reply-To: <m1@sender.test>\nReferences: <m0@sender.test>\n <m1@sender.test>\n\nWhere is it?\n`));
    const { id } = await newest('shop@inbox.test');
    await test('no key: receive-only, no Compose, no Reply, nothing can be sent', async () => {
      assert.doesNotMatch(await (await get('/')).text(), /<button[^>]*compose-btn|uk-modal compose|data-send/);
      assert.equal((await api('/api/message/' + id)).reply, undefined);
      assert.equal((await post({})).status, 503);
    });
    await stop();
    await start(PW, 'up', 'SEND_DOMAIN:other.test', ...on); // an older setup, with the setting that is not needed any more
    await test('SEND_DOMAIN still works: only that domain may send', async () => {
      assert.equal((await post({})).status, 403); assert.equal((await post({ from: 'a@other.test' })).status, 200);
      await api('/api/delete', { ids: (await sentList()).map(m => m.id) });
    });
    await stop();
    assert.equal(key(), oldKey); // the same key, so nobody was signed out by the update
    d1('--command', "UPDATE settings SET value = 'older' WHERE name = 'schema'"); // the next start brings the tables up to date once more
    await start(PW, 'up', ...on);
    const counts = await api('/api/inboxes');

    await test('send: names, Cc, Bcc, text as HTML, template codes kept as text; kept in Sent and nowhere else', async () => {
      assert.match(await (await get('/')).text(), / data-send>/);
      const r = await post({ name: 'Zoë', to: '"Lee, Bo" <bo@else.test>, BO@else.test; cy@else.test', cc: 'dee@else.test', bcc: ['eve@else.test'], subject: 'Hé {{x}}', text: 'a < b\n  {{params.x}} আনা' });
      assert.equal(r.status, 200, r.error); assert.equal(r.messageId, '<ok@brevo.test>');
      const b = got.at(-1);
      assert.equal(b.url, '/v3/smtp/email'); assert.equal(b.key, 'test-brevo-key');
      assert.deepEqual(b.sender, { email: 'shop@inbox.test', name: 'Zoë' });
      assert.deepEqual(b.to, [{ email: 'bo@else.test', name: 'Lee, Bo' }, { email: 'cy@else.test' }]);
      assert.deepEqual([b.cc, b.bcc], [[{ email: 'dee@else.test' }], [{ email: 'eve@else.test' }]]);
      assert.match(b.htmlContent, /a &lt; b<br>\n &nbsp;&#123;&#123;params/); assert.doesNotMatch(b.subject + b.textContent, /\{\{/);
      const m = await api('/api/message/' + r.id);
      assert.deepEqual([m.sent, m.state, m.title, m.name, m.to, m.cc, m.bcc, m.body], [true, 'sent', 'Hé {{x}}', 'Zoë', 'bo@else.test, cy@else.test', 'dee@else.test', 'eve@else.test', 'a < b\n  {{params.x}} আনা']);
      assert.deepEqual(await api('/api/inboxes'), counts);
      assert.ok(!(await api('/api/messages?limit=200')).some(x => x.id === r.id)); assert.equal((await sentList()).length, 1);
    });
    await test('reply and reply all: right people, one "Re:", thread headers from the stored mail', async () => {
      const { reply } = await api('/api/message/' + id);
      assert.deepEqual(reply, { from: 'shop@inbox.test', to: 'Ann Desk <desk@sender.test>', all: 'Ann Desk <desk@sender.test>, "Lee, Bo" <bo@third.test>', cc: 'cy@third.test', more: true, subject: 'Re: Order' });
      assert.equal((await post({ ...reply, reply: id, to: reply.all })).status, 200);
      const b = got.at(-1);
      assert.equal(b.headers['In-Reply-To'], '<m2@sender.test>'); assert.equal(b.headers.References, '<m0@sender.test> <m1@sender.test> <m2@sender.test>');
      assert.deepEqual(b.to.map(x => x.email), ['desk@sender.test', 'bo@third.test']);
      await mail('shop@inbox.test', nl(head('RE: Order') + '\nx'));
      const [m] = await list('shop@inbox.test');
      assert.equal((await api('/api/message/' + m.id)).reply.subject, 'RE: Order');
      await api('/api/delete', { ids: [m.id] });
    });
    await test('attachment: Brevo gets the same bytes, and so does Sent; too big and broken files are refused', async () => {
      const file = randomBytes(2500001), r = await post({ attachments: [{ name: 'a/é.pdf', content: file.toString('base64') }, { name: 'dot.png', content: png.toString('base64') }] });
      assert.equal(r.status, 200, r.error);
      const [a, p] = got.at(-1).attachment;
      assert.equal(a.name, 'a_é.pdf'); assert.equal(sha(Buffer.from(a.content, 'base64')), sha(file)); assert.equal(p.name, 'dot.png');
      const m = await api('/api/message/' + r.id);
      assert.deepEqual(m.attachments.map(x => x.name), ['a_é.pdf', 'dot.png']); assert.equal(m.body, 'Hello');
      assert.equal(sha(await bytes(m.attachments[0].url)), sha(file)); assert.equal(sha(await bytes(m.attachments[1].thumb)), sha(png));
      const n = got.length;
      assert.equal((await post({ attachments: [{ name: 'big', content: Buffer.alloc(5.1 * 1048576).toString('base64') }] })).status, 413);
      assert.equal((await post({ attachments: [{ name: 'x', content: 'no\r\n--b' }] })).status, 400);
      assert.equal(got.length, n);
    });
    await test('wrong From domain, bad addresses and line breaks are refused before Brevo', async () => {
      const n = got.length, before = (await sentList()).length;
      for (const from of ['a@else.test', 'a@inbox.test.else.test', 'a@sub.inbox.test', 'Me <a@else.test>']) assert.equal((await post({ from })).status, 403, from);
      for (const o of [{ from: 'x' }, { from: 'a@inbox.test, b@inbox.test' }, { to: '' }, { to: 'bob' }, { to: 'a@b.test c@d.test' }, { subject: ' ' }, { text: '' }, { id: 'x' }, { attachments: 'x' }, { to: Array(100).fill().map((_, i) => `p${i}@else.test`) },
        { subject: 'a\r\nBcc: x@else.test' }, { name: 'a\nBcc: x@else.test' }, { to: 'a@else.test\r\nBcc: x@else.test' }, { from: 'shop@inbox.test\n' }, { cc: ['a@else.test\r'] }, { to: '=?UTF-8?Q?a=0D=0ABcc:_x?= <a@else.test>' }, { subject: 'a\u2028b' }])
        assert.equal((await post(o)).status, 400, JSON.stringify(o).slice(0, 80));
      assert.equal(got.length, n); assert.equal((await sentList()).length, before);
    });
    await test('signed out, another site, or no origin: refused. The API key needs no origin', async () => {
      const n = got.length;
      for (const h of [{}, { origin: 'https://evil.test' }, { origin: 'null' }, { origin: SITE + '.evil.test' }]) assert.equal((await post({}, h)).status, 403);
      assert.equal((await post({}, { origin: SITE, cookie: '' })).status, 401);
      assert.equal((await post({}, { cookie: '', authorization: 'Bearer wrong' })).status, 401);
      assert.equal(got.length, n);
      assert.equal((await post({}, { cookie: '', ...bearer })).status, 200); assert.equal(got.length, n + 1);
      assert.equal((await get('/api/send')).status, 405);
    });
    await test('the same mail five times at once, and once more later, goes out once', async () => {
      const o = { id: uuid(), subject: 'Slow one' }, n = got.length;
      const r = await Promise.all(Array.from({ length: 5 }, () => post(o)));
      assert.equal(got.length, n + 1); assert.deepEqual(r.map(x => x.status).sort(), [200, 409, 409, 409, 409]);
      const later = await post(o);
      assert.equal(later.status, 200); assert.equal(later.already, true); assert.equal((await post({ ...o, again: true })).already, true);
      const other = await post({ ...o, text: 'Changed' });
      assert.equal(other.status, 409); assert.equal(other.changed, true); assert.equal(got.length, n + 1);
    });
    await test('Brevo says no: its own words, nothing in Sent, and the same mail can be tried again', async () => {
      const before = (await sentList()).length, id = uuid();
      let r = await post({ id, subject: 'Refused' });
      assert.equal(r.status, 422); assert.match(r.error, /^Not sent\..*Unsupported file format: exe/); assert.ok(!r.unsure);
      assert.equal((await post({ id })).status, 200);
      r = await post({ subject: 'Bad key' });
      assert.match(r.error, /did not accept the API key.*Key not found/); assert.doesNotMatch(JSON.stringify(r), /test-brevo-key/);
      assert.equal((await sentList()).length, before + 1);
    });
    await test('no clear answer: "may have been sent", never repeated by itself, only on request', async () => {
      for (const [subject, answer] of [['Crash', 200], ['Silent', 409]]) {
        const o = { id: uuid(), subject }, n = got.length;
        let r = await post(o);
        assert.equal(r.status, 409); assert.equal(r.unsure, true); assert.match(r.error, /may have been sent/i);
        assert.equal((await sentList())[0].state, 'unsure');
        assert.equal((await post(o)).unsure, true); assert.equal(got.length, n + 1);
        const two = await Promise.all([post({ ...o, again: true }), post({ ...o, again: true })]);
        assert.equal(got.length, n + 2); assert.ok(two.some(x => x.status === answer), JSON.stringify(two));
        assert.equal(got.at(-1).headers.idempotencyKey, got.at(-2).headers.idempotencyKey);
        assert.equal((await sentList())[0].state, answer === 200 ? 'sent' : 'unsure');
      }
    });
    await test('no mail received yet: sending explains what to do', async () => {
      const raw = await bytes(`/api/message/${id}/eml`);
      await api('/api/delete', { ids: [id] });
      const r = await post({}); assert.equal(r.status, 403); assert.match(r.error, /Receive a mail first/);
      await mail('shop@inbox.test', raw);
    });
    await test('delete from Sent; the counts of received mail never moved', async () => {
      const ids = (await sentList()).map(m => m.id);
      assert.equal((await api('/api/delete', { ids })).deleted, ids.length);
      assert.equal((await sentList()).length, 0); assert.equal((await get(`/api/message/${ids[0]}/eml`)).status, 404);
      assert.deepEqual((await api('/api/inboxes')).map(i => [i.to, i.count]), counts.map(i => [i.to, i.count]));
      await stop();
      assert.equal(JSON.parse(d1('--json', '--command', 'SELECT count(*) AS c FROM chunks'))[0].results[0].c, 1);
    });
  } finally { fake.closeAllConnections(); fake.close(); }
},
};

const pick = process.argv[2];
if (!pick) { // each group in its own process, with its own server and database
  const codes = await Promise.all(Object.keys(GROUPS).map(g => new Promise(r => spawn(process.execPath, [process.argv[1], g], { stdio: 'inherit' }).once('exit', r))));
  rmSync(dir, { recursive: true, force: true });
  console.log(codes.every(c => c === 0) ? '\nAll tests passed.' : '\nSome tests failed.');
  process.exit(codes.every(c => c === 0) ? 0 : 1);
}
try {
  await GROUPS[pick]();
} finally { await stop(); rmSync(dir, { recursive: true, force: true }); }
