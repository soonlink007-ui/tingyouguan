CREATE TABLE play_history (
  video_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  author_id TEXT NOT NULL DEFAULT '',
  duration_sec INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 0,
  played_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT OR IGNORE INTO play_history (video_id, title, author, author_id, duration_sec, published, played_at)
SELECT
  j.video_id,
  COALESCE(
    NULLIF((SELECT p.title FROM programs p WHERE p.video_id = j.video_id), ''),
    NULLIF((SELECT f.title FROM favorite_programs f WHERE f.video_id = j.video_id), ''),
    (SELECT j2.title FROM download_jobs j2 WHERE j2.video_id = j.video_id AND j2.kind = 'playback' ORDER BY j2.created_at DESC, j2.id DESC LIMIT 1)
  ),
  COALESCE(
    NULLIF((SELECT p.author FROM programs p WHERE p.video_id = j.video_id), ''),
    (SELECT f.author FROM favorite_programs f WHERE f.video_id = j.video_id),
    ''
  ),
  COALESCE(
    NULLIF((SELECT p.author_id FROM programs p WHERE p.video_id = j.video_id), ''),
    (SELECT f.author_id FROM favorite_programs f WHERE f.video_id = j.video_id),
    ''
  ),
  COALESCE(
    NULLIF((SELECT p.duration_sec FROM programs p WHERE p.video_id = j.video_id), 0),
    (SELECT f.duration_sec FROM favorite_programs f WHERE f.video_id = j.video_id),
    0
  ),
  COALESCE(
    NULLIF((SELECT p.published FROM programs p WHERE p.video_id = j.video_id), 0),
    (SELECT f.published FROM favorite_programs f WHERE f.video_id = j.video_id),
    0
  ),
  MAX(j.created_at)
FROM download_jobs j
WHERE j.kind = 'playback'
  AND COALESCE(
    NULLIF((SELECT p.title FROM programs p WHERE p.video_id = j.video_id), ''),
    NULLIF((SELECT f.title FROM favorite_programs f WHERE f.video_id = j.video_id), ''),
    j.title
  ) <> ''
GROUP BY j.video_id;
