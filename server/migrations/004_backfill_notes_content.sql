-- Backfill notes.content for rows left NULL by 003_notes_content.sql.
UPDATE notes SET content = body WHERE content IS NULL;
