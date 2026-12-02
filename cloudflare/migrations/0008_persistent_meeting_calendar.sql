-- Durable cross-device calendar and meeting lifecycle records.
CREATE TABLE IF NOT EXISTS meeting_calendar_events (
  event_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'Manual',
  meeting_type TEXT NOT NULL DEFAULT 'General Discussion',
  classification TEXT NOT NULL DEFAULT 'personal',
  status TEXT NOT NULL DEFAULT 'SCHEDULED',
  stage TEXT NOT NULL DEFAULT 'SCHEDULED',
  progress_percent INTEGER,
  message TEXT NOT NULL DEFAULT '',
  stage_history_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(event_id, owner_user_id),
  FOREIGN KEY(owner_user_id) REFERENCES app_users(user_id)
);
CREATE INDEX IF NOT EXISTS meeting_calendar_events_owner_start ON meeting_calendar_events(owner_user_id,start_at);
