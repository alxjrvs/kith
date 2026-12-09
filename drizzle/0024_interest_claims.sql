CREATE TABLE `interest_claims` (
	`id` text PRIMARY KEY NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`username` text NOT NULL,
	`confirmed_by` text,
	`confirmed_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`confirmed_by`) REFERENCES `users`(`discord_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `interest_claims_once` ON `interest_claims` (`target_type`,`target_id`,`username`);--> statement-breakpoint
CREATE INDEX `interest_claims_username_idx` ON `interest_claims` (`username`);