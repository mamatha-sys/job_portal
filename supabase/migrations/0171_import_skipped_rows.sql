-- The rows an import did NOT save (2026-12-19): until now only the count was kept ("6,097 skipped") and nobody could see who or why.
-- Kept here as a list: [{ line, name, reason, raw: [first cells of the row] }], at most 5000 rows per upload.
alter table candidate_imports add column if not exists skipped_rows jsonb;
