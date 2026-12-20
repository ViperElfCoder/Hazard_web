CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  role TEXT,
  name TEXT NOT NULL,
  contact TEXT NOT NULL,
  service TEXT,
  target_date TEXT,
  budget TEXT,
  currency TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  emailed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_created ON tickets(created_at);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  vid TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  country TEXT,
  device TEXT,
  referrer TEXT,
  max_scroll INTEGER NOT NULL DEFAULT 0,
  last_section TEXT,
  furthest INTEGER NOT NULL DEFAULT 0,
  active_secs INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_vid ON sessions(vid);
CREATE INDEX IF NOT EXISTS idx_sessions_seen ON sessions(last_seen);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sid TEXT NOT NULL,
  vid TEXT NOT NULL,
  name TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
CREATE INDEX IF NOT EXISTS idx_events_sid ON events(sid);
