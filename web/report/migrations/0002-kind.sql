-- Migration 0002 for the live report database: reports get a kind ('bug' or 'suggestion'). Run it ONCE, before the Worker
-- that reads the column is deployed; it only adds a column, so no report is changed or removed, and every existing report
-- becomes 'bug'. (A new database gets the column from schema.sql and must not run this file.)
--   npx wrangler@4 d1 execute bspice-reports --remote --file=web/report/migrations/0002-kind.sql --config web/report/wrangler.jsonc
ALTER TABLE reports ADD COLUMN kind TEXT NOT NULL DEFAULT 'bug';
