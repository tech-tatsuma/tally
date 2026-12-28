// Port of backend/app/services/finance.py and repositories/finance.py.
import {
  Db, HttpError, Settings, addDays, dateParts, daysInMonth, insertStatement, millisOf, newId, nowIso, placeholders,
  updateStatement, ymd, zonedDate, zonedDayStartMs, isoFromMillis,
} from "./core";
import {
  AccountRow, AccountType, CategoryRow, CreditSettlementRow, Frequency, RecurringRow, TransactionRow, TransactionType,
  ValuationRow, accountRead,
} from "./models";
import { AccountCreate, AccountUpdate, RecurringCreate, RecurringUpdate, TransactionCreate, TransactionUpdate } from "./schemas";

// ------------------------------------------------------------ date helpers

export function addMonths(year: number, month: number, delta: number): [number, number] {
  const total = year * 12 + (month - 1) + delta;
  return [Math.floor(total / 12), (total % 12) + 1];
}

export function calendarDate(year: number, month: number, day: number): string {
  return ymd(year, month, Math.min(day, daysInMonth(year, month)));
}

export function closingOnOrAfter(day: string, closingDay: number): string {
  const [y, m] = dateParts(day);
  const thisClose = calendarDate(y, m, closingDay);
  if (day <= thisClose) return thisClose;
  const [ny, nm] = addMonths(y, m, 1);
  return calendarDate(ny, nm, closingDay);
}

export function paymentDateForClosing(closing: string, paymentDay: number, offset: number): string {
  const [y, m] = dateParts(closing);
  const [py, pm] = addMonths(y, m, offset);
  return calendarDate(py, pm, paymentDay);
}

export function* iterDueClosingDates(today: string, closingDay: number, paymentDay: number, offset: number, fromDate: string) {
  let closing = closingOnOrAfter(fromDate, closingDay);
  while (paymentDateForClosing(closing, paymentDay, offset) <= today) {
    yield closing;
    const [y, m] = dateParts(closing);
    const [ny, nm] = addMonths(y, m, 1);
    closing = calendarDate(ny, nm, closingDay);
  }
}

export function nextOccurrence(base: string, day: number, frequency: Frequency): string {
  const [y, m] = dateParts(base);
  const candidate = calendarDate(y, m, day);
  if (candidate >= base) return candidate;
  if (frequency === "yearly") return calendarDate(y + 1, m, day);
  const [ny, nm] = addMonths(y, m, 1);
  return calendarDate(ny, nm, day);
}

export const appToday = (settings: Settings): string => zonedDate(Date.now(), settings.appTimezone);

/** Calendar day in the app time zone used to pick an investment valuation. */
export function valuationAsOf(settings: Settings, at?: string | null): string {
  return at ? zonedDate(millisOf(at), settings.appTimezone) : appToday(settings);
}

const IMPACT_SQL = `CASE WHEN type = 'income' THEN amount_cents WHEN type = 'expense' THEN -amount_cents
  WHEN transfer_direction = 'credit' THEN amount_cents WHEN transfer_direction = 'debit' THEN -amount_cents ELSE 0 END`;

export type ListTransactionsOptions = {
  start?: string | null; end?: string | null; accountId?: string | null; categoryId?: string | null;
  type?: TransactionType | null; keyword?: string | null; page?: number; pageSize?: number;
};

// ----------------------------------------------------------------- service

export class FinanceService {
  constructor(public db: Db, public userId: string, public settings: Settings) {}

  // repository lookups -----------------------------------------------------

  account(accountId: string | null | undefined): Promise<AccountRow | null> {
    if (!accountId) return Promise.resolve(null);
    return this.db.first<AccountRow>("SELECT * FROM accounts WHERE id = ? AND user_id = ?", accountId, this.userId);
  }

  category(categoryId: string): Promise<CategoryRow | null> {
    return this.db.first<CategoryRow>("SELECT * FROM categories WHERE id = ? AND user_id = ?", categoryId, this.userId);
  }

  transaction(transactionId: string): Promise<TransactionRow | null> {
    return this.db.first<TransactionRow>("SELECT * FROM transactions WHERE id = ? AND user_id = ?", transactionId, this.userId);
  }

