ALTER TABLE `campaigns` ADD `circle_id` text REFERENCES circles(id);--> statement-breakpoint
ALTER TABLE `date_polls` ADD `circle_id` text REFERENCES circles(id);--> statement-breakpoint
ALTER TABLE `game_days` ADD `circle_id` text REFERENCES circles(id);--> statement-breakpoint
ALTER TABLE `games` ADD `circle_id` text REFERENCES circles(id);--> statement-breakpoint
-- Everything that exists today is the first circle's (migration 0027), made
-- again here in case it has gone missing since, so the UPDATEs can't fail.
INSERT OR IGNORE INTO `circles` (`id`, `name`, `slug`) VALUES ('kith', 'Kith.town', 'kith');--> statement-breakpoint
UPDATE `campaigns` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `date_polls` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `game_days` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `games` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;
