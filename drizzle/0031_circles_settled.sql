-- Phase 9's last slice. Every insert in src/ now names its circle, so the
-- rows made before that, or by a Worker still running the code from before,
-- are given the first circle once more.
UPDATE `campaigns` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `games` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `game_days` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
UPDATE `date_polls` SET `circle_id` = 'kith' WHERE `circle_id` IS NULL;--> statement-breakpoint
-- The first circle's settings, copied out of `settings` by 0029 and read from
-- there since. A row still here is one the old Worker wrote in the deploy
-- window and the newer word, so it is copied over first, then the global
-- rows go. Only the Kith calendar's two keys (and smoke tallies) stay. The
-- server's id needs no copy: 0027 and 0029 put it on the circle, and an
-- organiser who has since cleared it there must not get it back.
INSERT INTO `circle_settings` (`circle_id`, `key`, `value`, `updated_at`)
SELECT 'kith', `key`, `value`, `updated_at` FROM `settings`
WHERE `key` IN (
    'discord.scheduling_channel_id', 'discord.staging_channel_id', 'discord.approvals_channel_id',
    'discord.admin_user_id', 'discord.invite_channel_id', 'timezone', 'horizon.sessions',
    'attendance.lead_days', 'attendance.day_of_hour', 'discord.organiser_role_id',
    'jeopardy.lead_hours', 'reminder.steps_hours', 'poll.window_hours', 'gameday.lock_lead_hours'
)
ON CONFLICT (`circle_id`, `key`) DO UPDATE SET `value` = excluded.`value`, `updated_at` = excluded.`updated_at`
WHERE excluded.`updated_at` > `circle_settings`.`updated_at`;--> statement-breakpoint
DELETE FROM `settings` WHERE `key` IN (
    'discord.guild_id',
    'discord.scheduling_channel_id', 'discord.staging_channel_id', 'discord.approvals_channel_id',
    'discord.admin_user_id', 'discord.invite_channel_id', 'timezone', 'horizon.sessions',
    'attendance.lead_days', 'attendance.day_of_hour', 'discord.organiser_role_id',
    'jeopardy.lead_hours', 'reminder.steps_hours', 'poll.window_hours', 'gameday.lock_lead_hours'
);
