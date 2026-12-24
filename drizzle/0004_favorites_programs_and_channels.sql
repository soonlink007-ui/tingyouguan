ALTER TABLE programs ADD COLUMN author_id text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE programs ADD COLUMN published integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE favorite_programs (
  video_id text PRIMARY KEY NOT NULL,
  title text NOT NULL,
  author text DEFAULT '' NOT NULL,
  author_id text DEFAULT '' NOT NULL,
  duration_sec integer DEFAULT 0 NOT NULL,
  published integer DEFAULT 0 NOT NULL,
  added_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE favorite_channels (
  channel_id text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  avatar_blob_key text DEFAULT '' NOT NULL,
  added_at integer NOT NULL
);
