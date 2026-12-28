// Request schemas — ports of backend/app/schemas/{common,auth}.py.
import { Row, Validator } from "./core";
import { ACCOUNT_TYPES, AccountType, CATEGORY_TYPES, CategoryType, FREQUENCIES, Frequency, TRANSACTION_TYPES, TransactionType, USER_ROLES, UserRole } from "./models";

/** Keep only keys the client sent (Pydantic exclude_unset), dropping undefined. */
function present<T extends Row>(v: Validator, values: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) (out as Row)[key] = value;
  }
  void v;
  return out;
}

// ---------------------------------------------------------------- accounts

export type AccountCreate = {
  name: string; account_type: AccountType; institution_name: string | null; initial_balance_cents: number; currency: string;
  description: string | null; credit_closing_day: number | null; credit_payment_day: number | null;
  credit_payment_month_offset: number | null; credit_payment_account_id: string | null;
};

export function parseAccountCreate(body: Row): AccountCreate {
  const v = new Validator(body);
  const data: AccountCreate = {
    name: v.str("name", { required: true, min: 1, max: 100 }) as string,
    account_type: (v.enumOf("account_type", ACCOUNT_TYPES) ?? "bank") as AccountType,
    institution_name: v.str("institution_name") ?? null,
    initial_balance_cents: v.money("initial_balance") ?? 0,
    currency: (v.str("currency", { min: 3, max: 3 }) ?? "JPY") as string,
    description: v.str("description") ?? null,
    credit_closing_day: v.int("credit_closing_day", { ge: 1, le: 31 }) ?? null,
    credit_payment_day: v.int("credit_payment_day", { ge: 1, le: 31 }) ?? null,
    credit_payment_month_offset: v.int("credit_payment_month_offset", { ge: 0, le: 2 }) ?? null,
    credit_payment_account_id: v.uuid("credit_payment_account_id") ?? null,
  };
  if (v.ok) {
    const autoPay = [data.credit_closing_day, data.credit_payment_day, data.credit_payment_account_id];
    const hasAutoPay = autoPay.some((x) => x !== null);
    if (data.account_type !== "credit") {
      if (hasAutoPay || data.credit_payment_month_offset !== null) v.modelError("credit closing/payment fields require account_type=credit");
    } else if (hasAutoPay && autoPay.some((x) => x === null)) {
      v.modelError("credit_closing_day, credit_payment_day and credit_payment_account_id must be set together");
    } else if (data.credit_payment_month_offset !== null && !hasAutoPay) {
      v.modelError("credit_payment_month_offset requires credit auto-pay settings");
    }
  }
  v.check();
  return data;
}

export type AccountUpdate = Partial<{
  name: string | null; account_type: AccountType | null; institution_name: string | null; description: string | null;
  credit_closing_day: number | null; credit_payment_day: number | null; credit_payment_month_offset: number | null;
  credit_payment_account_id: string | null;
}>;

export function parseAccountUpdate(body: Row): AccountUpdate {
  const v = new Validator(body);
  const data = present(v, {
    name: v.str("name", { min: 1, max: 100 }),
    account_type: v.enumOf("account_type", ACCOUNT_TYPES),
    institution_name: v.str("institution_name"),
    description: v.str("description"),
    credit_closing_day: v.int("credit_closing_day", { ge: 1, le: 31 }),
    credit_payment_day: v.int("credit_payment_day", { ge: 1, le: 31 }),
    credit_payment_month_offset: v.int("credit_payment_month_offset", { ge: 0, le: 2 }),
    credit_payment_account_id: v.uuid("credit_payment_account_id"),
  });
  v.check();
  return data;
}

export function parseValuationCreate(body: Row): { valued_on: string; amount_cents: number } {
  const v = new Validator(body);
  const valued_on = v.date("valued_on", { required: true }) as string;
  const amount_cents = v.money("amount", { required: true, ge: 0 }) as number;
  v.check();
  return { valued_on, amount_cents };
}

// -------------------------------------------------------------- categories

const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export function parseCategoryCreate(body: Row) {
  const v = new Validator(body);
  const data = {
    name: v.str("name", { required: true, min: 1, max: 80 }) as string,
    type: v.enumOf("type", CATEGORY_TYPES, { required: true }) as CategoryType,
    icon: v.str("icon") ?? null,
    color: v.str("color", { pattern: COLOR_RE }) ?? null,
  };
  v.check();
  return data;
}

export function parseCategoryUpdate(body: Row) {
  const v = new Validator(body);
  const data = present(v, {
    name: v.str("name", { min: 1, max: 80 }),
    type: v.enumOf("type", CATEGORY_TYPES),
    icon: v.str("icon"),
    color: v.str("color", { pattern: COLOR_RE }),
  });
  v.check();
  return data;
}

