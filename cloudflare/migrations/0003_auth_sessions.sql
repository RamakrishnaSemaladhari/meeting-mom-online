-- Authentication and one-active-session tables.
-- Apply after cloudflare/migrations/0002_data_portability.sql.
CREATE TABLE IF NOT EXISTS app_users (
  user_id TEXT PRIMARY KEY,
  access_subject_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS app_users_email ON app_users(email);
CREATE TABLE IF NOT EXISTS app_sessions (
  user_id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES app_users(user_id)
);
