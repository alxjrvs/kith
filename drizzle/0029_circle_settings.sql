CREATE TABLE `circle_settings` (
	`circle_id` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	PRIMARY KEY(`circle_id`, `key`),
	FOREIGN KEY (`circle_id`) REFERENCES `circles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- The first circle takes over every setting that is a server's rather than
-- Kith's own. The global rows stay behind, unread, until p9/6 removes them, so
-- a Worker still running the code from before this migration keeps working for
-- the minute until the new one is live.
INSERT OR IGNORE INTO `circles` (`id`, `name`, `slug`) VALUES ('kith', 'Kith.town', 'kith');--> statement-breakpoint
INSERT OR IGNORE INTO `circle_settings` (`circle_id`, `key`, `value`, `updated_at`)
SELECT 'kith', `key`, `value`, `updated_at` FROM `settings`
WHERE `key` IN (
    'discord.scheduling_channel_id', 'discord.staging_channel_id', 'discord.approvals_channel_id',
    'discord.admin_user_id', 'discord.invite_channel_id', 'timezone', 'horizon.sessions',
    'attendance.lead_days', 'attendance.day_of_hour', 'discord.organiser_role_id',
    'jeopardy.lead_hours', 'reminder.steps_hours', 'poll.window_hours', 'gameday.lock_lead_hours'
  );--> statement-breakpoint
-- The server and owner again, in case either setting changed after 0027 ran.
UPDATE `circles` SET
  `guild_id` = COALESCE((SELECT json_extract(`value`, '$') FROM `settings` WHERE `key` = 'discord.guild_id'), `guild_id`),
  `owner_user_id` = COALESCE((SELECT json_extract(`value`, '$') FROM `settings` WHERE `key` = 'discord.admin_user_id'), `owner_user_id`)
WHERE `id` = 'kith';
