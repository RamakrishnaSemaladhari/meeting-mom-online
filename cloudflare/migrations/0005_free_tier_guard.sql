-- Strict fail-closed free-tier usage guard.
CREATE TABLE IF NOT EXISTS quota_counters (
  period_key TEXT NOT NULL,
  meter TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(period_key,meter)
);
CREATE TABLE IF NOT EXISTS quota_snapshots (
  resource TEXT PRIMARY KEY,
  observed_bytes INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  healthy INTEGER NOT NULL CHECK (healthy IN (0,1)),
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS quota_object_reservations (
  object_key TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL,
  reserved_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved'
);
CREATE INDEX IF NOT EXISTS quota_object_meeting ON quota_object_reservations(meeting_id);
