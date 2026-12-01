-- Conservative D1 write reservation ledger; pending estimates are never silently released.
CREATE TABLE IF NOT EXISTS quota_d1_reservations (
  reservation_id TEXT PRIMARY KEY,
  reserved_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved'
);
CREATE INDEX IF NOT EXISTS quota_d1_reservations_state ON quota_d1_reservations(state,created_at);
