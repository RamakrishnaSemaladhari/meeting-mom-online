-- Meeting MoM V2 data portability and external continuity references.
-- Review and apply only after the tenant/auth migration is implemented.
-- This migration intentionally stores metadata and compact action snapshots, not external audio/transcripts.

ALTER TABLE share_links ADD COLUMN owner_user_id TEXT;
ALTER TABLE upload_intents ADD COLUMN owner_user_id TEXT;

CREATE TABLE IF NOT EXISTS meeting_records (
  meeting_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  meeting_date TEXT,
  created_at INTEGER NOT NULL,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('managed_r2','external_reference','legacy_drive')),
  storage_prefix TEXT,
  external_reference_id TEXT,
  continuity_snapshot_json TEXT NOT NULL DEFAULT '{}',
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS meeting_records_owner_date
  ON meeting_records(owner_user_id, meeting_date DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS meeting_artifacts (
  artifact_id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  artifact_kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size INTEGER,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('managed_r2','external_reference','legacy_drive')),
  object_key TEXT,
  external_url TEXT,
  external_file_id TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (meeting_id) REFERENCES meeting_records(meeting_id)
);
CREATE INDEX IF NOT EXISTS meeting_artifacts_owner_meeting
  ON meeting_artifacts(owner_user_id, meeting_id);

CREATE TABLE IF NOT EXISTS external_meeting_references (
  reference_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'user_supplied',
  external_url TEXT NOT NULL,
  external_file_id TEXT,
  display_name TEXT NOT NULL,
  mime_type TEXT,
  byte_size INTEGER,
  linked_meeting_id TEXT,
  continuity_snapshot_json TEXT NOT NULL DEFAULT '{}',
  last_verified_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (linked_meeting_id) REFERENCES meeting_records(meeting_id)
);
CREATE INDEX IF NOT EXISTS external_refs_owner
  ON external_meeting_references(owner_user_id, created_at DESC);

-- Only compact structured follow-up evidence is retained here.
-- Never put audio bytes, full transcripts, full MoM text or credentials in this column.
-- Application must enforce a 64 KiB maximum serialized payload before insert/update.
