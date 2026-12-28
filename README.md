# email_inbox

**Your own inbox for every address on your domain. Free, and always on.**

Mail sent to `anything@yourdomain.com` lands in one web page that only you can open. You never create an address: use a new one for every site, and it shows up by itself when its first mail arrives.

![The inbox: addresses on the left, the list of mail in the middle, one open mail on the right](screenshots/inbox-light.png)

It runs in your own free [Cloudflare](https://www.cloudflare.com) account, so your computer does not have to stay on. More pictures: [dark mode](screenshots/inbox-dark.png), [phone](screenshots/phone.png), [HTML mail](screenshots/html-mail.png).

## Set up

You need a free Cloudflare account with your domain in it, and a free GitHub account.

1. Press this button and sign in to Cloudflare.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/p32929/email_inbox)

2. Press **New GitHub connection** and allow it. Cloudflare keeps your own copy of the app there.
3. Type a long password in the `STARTUP_PASSWORD` box. Leave the rest as it is and press **Deploy**.
4. When it is done, open the address Cloudflare shows (it ends in `.workers.dev`) and sign in with your password.

Now [receive mail](#receive-mail).

<details>
<summary>Or with commands, without a GitHub account</summary>

You need [Node.js](https://nodejs.org) 22 or newer, and git.

```sh
git clone https://github.com/p32929/email_inbox
cd email_inbox
npx wrangler deploy
npx wrangler secret put STARTUP_PASSWORD
```

`deploy` opens Cloudflare in your browser to sign in, creates everything, and shows the address of your inbox. The last command asks for the password you want.

</details>

## Receive mail

1. In Cloudflare, open **Compute**, then **Email Service**, then **Email Routing**. Press **Onboard Domain** and choose your domain.
2. Open **Routing Rules**, turn on the **Catch-all rule**, choose **Send to a Worker**, pick `email-inbox`, and save. "Catch-all" means every address on your domain.
3. Send a mail to any address on your domain. It shows up in your inbox.

Use a domain that no other company handles mail for. Cloudflare refuses to onboard it while the other company's mail records (MX) are still there.

## Send mail (optional)

Mail goes out through [Brevo](https://www.brevo.com), free for up to 300 mails a day. Receive at least one mail first: that is how the inbox learns your domain.

1. Make a Brevo account. Under **Senders, Domains & Dedicated IPs**, then **Domains**, add your domain and follow the steps there.
2. Under **Settings**, then **Security**, then **Authorized IPs**, turn off blocking for API keys. Your inbox has no fixed internet address, so Brevo would block it.
3. Under **SMTP & API**, then **API keys**, make a key.
4. In Cloudflare, open **Workers & Pages**, then `email-inbox`, then **Settings**. Under **Variables and Secrets**, add a **Secret** named `BREVO_API_KEY`, paste the key, and press **Deploy**.

Reload your inbox: the **Compose** button is there. To stop sending, delete that secret.

## Change the password

In Cloudflare, open the same **Variables and Secrets** page, edit `STARTUP_PASSWORD`, and press **Deploy**. Everybody is signed out at once.

## Update

Your mail and password stay as they are.

- **Set up with the button:** [download the new files](https://github.com/p32929/email_inbox/archive/refs/heads/main.zip) and unzip them. In your copy on GitHub, press **Add file**, then **Upload files**, drop in `worker.js`, `app.js` and `schema.sql`, and press **Commit changes**. Cloudflare does the rest.
- **Set up with commands:** run `git checkout wrangler.jsonc`, then `git pull`, then `npx wrangler deploy`. The first one undoes a note Cloudflare's tool wrote in that file.

## Settings

| Setting | What it is for | Where it is stored |
|---|---|---|
| `STARTUP_PASSWORD` | Opens your inbox. Needed | Secret in Cloudflare |
| `BREVO_API_KEY` | Sends mail. Optional | Secret in Cloudflare |

Secrets live in your Cloudflare account, never in the code.

Importing old mail, the API for programs, limits, and how it works: [docs.md](docs.md).

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/email_inbox/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/email_inbox/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=email_inbox"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>
