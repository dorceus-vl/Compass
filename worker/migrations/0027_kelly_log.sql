CREATE TABLE kelly_log (id TEXT PRIMARY KEY, at TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, undo TEXT, undone_at TEXT);
CREATE INDEX kelly_log_at ON kelly_log (at DESC);
