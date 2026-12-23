# Lead Desk Incident Report

This document records the investigation, root causes, fixes, regression tests, and verification results for the six bugs resolved in Lead Desk (`lead-desk` v1.4.0).

Baseline commit: `5f0bd3d` (`Lead Desk 1.4.0`)

---

## BUG 1 — Late-night leads missing from the next morning digest

**Commit:** `a6ed5f4` — `Fix daily digest IST timezone handling`

### Incident Summary
Leads arriving late at night / shortly after midnight in India (IST, UTC+05:30) were missing from the next morning's daily summary email sent to `sales-head@leaddesk.example`.

### Root Cause
In `server/lib/digest.js`, `digestWindow()` calculated yesterday's IST calendar date (`ymd`) correctly and parsed the `end` boundary with an explicit `+05:30` offset, but parsed `start` without any timezone offset:

```js
// Before
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

AWS Lambda in `ap-south-1` runs with a UTC system clock rather than IST. Under `TZ=UTC`, `start` resolved to `00:00:00.000Z` (**05:30:00 IST**), while `end` resolved to `18:29:59.999Z` (**23:59:59.999 IST**). Every lead arriving between **00:00:00.000 IST and 05:29:59.999 IST** (`18:30:00.000Z`–`23:59:59.999Z` on the preceding UTC date) fell outside both days' digest windows and was silently excluded. Local development on an IST machine masked the defect.

### Investigation
- Inspected `digestWindow()` and `runDigest()` in `server/lib/digest.js` and the route `POST /api/internal/digest` in `server/app.js`.
- Verified `server/app.js` passes `clock()` directly to `runDigest(db, mailer, clock())` and stores `created_at` as UTC ISO-8601 strings (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` and `.toISOString()`).
- Confirmed `ymd` calculation in IST was timezone-independent; only `start` depended on the host local timezone.

### Fix Implemented
Updated `server/lib/digest.js` to include the explicit `+05:30` offset on `start` and removed the misleading local-midnight comment:

