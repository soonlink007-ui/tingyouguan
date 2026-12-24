CREATE TABLE categories (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  name text NOT NULL,
  created_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE favorite_programs ADD COLUMN category_id integer DEFAULT 0 NOT NULL;
