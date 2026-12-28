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
| POST | `/api/star` | `{ "id": "...", "starred": true }` |
| POST | `/api/delete` | `{ "ids": ["...", "..."] }` |
| POST | `/api/delete-all` | `{ "to": "hello@example.com" }` |

```sh
curl -H "Authorization: Bearer $API_KEY" https://your-inbox.workers.dev/api/inboxes
```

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
- **Big mails** are cut into pieces, because one D1 row holds at most 2 MB.
- **A mail that can't be read properly** is still listed, with **Show original**.

## Limits

- **Receiving only.** Sending mail is not included.
- **Mail size:** up to 25 MiB per mail, which is Cloudflare's own limit. Attachments grow by about a third in a mail, so that is about 18 MB of files.
- **Very big mails use more than the free 10 ms.** Cloudflare allows this now and then, not all the time. Normal mail uses far less than 1 ms. If many mails over about 5 MB arrive, some may be refused at first.
- **Storage:** 500 MB per free D1 database. When it is full, new mail is refused until you delete some.
- **Free plan per day:** 100,000 requests, 5 million database rows read and 100,000 written. One mail writes about 10 rows. An open page asks for news every 20 seconds, about 4,300 requests a day if it stays in view all day.

## Files

| File | What it is |
|---|---|
| `worker.js` | The app: receiving, storage, mail parsing, sign-in, pages, API |
| `app.js` | Browser script: draws the lists and the reader, star, delete, new mail |
| `schema.sql` | The database tables |
| `wrangler.jsonc` | Settings for Cloudflare |
| `import.mjs` | Imports old mail |
| `test.mjs` | Tests: `node test.mjs` runs the real Worker on your computer |

To try it on your computer, put `STARTUP_PASSWORD=test` in a file named `.dev.vars`, run `npx wrangler d1 execute email_inbox --local --file schema.sql`, then `npx wrangler dev`.

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=email_inbox"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>
