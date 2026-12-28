// Runs the real Worker on this computer (wrangler dev, a throwaway database) and checks it from the outside.
//   node test.mjs            every group, side by side
//   node test.mjs big        one group: mail, big, access or actions
// Nothing here touches your Cloudflare account.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
async function start(password, db = 'db') {
  const vars = ['--var', `API_KEY:${KEY}`, ...(password ? ['--var', `STARTUP_PASSWORD:${password}`] : [])];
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
  await test('password not set: every page says so, nothing is readable, mail is still saved', async () => {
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
    const paths = ['/app.js', '/x', '/api/inboxes', '/api/messages', '/api/starred', '/api/nothing', `/api/message/${id}`, `/api/message/${id}/html`, `/api/message/${id}/original`, `/api/message/${id}/eml`, m.attachments[0].url, m.attachments[0].url + '?inline=1'];
    const [exp, sig] = jar.slice(2).split('.');
    for (const c of ['', 's=1.00', `s=${+exp + 1}.${sig}`, `s=1.${sig}`]) {
      jar = c;
      for (const p of paths) assert.equal((await get(p)).status, 401, p);
      for (const p of ['/api/star', '/api/delete', '/api/delete-all', '/api/import?id=' + 'a'.repeat(16)]) assert.equal((await get(p, { method: 'POST', body: '{}' })).status, 401, p);
      const t = await (await get('/')).text();
      assert.match(t, /Enter your password/); assert.doesNotMatch(t, /inbox\.test|class="side"/);
      assert.equal((await get('/api/inboxes', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    }
    assert.equal((await get('/api/inboxes', { headers: { authorization: 'Bearer ' + KEY } })).status, 200);
    assert.equal((await get('/', { headers: { authorization: 'Bearer ' + KEY } }).then(r => r.text())).includes('class="side"'), false); // the key is for the API only
    jar = keep;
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
  await start('x', 'no-tables');
  await test('when saving fails the mail is refused, not lost silently', async () => {
    assert.notEqual((await mail('a@inbox.test', nl(head('No database') + '\nx'))).status, 200);
  });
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
  execFileSync(cmd, [...pre, 'd1', 'execute', 'email_inbox', '--local', '--persist-to', join(dir, 'db'), '--file', 'schema.sql'], { stdio: process.env.VERBOSE ? 'inherit' : 'ignore' });
  await GROUPS[pick]();
} finally { await stop(); rmSync(dir, { recursive: true, force: true }); }
