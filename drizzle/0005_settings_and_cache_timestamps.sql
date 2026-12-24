ALTER TABLE programs ADD COLUMN created_at integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE programs ADD COLUMN last_used_at integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE programs SET created_at = updated_at, last_used_at = updated_at;
--> statement-breakpoint
CREATE TABLE settings (
  key text PRIMARY KEY NOT NULL,
  value text NOT NULL
);
