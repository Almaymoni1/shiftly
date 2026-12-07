-- 0008 Tell the user why a batch failed (shown in the preview, in Arabic and English).
ALTER TABLE import_batches ADD COLUMN failure_reason text
  CHECK (failure_reason IN ('too_many_rows', 'file_unreadable', 'no_header', 'internal_error'));
