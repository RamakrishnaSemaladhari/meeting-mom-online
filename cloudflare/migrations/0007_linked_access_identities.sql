-- Multiple verified Cloudflare Access identities may be linked to one application user.
-- Linking is permitted only after a fresh, valid Access assertion is presented while the
-- existing application session is authenticated. The Access application policy remains authoritative.
CREATE TABLE IF NOT EXISTS app_user_identities (
  identity_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES app_users(user_id)
);
CREATE INDEX IF NOT EXISTS app_user_identities_user ON app_user_identities(user_id);
CREATE INDEX IF NOT EXISTS app_user_identities_email ON app_user_identities(email);
INSERT OR IGNORE INTO app_user_identities(identity_hash,user_id,email,display_name,created_at,last_seen_at,is_primary)
SELECT access_subject_hash,user_id,email,display_name,created_at,last_login_at,1 FROM app_users;
