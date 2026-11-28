ALTER TABLE `database_standbys` ADD `auto_failover` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `database_standbys` ADD `failover_reason` text;