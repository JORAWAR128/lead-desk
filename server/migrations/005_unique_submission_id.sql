-- Prevent duplicate leads when the same submission_id is retried or sent concurrently.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads (submission_id)
WHERE submission_id IS NOT NULL;
