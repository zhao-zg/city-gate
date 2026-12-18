-- Per-session usage details: each day aggregate stores a JSON array.
ALTER TABLE daily_usage ADD COLUMN sessions_json TEXT NOT NULL DEFAULT '[]';
