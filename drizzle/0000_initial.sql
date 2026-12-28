CREATE TABLE `account_valuations` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`valued_on` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_account_valuations_account_id` ON `account_valuations` (`account_id`,`valued_on`);--> statement-breakpoint
CREATE INDEX `ix_account_valuations_user_id` ON `account_valuations` (`user_id`);--> statement-breakpoint
CREATE INDEX `ix_account_valuations_valued_on` ON `account_valuations` (`valued_on`);--> statement-breakpoint
CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`account_type` text NOT NULL,
	`institution_name` text,
	`initial_balance_cents` integer DEFAULT 0 NOT NULL,
	`currency` text DEFAULT 'JPY' NOT NULL,
	`description` text,
	`is_archived` integer DEFAULT 0 NOT NULL,
	`credit_closing_day` integer,
	`credit_payment_day` integer,
	`credit_payment_month_offset` integer,
	`credit_payment_account_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_accounts_user_id` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE INDEX `ix_accounts_is_archived` ON `accounts` (`is_archived`);--> statement-breakpoint
CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`token_hash` text NOT NULL,
	`token_prefix` text NOT NULL,
	`last_used_at` text,
	`expires_at` text,
	`revoked_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_api_tokens_token_hash` ON `api_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `ix_api_tokens_user_id` ON `api_tokens` (`user_id`);--> statement-breakpoint
CREATE TABLE `app_meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE TABLE `categories` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`icon` text,
	`color` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_categories_user_id` ON `categories` (`user_id`,`name`,`type`);--> statement-breakpoint
CREATE INDEX `ix_categories_user_id` ON `categories` (`user_id`);--> statement-breakpoint
CREATE TABLE `credit_settlements` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credit_account_id` text NOT NULL,
	`payment_account_id` text NOT NULL,
	`period_key` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`transfer_group_id` text,
	`settled_on` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`credit_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_credit_settlements_credit_account_id` ON `credit_settlements` (`credit_account_id`,`period_key`);--> statement-breakpoint
CREATE INDEX `ix_credit_settlements_user_id` ON `credit_settlements` (`user_id`);--> statement-breakpoint
CREATE INDEX `ix_credit_settlements_transfer_group_id` ON `credit_settlements` (`transfer_group_id`);--> statement-breakpoint
CREATE TABLE `mcp_connections` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`secret_hash` text NOT NULL,
	`secret_prefix` text NOT NULL,
	`last_used_at` text,
	`revoked_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_mcp_connections_secret_hash` ON `mcp_connections` (`secret_hash`);--> statement-breakpoint
CREATE INDEX `ix_mcp_connections_user_id` ON `mcp_connections` (`user_id`);--> statement-breakpoint
CREATE TABLE `password_reset_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` text NOT NULL,
	`used_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_password_reset_tokens_token_hash` ON `password_reset_tokens` (`token_hash`);--> statement-breakpoint
CREATE INDEX `ix_password_reset_tokens_user_id` ON `password_reset_tokens` (`user_id`);--> statement-breakpoint
CREATE TABLE `recurring_transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`category_id` text,
	`type` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`journal_template` text,
	`frequency` text NOT NULL,
	`start_date` text NOT NULL,
	`end_date` text,
	`execution_day` integer NOT NULL,
	`next_execution_date` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_recurring_transactions_user_id` ON `recurring_transactions` (`user_id`);--> statement-breakpoint
CREATE INDEX `ix_recurring_transactions_next_execution_date` ON `recurring_transactions` (`next_execution_date`);--> statement-breakpoint
CREATE INDEX `ix_recurring_transactions_enabled` ON `recurring_transactions` (`enabled`);--> statement-breakpoint
CREATE TABLE `transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`category_id` text,
	`type` text NOT NULL,
	`amount_cents` integer NOT NULL,
	`occurred_at` text NOT NULL,
	`title` text NOT NULL,
	`description` text,
	`journal` text,
	`transfer_group_id` text,
	`transfer_direction` text,
	`recurring_transaction_id` text,
	`recurring_period_key` text,
	`credit_settlement_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`recurring_transaction_id`) REFERENCES `recurring_transactions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`credit_settlement_id`) REFERENCES `credit_settlements`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_transactions_recurring_transaction_id` ON `transactions` (`recurring_transaction_id`,`recurring_period_key`);--> statement-breakpoint
CREATE INDEX `ix_transactions_user_id` ON `transactions` (`user_id`);--> statement-breakpoint
CREATE INDEX `ix_transactions_account_id` ON `transactions` (`account_id`);--> statement-breakpoint
CREATE INDEX `ix_transactions_category_id` ON `transactions` (`category_id`);--> statement-breakpoint
CREATE INDEX `ix_transactions_type` ON `transactions` (`type`);--> statement-breakpoint
CREATE INDEX `ix_transactions_occurred_at` ON `transactions` (`occurred_at`);--> statement-breakpoint
CREATE INDEX `ix_transactions_user_occurred` ON `transactions` (`user_id`,`occurred_at`);--> statement-breakpoint
CREATE INDEX `ix_transactions_transfer_group_id` ON `transactions` (`transfer_group_id`);--> statement-breakpoint
CREATE INDEX `ix_transactions_credit_settlement_id` ON `transactions` (`credit_settlement_id`);--> statement-breakpoint
CREATE TABLE `user_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token_hash` text NOT NULL,
	`expires_at` text NOT NULL,
	`last_used_at` text NOT NULL,
	`revoked_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_user_sessions_token_hash` ON `user_sessions` (`token_hash`);--> statement-breakpoint
CREATE INDEX `ix_user_sessions_user_id` ON `user_sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`password_hash` text,
	`role` text DEFAULT 'user' NOT NULL,
	`is_active` integer DEFAULT 1 NOT NULL,
	`timezone` text DEFAULT 'Asia/Tokyo' NOT NULL,
	`currency` text DEFAULT 'JPY' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_users_email` ON `users` (`email`);--> statement-breakpoint
CREATE INDEX `ix_users_role` ON `users` (`role`);--> statement-breakpoint
CREATE INDEX `ix_users_is_active` ON `users` (`is_active`);