# Bug report Worker (`web/report/`)

The Cloudflare Worker at `report.bspicesim.com` that receives the reports sent from Help > Report a problem, from the desktop app (`crates/bs-update/src/bugreport.rs`) and the web app. Nothing reaches it unless a user presses Send after seeing everything in the body. `worker.js` accepts `POST /api/report` with a JSON body and stores it in a D1 database. The body may carry `kind` (`bug`, the default when missing, or `suggestion` from Help > Suggest a feature) and up to 3 `pictures` (PNG or JPEG, base64, checked by their first bytes), stored as `picture1` to `picture3` in `report_files`. `migrations/0002-kind.sql` adds the `kind` column to a database made before 1.1.0. Run it once, as REPORTS.md describes. A separate receiving program fetches the reports through `GET /api/owner/reports` and its sub-paths (list, one report, the attached circuit, the attached screenshot, the pictures `picture1` to `picture3`) and deletes each report once saved. Those calls need a bearer secret that is set as a Worker secret and kept out of the repository. The Worker stores no IP address. It enforces field limits, a daily cap per address and for all, and a ceiling on stored bytes, and a daily cron deletes old reports. The deploy steps are in [REPORTS.md](../../docs/REPORTS.md).

## Files

| File | What it does |
|---|---|
| `schema.sql` | The D1 schema: the `reports` table and the per-day counters. Every statement is idempotent. |
| `migrations/0002-kind.sql` | Adds `reports.kind` to a database made before 1.1.0. Run once, only adds a column. |
| `worker.js` | The Worker: the report endpoint, the receiver API, validation, abuse limits and the clean-up. |
| `wrangler.dev.jsonc` | Wrangler config for local testing: simulated D1, no routes, test-only secrets. |
| `wrangler.jsonc` | Wrangler config for deployment: the D1 binding, limits, rate limits, cron and the custom domain. |

## Folders

| Folder | What it holds |
|---|---|
| `migrations/` | Schema changes for a database made by an older version, one SQL file each, run once in order. |
