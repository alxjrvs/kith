CREATE TABLE `page_views` (
	`day` text NOT NULL,
	`target` text NOT NULL,
	`signed_in` integer NOT NULL,
	`n` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`day`, `target`, `signed_in`)
);
