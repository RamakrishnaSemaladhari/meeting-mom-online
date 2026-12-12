CREATE TABLE IF NOT EXISTS share_links (
 token_hash TEXT PRIMARY KEY,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 max_upload_bytes INTEGER NOT NULL,
 max_uses INTEGER NOT NULL DEFAULT 1,
 used_count INTEGER NOT NULL DEFAULT 0,
 disabled INTEGER NOT NULL DEFAULT 0,
 title TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS share_links_expiry ON share_links(expires_at);
CREATE TABLE IF NOT EXISTS upload_intents (
 id TEXT PRIMARY KEY,
 token_hash TEXT NOT NULL UNIQUE,
 meeting_id TEXT NOT NULL UNIQUE,
 object_key TEXT NOT NULL,
 prefix TEXT NOT NULL,
 file_name TEXT NOT NULL,
 mime_type TEXT NOT NULL,
 size_bytes INTEGER NOT NULL,
 metadata_json TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 state TEXT NOT NULL,
 multipart_upload_id TEXT,
 multipart_parts_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS upload_intents_state ON upload_intents(state, created_at);