```js
const start = new Date(`${ymd}T00:00:00.000+05:30`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `daily summary includes late-night IST leads when server runs in UTC` — runs `POST /api/internal/digest` in a child Node.js process with `TZ: 'UTC'` and `clock` set to `2026-12-24T03:30:00.000Z` (9:00 AM IST), inserting leads around both IST day boundaries (`2026-12-22T18:29:59.999Z`, `18:30:00.000Z`, `19:30:00.000Z`, `2026-12-23T18:29:59.999Z`, `18:30:00.000Z`). Also verifies the `outbox` email subject and body.
- **Before fix:** failed (`['End Of Day']` returned instead of `['Midnight Start', 'Late Night 1AM', 'End Of Day']`).
- **After fix:** targeted test passed (`1/1`); cumulative suite passed (**5/5** via `node --test test/leads.test.js`).

---

## BUG 2 — Leads Today counter resets on the live site

**Commit:** `8d2ba7c` — `Fix Leads Today counter persistence across instances`

### Incident Summary
The dashboard "Leads today" counter worked during single-process local testing, but reset to `0` or showed inconsistent values in production.

### Root Cause
`createApp()` in `server/app.js` stored the counter in in-memory closure variables (`let leadsToday = 0; let counterDay = clock().toDateString();`), incremented it only on `POST /api/leads`, and returned it directly from `GET /api/stats`.

- On AWS Lambda, multiple concurrent instances handle requests independently, so an increment on Instance A is invisible to `GET /api/stats` polls served by Instance B.
- Idle containers are frozen and terminated; every cold start resets `leadsToday` back to `0`.
- `GET /api/stats` never checked for day rollover, so stale counts remained after midnight until another lead arrived.
- `clock().toDateString()` used the host local timezone (UTC in Lambda) rather than IST.

### Investigation
- Inspected `createApp()`, `POST /api/leads`, and `GET /api/stats` in `server/app.js`.
- Inspected `web/src/Dashboard.jsx` and confirmed the frontend simply polls `GET /api/stats` every 10 seconds and renders `stats.leadsToday`.
- Confirmed `leads.created_at` is stored in SQLite as UTC ISO-8601 strings.

### Fix Implemented
Updated `server/app.js`:
- Removed the in-memory `leadsToday` and `counterDay` variables and the increment/reset logic from `POST /api/leads`.
- Updated `GET /api/stats` to query SQLite directly over the half-open current IST calendar day (`[start, nextDayStart)`):

```js
app.get('/api/stats', (req, res) => {
  const istYmd = new Date(clock().getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const start = new Date(`${istYmd}T00:00:00.000+05:30`);
  const nextDayStart = new Date(start.getTime() + DAY_MS);
  const { count } = db
    .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at < ?')
    .get(start.toISOString(), nextDayStart.toISOString());
  res.json({ leadsToday: count });
});
```

Because IST has no daylight saving time, `start.getTime() + DAY_MS` always produces the exact start of the following IST calendar day (`00:00:00.000+05:30`), handling rollover automatically even when no new leads arrive. The response format `{ leadsToday: count }` and frontend remained unchanged.

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `leadsToday persists across createApp instances sharing a database`
  - `leadsToday counts only current IST day and resets at IST midnight without new leads`
  - `leadsToday uses IST calendar day boundaries when server runs in UTC`
- **Before fix:** all 3 new tests failed (`{ leadsToday: 0 }` returned instead of `1` / `2`).
- **After fix:** all 3 new tests passed (`3/3`); cumulative suite passed (**8/8** via `node --test test/leads.test.js`).

---

## BUG 3 — Leads list becomes slow with hundreds of leads

**Commit:** `842abcc` — `Optimize leads list query performance`

### Incident Summary
Loading the Leads page became noticeably slow with hundreds of leads in production.

### Root Cause
`GET /api/leads` in `server/app.js` executed an N+1 (specifically `1 + up to 2N`) query pattern:
1. One query to fetch all visible rows from `leads`.
2. Inside `leads.map(...)`, one query to `users` for `owner_name` (when `owner_id` was set) and one `SELECT COUNT(*) FROM notes WHERE lead_id = ?` query per lead.

With 400 seeded leads (~2/3 assigned), a single request triggered roughly 667 sequential database queries (plus 1 query in `requireUser`). Against a hosted SQLite database with ~10 ms round-trip latency per query, that equated to ~6.7 seconds per load. Additionally, `notes.lead_id` had no secondary index across migrations `001`–`003`.

### Investigation
- Inspected `GET /api/leads` in `server/app.js`, `leadScope()` in `server/lib/access.js`, and all migration files (`001_init.sql`–`003_notes_content.sql`).
- Inspected `web/src/LeadList.jsx` and confirmed it issues a single `/leads` fetch and renders a simple flat HTML table; frontend rendering was not the bottleneck.
- Confirmed `leadScope()` already qualified column names with `leads.`, allowing direct integration with SQL joins.

### Fix Implemented
Replaced the per-row query loop in `GET /api/leads` (`server/app.js`) with a single SQL query using `LEFT JOIN users` and a grouped subquery for note counts:

```sql
SELECT
  leads.*,
  users.name AS owner_name,
  COALESCE(note_counts.count, 0) AS notes_count
FROM leads
LEFT JOIN users ON users.id = leads.owner_id
LEFT JOIN (
  SELECT lead_id, COUNT(*) AS count
  FROM notes
  GROUP BY lead_id
) AS note_counts ON note_counts.lead_id = leads.id
WHERE ${scope.where}
ORDER BY leads.created_at DESC
```

This reduced `GET /api/leads` from `1 + 1 + (assigned leads) + (total leads)` queries to **2 total `prepare` calls** (`requireUser` + the single leads query), while preserving every field, `owner_name: null` for unassigned leads, `notes_count: 0` when no notes exist, `leadScope` filtering, and `created_at DESC` ordering.

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `GET /api/leads returns full fields, owner_name, notes_count, ordering, and member scope` — verifies exact lead schema, assigned/unassigned owners, note counts (`0`, `1`, `2`), descending order, and member filtering.
  - `GET /api/leads uses a constant number of prepare calls without N+1 queries` — seeds 50 assigned leads with 1 note each, wraps `db.prepare` to count calls, and asserts `prepareCalls === 2`.
- **Before fix:** data test passed; query-count test failed (`102 !== 2`).
- **After fix:** both new tests passed (`2/2`); cumulative suite passed (**10/10** via `node --test test/leads.test.js`).

---

## BUG 4 — Sales managers can see Accounts team leads

**Commit:** `a9a4d18` — `Fix lead access control by team`

### Incident Summary
Sales managers could view leads belonging to the Accounts team, and any signed-in user could read or add notes to out-of-scope leads by directly requesting their numeric ID.

### Root Cause
Two authorization defects existed:
1. In `server/lib/access.js`, `leadScope(user)` returned unrestricted scope (`1 = 1`) for both `admin` and `manager` roles, contradicting its documented rule that managers only see their own team's leads.
2. In `server/app.js`, both `GET /api/leads/:id` and `POST /api/leads/:id/notes` checked only `requireUser` and queried `leads` by `id` without applying `leadScope(req.user)`.

### Investigation
- Inspected `server/lib/access.js` and every lead-related endpoint in `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`).
- Confirmed `GET /api/leads` already used `leadScope(req.user)`, whereas both direct-ID routes had no team or owner authorization check.

### Fix Implemented
1. **`server/lib/access.js`:** Separated `manager` from `admin`:
   ```js
   export function leadScope(user) {
     if (user.role === 'admin') return { where: '1 = 1', params: [] };
     if (user.role === 'manager') return { where: 'leads.team = ?', params: [user.team] };
     return {
       where: 'leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)',
       params: [user.team, user.id],
     };
   }
   ```
2. **`server/app.js`:** Applied `leadScope(req.user)` in both `GET /api/leads/:id` and `POST /api/leads/:id/notes` using `WHERE leads.id = ? AND (${scope.where})`, returning HTTP `404` with `{ error: 'Lead not found' }` when a lead does not exist or is outside the caller's scope (avoiding disclosing IDs across teams).

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `GET /api/leads enforces team-level scope for managers, members, and admins`
  - `GET /api/leads/:id enforces leadScope and returns 404 out of scope`
  - `POST /api/leads/:id/notes enforces leadScope and inserts no note when unauthorized` — also verifies no rows are inserted into `notes` on unauthorized attempts and authorized requests still return `201`.
- **Before fix:** all 3 new tests failed (Sales manager saw `[1, 2, 3, 4, 5]` instead of `[1, 2, 3]`, got `200` on `GET /api/leads/:id` for Accounts, and got `201` on `POST /api/leads/:id/notes` for Accounts).
- **After fix:** all 3 new tests passed (`3/3`); cumulative suite passed (**13/13** via `node --test test/leads.test.js`).

---

## BUG 5 — Notes appear empty after migration

**Commit:** `2122cbf` — `Fix legacy notes content migration`

### Incident Summary
After migration `003_notes_content.sql` ran, previously saved lead notes displayed as empty text while newly added notes via the API appeared normally.

### Root Cause
1. `server/migrations/003_notes_content.sql` added `content TEXT` (defaulting to `NULL` for all existing rows) and then ran an inverted backfill condition:
   ```sql
   UPDATE notes SET content = body WHERE content IS NOT NULL;
   ```
   That matched 0 rows, leaving every pre-migration note with `content = NULL` while the original text remained in `body`.
2. `GET /api/leads/:id` in `server/app.js` selected only `notes.content AS text`, returning `null` to `web/src/LeadDetail.jsx`.
3. `server/seed.js` ran `migrate(db)` first and then inserted seeded notes into `body` only, leaving freshly seeded local notes with `content = NULL` as well.
4. Because `server/db.js` records applied files in `schema_migrations` and migrations `001`–`003` were already applied in production, editing `003_notes_content.sql` would never run on existing databases.

### Investigation
- Inspected `server/db.js`, migrations `001_init.sql`–`003_notes_content.sql`, `server/seed.js`, `server/app.js` (`GET /api/leads/:id` and `POST /api/leads/:id/notes`), and `web/src/LeadDetail.jsx`.
- Verified `POST /api/leads/:id/notes` already writes `text` to both `body` and `content`.

### Fix Implemented
Left migrations `001`–`003` untouched and applied three targeted changes:
1. Added new migration `server/migrations/004_backfill_notes_content.sql`:
   ```sql
   -- Backfill notes.content for rows left NULL by 003_notes_content.sql.
   UPDATE notes SET content = body WHERE content IS NULL;
   ```
2. Updated `server/seed.js` so seeded notes insert the same text into both `body` and `content`.
3. Updated `GET /api/leads/:id` in `server/app.js` to select `COALESCE(notes.content, notes.body) AS text` as a compatibility fallback while `body` still exists.

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `migration 004 backfills NULL notes.content without overwriting existing content and runs once` — copies only `001`–`003` to a temp directory to simulate a production database, inserts a legacy note (`content = NULL`) and a note with distinct non-NULL `content`, applies pending migrations from `server/migrations/`, verifies `004` backfills only the `NULL` row, verifies `existing` non-NULL `content` is preserved, asserts a second `migrate()` call returns `[]`, and verifies `GET /api/leads/:id` returns both notes.
  - `GET /api/leads/:id falls back to notes.body when content is NULL and new API notes save both`
  - `seed.js populates both body and content for newly seeded notes`
- **Before fix:** all 3 new tests failed (`upgradeRan` returned `[]`, and `seed.js` produced `399` notes with `content IS NULL`).
- **After fix:** all 3 new tests passed (`3/3`); cumulative suite passed (**16/16** via `node --test test/leads.test.js`).

*(During Bug 6, the assertion on `upgradeRan` in the Bug 5 upgrade test was updated to the exact list `['004_backfill_notes_content.sql', '005_unique_submission_id.sql']`.)*

---

## BUG 6 — Duplicate thank-you messages and duplicate lead rows

**Commit:** `785d93e` — `Prevent duplicate lead submissions and emails`

### Incident Summary
Rapid repeated clicks or retries on slow connections caused duplicate lead rows and duplicate thank-you emails for the same enquiry submission.

### Root Cause
1. **Frontend (`web/src/EnquiryForm.jsx`):** No `submitting` state or synchronous in-flight guard existed, and the submit button was never disabled while a request was pending. Rapid clicks sent multiple concurrent `POST /api/leads` requests carrying the same `submission_id`.
2. **Backend (`server/app.js`):** `POST /api/leads` did not normalize `submission_id`, did not detect duplicates, and executed `await mailer.send(...)` **before** inserting into `leads`. Under concurrent requests, multiple handlers passed into `mailer.send()` simultaneously and inserted duplicate rows.
3. **Database (`server/migrations/001_init.sql`):** `leads.submission_id` had no uniqueness constraint or unique index, so concurrent requests (including across multiple Lambda instances) could insert duplicate rows with the same `submission_id`.

### Investigation
- Inspected the full flow across `web/src/EnquiryForm.jsx`, `server/app.js` (`POST /api/leads`), `server/lib/mailer.js`, `server/migrations/001_init.sql`, and `test/helpers.js` (whose `createMailer(db, { delayMs: 5 })` reproduces the async race).
- Checked the bundled SQLite version in Node.js v24.14.0 (`3.51.2`), confirming support for partial unique indexes and targeted `ON CONFLICT` clauses.

### Fix Implemented
Left migrations `001`–`004` untouched and implemented idempotency across all three layers:
1. **New migration `server/migrations/005_unique_submission_id.sql`:**
   ```sql
   -- Prevent duplicate leads when the same submission_id is retried or sent concurrently.
   CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
   ON leads (submission_id)
   WHERE submission_id IS NOT NULL;
   ```
   The partial unique index enforces uniqueness only on non-NULL values, preserving compatibility with clients, seeds, and tests that omit `submission_id`.
2. **Backend (`server/app.js`):** In `POST /api/leads`:
   - Normalized `submission_id` (trim non-empty strings; convert missing, `null`, empty, or whitespace-only values to `null`).
   - Inserted into `leads` **before** calling `mailer.send()`, using a targeted conflict handler so unrelated constraint errors are not swallowed:
     ```sql
     INSERT INTO leads (name, email, phone, message, team, submission_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL
     DO NOTHING
     ```
   - If `result.changes === 0`, queried the existing lead ID by `submission_id`, skipped `mailer.send()`, and returned HTTP `200` with `{ id: existing.id, duplicate: true }`.
   - If inserted (`result.changes === 1`), sent one thank-you email (to `email.trim()`) and returned HTTP `201` with `{ id }`.
   - **Trade-off:** If `mailer.send()` fails after the database insert succeeds, the lead remains safely saved (no data loss), the request returns an error, and a retry with the same `submission_id` will not re-send the thank-you email (at-most-once email delivery rather than risking duplicates without a separate retry queue).
3. **Frontend (`web/src/EnquiryForm.jsx`):**
   - Added `submitting` state and a synchronous `submittingRef = useRef(false)` guard before any async call.
   - Disabled the submit button and showed `Sending...` while pending.
   - Preserved `submissionId` across errors for safe retries and regenerated it with `crypto.randomUUID()` only on success.
   - Reset `submittingRef.current` and `submitting` in `finally`.

### Regression Tests and Actual Results
- Added in `test/leads.test.js`:
  - `POST /api/leads deduplicates sequential requests with the same submission_id` (also verifies trimming and 1 lead / 1 outbox row).
  - `POST /api/leads deduplicates concurrent requests with the same submission_id` (4 simultaneous `Promise.all` requests produce 1× `201`, 3× `200 { id, duplicate: true }`, 1 lead row, and 1 outbox email).
  - `POST /api/leads creates separate leads for distinct submission_ids and blank/missing values` (distinct IDs, omitted, `null`, `''`, and `'   '` all return `201` with 6 rows, 6 emails, and 4 `NULL` `submission_id` rows).
- Updated the Bug 5 upgrade test assertion in `test/leads.test.js` to match the exact pending migration list `['004_backfill_notes_content.sql', '005_unique_submission_id.sql']`.
- **Before fix:** all 3 new tests failed (sequential duplicate returned `201` instead of `200`, concurrent duplicates inserted `4` rows instead of `1`, blank/whitespace values left `2` `NULL` rows instead of `4`).
- **After fix:** all 3 new tests passed (`3/3`); cumulative suite passed (**19/19** via `node --test test/leads.test.js`). Frontend build passed via `npm run build`.

---

## Final Verification

*(After updating `package.json` `"test"` script from `node --test test/` to `node --test "test/*.test.js"` for Node.js v24.14.0 compatibility on Windows — bare `node --test test/` failed with `MODULE_NOT_FOUND`, and bare `node --test` treated `test/helpers.js` as a test file.)*

| Check | Result |
|---|---|
| `npm test` (`node --test "test/*.test.js"`) | **PASSED** (`19/19` passed, `0` failed, `3369.55ms`) |
| `npm run build` (`vite build`) | **PASSED** (`34 modules transformed`, built in `1.53s`) |
| `git diff --check` | **PASSED** (no output, exit code `0`) |

### Deployment Considerations
- **Pending production migrations:** Migrations `004_backfill_notes_content.sql` and `005_unique_submission_id.sql` have not yet been applied in production (`README.md` notes `001`–`003` are applied). Migrations `001`–`003` were left unmodified.
- **Pre-check before migration `005`:** Before applying `005_unique_submission_id.sql` in production, inspect for pre-existing duplicate non-NULL `submission_id` rows with a read-only query:
  ```sql
  SELECT submission_id, COUNT(*) AS n
  FROM leads
  WHERE submission_id IS NOT NULL
  GROUP BY submission_id
  HAVING COUNT(*) > 1;
  ```
  If duplicates exist, `CREATE UNIQUE INDEX` will fail and `migrate()` will roll back cleanly without modifying data. **Do not automatically delete existing lead records**; decide explicitly how to deduplicate or clear duplicate `submission_id` values before re-running migration `005`.
- **`notes.body` compatibility fallback:** `GET /api/leads/:id` uses `COALESCE(notes.content, notes.body) AS text` so legacy notes render safely even before migration `004` completes or if any legacy writer inserts only `body`. Update this query back to `notes.content` before a future migration drops the `notes.body` column.
