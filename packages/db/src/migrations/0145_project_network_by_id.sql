-- F2504. False here on purpose, unlike the default in schema.ts: projects made before this keep the bridge
-- their containers are on (`nd-proj-<slug>`), and the panel writes true for every project it makes. One
-- statement, so a replay changes no row.
ALTER TABLE `projects` ADD `network_by_id` integer DEFAULT false NOT NULL;
