DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
DROP TABLE IF EXISTS entries;
--> statement-breakpoint
CREATE TABLE programs (
  video_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  duration_sec INTEGER NOT NULL,
  bitrate INTEGER NOT NULL,
  instance TEXT NOT NULL,
  stream_url TEXT NOT NULL,
  clen INTEGER NOT NULL,
  aot INTEGER NOT NULL,
  sfi INTEGER NOT NULL,
  channels INTEGER NOT NULL,
  segments_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE prepared_segments (
  video_id TEXT NOT NULL,
  segment_index INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (video_id, segment_index)
);
--> statement-breakpoint
CREATE TABLE recent_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  video_id TEXT NOT NULL,
  title TEXT NOT NULL,
  used_at INTEGER NOT NULL
);
