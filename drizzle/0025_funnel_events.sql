CREATE TABLE `funnel_events` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer DEFAULT (unixepoch()) NOT NULL,
	`user_id` text,
	`step` text NOT NULL,
	`target` text,
	`detail` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `funnel_events_at_idx` ON `funnel_events` (`at`);--> statement-breakpoint
CREATE INDEX `funnel_events_user_idx` ON `funnel_events` (`user_id`,`at`);