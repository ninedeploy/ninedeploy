CREATE TABLE `database_standbys` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`database_id` integer NOT NULL,
	`container_name` text NOT NULL,
	`volume_name` text NOT NULL,
	`base_backup` text NOT NULL,
	`status` text DEFAULT 'building' NOT NULL,
	`phase` text,
	`previous_volume` text,
	`replay_lsn` text,
	`lag_bytes` integer,
	`measured_at` integer,
	`handover` text,
	`error` text,
	`created_by_user_id` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	`ready_at` integer,
	`promoted_at` integer,
	`finalized_at` integer,
	FOREIGN KEY (`database_id`) REFERENCES `databases`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `database_standbys_database_created_idx` ON `database_standbys` (`database_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `database_standbys_status_idx` ON `database_standbys` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `database_standbys_live_idx` ON `database_standbys` (`database_id`) WHERE "database_standbys"."status" in ('building', 'ready', 'promoting');--> statement-breakpoint
ALTER TABLE `databases` ADD `pitr_archive_volume` text;