ALTER TABLE programs ADD COLUMN cover_blob_key text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE programs ADD COLUMN storyboards_json text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE programs ADD COLUMN scheme integer DEFAULT 1 NOT NULL;
