// D1 (SQLite) schema for tally on ChatGPT Sites.
//
// Mirrors the former PostgreSQL schema (backend/alembic, revision 0006) so that
// existing rows — UUIDs, scrypt password hashes, MCP capability hashes — can be
// moved over unchanged. Conventions:
//   * UUIDs are TEXT.
//   * Money is stored as INTEGER minor units (1/100) in *_cents columns so that
//     sums stay exact (PostgreSQL used NUMERIC(18,2)).
//   * Timestamps are UTC ISO-8601 TEXT with fixed width
//     (YYYY-MM-DDTHH:MM:SS.ffffffZ), so string comparison equals time order.
//   * Calendar dates are TEXT (YYYY-MM-DD). Booleans are INTEGER 0/1.
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const timestamps = {
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
};

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    passwordHash: text("password_hash"),
    role: text("role", { enum: ["admin", "user"] }).notNull().default("user"),
    isActive: integer("is_active").notNull().default(1),
    timezone: text("timezone").notNull().default("Asia/Tokyo"),
    currency: text("currency").notNull().default("JPY"),
    // Sites "Sign in with ChatGPT" user id linked to this account; lets the
    // ChatGPT plugin (fixed /mcp endpoint) act as this user.
    chatgptUserId: text("chatgpt_user_id"),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_users_email").on(t.email),
    uniqueIndex("uq_users_chatgpt_user_id").on(t.chatgptUserId),
    index("ix_users_role").on(t.role),
    index("ix_users_is_active").on(t.isActive),
  ],
);

export const userSessions = sqliteTable(
  "user_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    lastUsedAt: text("last_used_at").notNull(),
    revokedAt: text("revoked_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("uq_user_sessions_token_hash").on(t.tokenHash), index("ix_user_sessions_user_id").on(t.userId)],
);

export const passwordResetTokens = sqliteTable(
  "password_reset_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("uq_password_reset_tokens_token_hash").on(t.tokenHash), index("ix_password_reset_tokens_user_id").on(t.userId)],
);

export const apiTokens = sqliteTable(
  "api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    lastUsedAt: text("last_used_at"),
    expiresAt: text("expires_at"),
    revokedAt: text("revoked_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("uq_api_tokens_token_hash").on(t.tokenHash), index("ix_api_tokens_user_id").on(t.userId)],
);

export const mcpConnections = sqliteTable(
  "mcp_connections",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    secretHash: text("secret_hash").notNull(),
    secretPrefix: text("secret_prefix").notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("uq_mcp_connections_secret_hash").on(t.secretHash), index("ix_mcp_connections_user_id").on(t.userId)],
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    name: text("name").notNull(),
    accountType: text("account_type", { enum: ["bank", "cash", "wallet", "investment", "credit", "other"] }).notNull(),
    institutionName: text("institution_name"),
    initialBalanceCents: integer("initial_balance_cents").notNull().default(0),
    currency: text("currency").notNull().default("JPY"),
    description: text("description"),
    isArchived: integer("is_archived").notNull().default(0),
    creditClosingDay: integer("credit_closing_day"),
    creditPaymentDay: integer("credit_payment_day"),
    creditPaymentMonthOffset: integer("credit_payment_month_offset"),
    creditPaymentAccountId: text("credit_payment_account_id"),
    ...timestamps,
  },
  (t) => [index("ix_accounts_user_id").on(t.userId), index("ix_accounts_is_archived").on(t.isArchived)],
);

export const categories = sqliteTable(
  "categories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    name: text("name").notNull(),
    type: text("type", { enum: ["income", "expense"] }).notNull(),
    icon: text("icon"),
    color: text("color"),
    ...timestamps,
  },
  (t) => [uniqueIndex("uq_categories_user_id").on(t.userId, t.name, t.type), index("ix_categories_user_id").on(t.userId)],
);

export const creditSettlements = sqliteTable(
  "credit_settlements",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    creditAccountId: text("credit_account_id").notNull().references(() => accounts.id),
    paymentAccountId: text("payment_account_id").notNull().references(() => accounts.id),
    periodKey: text("period_key").notNull(),
    amountCents: integer("amount_cents").notNull(),
    transferGroupId: text("transfer_group_id"),
    settledOn: text("settled_on").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_credit_settlements_credit_account_id").on(t.creditAccountId, t.periodKey),
    index("ix_credit_settlements_user_id").on(t.userId),
    index("ix_credit_settlements_transfer_group_id").on(t.transferGroupId),
  ],
);

export const accountValuations = sqliteTable(
  "account_valuations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    valuedOn: text("valued_on").notNull(),
    amountCents: integer("amount_cents").notNull(),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_account_valuations_account_id").on(t.accountId, t.valuedOn),
    index("ix_account_valuations_user_id").on(t.userId),
    index("ix_account_valuations_valued_on").on(t.valuedOn),
  ],
);

export const recurringTransactions = sqliteTable(
  "recurring_transactions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    accountId: text("account_id").notNull().references(() => accounts.id),
    categoryId: text("category_id").references(() => categories.id),
    type: text("type", { enum: ["income", "expense", "transfer"] }).notNull(),
    amountCents: integer("amount_cents").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    journalTemplate: text("journal_template"),
    frequency: text("frequency", { enum: ["monthly", "yearly"] }).notNull(),
    startDate: text("start_date").notNull(),
    endDate: text("end_date"),
    executionDay: integer("execution_day").notNull(),
    nextExecutionDate: text("next_execution_date").notNull(),
    enabled: integer("enabled").notNull().default(1),
    ...timestamps,
  },
  (t) => [
    index("ix_recurring_transactions_user_id").on(t.userId),
    index("ix_recurring_transactions_next_execution_date").on(t.nextExecutionDate),
    index("ix_recurring_transactions_enabled").on(t.enabled),
  ],
);

export const transactions = sqliteTable(
  "transactions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull().references(() => users.id),
    accountId: text("account_id").notNull().references(() => accounts.id),
    categoryId: text("category_id").references(() => categories.id),
    type: text("type", { enum: ["income", "expense", "transfer"] }).notNull(),
    amountCents: integer("amount_cents").notNull(),
    occurredAt: text("occurred_at").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    journal: text("journal"),
    transferGroupId: text("transfer_group_id"),
    transferDirection: text("transfer_direction", { enum: ["debit", "credit"] }),
    recurringTransactionId: text("recurring_transaction_id").references(() => recurringTransactions.id),
    recurringPeriodKey: text("recurring_period_key"),
    creditSettlementId: text("credit_settlement_id").references(() => creditSettlements.id),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("uq_transactions_recurring_transaction_id").on(t.recurringTransactionId, t.recurringPeriodKey),
    index("ix_transactions_user_id").on(t.userId),
    index("ix_transactions_account_id").on(t.accountId),
    index("ix_transactions_category_id").on(t.categoryId),
    index("ix_transactions_type").on(t.type),
    index("ix_transactions_occurred_at").on(t.occurredAt),
    index("ix_transactions_user_occurred").on(t.userId, t.occurredAt),
    index("ix_transactions_transfer_group_id").on(t.transferGroupId),
    index("ix_transactions_credit_settlement_id").on(t.creditSettlementId),
  ],
);

// Small key/value store for platform bookkeeping (e.g. last automatic run).
export const appMeta = sqliteTable("app_meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`CURRENT_TIMESTAMP`),
});