  async listTransactions(o: ListTransactionsOptions = {}): Promise<[TransactionRow[], number]> {
    const where = ["user_id = ?"];
    const params: unknown[] = [this.userId];
    if (o.start) { where.push("occurred_at >= ?"); params.push(o.start); }
    if (o.end) { where.push("occurred_at <= ?"); params.push(o.end); }
    if (o.accountId) { where.push("account_id = ?"); params.push(o.accountId); }
    if (o.categoryId) { where.push("category_id = ?"); params.push(o.categoryId); }
    if (o.type) { where.push("type = ?"); params.push(o.type); }
    if (o.keyword) {
      const term = `%${o.keyword}%`;
      where.push("(title LIKE ? OR description LIKE ? OR journal LIKE ?)");
      params.push(term, term, term);
    }
    const page = o.page ?? 1;
    const pageSize = o.pageSize ?? 50;
    const clause = where.join(" AND ");
    const [count, rows] = await this.db.batch([
      this.db.prepare(`SELECT COUNT(id) AS total FROM transactions WHERE ${clause}`, ...params),
      this.db.prepare(
        `SELECT * FROM transactions WHERE ${clause} ORDER BY occurred_at DESC, created_at DESC LIMIT ? OFFSET ?`,
        ...params, pageSize, (page - 1) * pageSize,
      ),
    ]);
    const total = Number((count.results?.[0] as { total?: number } | undefined)?.total ?? 0);
    return [(rows.results ?? []) as TransactionRow[], total];
  }

  // balances -------------------------------------------------------------

