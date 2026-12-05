-- D1 schema for the bug report Worker (web/report/worker.js). Apply once, and again after any change (every statement
-- is idempotent):
--   npx wrangler@4 d1 execute bspice-reports --remote --file=web/report/schema.sql --config web/report/wrangler.jsonc
--
-- A report stays here only until the owner's PC has saved it (tools/report-receiver deletes it after saving), and at most
-- EXPIRE_DAYS days. No IP address is stored with a report.
CREATE TABLE IF NOT EXISTS reports (
  id           TEXT PRIMARY KEY,    -- 10 random letters and digits
  created      INTEGER NOT NULL,    -- unix milliseconds
  description  TEXT NOT NULL,       -- what the user wrote
  version      TEXT NOT NULL,       -- app version, as the app reported it
  build        TEXT NOT NULL,       -- desktop app / web app / desktop app in a browser tab
  os           TEXT NOT NULL,       -- operating system, as the app reported it
  diagnostics  TEXT NOT NULL,       -- the diagnostics text the user saw in the dialog
  contact      TEXT,                -- an address to answer, only when the user typed one
  circuit_name TEXT,                -- file name of the attached circuit, when one is attached
  shot_type    TEXT,                -- image/png or image/jpeg, when a screenshot is attached
  bytes        INTEGER NOT NULL,    -- stored bytes of this report and its files, for the ceiling
  kind         TEXT NOT NULL DEFAULT 'bug'  -- 'bug' (Report a problem) or 'suggestion' (Suggest a feature)
);
CREATE INDEX IF NOT EXISTS reports_created ON reports (created);
-- The attachments, one row each (a D1 row holds at most 2 MB). kind is 'circuit' (the .bsc text), 'screenshot'
-- (base64 of the PNG or JPEG) or 'picture1' to 'picture3' (pictures the user added to a suggestion, base64).
-- An existing database gets the reports.kind column from web/report/migrations/0002-kind.sql (run once, see docs/REPORTS.md).
CREATE TABLE IF NOT EXISTS report_files (
  id   TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (id, kind)
);
-- Daily counters for the caps: key 'all' (every report of the day) or 'ip:<hash>' (SHA-256 of the day, a secret salt and
-- the address or its /64: the address itself is never stored). Rows of earlier days are deleted by the daily clean-up.
CREATE TABLE IF NOT EXISTS quota (
  day TEXT NOT NULL,
  key TEXT NOT NULL,
  n   INTEGER NOT NULL,
  PRIMARY KEY (day, key)
);
-- Bytes stored, for MAX_TOTAL_BYTES; recounted by the daily clean-up.
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, n INTEGER NOT NULL);
INSERT OR IGNORE INTO meta (k, n) VALUES ('bytes', 0);
