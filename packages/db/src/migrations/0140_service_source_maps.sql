CREATE TABLE `service_source_maps` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`service_id` integer NOT NULL,
	`release` text NOT NULL,
	`url` text NOT NULL,
	`map_encrypted` text NOT NULL,
	`size` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`service_id`) REFERENCES `services`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `service_source_maps_release_url_idx` ON `service_source_maps` (`service_id`,`release`,`url`);--> statement-breakpoint
CREATE INDEX `service_source_maps_release_idx` ON `service_source_maps` (`service_id`,`release`);