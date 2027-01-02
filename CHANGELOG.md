# Changelog

What changed in email_inbox (before: inbox), newest first. It has no version numbers or releases, so changes are grouped by month.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 2027-01

### Fixed

- Dark mode no longer shows a mail as a white box. A mail without colours of its own looks like a plain text mail, in the app's colours. A designed mail (a newsletter) is shown with dark backgrounds and light text, with its pictures unchanged; in light mode it looks as designed. Switching light or dark changes an open mail at once.

### Added

- `SKILL.md`: setup steps an AI agent can follow from start to finish, with a prompt to copy in the README.
- Look at an attached file without downloading it: press its name. Pictures, PDFs, text (also Markdown, CSV, JSON, logs, and the source of HTML and SVG), sound and video open in a window. Other kinds say so and offer the download. Nothing is downloaded unless you press the download button.

### Changed

- Everything lines up: one left edge for checkboxes, "Select all" and titles; the checkbox and star sit on one axis, level with the sender and subject lines; the three column headers are the same height with one bottom line; counts, dates and icons share their right edges, on computer and phone. Long addresses are cut with dots (hover shows the whole one).
- Attachments are a simple list, one file per line with its size and a download button. The picture cards are gone.
- An open mail now uses the whole width of the reading pane. Only plain text keeps a shorter line, so it stays easy to read.
- The "More options" tip no longer stays on screen while its menu is open.
- The look is now Franken UI's standard theme and components. The custom colours, custom font and hand-made menus are gone.
- Nothing from the browser pops up any more. Delete and Discard ask in a Franken window, the compose window, the three-dot menu, the address suggestions and the tooltips are Franken's, and the phone menu is a Franken side panel.
- There is no "leave this page?" warning. A draft now keeps its attached files too, so leaving the page loses nothing.

## 2026-12

### Changed

- **Setup is much shorter.** A Deploy to Cloudflare button asks for the password and does the rest. With commands it is two: `npx wrangler deploy` and `npx wrangler secret put STARTUP_PASSWORD`.
- The Worker makes and updates its own database tables. Nobody runs `schema.sql` by hand any more.
- `SEND_DOMAIN` is not needed any more: you can send from every domain your inbox has received mail for. If it is set, it still works as before.
- `TIMEZONE` is gone: the page shows times in the time zone of your computer. The API no longer returns the ready-made texts `when`, `full` and `stamp`; use `received` and `date`.
- The README is short; import, API, limits and how it works moved to `docs.md`.
- The whole app is now one Cloudflare Worker with a D1 database. The Node.js server, the tunnel and the mail receiver on port 25 are gone, so nothing has to stay on.
- The password is now the Worker secret `STARTUP_PASSWORD`. A new password signs everybody out.
- The API no longer returns the raw mail inside `/api/message/<id>`; use `/original` or `/eml`.
- The page needs JavaScript.

### Added

- **Sending**, through a free Brevo account: Compose, Reply and Reply all from any address on your domain, with Cc, Bcc and attachments. It is off until you set `BREVO_API_KEY`.
- **Sent**: a copy of every mail you send.
- Drafts are kept in the browser until the mail is sent.
- `POST /api/send` and `GET /api/sent`.
- **All mail** view, and **Show older messages** for lists over 200.
- New mail and new addresses appear on an open page by themselves.
- `import.mjs` for old mail (`.eml` or `messages.jsonl`), and `test.mjs`.

### Fixed

- Preview lines show the real character instead of codes like `&#39;` or `&zwnj;`.
- Attachments sent without base64 now arrive byte for byte.
- Delete works right after opening a link to a message.

### First version

- First version: a self-hosted, Gmail-style inbox for every address on your domain, with no npm packages.
- A Cloudflare Email Worker passes each message to a small Node.js server that stores it.
- Attachments, formatted HTML mail, starring, deleting, light and dark mode, and moving around with no page reloads.