  /** Balances for many accounts in two queries (the Python version ran one per account). */
  async balances(accounts: AccountRow[], at?: string | null): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (!accounts.length) return result;
    const ids = accounts.map((a) => a.id);
    const movementSql = `SELECT account_id, COALESCE(SUM(${IMPACT_SQL}), 0) AS movement FROM transactions
      WHERE user_id = ? AND account_id IN (${placeholders(ids.length)})${at ? " AND occurred_at <= ?" : ""} GROUP BY account_id`;
    const statements = [this.db.prepare(movementSql, this.userId, ...ids, ...(at ? [at] : []))];
    const investments = accounts.filter((a) => a.account_type === "investment").map((a) => a.id);
    if (investments.length) {
      statements.push(this.db.prepare(
        `SELECT v.account_id, v.amount_cents FROM account_valuations v
         WHERE v.user_id = ? AND v.account_id IN (${placeholders(investments.length)}) AND v.valued_on = (
           SELECT MAX(x.valued_on) FROM account_valuations x WHERE x.user_id = v.user_id AND x.account_id = v.account_id AND x.valued_on <= ?)`,
        this.userId, ...investments, valuationAsOf(this.settings, at),
      ));
    }
    const [movements, marks] = await this.db.batch(statements);
    const movementBy = new Map((movements.results as { account_id: string; movement: number }[]).map((r) => [r.account_id, Number(r.movement)]));
    const markBy = new Map(((marks?.results ?? []) as { account_id: string; amount_cents: number }[]).map((r) => [r.account_id, Number(r.amount_cents)]));
    for (const account of accounts) {
      const mark = account.account_type === "investment" ? markBy.get(account.id) : undefined;
      result.set(account.id, mark !== undefined ? mark : Number(account.initial_balance_cents) + (movementBy.get(account.id) ?? 0));
    }
    return result;
  }

  async accountBalance(account: AccountRow, at?: string | null): Promise<number> {
    return (await this.balances([account], at)).get(account.id) ?? 0;
  }

  // valuations -----------------------------------------------------------

  async listValuations(accountId?: string): Promise<ValuationRow[]> {
    if (accountId !== undefined && !(await this.account(accountId))) throw new HttpError(404, "Account not found");
    if (accountId !== undefined) {
      return this.db.all<ValuationRow>(
        "SELECT * FROM account_valuations WHERE user_id = ? AND account_id = ? ORDER BY valued_on DESC, created_at DESC", this.userId, accountId);
    }
    return this.db.all<ValuationRow>("SELECT * FROM account_valuations WHERE user_id = ? ORDER BY valued_on DESC, created_at DESC", this.userId);
  }

  async recordValuation(accountId: string, data: { valued_on: string; amount_cents: number }): Promise<ValuationRow> {
    const account = await this.account(accountId);
    if (!account) throw new HttpError(404, "Account not found");
    if (account.account_type !== "investment") throw new HttpError(422, "Valuations can only be recorded for investment accounts");
    if (data.valued_on > appToday(this.settings)) throw new HttpError(422, "Valuation date cannot be in the future");
    const now = nowIso();
    await this.db.run(
      `INSERT INTO account_valuations (id, user_id, account_id, valued_on, amount_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, valued_on) DO UPDATE SET amount_cents = excluded.amount_cents, updated_at = excluded.updated_at`,
      newId(), this.userId, accountId, data.valued_on, data.amount_cents, now, now,
    );
    return (await this.db.first<ValuationRow>(
      "SELECT * FROM account_valuations WHERE user_id = ? AND account_id = ? AND valued_on = ?", this.userId, accountId, data.valued_on))!;
  }

  async deleteValuation(accountId: string, valuationId: string): Promise<void> {
    const changes = await this.db.run(
      "DELETE FROM account_valuations WHERE user_id = ? AND account_id = ? AND id = ?", this.userId, accountId, valuationId);
    if (!changes) throw new HttpError(404, "Valuation not found");
  }

  // accounts -------------------------------------------------------------

  /** Accounts plus everything needed for their balances, as one batch (one D1 round trip). */
  private accountStatements(where: string, ...params: unknown[]): D1PreparedStatement[] {
    return [
      this.db.prepare(`SELECT * FROM accounts WHERE user_id = ?${where} ORDER BY created_at`, this.userId, ...params),
      this.db.prepare(`SELECT account_id, COALESCE(SUM(${IMPACT_SQL}), 0) AS movement FROM transactions WHERE user_id = ? GROUP BY account_id`, this.userId),
      this.db.prepare(
        `SELECT v.account_id, v.amount_cents FROM account_valuations v
         WHERE v.user_id = ? AND v.valued_on = (
           SELECT MAX(x.valued_on) FROM account_valuations x WHERE x.user_id = v.user_id AND x.account_id = v.account_id AND x.valued_on <= ?)`,
        this.userId, appToday(this.settings)),
    ];
  }

  private assembleAccounts(results: D1Result[]) {
    const accounts = (results[0].results ?? []) as AccountRow[];
    const movementBy = new Map((results[1].results as { account_id: string; movement: number }[]).map((r) => [r.account_id, Number(r.movement)]));
    const markBy = new Map((results[2].results as { account_id: string; amount_cents: number }[]).map((r) => [r.account_id, Number(r.amount_cents)]));
    return accounts.map((a) => {
      const mark = a.account_type === "investment" ? markBy.get(a.id) : undefined;
      return accountRead(a, mark !== undefined ? mark : Number(a.initial_balance_cents) + (movementBy.get(a.id) ?? 0));
    });
  }

  async listAccounts(includeArchived = false) {
    return this.assembleAccounts(await this.db.batch(this.accountStatements(includeArchived ? "" : " AND is_archived = 0")));
  }

  async getAccount(accountId: string) {
    const [account] = this.assembleAccounts(await this.db.batch(this.accountStatements(" AND id = ?", accountId)));
    if (!account) throw new HttpError(404, "Account not found");
    return account;
  }

  private async validateCreditFields(
    accountType: AccountType, closingDay: number | null, paymentDay: number | null, offset: number | null,
    paymentAccountId: string | null, selfId?: string,
  ): Promise<void> {
    const autoPay = [closingDay, paymentDay, paymentAccountId];
    const hasAutoPay = autoPay.some((v) => v !== null && v !== undefined);
    if (accountType !== "credit") {
      if (hasAutoPay || (offset !== null && offset !== undefined)) throw new HttpError(422, "credit closing/payment fields require account_type=credit");
      return;
    }
    if (hasAutoPay && autoPay.some((v) => v === null || v === undefined))
      throw new HttpError(422, "credit_closing_day, credit_payment_day and credit_payment_account_id must be set together");
    if (offset !== null && offset !== undefined && !hasAutoPay) throw new HttpError(422, "credit_payment_month_offset requires credit auto-pay settings");
    if (!paymentAccountId) return;
    if (selfId && paymentAccountId === selfId) throw new HttpError(422, "credit_payment_account_id must be a different account");
    const payment = await this.account(paymentAccountId);
    if (!payment || payment.is_archived) throw new HttpError(422, "Payment account not found or archived");
    if (payment.account_type === "credit") throw new HttpError(422, "Payment account cannot itself be a credit account");
  }

  async createAccount(data: AccountCreate) {
    const values = { ...data };
    if (values.credit_payment_account_id !== null && values.credit_payment_month_offset === null) values.credit_payment_month_offset = 1;
    await this.validateCreditFields(values.account_type, values.credit_closing_day, values.credit_payment_day,
      values.credit_payment_month_offset, values.credit_payment_account_id);
    const id = newId();
    const now = nowIso();
    await insertStatement(this.db, "accounts", {
      id, user_id: this.userId, name: values.name, account_type: values.account_type, institution_name: values.institution_name,
      initial_balance_cents: values.initial_balance_cents, currency: values.currency, description: values.description, is_archived: 0,
      credit_closing_day: values.credit_closing_day, credit_payment_day: values.credit_payment_day,
      credit_payment_month_offset: values.credit_payment_month_offset, credit_payment_account_id: values.credit_payment_account_id,
      created_at: now, updated_at: now,
    }).run();
    return this.getAccount(id);
  }

  async updateAccount(accountId: string, data: AccountUpdate) {
    const account = await this.account(accountId);
    if (!account) throw new HttpError(404, "Account not found");
    const values: Record<string, unknown> = { ...data };
    const pick = <K extends keyof AccountRow>(key: K): AccountRow[K] => (key in values ? values[key] : account[key]) as AccountRow[K];
    if (values.name === null) delete values.name; // NOT NULL column
    if (values.account_type === null) delete values.account_type;
    const accountType = pick("account_type");
    const paymentAccountId = pick("credit_payment_account_id");
    let offset = pick("credit_payment_month_offset");
    if (paymentAccountId !== null && offset === null) {
      offset = 1;
      values.credit_payment_month_offset = 1;
    }
    await this.validateCreditFields(accountType, pick("credit_closing_day"), pick("credit_payment_day"), offset, paymentAccountId, account.id);
    if (Object.keys(values).length) {
      await updateStatement(this.db, "accounts", { ...values, updated_at: nowIso() }, "id = ? AND user_id = ?", account.id, this.userId).run();
    }
    return this.getAccount(account.id);
  }

  async archiveAccount(accountId: string): Promise<void> {
    const changes = await this.db.run("UPDATE accounts SET is_archived = 1, updated_at = ? WHERE id = ? AND user_id = ?", nowIso(), accountId, this.userId);
    if (!changes) throw new HttpError(404, "Account not found");
  }

  // transactions ---------------------------------------------------------

  async validateCategory(categoryId: string | null | undefined, type: TransactionType): Promise<void> {
    if (!categoryId) return;
    const category = await this.category(categoryId);
    const expected = type === "income" ? "income" : "expense";
    if (!category || category.type !== expected) throw new HttpError(422, "Category does not match transaction type");
  }

  private transactionValues(data: TransactionCreate, extra: Partial<TransactionRow>): TransactionRow {
    const now = nowIso();
    return {
      id: newId(), user_id: this.userId, account_id: data.account_id, category_id: data.category_id, type: data.type,
      amount_cents: data.amount_cents, occurred_at: data.occurred_at, title: data.title, description: data.description,
      journal: data.journal, transfer_group_id: null, transfer_direction: null, recurring_transaction_id: null,
      recurring_period_key: null, credit_settlement_id: null, created_at: now, updated_at: now, ...extra,
    };
  }

  async createTransaction(data: TransactionCreate): Promise<TransactionRow> {
    const source = await this.account(data.account_id);
    if (!source || source.is_archived) throw new HttpError(422, "Account not found or archived");
    await this.validateCategory(data.category_id, data.type);
    if (data.type !== "transfer") {
      const tx = this.transactionValues(data, {});
      await insertStatement(this.db, "transactions", tx).run();
      return tx;
    }
    const destination = await this.account(data.destination_account_id);
    if (!destination || destination.is_archived) throw new HttpError(422, "Destination account not found or archived");
    const group = newId();
    const debit = this.transactionValues(data, { category_id: null, transfer_group_id: group, transfer_direction: "debit" });
    const credit = this.transactionValues(data, { category_id: null, account_id: destination.id, transfer_group_id: group, transfer_direction: "credit" });
    await this.db.batch([insertStatement(this.db, "transactions", debit), insertStatement(this.db, "transactions", credit)]);
    return debit;
  }

  async updateTransaction(transactionId: string, data: TransactionUpdate): Promise<TransactionRow> {
    const tx = await this.transaction(transactionId);
    if (!tx) throw new HttpError(404, "Transaction not found");
    if (tx.type === "transfer") throw new HttpError(409, "Edit transfers by replacing the transfer");
    const values: Record<string, unknown> = { ...data };
    for (const key of ["account_id", "amount_cents", "occurred_at", "title"]) if (values[key] === null) delete values[key];
    if ("account_id" in values) {
      const account = await this.account(values.account_id as string);
      if (!account || account.is_archived) throw new HttpError(422, "Account not found or archived");
      // Moving a settled credit charge off its card unlinks it from that settlement.
      if (account.id !== tx.account_id && tx.credit_settlement_id !== null) values.credit_settlement_id = null;
    }
    if (typeof values.credit_settlement_id === "string") {
      // Attach a late-entered charge to the settlement (bill) it was actually paid in.
      const settlement = await this.db.first<CreditSettlementRow>(
        "SELECT * FROM credit_settlements WHERE id = ? AND user_id = ?", values.credit_settlement_id, this.userId);
      const accountId = (values.account_id as string | undefined) ?? tx.account_id;
      if (!settlement || settlement.credit_account_id !== accountId) throw new HttpError(422, "Credit settlement does not belong to this account");
    }
    await this.validateCategory("category_id" in values ? (values.category_id as string | null) : tx.category_id, tx.type);
    if (Object.keys(values).length) {
      await updateStatement(this.db, "transactions", { ...values, updated_at: nowIso() }, "id = ? AND user_id = ?", tx.id, this.userId).run();
    }
    return (await this.transaction(tx.id))!;
  }

  async updateTransactionCategories(transactionIds: string[], categoryId: string): Promise<TransactionRow[]> {
    const unique = [...new Set(transactionIds)];
    const items = await this.db.all<TransactionRow>(
      `SELECT * FROM transactions WHERE user_id = ? AND id IN (${placeholders(unique.length)})`, this.userId, ...unique);
    if (items.length !== unique.length) throw new HttpError(404, "One or more transactions were not found");
    if (items.some((i) => i.type === "transfer")) throw new HttpError(422, "Transfers cannot have a category");
    if (new Set(items.map((i) => i.type)).size !== 1) throw new HttpError(422, "Select transactions of one type at a time");
    await this.validateCategory(categoryId, items[0].type);
    const now = nowIso();
    await this.db.run(
      `UPDATE transactions SET category_id = ?, updated_at = ? WHERE user_id = ? AND id IN (${placeholders(unique.length)})`,
      categoryId, now, this.userId, ...unique);
    return items.map((i) => ({ ...i, category_id: categoryId, updated_at: now }));
  }

  async deleteTransactions(transactionIds: string[]): Promise<number> {
    const unique = [...new Set(transactionIds)];
    const items: TransactionRow[] = [];
    for (let i = 0; i < unique.length; i += 90) {
      const chunk = unique.slice(i, i + 90);
      items.push(...await this.db.all<TransactionRow>(
        `SELECT * FROM transactions WHERE user_id = ? AND id IN (${placeholders(chunk.length)})`, this.userId, ...chunk));
    }
    if (items.length !== unique.length) throw new HttpError(404, "One or more transactions were not found");
    const groups = [...new Set(items.map((i) => i.transfer_group_id).filter((g): g is string => !!g))];
    const statements = [];
    for (let i = 0; i < unique.length; i += 90) {
      const chunk = unique.slice(i, i + 90);
      statements.push(this.db.prepare(`DELETE FROM transactions WHERE user_id = ? AND id IN (${placeholders(chunk.length)})`, this.userId, ...chunk));
    }
    for (let i = 0; i < groups.length; i += 90) {
      const chunk = groups.slice(i, i + 90);
      statements.push(this.db.prepare(`DELETE FROM transactions WHERE user_id = ? AND transfer_group_id IN (${placeholders(chunk.length)})`, this.userId, ...chunk));
    }
    const results = await this.db.batch(statements);
    return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  }

  async deleteTransaction(transactionId: string): Promise<void> {
    const tx = await this.transaction(transactionId);
    if (!tx) throw new HttpError(404, "Transaction not found");
    if (tx.transfer_group_id) await this.db.run("DELETE FROM transactions WHERE user_id = ? AND transfer_group_id = ?", this.userId, tx.transfer_group_id);
    else await this.db.run("DELETE FROM transactions WHERE user_id = ? AND id = ?", this.userId, tx.id);
  }

  // recurring ------------------------------------------------------------

  recurring(recurringId: string): Promise<RecurringRow | null> {
    return this.db.first<RecurringRow>("SELECT * FROM recurring_transactions WHERE id = ? AND user_id = ?", recurringId, this.userId);
  }

  async createRecurring(data: RecurringCreate): Promise<RecurringRow> {
    if (!(await this.account(data.account_id))) throw new HttpError(422, "Account not found");
    await this.validateCategory(data.category_id, data.type);
    const now = nowIso();
    const row: RecurringRow = {
      id: newId(), user_id: this.userId, account_id: data.account_id, category_id: data.category_id, type: data.type,
      amount_cents: data.amount_cents, title: data.title, description: data.description, journal_template: data.journal_template,
      frequency: data.frequency, start_date: data.start_date, end_date: data.end_date, execution_day: data.execution_day,
      next_execution_date: nextOccurrence(data.start_date, data.execution_day, data.frequency), enabled: data.enabled ? 1 : 0,
      created_at: now, updated_at: now,
    };
    await insertStatement(this.db, "recurring_transactions", row).run();
    return this.postIfDueToday(row);
  }

  async updateRecurring(recurringId: string, data: RecurringUpdate): Promise<RecurringRow> {
    const recurring = await this.recurring(recurringId);
    if (!recurring) throw new HttpError(404, "Recurring transaction not found");
    const accountId = data.account_id || recurring.account_id;
    const type = data.type || recurring.type;
    const categoryId = "category_id" in data ? data.category_id ?? null : recurring.category_id;
    if (!(await this.account(accountId))) throw new HttpError(422, "Account not found");
    await this.validateCategory(categoryId, type);
    const values: Record<string, unknown> = { ...data };
    for (const key of ["account_id", "type", "amount_cents", "title", "frequency", "start_date", "execution_day", "enabled"]) {
      if (values[key] === null) delete values[key];
    }
    if ("enabled" in values) values.enabled = values.enabled ? 1 : 0;
    const merged = { ...recurring, ...values } as RecurringRow;
    if (merged.end_date && merged.start_date > merged.end_date) throw new HttpError(422, "start_date must be before end_date");
    if ("start_date" in data || "execution_day" in data || "frequency" in data) {
      const today = appToday(this.settings);
      const base = merged.start_date > today ? merged.start_date : today;
      values.next_execution_date = nextOccurrence(base, merged.execution_day, merged.frequency);
    }
    await updateStatement(this.db, "recurring_transactions", { ...values, updated_at: nowIso() }, "id = ? AND user_id = ?", recurring.id, this.userId).run();
    return this.postIfDueToday((await this.recurring(recurring.id))!);
  }

  private async postIfDueToday(recurring: RecurringRow): Promise<RecurringRow> {
    const today = appToday(this.settings);
    if (recurring.enabled && recurring.next_execution_date === today) {
      await this.processDueRecurringTransactions(today);
      return (await this.recurring(recurring.id))!;
    }
    return recurring;
  }

  async setRecurringEnabled(recurringId: string, enabled: boolean): Promise<RecurringRow> {
    const changes = await this.db.run("UPDATE recurring_transactions SET enabled = ?, updated_at = ? WHERE id = ? AND user_id = ?",
      enabled ? 1 : 0, nowIso(), recurringId, this.userId);
    if (!changes) throw new HttpError(404, "Recurring transaction not found");
    return (await this.recurring(recurringId))!;
  }

  async deleteRecurring(recurringId: string): Promise<number> {
    // Posted transactions keep their history; detach them so the FK allows deletion.
    const results = await this.db.batch([
      this.db.prepare("UPDATE transactions SET recurring_transaction_id = NULL WHERE user_id = ? AND recurring_transaction_id = ?", this.userId, recurringId),
      this.db.prepare("DELETE FROM recurring_transactions WHERE id = ? AND user_id = ?", recurringId, this.userId),
    ]);
    return results[1].meta?.changes ?? 0;
  }

  // Automatic processing --------------------------------------------------
  //
  // D1 on Sites costs roughly one network round trip per statement or batch,
  // so the due work is read in one batch, planned in memory and written in
  // one atomic batch.

  private dueRecurringQuery(today: string): D1PreparedStatement {
    return this.db.prepare("SELECT * FROM recurring_transactions WHERE user_id = ? AND enabled = 1 AND next_execution_date <= ?", this.userId, today);
  }

  private settlementQueries(): D1PreparedStatement[] {
    return [
      this.db.prepare(
        `SELECT * FROM accounts WHERE user_id = ? AND account_type = 'credit' AND is_archived = 0 AND credit_closing_day IS NOT NULL
         AND credit_payment_day IS NOT NULL AND credit_payment_account_id IS NOT NULL`, this.userId),
      this.db.prepare("SELECT id, is_archived, account_type FROM accounts WHERE user_id = ?", this.userId),
      this.db.prepare(
        `SELECT t.* FROM transactions t JOIN accounts a ON a.id = t.account_id
         WHERE t.user_id = ? AND a.account_type = 'credit' AND t.credit_settlement_id IS NULL
           AND (t.type IN ('expense', 'income') OR (t.type = 'transfer' AND t.transfer_direction = 'debit'))`, this.userId),
      this.db.prepare("SELECT credit_account_id, period_key FROM credit_settlements WHERE user_id = ?", this.userId),
    ];
  }

  /** Idempotent: a period already posted (unique recurring_id + period_key) is skipped. */
  private planRecurring(due: RecurringRow[], today: string): { inserts: D1PreparedStatement[]; updates: D1PreparedStatement[] } {
    const inserts: D1PreparedStatement[] = [];
    const updates: D1PreparedStatement[] = [];
    for (const recurring of due) {
      let next = recurring.next_execution_date;
      while (next <= today && (!recurring.end_date || next <= recurring.end_date)) {
        const runDate = next;
        const key = recurring.frequency === "monthly" ? runDate.slice(0, 7) : runDate.slice(0, 4);
        const now = nowIso();
        inserts.push(insertStatement(this.db, "transactions", {
          id: newId(), user_id: this.userId, account_id: recurring.account_id, category_id: recurring.category_id, type: recurring.type,
          amount_cents: recurring.amount_cents, occurred_at: `${runDate}T00:00:00.000000Z`, title: recurring.title,
          description: recurring.description, journal: recurring.journal_template, recurring_transaction_id: recurring.id,
          recurring_period_key: key, created_at: now, updated_at: now,
        }, "OR IGNORE"));
        const [y, m] = dateParts(runDate);
        const step = recurring.frequency === "yearly" ? ymd(y + 1, m, 1) : ymd(...addMonths(y, m, 1), 1);
        next = nextOccurrence(step, recurring.execution_day, recurring.frequency);
      }
      if (next !== recurring.next_execution_date) {
        updates.push(this.db.prepare("UPDATE recurring_transactions SET next_execution_date = ?, updated_at = ? WHERE id = ? AND next_execution_date = ?",
          next, nowIso(), recurring.id, recurring.next_execution_date));
      }
    }
    return { inserts, updates };
  }

  /**
   * Pay each due credit-card closing cycle from the linked payment account.
   * One settlement per closing year-month; unsettled charges dated on/before
   * that closing (including late entries) are swept in.
   */
  private planSettlements(results: D1Result[], today: string): { statements: D1PreparedStatement[]; count: number } {
    const cards = results[0].results as AccountRow[];
    const accountsById = new Map((results[1].results as { id: string; is_archived: number; account_type: string }[]).map((a) => [a.id, a]));
    const unsettledAll = results[2].results as TransactionRow[];
    const existing = new Set((results[3].results as { credit_account_id: string; period_key: string }[]).map((r) => `${r.credit_account_id}|${r.period_key}`));
    const statements: D1PreparedStatement[] = [];
    let count = 0;
    for (const card of cards) {
      const offset = card.credit_payment_month_offset ?? 1;
      const payment = accountsById.get(card.credit_payment_account_id ?? "");
      if (!payment || payment.is_archived) continue;
      const unsettled = unsettledAll.filter((t) => t.account_id === card.id);
      if (!unsettled.length) continue;
      const oldest = unsettled.map((t) => zonedDate(millisOf(t.occurred_at), this.settings.appTimezone)).sort()[0];
      let remaining = unsettled;
      for (const closing of iterDueClosingDates(today, card.credit_closing_day!, card.credit_payment_day!, offset, oldest)) {
        const periodKey = closing.slice(0, 7);
        if (existing.has(`${card.id}|${periodKey}`)) continue;
        const cutoff = isoFromMillis(zonedDayStartMs(addDays(closing, 1), this.settings.appTimezone));
        const batch = remaining.filter((t) => t.occurred_at < cutoff);
        if (!batch.length) continue;
        // Charges and money sent out of the card (e.g. a PayPay top-up paid by
        // card, a transfer's debit leg) are billed; refunds reduce the bill.
        const amount = batch.reduce((n, t) => n + (t.type === "income" ? -t.amount_cents : t.amount_cents), 0);
        if (amount <= 0) continue;
        const payOn = paymentDateForClosing(closing, card.credit_payment_day!, offset);
        const group = newId();
        const settlementId = newId();
        const occurredAt = `${payOn}T00:00:00.000000Z`;
        const title = `${card.name} 自動引き落とし`;
        const now = nowIso();
        const leg = (accountId: string, direction: "debit" | "credit") => insertStatement(this.db, "transactions", {
          id: newId(), user_id: this.userId, account_id: accountId, type: "transfer", amount_cents: amount, occurred_at: occurredAt,
          title, transfer_group_id: group, transfer_direction: direction, created_at: now, updated_at: now,
        });
        statements.push(
          leg(payment.id, "debit"),
          leg(card.id, "credit"),
          insertStatement(this.db, "credit_settlements", {
            id: settlementId, user_id: this.userId, credit_account_id: card.id, payment_account_id: payment.id, period_key: periodKey,
            amount_cents: amount, transfer_group_id: group, settled_on: payOn, created_at: now, updated_at: now,
          }),
        );
        const ids = batch.map((t) => t.id);
        for (let i = 0; i < ids.length; i += 90) {
          const chunk = ids.slice(i, i + 90);
          statements.push(this.db.prepare(
            `UPDATE transactions SET credit_settlement_id = ?, updated_at = ? WHERE user_id = ? AND id IN (${placeholders(chunk.length)})`,
            settlementId, now, this.userId, ...chunk));
        }
        const batchIds = new Set(ids);
        remaining = remaining.filter((t) => !batchIds.has(t.id));
        count += 1;
      }
    }
    return { statements, count };
  }

  private async writePlanned(statements: D1PreparedStatement[]): Promise<D1Result[] | null> {
    if (!statements.length) return [];
    try {
      return await this.db.batch(statements);
    } catch (error) {
      // A concurrent run settled the same period first (unique credit_account_id + period_key).
      if (/UNIQUE constraint failed/i.test(String((error as Error)?.message ?? error))) return null;
      throw error;
    }
  }

  async processDueRecurringTransactions(today: string): Promise<number> {
    const due = (await this.dueRecurringQuery(today).all<RecurringRow>()).results ?? [];
    const { inserts, updates } = this.planRecurring(due, today);
    const results = await this.writePlanned([...inserts, ...updates]);
    return (results ?? []).slice(0, inserts.length).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  }

  async processDueCreditSettlements(today: string): Promise<number> {
    const results = await this.db.batch(this.settlementQueries());
    const { statements, count } = this.planSettlements(results, today);
    return (await this.writePlanned(statements)) ? count : 0;
  }

  /** What the old hourly scheduler did for one user: one read batch, one write batch. */
  async processDue(today = appToday(this.settings), extra: D1PreparedStatement[] = []): Promise<{ created: number; settled: number }> {
    const reads = await this.db.batch([this.dueRecurringQuery(today), ...this.settlementQueries()]);
    const { inserts, updates } = this.planRecurring((reads[0].results ?? []) as RecurringRow[], today);
    // Recurring postings go first so a card charge posted today is visible to
    // the next run's settlement (same order as the old scheduler).
    const settlement = this.planSettlements(reads.slice(1), today);
    const written = await this.writePlanned([...inserts, ...updates, ...settlement.statements, ...extra]);
    if (written === null) {
      // Lost a race on a settlement: post the recurring part on its own.
      const retry = await this.writePlanned([...inserts, ...updates, ...extra]);
      return { created: (retry ?? []).slice(0, inserts.length).reduce((n, r) => n + (r.meta?.changes ?? 0), 0), settled: 0 };
    }
    return { created: written.slice(0, inserts.length).reduce((n, r) => n + (r.meta?.changes ?? 0), 0), settled: settlement.statements.length ? settlement.count : 0 };
  }

  /**
   * Correct a settlement to the amount the card company actually withdrew.
   * The settlement row and both legs of its payment transfer change together.
   */
  async updateCreditSettlementAmount(accountId: string, settlementId: string, amountCents: number): Promise<CreditSettlementRow> {
    const settlement = await this.db.first<CreditSettlementRow>(
      "SELECT * FROM credit_settlements WHERE id = ? AND user_id = ? AND credit_account_id = ?", settlementId, this.userId, accountId);
    if (!settlement) throw new HttpError(404, "Credit settlement not found");
    const now = nowIso();
    const statements = [
      this.db.prepare("UPDATE credit_settlements SET amount_cents = ?, updated_at = ? WHERE id = ?", amountCents, now, settlement.id),
    ];
    if (settlement.transfer_group_id) {
      statements.push(this.db.prepare("UPDATE transactions SET amount_cents = ?, updated_at = ? WHERE user_id = ? AND transfer_group_id = ?",
        amountCents, now, this.userId, settlement.transfer_group_id));
    }
    await this.db.batch(statements);
    return (await this.db.first<CreditSettlementRow>("SELECT * FROM credit_settlements WHERE id = ?", settlement.id))!;
  }

  async listCreditSettlements(accountId: string): Promise<CreditSettlementRow[]> {
    if (!(await this.account(accountId))) throw new HttpError(404, "Account not found");
    return this.db.all<CreditSettlementRow>(
      "SELECT * FROM credit_settlements WHERE user_id = ? AND credit_account_id = ? ORDER BY settled_on DESC", this.userId, accountId);
  }

  // dashboard ------------------------------------------------------------

  async dashboard() {
    const [y, m] = dateParts(appToday(this.settings));
    const midnight = (year: number, month: number) => isoFromMillis(zonedDayStartMs(ymd(year, month, 1), this.settings.appTimezone));
    const start = midnight(y, m);
    const end = midnight(...addMonths(y, m, 1));
    const results = await this.db.batch([
      ...this.accountStatements(" AND is_archived = 0"),
      this.db.prepare("SELECT * FROM transactions WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ? ORDER BY occurred_at DESC, created_at DESC LIMIT 6", this.userId, start, end),
      this.db.prepare("SELECT type, SUM(amount_cents) AS amount_cents FROM transactions WHERE user_id = ? AND occurred_at >= ? AND occurred_at < ? GROUP BY type", this.userId, start, end),
    ]);
    const accounts = this.assembleAccounts(results);
    const txs = (results[3].results ?? []) as TransactionRow[];
    const total = accounts.reduce((n, a) => n + Math.round(Number(a.current_balance) * 100), 0);
    const totals = results[4].results as { type: string; amount_cents: number }[];
    const income = totals.filter((t) => t.type === "income").reduce((n, t) => n + t.amount_cents, 0);
    const expense = totals.filter((t) => t.type === "expense").reduce((n, t) => n + t.amount_cents, 0);
    return { totalCents: total, accounts, incomeCents: income, expenseCents: expense, recent: txs.slice(0, 6) };
  }
}
