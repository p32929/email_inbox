# email_inbox

**Your own inbox for every address on your domain. Free, always on, and with zero npm packages.**

Send mail to `anything@yourdomain.com` and it lands in one clean, Gmail-style web inbox.
You don't create addresses ahead of time: every new address shows up in the sidebar by itself when its first mail arrives.

![Inbox in light mode, with an email and its attachments](screenshots/inbox-light.png)

---

## Why

- **Unlimited addresses for free.** Use a different address for every site you sign up to (`shop@`, `github@`, `newsletter@`). You see at once who leaked or sold your address.
- **Always on.** The whole app is one Cloudflare Worker with a D1 database, on the free plan. There is no server, tunnel or computer of yours that has to stay on, and no card is needed.
- **You own the data.** The mail sits in a database in your own Cloudflare account.
- **Nothing to keep updated.** The app uses no npm packages.

## Features

- **Compose, Reply and Reply all** from any address on your domain, once you [turn on sending](#send-mail). Without that, the app only receives
- A startup password: without it, nothing can be read
- Gmail-style layout: an address sidebar with counts, a message list, and a reader side by side
- New mail and new addresses appear on an open page by themselves, within about 20 seconds
- **All mail** and **Starred** views across every address
- Attachments as cards, with picture previews and a one-click download
- HTML mail in a locked-down frame: no scripts, and outside images stay off until you press **Show images**
- Names, subjects and file names in any language
- Select, delete selected, and delete all for one address, each with a confirm step
- Light and dark mode, and a phone layout
- **Show original** and **Download message (.eml)** in a three-dot menu
- A JSON API with an API key, and an import command for old mail

| Dark mode | HTML mail | Three-dot menu |
|---|---|---|
| ![Dark mode](screenshots/inbox-dark.png) | ![HTML mail](screenshots/html-mail.png) | ![More menu](screenshots/more-menu.png) |

| Phone | Sign in |
|---|---|
| ![Phone](screenshots/phone.png) | ![Sign in](screenshots/login.png) |

## Setup

You need a domain on Cloudflare and Node.js 22 or newer on your computer (only for these commands).

```sh
npx wrangler login
npx wrangler d1 create email_inbox
npx wrangler d1 execute email_inbox --remote --file schema.sql
npx wrangler deploy
npx wrangler secret put STARTUP_PASSWORD
```

1. If `d1 create` offers to change `wrangler.jsonc` for you, say no. The database is found by its name.
2. `deploy` prints the address of your inbox (it ends in `.workers.dev`).
3. `secret put` asks for the password. Pick a long one: the page is open to the internet. Until it is set, the app only shows a page that tells you to set it. Mail is still saved.
4. **Send your mail to it.** In the Cloudflare dashboard, open your domain, then **Email Routing**, and turn it on. Under the routing rules, set **Catch-all** to **Send to a Worker** and pick `email-inbox`.
5. Open your inbox, sign in, and send yourself a test mail.

Times are shown in the time zone set by `TIMEZONE` in `wrangler.jsonc`. Change it to yours before you deploy.

### Send mail

This is optional. Mail goes out through [Brevo](https://www.brevo.com); its free plan allows 300 mails a day. Until both secrets below are set, there is no Compose or Reply button.

1. Make a free Brevo account.
2. In Brevo, open **Senders, Domains & Dedicated IPs**, then **Domains**, and add your domain. Brevo shows a few DNS records: a Brevo code, DKIM, and DMARC. Add them in the Cloudflare dashboard under your domain's **DNS**, then press **Authenticate** in Brevo. Leave the Email Routing records as they are, so mail still comes in.
3. In Brevo, open **SMTP & API**, then **API keys**, and make a key.
4. In Brevo, open **Settings**, then **Security**, then **Authorized IPs**. If blocking is on for API keys, press **Deactivate blocking**. A Worker has no fixed address, so Brevo would refuse it. Brevo may turn this on by itself later: if sending stops with a message about an IP address, look here first.
5. Update the database, set the two secrets and deploy:

```sh
npx wrangler d1 execute email_inbox --remote --file schema.sql
npx wrangler secret put BREVO_API_KEY
npx wrangler secret put SEND_DOMAIN
npx wrangler deploy
```

`SEND_DOMAIN` is the domain you may send from, such as `example.com`. Every other From address is refused.

To stop sending, run `npx wrangler secret delete BREVO_API_KEY`.

**Nothing goes out twice.** Each mail has its own id, so a double click or a second try sends it once. If Brevo gives no clear answer, the mail is marked **May have been sent**, and only you decide to send it again. If Brevo refuses it, you see Brevo's reason and your text stays.

### Change the password

```sh
npx wrangler secret put STARTUP_PASSWORD
```

Type the new one. Everybody is signed out at once. After 10 wrong tries from one place (or 100 in total), signing in is blocked for up to 10 minutes; whoever is signed in stays signed in.

### Update

```sh
git pull
npx wrangler d1 execute email_inbox --remote --file schema.sql
npx wrangler deploy
```

Your mail and password stay as they are.

## Import old mail

Set an API key once (any long random text), then run the import:

```sh
npx wrangler secret put API_KEY
API_KEY=your-key node import.mjs https://your-inbox.workers.dev mail/*.eml
API_KEY=your-key node import.mjs https://your-inbox.workers.dev messages.jsonl
```

- `.eml`: one mail per file. Its address comes from the mail (`Delivered-To`, `X-Original-To`, `Envelope-To`, `To`). Add `--to hello@example.com` to choose it yourself.
- `.jsonl`: one mail per line: `{"to": "...", "received": "2026-12-01T10:00:00Z", "from": "...", "starred": false, "text": "the raw mail"}`. Use `base64` instead of `text` to keep every byte exact. The `messages.jsonl` of the old version works as it is.
- It is safe to run again: mail that is already there is skipped. Mail you deleted after an import comes back if you import it again.

## API

Send `Authorization: Bearer <your API_KEY>`. Without the `API_KEY` secret, only the signed-in page can use it.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/inboxes` | Every address, with its message count and last date |
| GET | `/api/messages?to=<address>&limit=50&offset=0` | Messages for one address, newest first. Without `to`: all mail. `limit` is at most 200 |
| GET | `/api/message/<id>` | One message: headers, readable body, attachment list |
| GET | `/api/message/<id>/original` or `/eml` | The raw mail |
| GET | `/api/message/<id>/attachment/<n>` | Download one attachment |
| GET | `/api/starred` | Starred messages across every address (the newest 200) |
| GET | `/api/sent?limit=50&offset=0` | Mail you sent, newest first. `state` is `sent`, `sending` or `unsure` (it may have been sent) |
| POST | `/api/send` | Send a mail, see below |
| POST | `/api/star` | `{ "id": "...", "starred": true }` |
| POST | `/api/delete` | `{ "ids": ["...", "..."] }`, for received and sent mail |
| POST | `/api/delete-all` | `{ "to": "hello@example.com" }` |

```sh
curl -H "Authorization: Bearer $API_KEY" https://your-inbox.workers.dev/api/inboxes
```

### Send a mail

```sh
curl -H "Authorization: Bearer $API_KEY" https://your-inbox.workers.dev/api/send -d '{
  "id": "0b0e7f0e-3f0c-4f0e-9a55-2d3f1c5f8a11",
  "from": "shop@example.com", "name": "My Shop",
  "to": "Ann <ann@example.org>, bob@example.org",
  "subject": "Hello", "text": "Hi Ann",
  "attachments": [{ "name": "note.txt", "content": "SGVsbG8=" }]
}'
```

- **Needed:** `from`, `to`, `subject`, and `text` or a file. **Optional:** `name`, `cc`, `bcc`, `attachments` (`content` is base64), and `reply`: the id of a received message, so the answer joins its thread.
- `id` is a new UUID for every mail. Sending the same `id` again never sends the mail twice. Without an `id`, a repeated request is a new mail.
- **200:** `{ "ok": true, "id": "..." }`. `"already": true` means it had gone out before.
- **Not sent:** 400, 403 and 413 say what is wrong with the mail, 422 has Brevo's reason, 503 means sending is not set up.
- **409 with `"unsure": true`:** it may have been sent. Check first. To send it anyway, repeat the same request with `"again": true`.
- **409 with `"changed": true`:** this `id` was used for a mail with other content.

## How it works

```
Someone sends mail to  hello@yourdomain.com
        │
        ▼
Cloudflare Email Routing     catch-all rule: "Send to a Worker"
        │
        ▼
worker.js  email()           saves the raw mail in D1, and nothing more
        │
        ▼
worker.js  fetch()           web page + JSON API, behind the startup password
```

- **Receiving** does as little as possible, because free Workers get about 10 ms of computing time. The mail is read and sorted into parts later, when you first see it in a list.
- **Nothing is lost silently.** If a mail can't be saved, Cloudflare gives the sending server a temporary error. That server tries again later, and tells the sender if it never works.
- **Sending** saves the mail in **Sent** first and then gives it to Brevo. The Brevo key stays in the Worker and never reaches the browser.
- **Big mails** are cut into pieces, because one D1 row holds at most 2 MB.
- **A mail that can't be read properly** is still listed, with **Show original**.

## Limits

- **Sending:** text only (no bold or colours), up to 99 people and 5 MB of files per mail, and no Forward. Brevo's free plan sends 300 mails a day, and Brevo refuses some file types, such as `.exe`. Files over about 1 MB use more than the free 10 ms, like very big received mail.
- **Tracking:** Brevo adds a hidden tracking picture to every mail you send. It can be made anonymous in Brevo's settings, but not turned off.
- **Drafts** stay in the browser you typed them in, without their files.
- **Mail size:** up to 25 MiB per mail, which is Cloudflare's own limit. Attachments grow by about a third in a mail, so that is about 18 MB of files.
- **Very big mails use more than the free 10 ms.** Cloudflare allows this now and then, not all the time. Normal mail uses far less than 1 ms. If many mails over about 5 MB arrive, some may be refused at first.
- **Storage:** 500 MB per free D1 database. When it is full, new mail is refused until you delete some.
- **Free plan per day:** 100,000 requests, 5 million database rows read and 100,000 written. One mail writes about 10 rows. An open page asks for news every 20 seconds, about 4,300 requests a day if it stays in view all day.

## Files

| File | What it is |
|---|---|
| `worker.js` | The app: receiving, storage, mail parsing, sending, sign-in, pages, API |
| `app.js` | Browser script: draws the lists and the reader, star, delete, new mail, writing mail |
| `schema.sql` | The database tables |
| `wrangler.jsonc` | Settings for Cloudflare |
| `import.mjs` | Imports old mail |
| `test.mjs` | Tests: `node test.mjs` runs the real Worker on your computer |

To try it on your computer, put `STARTUP_PASSWORD=test` in a file named `.dev.vars`, run `npx wrangler d1 execute email_inbox --local --file schema.sql`, then `npx wrangler dev`.

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=email_inbox"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>
