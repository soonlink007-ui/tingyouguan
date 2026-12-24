CREATE TABLE `local_stored_programs` (
	`video_id` text PRIMARY KEY NOT NULL,
	`title` text DEFAULT '' NOT NULL,
	`author` text DEFAULT '' NOT NULL,
	`author_id` text DEFAULT '' NOT NULL,
	`duration_sec` integer DEFAULT 0 NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`stored_at` integer NOT NULL
);
