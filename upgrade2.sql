-- Run once on an existing database (adds events/projects posts and uploaded photos).
CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY AUTOINCREMENT, cat TEXT NOT NULL, title TEXT NOT NULL, body TEXT, event_date TEXT, link TEXT, photo_id INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS photos (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_posts_cat ON posts(cat, id);
CREATE INDEX IF NOT EXISTS idx_photos_scope ON photos(scope);
