-- Database for email_inbox. The Worker runs this file by itself; nobody has to. It only creates what is missing.
-- For the Worker: every statement starts at the left edge, and the lines inside a trigger are indented.

-- One row per mail. `meta` is what the parser found (names, preview, where each part starts and ends); it is empty until
-- the mail is first listed or opened. To read every mail again after a parser change: UPDATE messages SET meta=NULL, tries=0;
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, received TEXT NOT NULL, addr TEXT NOT NULL, sender TEXT NOT NULL, header_from TEXT NOT NULL,
  subject TEXT NOT NULL, date TEXT NOT NULL, size INTEGER NOT NULL, starred INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0, meta TEXT);
CREATE INDEX IF NOT EXISTS messages_addr ON messages (addr, received);
CREATE INDEX IF NOT EXISTS messages_received ON messages (received);
CREATE INDEX IF NOT EXISTS messages_starred ON messages (received) WHERE starred = 1;

-- The raw mail, one character per byte, cut into rows because one D1 row holds at most 2 MB. `start` is the place in the mail.
CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, n INTEGER NOT NULL, start INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, n));
-- Big mails being saved right now. A leftover here means the save was cut off, so its chunks can go.
CREATE TABLE IF NOT EXISTS saving (id TEXT PRIMARY KEY, at INTEGER NOT NULL);

-- The sidebar: one row per address, kept up to date by the triggers, so it never has to count all mail.
CREATE TABLE IF NOT EXISTS inboxes (addr TEXT PRIMARY KEY, count INTEGER NOT NULL, last TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS message_added AFTER INSERT ON messages BEGIN
  INSERT INTO inboxes VALUES (new.addr, 1, new.received)
    ON CONFLICT (addr) DO UPDATE SET count = count + 1, last = max(last, excluded.last);
END;
CREATE TRIGGER IF NOT EXISTS message_deleted AFTER DELETE ON messages BEGIN
  DELETE FROM chunks WHERE id = old.id;
  UPDATE inboxes SET count = count - 1,
    last = coalesce((SELECT max(received) FROM messages WHERE addr = old.addr), '') WHERE addr = old.addr;
  DELETE FROM inboxes WHERE addr = old.addr AND count < 1;
END;

-- Sent mail. Its own table, so it never counts as received mail. The columns up to `meta` are those of messages, and its raw mail is in chunks too.
-- addr is who it went to. size stays 0 until the mail is stored. state: sending, sent, or unsure (no clear answer from Brevo).
-- hash tells if two requests are the same mail; key is what Brevo knows this mail by.
CREATE TABLE IF NOT EXISTS sent (
  id TEXT PRIMARY KEY, received TEXT NOT NULL, addr TEXT NOT NULL, sender TEXT NOT NULL, header_from TEXT NOT NULL,
  subject TEXT NOT NULL, date TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0, starred INTEGER NOT NULL DEFAULT 0,
  tries INTEGER NOT NULL DEFAULT 0, meta TEXT, state TEXT NOT NULL DEFAULT 'sending', hash TEXT NOT NULL, key TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sent_received ON sent (received);
CREATE TRIGGER IF NOT EXISTS sent_deleted AFTER DELETE ON sent BEGIN
  DELETE FROM chunks WHERE id = old.id;
END;

-- Wrong password tries, and the random key that signs the login cookie.
CREATE TABLE IF NOT EXISTS tries (ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO settings VALUES ('cookie-key', lower(hex(randomblob(32))));
