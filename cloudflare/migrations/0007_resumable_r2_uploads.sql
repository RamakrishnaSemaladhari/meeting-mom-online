ALTER TABLE upload_intents ADD COLUMN multipart_upload_id TEXT;
ALTER TABLE upload_intents ADD COLUMN multipart_parts_json TEXT NOT NULL DEFAULT '[]';
