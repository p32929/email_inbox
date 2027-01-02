# More about email_inbox

Setting it up is in the [README](README.md). This page is for importing old mail, using the API, and knowing the limits.

## API key

Import and the API need a key. In Cloudflare, open **Workers & Pages**, then `email-inbox`, then **Settings**. Under **Variables and Secrets**, add a **Secret** named `API_KEY` with a long random text as its value. Without it, only the signed-in page can read your mail.

## Import old mail

You need [Node.js](https://nodejs.org) 22 or newer and a copy of this project on your computer.

```sh
API_KEY=your-key node import.mjs https://your-inbox.workers.dev mail/*.eml
```

- **`.eml` files:** one mail per file. The address is read from the mail; add `--to hello@example.com` to choose it yourself.
- **`.jsonl` files:** one mail per line: `{"to": "...", "received": "2026-12-01T10:00:00Z", "from": "...", "starred": false, "text": "the raw mail"}`. Use `base64` instead of `text` to keep every byte exact.
- You can run it again: mail that is already there is skipped. Mail you deleted since then comes back.

## API

```sh
curl -H "Authorization: Bearer your-key" https://your-inbox.workers.dev/api/inboxes
```

| Method | Path | What it does |
|---|---|---|
| GET | `/api/inboxes` | Every address, with its number of mails and last date |
| GET | `/api/messages?to=<address>&limit=50&offset=0` | Mail for one address, newest first. Without `to`: all mail. `limit` is at most 200 |
| GET | `/api/message/<id>` | One mail: names, text, list of files |
| GET | `/api/message/<id>/original` or `/eml` | The raw mail |
| GET | `/api/message/<id>/attachment/<n>` | One attached file, as a download. With `?inline=1`, a picture or PDF is shown instead |
| GET | `/api/starred` | Starred mail (the newest 200) |
| GET | `/api/sent?limit=50&offset=0` | Mail you sent. `state` is `sent`, `sending` or `unsure` (it may have been sent) |
| POST | `/api/send` | Send a mail, see below |
| POST | `/api/star` | `{ "id": "...", "starred": true }` |
| POST | `/api/delete` | `{ "ids": ["...", "..."] }`, for received and sent mail |
| POST | `/api/delete-all` | `{ "to": "hello@example.com" }` |

### Send a mail

```sh
curl -H "Authorization: Bearer your-key" https://your-inbox.workers.dev/api/send -d '{
  "id": "0b0e7f0e-3f0c-4f0e-9a55-2d3f1c5f8a11",
  "from": "shop@example.com", "name": "My Shop",
  "to": "Ann <ann@example.org>, bob@example.org",
  "subject": "Hello", "text": "Hi Ann",
  "attachments": [{ "name": "note.txt", "content": "SGVsbG8=" }]
}'
```

- **Needed:** `from`, `to`, `subject`, and `text` or a file. **Optional:** `name`, `cc`, `bcc`, `attachments` (`content` is base64), and `reply`: the id of the received mail you answer.
- **`id`** is a new UUID for every mail. The same `id` never sends twice. Without an `id`, a repeated request is a new mail.
- **200:** sent. `"already": true` means it had gone out before.
- **400, 403, 413, 422, 503:** not sent; `error` says why.
- **409 with `"unsure": true`:** it may have been sent. Check first. To send it anyway, repeat the request with `"again": true`.
- **409 with `"changed": true`:** this `id` was already used for a mail with other content.

## How it works

1. Cloudflare Email Routing hands every mail for your domain to the Worker. A Worker is a small program that Cloudflare runs for you.
2. The Worker saves the raw mail in a D1 database, also in your Cloudflare account. It makes the tables it needs by itself.
3. The web page reads the mail from there, behind your password.

- **No mail is lost silently.** If a mail cannot be saved, the sender's server is told to try again later.
- **Wrong passwords:** after 10 wrong tries from one place, or 100 in total, signing in is blocked for up to 10 minutes. Whoever is signed in stays signed in.
- **Sending:** you can only send from domains your inbox has received mail for. A copy is kept in **Sent**. The same mail never goes out twice: if Brevo gives no clear answer, it is marked **May have been sent** and only you decide to send it again.
- **HTML mail** is shown without scripts, and outside images stay off until you press **Show images**.
- **Older setups** may still have the settings `SEND_DOMAIN` and `TIMEZONE`. `SEND_DOMAIN` still works, and limits sending to that one domain; you can delete it. `TIMEZONE` is not used any more: the page uses the time of your computer.

## Limits

- **Receiving:** up to 25 MB per mail, which is about 18 MB of files. The free plan gives a Worker little computing time, so if many mails over about 5 MB arrive at once, some may be refused at first.
- **Storage:** 500 MB on the free plan. When it is full, new mail is refused until you delete some.
- **Sending:** plain text only, up to 99 people and 5 MB of files per mail, and no Forward. Brevo refuses some file types, such as `.exe`, and adds a hidden tracking picture to every mail.
- **Drafts** stay in the browser you typed them in, with their files.
- **Free plan per day:** 100,000 requests. A page left open uses about 4,300.

## Try it on your computer

```sh
cp .dev.vars.example .dev.vars
npx wrangler dev
```

Type a password in `.dev.vars` first. `node test.mjs` runs the tests; they never touch your Cloudflare account.

| File | What it is |
|---|---|
| `worker.js` | The app: receiving, storing, reading and sending mail, sign-in, API |
| `app.js` | The script of the web page |
| `schema.sql` | The database tables. The Worker runs it by itself |
| `wrangler.jsonc` | Tells Cloudflare what to create |
| `.dev.vars.example` | Tells the Deploy button to ask for the password |
| `import.mjs` | Imports old mail |
| `test.mjs` | The tests |
| `SKILL.md` | Setup steps for AI agents |