// ------------------------------------------------------------ transactions

export type TransactionCreate = {
  account_id: string; destination_account_id: string | null; category_id: string | null; type: TransactionType;
  amount_cents: number; occurred_at: string; title: string; description: string | null; journal: string | null;
};

export function parseTransactionCreate(body: Row, prefix: (string | number)[] = ["body"]): TransactionCreate {
  const v = new Validator(body, prefix);
  const data: TransactionCreate = {
    account_id: v.uuid("account_id", { required: true }) as string,
    destination_account_id: v.uuid("destination_account_id") ?? null,
    category_id: v.uuid("category_id") ?? null,
    type: v.enumOf("type", TRANSACTION_TYPES, { required: true }) as TransactionType,
    amount_cents: v.money("amount", { required: true, gt: 0 }) as number,
    occurred_at: v.datetime("occurred_at", { required: true }) as string,
    title: v.str("title", { required: true, min: 1, max: 160 }) as string,
    description: v.str("description") ?? null,
    journal: v.str("journal") ?? null,
  };
  if (v.ok) {
    if (data.type === "transfer" && !data.destination_account_id) v.modelError("destination_account_id is required for transfers");
    else if (data.destination_account_id === data.account_id) v.modelError("transfer accounts must be different");
  }
  v.check();
  return data;
}

export type TransactionUpdate = Partial<{
  account_id: string | null; category_id: string | null; amount_cents: number | null; occurred_at: string | null;
  title: string | null; description: string | null; journal: string | null; credit_settlement_id: string | null;
}>;

export function parseTransactionUpdate(body: Row): TransactionUpdate {
  const v = new Validator(body);
  const data = present(v, {
    account_id: v.uuid("account_id"),
    category_id: v.uuid("category_id"),
    amount_cents: v.money("amount", { gt: 0 }),
    occurred_at: v.datetime("occurred_at"),
    title: v.str("title", { min: 1, max: 160 }),
    description: v.str("description"),
    journal: v.str("journal"),
    credit_settlement_id: v.uuid("credit_settlement_id"),
  });
  v.check();
  return data;
}

export function parseBulkCategory(body: Row) {
  const v = new Validator(body);
  const transaction_ids = v.uuidList("transaction_ids", { min: 1, max: 100 }) as string[];
  const category_id = v.uuid("category_id", { required: true }) as string;
  v.check();
  return { transaction_ids, category_id };
}

export function parseBulkDelete(body: Row) {
  const v = new Validator(body);
  const transaction_ids = v.uuidList("transaction_ids", { min: 1, max: 1000 }) as string[];
  v.check();
  return { transaction_ids };
}

export type PayPayItem = {
  source_id: string; occurred_at: string; amount_cents: number; title: string; description: string | null;
  type: TransactionType; kind: "transaction" | "transfer"; include: boolean;
};

export function parsePayPayApply(body: Row): { items: PayPayItem[]; transfer_source_account_id: string | null } {
  const v = new Validator(body);
  const rawItems = body?.items;
  const items: PayPayItem[] = [];
  if (!Array.isArray(rawItems)) v.issues.push({ type: rawItems === undefined ? "missing" : "list_type", loc: ["body", "items"], msg: rawItems === undefined ? "Field required" : "Input should be a valid list" });
  else if (rawItems.length > 1000) v.issues.push({ type: "too_long", loc: ["body", "items"], msg: "List should have at most 1000 items after validation" });
  else
    rawItems.forEach((raw, index) => {
      const item = new Validator(raw as Row, ["body", "items", index]);
      const parsed: PayPayItem = {
        source_id: item.str("source_id", { required: true, min: 1, max: 255 }) as string,
        occurred_at: item.datetime("occurred_at", { required: true }) as string,
        amount_cents: item.money("amount", { required: true, gt: 0 }) as number,
        title: item.str("title", { required: true, min: 1, max: 160 }) as string,
        description: item.str("description") ?? null,
        type: item.enumOf("type", TRANSACTION_TYPES, { required: true }) as TransactionType,
        kind: item.str("kind", { required: true, pattern: /^(transaction|transfer)$/ }) as "transaction" | "transfer",
        include: item.bool("include") ?? true,
      };
      v.issues.push(...item.issues);
      items.push(parsed);
    });
  const transfer_source_account_id = v.uuid("transfer_source_account_id") ?? null;
  v.check();
  return { items, transfer_source_account_id };
}

// --------------------------------------------------------------- recurring

export type RecurringCreate = {
  account_id: string; category_id: string | null; type: TransactionType; amount_cents: number; title: string;
  description: string | null; journal_template: string | null; frequency: Frequency; start_date: string;
  end_date: string | null; execution_day: number; enabled: boolean;
};

