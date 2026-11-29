ALTER TABLE `database_standbys` ADD `gone_after_ms` integer DEFAULT 120000 NOT NULL;--> statement-breakpoint
ALTER TABLE `database_standbys` ADD `silent_after_ms` integer DEFAULT 600000 NOT NULL;--> statement-breakpoint
ALTER TABLE `database_standbys` ADD `pause_after` integer DEFAULT 3 NOT NULL;