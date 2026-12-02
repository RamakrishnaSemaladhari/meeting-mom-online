-- Provider-authorised calendar sources. Tokens are encrypted by the Worker before persistence.
CREATE TABLE IF NOT EXISTS calendar_connections (
  connection_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft','caldav')),
  provider_account_id TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL CHECK(classification IN ('official','personal')),
  status TEXT NOT NULL DEFAULT 'connected' CHECK(status IN ('connected','reauthorization_required','disconnected','error')),
  access_token_ciphertext TEXT NOT NULL,
  access_token_iv TEXT NOT NULL,
  refresh_token_ciphertext TEXT,
  refresh_token_iv TEXT,
  token_expires_at INTEGER,
  scopes TEXT NOT NULL DEFAULT '',
  sync_token TEXT,
  last_synced_at INTEGER,
  last_sync_error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(owner_user_id) REFERENCES app_users(user_id)
);
CREATE INDEX IF NOT EXISTS calendar_connections_owner ON calendar_connections(owner_user_id,status);
CREATE UNIQUE INDEX IF NOT EXISTS calendar_connections_provider_account ON calendar_connections(owner_user_id,provider,provider_account_id);
CREATE TABLE IF NOT EXISTS calendar_oauth_states (
  state_hash TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('google','microsoft')),
  email_hint TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  classification TEXT NOT NULL CHECK(classification IN ('official','personal')),
  code_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(owner_user_id) REFERENCES app_users(user_id)
);
CREATE INDEX IF NOT EXISTS calendar_oauth_states_expiry ON calendar_oauth_states(expires_at);
