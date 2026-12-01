-- Idempotent uniqueness for processor artifact indexing.
CREATE UNIQUE INDEX IF NOT EXISTS meeting_artifacts_object_key_unique
  ON meeting_artifacts(object_key) WHERE object_key IS NOT NULL;
