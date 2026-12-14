ALTER TABLE `workspaces` ADD `max_services` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `max_databases` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `max_concurrent_deploys` integer DEFAULT 0 NOT NULL;