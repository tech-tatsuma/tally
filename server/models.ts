// Row types (D1) and API serializers matching the former Pydantic response models.
import { formatCents } from "./core";

export type AccountType = "bank" | "cash" | "wallet" | "investment" | "credit" | "other";
export type TransactionType = "income" | "expense" | "transfer";
export type CategoryType = "income" | "expense";
export type Frequency = "monthly" | "yearly";
export type UserRole = "admin" | "user";

export const ACCOUNT_TYPES = ["bank", "cash", "wallet", "investment", "credit", "other"] as const;
export const TRANSACTION_TYPES = ["income", "expense", "transfer"] as const;
export const CATEGORY_TYPES = ["income", "expense"] as const;
export const FREQUENCIES = ["monthly", "yearly"] as const;
export const USER_ROLES = ["admin", "user"] as const;

export type UserRow = {
  id: string; name: string; email: string; password_hash: string | null; role: UserRole; is_active: number;
  timezone: string; currency: string; chatgpt_user_id?: string | null; created_at: string; updated_at: string;
};

export type AccountRow = {
  id: string; user_id: string; name: string; account_type: AccountType; institution_name: string | null;
  initial_balance_cents: number; currency: string; description: string | null; is_archived: number;
  credit_closing_day: number | null; credit_payment_day: number | null; credit_payment_month_offset: number | null;
  credit_payment_account_id: string | null; created_at: string; updated_at: string;
};

export type CategoryRow = {
  id: string; user_id: string; name: string; type: CategoryType; icon: string | null; color: string | null;
  created_at: string; updated_at: string;
};

export type TransactionRow = {
  id: string; user_id: string; account_id: string; category_id: string | null; type: TransactionType; amount_cents: number;
  occurred_at: string; title: string; description: string | null; journal: string | null; transfer_group_id: string | null;
  transfer_direction: "debit" | "credit" | null; recurring_transaction_id: string | null; recurring_period_key: string | null;
  credit_settlement_id: string | null; created_at: string; updated_at: string;
};

export type RecurringRow = {
  id: string; user_id: string; account_id: string; category_id: string | null; type: TransactionType; amount_cents: number;
  title: string; description: string | null; journal_template: string | null; frequency: Frequency; start_date: string;
  end_date: string | null; execution_day: number; next_execution_date: string; enabled: number; created_at: string; updated_at: string;
};

export type CreditSettlementRow = {
  id: string; user_id: string; credit_account_id: string; payment_account_id: string; period_key: string; amount_cents: number;
  transfer_group_id: string | null; settled_on: string; created_at: string; updated_at: string;
};

export type ValuationRow = {
  id: string; user_id: string; account_id: string; valued_on: string; amount_cents: number; created_at: string; updated_at: string;
};

export type ApiTokenRow = {
  id: string; user_id: string; name: string; token_hash: string; token_prefix: string; last_used_at: string | null;
  expires_at: string | null; revoked_at: string | null; created_at: string; updated_at: string;
};

export type McpConnectionRow = {
  id: string; user_id: string; secret_hash: string; secret_prefix: string; last_used_at: string | null; revoked_at: string | null;
  created_at: string; updated_at: string;
};

export const userRead = (u: UserRow) => ({
  id: u.id, name: u.name, email: u.email, role: u.role, is_active: !!u.is_active, timezone: u.timezone, currency: u.currency,
  created_at: u.created_at,
});

export const accountRead = (a: AccountRow, balanceCents: number) => ({
  id: a.id, name: a.name, account_type: a.account_type, institution_name: a.institution_name,
  initial_balance: formatCents(a.initial_balance_cents), current_balance: formatCents(balanceCents), currency: a.currency,
  description: a.description, is_archived: !!a.is_archived, credit_closing_day: a.credit_closing_day,
  credit_payment_day: a.credit_payment_day, credit_payment_month_offset: a.credit_payment_month_offset,
  credit_payment_account_id: a.credit_payment_account_id,
});

export const categoryRead = (c: CategoryRow) => ({ id: c.id, name: c.name, type: c.type, icon: c.icon, color: c.color });

export const transactionRead = (t: TransactionRow) => ({
  id: t.id, account_id: t.account_id, category_id: t.category_id, type: t.type, amount: formatCents(t.amount_cents),
  occurred_at: t.occurred_at, title: t.title, description: t.description, journal: t.journal,
  transfer_group_id: t.transfer_group_id, transfer_direction: t.transfer_direction, credit_settlement_id: t.credit_settlement_id,
});

export const recurringRead = (r: RecurringRow) => ({
  id: r.id, account_id: r.account_id, category_id: r.category_id, type: r.type, amount: formatCents(r.amount_cents),
  title: r.title, description: r.description, journal_template: r.journal_template, frequency: r.frequency,
  start_date: r.start_date, end_date: r.end_date, execution_day: r.execution_day, next_execution_date: r.next_execution_date,
  enabled: !!r.enabled,
});

export const creditSettlementRead = (s: CreditSettlementRow) => ({
  id: s.id, credit_account_id: s.credit_account_id, payment_account_id: s.payment_account_id, period_key: s.period_key,
  amount: formatCents(s.amount_cents), transfer_group_id: s.transfer_group_id, settled_on: s.settled_on,
});

export const valuationRead = (v: ValuationRow) => ({
  id: v.id, account_id: v.account_id, valued_on: v.valued_on, amount: formatCents(v.amount_cents),
});

export const apiTokenRead = (t: ApiTokenRow) => ({
  id: t.id, name: t.name, token_prefix: t.token_prefix, last_used_at: t.last_used_at, expires_at: t.expires_at, created_at: t.created_at,
});

export const mcpConnectionRead = (m: McpConnectionRow) => ({
  id: m.id, secret_prefix: m.secret_prefix, last_used_at: m.last_used_at, created_at: m.created_at,
});
