ALTER TABLE favorite_channels ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE favorite_channels ADD COLUMN parent_category_id INTEGER NOT NULL DEFAULT 0;
