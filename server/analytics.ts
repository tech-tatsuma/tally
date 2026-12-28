// Port of backend/app/services/analytics.py.
import { Db, addDays, dateParts, formatCents, isoFromMillis, zonedDayStartMs, zonedDate, millisOf, ymd } from "./core";
import { AccountRow } from "./models";
import { FinanceService } from "./finance";

export type Interval = "daily" | "monthly" | "yearly";

export class AnalyticsService {
  constructor(private finance: FinanceService) {}

  private get db(): Db {
    return this.finance.db;
  }

  private endOfDay(day: string) {
    const zone = this.finance.settings.appTimezone;
    // Avoid constructing a timezone formatter per day for long Japanese histories.
    if (zone === "Asia/Tokyo" && day >= "1952-01-01") return day + "T14:59:59.999999Z";
    return isoFromMillis(zonedDayStartMs(addDays(day, 1), zone) - 1, 999);
  }

  async cashflow(start: string, end: string, interval: Interval = "monthly") {
    const zone = this.finance.settings.appTimezone;
    const length = interval === "monthly" ? 7 : interval === "yearly" ? 4 : 10;
    const rows = await this.db.all<{ occurred_at: string; type: "income" | "expense"; amount_cents: number }>(
      `SELECT occurred_at, type, amount_cents FROM transactions
       WHERE user_id = ? AND occurred_at >= ? AND occurred_at <= ? AND type IN ('income','expense') ORDER BY occurred_at`,
      this.finance.userId, isoFromMillis(zonedDayStartMs(start, zone)), this.endOfDay(end));
    const totals = new Map<string, { income: number; expense: number }>();
    for (const row of rows) {
      const period = zonedDate(millisOf(row.occurred_at), zone).slice(0, length);
      const value = totals.get(period) ?? { income: 0, expense: 0 };
      value[row.type] += row.amount_cents;
      totals.set(period, value);
    }
    return Array.from(totals, ([period, {income, expense}]) => ({
      period, income: formatCents(income), expense: formatCents(expense), net: formatCents(income - expense),
    }));
  }

  async categorySpending(start: string, end: string) {
    const rows = await this.db.all<{ id: string; name: string; color: string | null; amount: number }>(
      `SELECT c.id, c.name, c.color, SUM(t.amount_cents) AS amount
       FROM categories c JOIN transactions t ON t.category_id = c.id
       WHERE t.user_id = ? AND t.type = 'expense' AND t.occurred_at >= ? AND t.occurred_at <= ?
       GROUP BY c.id, c.name, c.color ORDER BY SUM(t.amount_cents) DESC`,
      this.finance.userId, isoFromMillis(zonedDayStartMs(start, this.finance.settings.appTimezone)), this.endOfDay(end),
    );
    return rows.map((r) => ({ category_id: r.id, category: r.name, color: r.color, amount: formatCents(r.amount) }));
  }

  /** Same points as the Python version, computed from one pass over the data. */
  async assetHistory(start: string, end: string, interval: Interval = "monthly") {
    const userId = this.finance.userId;
    const accounts = await this.db.all<AccountRow>("SELECT * FROM accounts WHERE user_id = ? AND is_archived = 0", userId);
    const pointDates: string[] = [];
    let [y, m] = dateParts(start);
    let cursor = start;
    while (cursor <= end) {
      [y, m] = dateParts(cursor);
      const next = interval === "yearly" ? ymd(y + 1, 1, 1) : interval === "daily" ? addDays(cursor, 1) : m === 12 ? ymd(y + 1, 1, 1) : ymd(y, m + 1, 1);
      const pointDate = addDays(next, -1) < end ? addDays(next, -1) : end;
      pointDates.push(pointDate);
      cursor = next;
    }
    if (!pointDates.length || !accounts.length) return pointDates.map((date) => ({ date, assets: formatCents(0) }));

    const lastAt = this.endOfDay(pointDates[pointDates.length - 1]);
    const ids = accounts.map((a) => a.id);
    const movements = await this.db.all<{ account_id: string; occurred_at: string; impact: number }>(
      `SELECT account_id, occurred_at, CASE WHEN type = 'income' THEN amount_cents WHEN type = 'expense' THEN -amount_cents
         WHEN transfer_direction = 'credit' THEN amount_cents WHEN transfer_direction = 'debit' THEN -amount_cents ELSE 0 END AS impact
       FROM transactions WHERE user_id = ? AND occurred_at <= ? ORDER BY occurred_at`, userId, lastAt);
    const investmentIds = new Set(accounts.filter((a) => a.account_type === "investment").map((a) => a.id));
    const valuations = investmentIds.size
      ? await this.db.all<{ account_id: string; valued_on: string; amount_cents: number }>(
          "SELECT account_id, valued_on, amount_cents FROM account_valuations WHERE user_id = ? ORDER BY valued_on", userId)
      : [];
    const known = new Set(ids);
    const running = new Map(accounts.map((a) => [a.id, Number(a.initial_balance_cents)]));
    let index = 0;
    const marks = new Map<string, number>();
    let valuationIndex = 0;
    const points = [];
    for (const pointDate of pointDates) {
      const at = this.endOfDay(pointDate);
      while (index < movements.length && movements[index].occurred_at <= at) {
        const move = movements[index++];
        if (known.has(move.account_id)) running.set(move.account_id, (running.get(move.account_id) ?? 0) + Number(move.impact));
      }
      while (valuationIndex < valuations.length && valuations[valuationIndex].valued_on <= pointDate) {
        const v = valuations[valuationIndex++];
        if (investmentIds.has(v.account_id)) marks.set(v.account_id, Number(v.amount_cents));
      }
      let total = 0;
      for (const account of accounts) {
        total += marks.get(account.id) ?? running.get(account.id) ?? 0;
      }
      points.push({ date: pointDate, assets: formatCents(total) });
    }
    return points;
  }
}
