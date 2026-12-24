CREATE TABLE ai_recommendations (
  video_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL,
  seen_at INTEGER
);
