---
name: email-inbox-setup
description: Set up email_inbox (your own inbox for every address on your domain, on Cloudflare) from start to finish, check that it works, and update it. Use when someone asks to install, deploy, set up, fix or update email_inbox.
---

# Set up email_inbox

email_inbox is one Cloudflare Worker with a D1 database. Every mail to any address on the person's domain lands in a web page behind one password. Code: https://github.com/p32929/email_inbox

Do the steps in order. After each one, run its check. If a check fails, fix it before you go on.

## Rules

- **Never print** a password, the Brevo key, an API key or a Cloudflare token: not in the chat, not in a log, not in a command line. Move them through files or standard input.
- **Never commit** them, or `.dev.vars`, or the account id or database id that Wrangler may write into `wrangler.jsonc`.
- **Do not replace** mail settings that are already in use without a clear yes. Moving a domain's mail stops mail at the old company.
- Only the person can: sign in to Cloudflare and Brevo, pay for a domain, and accept terms. Ask, then wait.

## Ask the person first

1. **Which domain** should receive mail? It must be in their Cloudflare account (using Cloudflare DNS).
2. **Is mail on that domain used today** (Google Workspace, Zoho, and so on)? If yes, stop and say it would move here. Offer another domain.
3. **Cloudflare login:** they approve it in the browser when step 2 opens it.
4. **Do they want to send mail too?** Then they need a free [Brevo](https://www.brevo.com) account and an API key (step 6).
5. **Own web address** such as `inbox.theirdomain.com`, or is the free `.workers.dev` address fine?

## 1. Get the code

Needs Node.js 22 or newer, and git.

```sh
node -v
git clone https://github.com/p32929/email_inbox
cd email_inbox
```

## 2. Sign in to Cloudflare

```sh
npx wrangler@4 login     # opens the browser; the person presses Allow
npx wrangler@4 whoami
```

Check: `whoami` lists an account. If it lists several, ask which one, and set `CLOUDFLARE_ACCOUNT_ID` to its id for every command below.

## 3. Deploy

```sh
npx wrangler@4 deploy
git checkout wrangler.jsonc
```

This creates the Worker `email-inbox` and the database `email_inbox`. The app makes its own tables. The second line removes the database id if Wrangler wrote it into the file.

A new Cloudflare account has to pick a `workers.dev` name once. If the command stops on that, ask the person to open **Workers & Pages** in the dashboard (this makes the name), then run it again.

Check: the output shows an address ending in `.workers.dev`. Keep it as `URL`.

## 4. Set the password

Make one and keep it in a file only the person can read:

```sh
mkdir -p ~/.config/email_inbox
(umask 077; openssl rand -base64 24 > ~/.config/email_inbox/password)
npx wrangler@4 secret put STARTUP_PASSWORD < ~/.config/email_inbox/password
```

If the file already exists, reuse it. Tell the person the file's path, not what is in it.

Check (wait a few seconds first):

```sh
curl -s -o /dev/null -w '%{http_code}\n' "$URL/"      # 200 (503 means the password is not set)
curl -s -o /dev/null -w '%{http_code}\n' -c /tmp/inbox.cookies \
  --data-urlencode "password@$HOME/.config/email_inbox/password" "$URL/login"      # 303 = signed in
```

## 5. Receive mail

Look before you change anything (`DOMAIN` is theirs):

```sh
dig +short MX DOMAIN
npx wrangler@4 email routing settings DOMAIN
npx wrangler@4 email routing rules get DOMAIN catch-all
```

- MX records that do not end in `mx.cloudflare.net` mean another company gets the mail. Stop and ask.
- A catch-all that already sends somewhere else: ask before you replace it.

Then:

```sh
npx wrangler@4 email routing enable DOMAIN
npx wrangler@4 email routing rules update DOMAIN catch-all --enabled true --action-type worker --action-value email-inbox
```

These Wrangler commands are in beta. If one fails, the person can do it in the dashboard: **Compute** > **Email Service** > **Email Routing** > **Onboard Domain**, then **Routing Rules** > **Catch-all rule** > **Send to a Worker** > `email-inbox`.

Check:

1. `dig +short MX DOMAIN` shows `route1/2/3.mx.cloudflare.net` (can take 5 to 15 minutes).
2. Ask the person to send a mail from their normal mail account to `test@DOMAIN`.
3. `curl -s -b /tmp/inbox.cookies "$URL/api/inboxes"` lists `test@DOMAIN`.

## 6. Send mail (only if wanted)

The person does this on Brevo's site:

1. **Senders, Domains & Dedicated IPs** > **Domains**: add the domain and follow the steps (they add DNS records in Cloudflare).
2. Their name (top right) > **Security** > **Authorized IPs**: turn off blocking of unknown IP addresses for API keys. A Worker has no fixed address.
3. **SMTP & API** > **API keys**: create a key.

Then the key goes straight into Cloudflare. Best: the person runs this and pastes the key at the hidden prompt:

```sh
npx wrangler@4 secret put BREVO_API_KEY
```

If they saved it in a file for you instead: `npx wrangler@4 secret put BREVO_API_KEY < that-file`, then ask whether to delete the file.

Check: `curl -s -b /tmp/inbox.cookies "$URL/" | grep -c 'data-send'` prints `1`. The inbox now has a **Compose** button. Ask the person to send one mail to themselves from it and say if it arrived.

Receive at least one mail first (step 5): the inbox only sends from domains it has received mail for.

## 7. Own web address (only if wanted)

```sh
npx wrangler@4 deploy --domain inbox.DOMAIN
git checkout wrangler.jsonc
```

Check: `curl -s -o /dev/null -w '%{http_code}\n' https://inbox.DOMAIN/` gives `200` (the certificate can take a few minutes).

## Finish

```sh
rm -f /tmp/inbox.cookies
```

Tell the person: the inbox address, the path of the password file, what you checked, and anything you could not check.

## Update later

```sh
git checkout wrangler.jsonc
git pull
npx wrangler@4 deploy
git checkout wrangler.jsonc
```

Mail, secrets and the custom domain stay. If they set it up with the Deploy button, their own GitHub copy is the one that runs: upload the new `worker.js`, `app.js` and `schema.sql` there instead.

## When something is wrong

| What you see | Cause and fix |
|---|---|
| "Set STARTUP_PASSWORD" page | Step 4 |
| Onboarding error `2008` | Another company's MX records are still there. Ask before removing them |
| No mail arrives | Catch-all off or pointing elsewhere; a named rule takes that address; DNS still spreading. Logs: `npx wrangler@4 tail email-inbox` |
| No Compose button | `BREVO_API_KEY` is missing |
| "Receive a mail first" | Do step 5's test mail |
| "Brevo did not accept the API key, or it blocks this server's IP address" | Wrong key, or Authorized IPs is still blocking |
| "Too many tries" at sign-in | Wait 10 minutes |

More: [README.md](README.md), [docs.md](docs.md) (importing old mail, API, limits).
