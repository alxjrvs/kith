CREATE TABLE `circles` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`owner_user_id` text,
	`guild_id` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `circles_slug_unique` ON `circles` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `circles_guild_id_unique` ON `circles` (`guild_id`);--> statement-breakpoint
-- The first circle is the group Kith was built for, named from the settings that
-- already said which server it runs in and who runs it. Either may be unset (a
-- fresh database, a test); the circle exists regardless, and setSetting keeps
-- both in step from here on (src/db/settings.ts).
INSERT INTO `circles` (`id`, `name`, `slug`, `owner_user_id`, `guild_id`)
SELECT 'kith', 'Kith.town', 'kith',
  (SELECT json_extract(`value`, '$') FROM `settings` WHERE `key` = 'discord.admin_user_id'),
  (SELECT json_extract(`value`, '$') FROM `settings` WHERE `key` = 'discord.guild_id');
