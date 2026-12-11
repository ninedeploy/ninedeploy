ALTER TABLE `domains` ADD `forward_auth` text;--> statement-breakpoint
-- S5: carry every panel sign-in row onto the domain it names. The row stays
-- readable for one release (lib/forwardAuth.ts reads the column first), and a
-- value that does not parse still refuses visitors, as before.
UPDATE `domains`
SET `forward_auth` = (SELECT `value` FROM `settings` WHERE `settings`.`key` = 'forward_auth:' || `domains`.`id`)
WHERE EXISTS (SELECT 1 FROM `settings` WHERE `settings`.`key` = 'forward_auth:' || `domains`.`id`);
