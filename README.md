# email_inbox

**Your own inbox for every address on your domain. Runs free on Cloudflare, always on.**

Mail sent to `anything@yourdomain.com` lands in one web page that only you can open. You never create an address: use a new one for every site, and it shows up by itself when its first mail arrives.

![The inbox in light mode: addresses on the left, all mail in the middle, one open newsletter on the right](screenshots/inbox-light.png)

## What you get

- Every address on your domain, with no setup per address. See them one by one, as **All mail**, or **Starred**.
- New mail appears by itself. Works on computer and phone.
- Open attachments in the page (pictures, PDFs, text, sound, video) or download them.
- Dark mode, following your device or your choice.
- Safe HTML mail: no scripts run, and outside pictures stay off until you ask for them.
- Send, reply and reply all through Brevo (optional), with files and saved drafts.
- Delete, download a mail as `.eml`, import old mail, and an [API](docs.md).
- Your mail stays in your own Cloudflare account, behind your password.

## Screenshots

All mail and addresses shown are made up.

| Dark mode | Mail with attachments |
|---|---|
| ![The same inbox in dark mode](screenshots/inbox-dark.png) | ![An open mail with two attached files listed under it](screenshots/mail-attachments.png) |
| **Look at a file without downloading it** | **Write a mail** |
| ![A picture from a mail, opened in a window](screenshots/attachment-preview.png) | ![The window to write a new mail](screenshots/compose.png) |

<img src="screenshots/phone.png" width="377" alt="The list of all mail on a phone">

## Let an AI agent set it up

Copy this into Claude Code, Codex, Cursor or any agent that can run commands on your computer:

```text
Set up email_inbox for me. Read https://raw.githubusercontent.com/p32929/email_inbox/main/SKILL.md and follow it step by step. Ask me for my domain and for everything else it says to ask. Never print or commit my password or any key.
```

You still sign in to Cloudflare and Brevo yourself. The steps it follows are in [SKILL.md](SKILL.md).

## Set up by hand

You need:

- A free [Cloudflare](https://www.cloudflare.com) account with your domain in it (the domain uses Cloudflare DNS). The domain itself is the only thing you pay for.
- A domain that no other company handles mail for (no Google Workspace, Zoho and so on on it).

### 1. Put the app in your account

**With the button** (needs a free GitHub account):

1. Press it and sign in to Cloudflare.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/p32929/email_inbox)

2. Press **New GitHub connection** and allow it. Cloudflare keeps your own copy of the app there.
3. Type a long password in the `STARTUP_PASSWORD` box. Leave the rest and press **Deploy**.
4. Keep the address Cloudflare shows (it ends in `.workers.dev`).

**Or with commands** (needs [Node.js](https://nodejs.org) 22 or newer, and git):

```sh
git clone https://github.com/p32929/email_inbox
cd email_inbox
npx wrangler login
npx wrangler deploy
npx wrangler secret put STARTUP_PASSWORD
```

`login` opens Cloudflare in your browser. `deploy` creates everything and shows the address of your inbox. The last command asks for the password you want.

### 2. Receive mail

1. In Cloudflare, open **Compute**, then **Email Service**, then **Email Routing**. Press **Onboard Domain** and choose your domain.
2. Open your domain's **Routing Rules**, turn on the **Catch-all rule**, choose **Send to a Worker**, pick `email-inbox`, and save. "Catch-all" means every address on your domain.

### 3. Sign in

1. Send a mail to any address on your domain, for example `test@yourdomain.com`. The first time, the new mail settings can take up to 15 minutes to work.
2. Open your inbox address and type your password. The mail is there.

### 4. Your own web address (optional)

In Cloudflare, open **Workers & Pages**, then `email-inbox`, then **Settings**, then **Domains & Routes**. Press **Add**, then **Custom Domain**, and type something like `inbox.yourdomain.com`.

### 5. Send mail (optional)

Mail goes out through [Brevo](https://www.brevo.com), free for up to 300 mails a day. Receive at least one mail first: that is how the inbox learns your domain.

1. Make a Brevo account. Under **Senders, Domains & Dedicated IPs**, then **Domains**, add your domain and follow the steps there.
2. Press your name (top right), then **Security**, then **Authorized IPs**, and turn off blocking of unknown IP addresses for API keys. Your inbox has no fixed internet address, so Brevo would block it.
3. Under **SMTP & API**, then **API keys**, make a key.
4. In Cloudflare, open **Workers & Pages**, then `email-inbox`, then **Settings**. Under **Variables and Secrets**, add a **Secret** named `BREVO_API_KEY`, paste the key, and press **Deploy**. With commands: `npx wrangler secret put BREVO_API_KEY`.

Reload your inbox: the **Compose** button is there. To stop sending, delete that secret.

## Change the password

In Cloudflare, open the same **Variables and Secrets** page, edit `STARTUP_PASSWORD`, and press **Deploy**. Everybody is signed out at once. Forgot it? Set a new one the same way.

## Update

Your mail and password stay as they are.

- **Set up with the button:** [download the new files](https://github.com/p32929/email_inbox/archive/refs/heads/main.zip) and unzip them. In your copy on GitHub, press **Add file**, then **Upload files**, drop in `worker.js`, `app.js` and `schema.sql`, and press **Commit changes**. Cloudflare does the rest.
- **Set up with commands:** run `git checkout wrangler.jsonc`, then `git pull`, then `npx wrangler deploy`. The first one undoes a note Cloudflare's tool wrote in that file.

## Common problems

| What you see | What to do |
|---|---|
| A page saying **Set STARTUP_PASSWORD** | Add that secret (see [Change the password](#change-the-password)) |
| Cloudflare will not onboard the domain | Another company's mail records (MX) are on it. Use another domain, or [move the mail](https://developers.cloudflare.com/email-service/configuration/domains/#move-to-email-routing-from-another-provider) |
| No mail arrives | Check that the catch-all rule is on and points to `email-inbox`, and that no other rule takes that address. New settings can take a while |
| No **Compose** button | `BREVO_API_KEY` is not set |
| "Receive a mail first" | Send your inbox one mail, then send again |
| Brevo did not accept the key, or blocks the server | Check the key, and step 2 of [Send mail](#5-send-mail-optional) |
| "Too many tries" | Wait 10 minutes |

## Settings

| Setting | What it is for | Where it is stored |
|---|---|---|
| `STARTUP_PASSWORD` | Opens your inbox. Needed | Secret in Cloudflare |
| `BREVO_API_KEY` | Sends mail. Optional | Secret in Cloudflare |
| `API_KEY` | Import and API, see [docs.md](docs.md#api-key). Optional | Secret in Cloudflare |

Secrets live in your Cloudflare account, never in the code.

Importing old mail, the API for programs, limits, and how it works: [docs.md](docs.md).

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=email_inbox"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>
