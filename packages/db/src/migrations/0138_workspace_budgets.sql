ALTER TABLE `workspaces` ADD `max_cpu_milli` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `workspaces` ADD `max_memory_mb` integer DEFAULT 0 NOT NULL;