export function parseRecurringCreate(body: Row): RecurringCreate {
  const v = new Validator(body);
  const data: RecurringCreate = {
    account_id: v.uuid("account_id", { required: true }) as string,
    category_id: v.uuid("category_id") ?? null,
    type: v.enumOf("type", TRANSACTION_TYPES, { required: true }) as TransactionType,
    amount_cents: v.money("amount", { required: true, gt: 0 }) as number,
    title: v.str("title", { required: true, min: 1, max: 160 }) as string,
    description: v.str("description") ?? null,
    journal_template: v.str("journal_template") ?? null,
    frequency: v.enumOf("frequency", FREQUENCIES, { required: true }) as Frequency,
    start_date: v.date("start_date", { required: true }) as string,
    end_date: v.date("end_date") ?? null,
    execution_day: v.int("execution_day", { required: true, ge: 1, le: 31 }) as number,
    enabled: v.bool("enabled") ?? true,
  };
  if (v.ok) {
    if (data.end_date && data.start_date > data.end_date) v.modelError("start_date must be before end_date");
    else if (data.type === "transfer") v.modelError("recurring transfers are not supported in MVP");
  }
  v.check();
  return data;
}

export type RecurringUpdate = Partial<{
  account_id: string | null; category_id: string | null; type: TransactionType | null; amount_cents: number | null;
  title: string | null; description: string | null; journal_template: string | null; frequency: Frequency | null;
  start_date: string | null; end_date: string | null; execution_day: number | null; enabled: boolean | null;
}>;

export function parseRecurringUpdate(body: Row): RecurringUpdate {
  const v = new Validator(body);
  const data = present(v, {
    account_id: v.uuid("account_id"),
    category_id: v.uuid("category_id"),
    type: v.enumOf("type", TRANSACTION_TYPES),
    amount_cents: v.money("amount", { gt: 0 }),
    title: v.str("title", { min: 1 }),
    description: v.str("description"),
    journal_template: v.str("journal_template"),
    frequency: v.enumOf("frequency", FREQUENCIES),
    start_date: v.date("start_date"),
    end_date: v.date("end_date"),
    execution_day: v.int("execution_day", { ge: 1, le: 31 }),
    enabled: v.bool("enabled"),
  });
  v.check();
  return data;
}

// -------------------------------------------------------------------- auth

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function email(v: Validator, key: string): string {
  const value = v.str(key, { required: true });
  if (typeof value === "string" && !EMAIL_RE.test(value.trim())) {
    v.issues.push({ type: "value_error", loc: ["body", key], msg: "value is not a valid email address: The email address is not valid.", input: value });
  }
  return (value ?? "") as string;
}

export function parseRegister(body: Row) {
  const v = new Validator(body);
  const data = {
    name: v.str("name", { required: true, min: 1, max: 100 }) as string,
    email: email(v, "email"),
    password: v.str("password", { required: true, min: 10, max: 200 }) as string,
  };
  v.check();
  return data;
}

export function parseLogin(body: Row) {
  const v = new Validator(body);
  const data = {
    email: email(v, "email"),
    password: v.str("password", { required: true, min: 1, max: 200 }) as string,
    remember_me: v.bool("remember_me") ?? true,
  };
  v.check();
  return data;
}

export function parseProfileUpdate(body: Row) {
  const v = new Validator(body);
  const data = present(v, {
    name: v.str("name", { min: 1, max: 100 }),
    timezone: v.str("timezone", { min: 1, max: 64 }),
    currency: v.str("currency", { min: 3, max: 3 }),
  });
  v.check();
  return data;
}

export function parsePasswordChange(body: Row) {
  const v = new Validator(body);
  const data = {
    current_password: v.str("current_password", { required: true }) as string,
    new_password: v.str("new_password", { required: true, min: 10, max: 200 }) as string,
  };
  v.check();
  return data;
}

export function parseForgotPassword(body: Row) {
  const v = new Validator(body);
  const data = { email: email(v, "email") };
  v.check();
  return data;
}

export function parseResetPassword(body: Row) {
  const v = new Validator(body);
  const data = {
    token: v.str("token", { required: true, min: 20 }) as string,
    new_password: v.str("new_password", { required: true, min: 10, max: 200 }) as string,
  };
  v.check();
  return data;
}

export function parseAdminUserUpdate(body: Row) {
  const v = new Validator(body);
  const data = present(v, { role: v.enumOf("role", USER_ROLES) as UserRole | null | undefined, is_active: v.bool("is_active") });
  v.check();
  return data;
}

export function parseApiTokenCreate(body: Row) {
  const v = new Validator(body);
  const name = v.str("name", { required: true, min: 1, max: 100 }) as string;
  const days = v.has("expires_in_days") ? v.int("expires_in_days", { ge: 1, le: 3650 }) : 365;
  v.check();
  return { name, expires_in_days: days ?? null };
}
