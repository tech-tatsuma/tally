// End-to-end tests of the Sites API (ports of backend/tests/*.py) against the
// built Worker running in workerd with a local D1 database.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startSite } from "./helpers/sites.mjs";

const LEGACY_HASH = "scrypt$16384$8$1$MDEyMzQ1Njc4OWFiY2RlZg==$_JM2bqhtH-H6HK6DPUwGgrAS3faCzvVO2_YdZYun6ww=";
const LEGACY_PASSWORD = "LegacyPassw0rd!";
const LEGACY_MCP_SECRET = "tlly_mcpurl_legacysecretvalue0123456789abcdef";
const LEGACY_MCP_HASH = "08783dfff6091808f0565e9009b69643fecbff1a97402ea36be572287cb572ce";

const tokyoToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
const addDays = (date, n) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function setup(site, email = "owner@example.com") {
  const client = await site.user("Owner", email);
  const main = (await client("/accounts", { method: "POST", body: { name: "Main", account_type: "bank", initial_balance: "10000" } })).data;
  const savings = (await client("/accounts", { method: "POST", body: { name: "Savings", account_type: "bank", initial_balance: "5000" } })).data;
  const categories = (await client("/categories")).data;
  const expense = categories.find((c) => c.type === "expense");
  const income = categories.find((c) => c.type === "income");
  return { client, main, savings, expense, income };
}

const balance = async (client, id) => (await client(`/accounts/${id}`)).data.current_balance;

describe("auth, sessions and roles", () => {
  let site;
  before(async () => { site = await startSite({ ADMIN_EMAIL: "Owner@example.com" }); });
  after(() => site.dispose());

  test("register normalises email, seeds starter categories and keeps a 30-day session", async () => {
    const res = await site.api("/auth/register", { method: "POST", body: { name: "Second", email: "SECOND@example.com", password: "StrongPassword123" } });
    assert.equal(res.status, 201);
    assert.equal(res.data.email, "second@example.com");
    assert.equal(res.data.role, "user");
    const cookie = res.headers.get("set-cookie");
    assert.match(cookie, /tally_session=tlly_sess_/);
    assert.match(cookie, /Max-Age=2592000/);
    assert.match(cookie, /HttpOnly/);
    const client = (p, o = {}) => site.api(p, { ...o, cookie: cookie.split(";")[0] });
    const categories = (await client("/categories")).data;
    assert.ok(categories.some((c) => c.name === "食費"));
    assert.ok(categories.some((c) => c.name === "給与"));
    assert.equal(new Set(categories.map((c) => c.color)).size, categories.length);
    assert.deepEqual((await client("/accounts")).data, []);
    const login = await site.api("/auth/login", { method: "POST", body: { email: "second@example.com", password: "StrongPassword123", remember_me: false } });
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie"), /Max-Age=86400/);
  });

  test("ADMIN_EMAIL decides who becomes administrator", async () => {
    const first = await site.user("First", "someone@example.com");
    const admin = await site.user("Owner", "owner@example.com");
    assert.equal(first.user.role, "user");
    assert.equal(admin.user.role, "admin");
    assert.equal((await first("/admin/users")).status, 403);
    assert.equal((await admin("/admin/users")).status, 200);
  });

  test("bad credentials, duplicate email and weak password are rejected", async () => {
    assert.equal((await site.api("/auth/login", { method: "POST", body: { email: "owner@example.com", password: "wrongpassword1" } })).status, 401);
    assert.equal((await site.api("/auth/register", { method: "POST", body: { name: "Dup", email: "owner@example.com", password: "StrongPassword123" } })).status, 409);
    assert.equal((await site.api("/auth/register", { method: "POST", body: { name: "Weak", email: "weak@example.com", password: "onlyletters" } })).status, 422);
    assert.equal((await site.api("/auth/me")).status, 401);
  });

  test("password reset is one-time and revokes sessions", async () => {
    const client = await site.user("Reset", "reset@example.com");
    const forgot = await site.api("/auth/forgot-password", { method: "POST", body: { email: "reset@example.com" } });
    assert.ok(forgot.data.debug_reset_token.startsWith("tlly_reset_"));
    const token = forgot.data.debug_reset_token;
    assert.equal((await site.api("/auth/reset-password", { method: "POST", body: { token, new_password: "UpdatedPassword123" } })).status, 204);
    assert.equal((await client("/auth/me")).status, 401);
    assert.equal((await site.api("/auth/login", { method: "POST", body: { email: "reset@example.com", password: "UpdatedPassword123" } })).status, 200);
    assert.equal((await site.api("/auth/reset-password", { method: "POST", body: { token, new_password: "AnotherPassword123" } })).status, 400);
  });

  test("administrator can issue a reset link instead of SMTP mail", async () => {
    const admin = await site.user("Owner", "owner@example.com");
    const target = await site.user("Forgetful", "forgetful@example.com");
    assert.equal((await target(`/admin/users/${admin.user.id}/reset-link`, { method: "POST" })).status, 403);
    const res = await admin(`/admin/users/${target.user.id}/reset-link`, { method: "POST" });
    assert.equal(res.status, 201);
    const token = new URL(res.data.url).searchParams.get("token");
    assert.equal((await site.api("/auth/reset-password", { method: "POST", body: { token, new_password: "RecoveredPass123" } })).status, 204);
  });

  test("admin user management keeps at least one admin and cannot disable self", async () => {
    const admin = await site.user("Owner", "owner@example.com");
    assert.equal((await admin(`/admin/users/${admin.user.id}`, { method: "PATCH", body: { is_active: false } })).status, 409);
    assert.equal((await admin(`/admin/users/${admin.user.id}`, { method: "PATCH", body: { role: "user" } })).status, 409);
    const other = await site.user("Other", "other@example.com");
    const promoted = await admin(`/admin/users/${other.user.id}`, { method: "PATCH", body: { role: "admin" } });
    assert.equal(promoted.data.role, "admin");
    const disabled = await admin(`/admin/users/${other.user.id}`, { method: "PATCH", body: { is_active: false } });
    assert.equal(disabled.data.is_active, false);
    assert.equal((await other("/auth/me")).status, 401);
  });

  test("profile update, password change and logout", async () => {
    const client = await site.user("Profile", "profile@example.com");
    const updated = await client("/auth/me", { method: "PATCH", body: { name: "新しい名前", currency: "USD" } });
    assert.equal(updated.data.name, "新しい名前");
    assert.equal(updated.data.currency, "USD");
    assert.equal((await client("/auth/change-password", { method: "POST", body: { current_password: "nope", new_password: "ChangedPassword123" } })).status, 400);
    assert.equal((await client("/auth/change-password", { method: "POST", body: { current_password: "StrongPassword123", new_password: "ChangedPassword123" } })).status, 204);
    assert.equal((await client("/auth/logout", { method: "POST" })).status, 204);
    assert.equal((await client("/auth/me")).status, 401);
  });

  test("API tokens authenticate as Bearer and are user-scoped", async () => {
    const client = await site.user("Tokens", "tokens@example.com");
    const created = await client("/auth/api-tokens", { method: "POST", body: { name: "MCP", expires_in_days: 30 } });
    assert.equal(created.status, 201);
    assert.ok(created.data.token.startsWith("tlly_mcp_"));
    const me = await site.api("/auth/me", { headers: { authorization: `Bearer ${created.data.token}` } });
    assert.equal(me.data.email, "tokens@example.com");
    assert.equal((await client(`/auth/api-tokens/${created.data.id}`, { method: "DELETE" })).status, 204);
    assert.equal((await site.api("/auth/me", { headers: { authorization: `Bearer ${created.data.token}` } })).status, 401);
  });
});

describe("finance", () => {
  let site;
  before(async () => { site = await startSite(); });
  after(() => site.dispose());

  test("finance data is isolated per user", async () => {
    const { client } = await setup(site, "iso-a@example.com");
    const other = await site.user("B", "iso-b@example.com");
    await other("/accounts", { method: "POST", body: { name: "Private", initial_balance: "500" } });
    assert.deepEqual((await client("/accounts")).data.map((a) => a.name), ["Main", "Savings"]);
    assert.deepEqual((await other("/accounts")).data.map((a) => a.name), ["Private"]);
    const privateId = (await other("/accounts")).data[0].id;
    assert.equal((await client(`/accounts/${privateId}`)).status, 404);
  });

  test("transaction create, update, delete and balance", async () => {
    const { client, main, expense, income } = await setup(site, "tx@example.com");
    const now = new Date().toISOString();
    const tx = (await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "850", occurred_at: now, title: "Lunch" } })).data;
    assert.equal(tx.amount, "850.00");
    assert.equal(await balance(client, main.id), "9150.00");
    const updated = await client(`/transactions/${tx.id}`, { method: "PATCH", body: { amount: "980", journal: "美味しかった" } });
    assert.equal(updated.data.amount, "980.00");
    assert.equal(updated.data.journal, "美味しかった");
    assert.equal((await client(`/transactions/${tx.id}`, { method: "DELETE" })).status, 204);
    assert.equal(await balance(client, main.id), "10000.00");
    await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: income.id, type: "income", amount: "2000", occurred_at: now, title: "Work" } });
    assert.equal(await balance(client, main.id), "12000.00");
    const mismatch = await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: income.id, type: "expense", amount: "1", occurred_at: now, title: "x" } });
    assert.equal(mismatch.status, 422);
    const invalid = await client("/transactions", { method: "POST", body: { account_id: main.id, type: "expense", amount: "-1", occurred_at: now, title: "x" } });
    assert.equal(invalid.status, 422);
    assert.ok(Array.isArray(invalid.data.detail));
  });

  test("moving a transaction between accounts updates both balances", async () => {
    const { client, main, savings, expense } = await setup(site, "move@example.com");
    const tx = (await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "1200", occurred_at: new Date().toISOString(), title: "Moved" } })).data;
    assert.equal(await balance(client, main.id), "8800.00");
    await client(`/transactions/${tx.id}`, { method: "PATCH", body: { account_id: savings.id } });
    assert.equal(await balance(client, main.id), "10000.00");
    assert.equal(await balance(client, savings.id), "3800.00");
  });

  test("transfers keep total assets and bulk delete removes both legs", async () => {
    const { client, main, savings } = await setup(site, "transfer@example.com");
    const transfer = (await client("/transactions", { method: "POST", body: { account_id: main.id, destination_account_id: savings.id, type: "transfer", amount: "3000", occurred_at: new Date().toISOString(), title: "Move" } })).data;
    assert.equal(await balance(client, main.id), "7000.00");
    assert.equal(await balance(client, savings.id), "8000.00");
    assert.equal((await client("/dashboard")).data.total_assets, "15000.00");
    assert.equal((await client(`/transactions/${transfer.id}`, { method: "PATCH", body: { amount: "1" } })).status, 409);
    const deleted = await client("/transactions/bulk-delete", { method: "POST", body: { transaction_ids: [transfer.id] } });
    assert.equal(deleted.data.deleted, 2);
    assert.equal((await client("/transactions")).data.total, 0);
  });

  test("bulk category update and >100 id bulk-delete validation", async () => {
    const { client, main, expense } = await setup(site, "bulk@example.com");
    const other = (await client("/categories", { method: "POST", body: { name: "Dining", type: "expense" } })).data;
    const ids = [];
    for (const title of ["First", "Second"]) {
      ids.push((await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "500", occurred_at: new Date().toISOString(), title } })).data.id);
    }
    const updated = await client("/transactions/bulk-category", { method: "POST", body: { transaction_ids: ids, category_id: other.id } });
    assert.deepEqual([...new Set(updated.data.map((t) => t.category_id))], [other.id]);
    const many = Array.from({ length: 101 }, () => crypto.randomUUID());
    assert.equal((await client("/transactions/bulk-delete", { method: "POST", body: { transaction_ids: many } })).status, 404);
    const tooMany = Array.from({ length: 1001 }, () => crypto.randomUUID());
    assert.equal((await client("/transactions/bulk-delete", { method: "POST", body: { transaction_ids: tooMany } })).status, 422);
  });

  test("transaction list filters, keyword search and pagination", async () => {
    const { client, main, savings, expense } = await setup(site, "list@example.com");
    for (let i = 0; i < 5; i++) {
      await client("/transactions", { method: "POST", body: { account_id: i % 2 ? savings.id : main.id, category_id: expense.id, type: "expense", amount: String(100 + i), occurred_at: `2026-08-0${i + 1}T03:00:00Z`, title: `買い物${i}`, journal: i === 3 ? "特別な日" : null } });
    }
    const page = await client("/transactions?page=1&page_size=2");
    assert.equal(page.data.total, 5);
    assert.equal(page.data.items.length, 2);
    assert.equal(page.data.items[0].title, "買い物4");
    assert.equal((await client(`/transactions?account_id=${savings.id}`)).data.total, 2);
    assert.equal((await client(`/transactions?keyword=${encodeURIComponent("特別")}`)).data.items[0].title, "買い物3");
    assert.equal((await client("/transactions?start=2026-08-02T00:00:00Z&end=2026-08-03T23:59:59Z")).data.total, 2);
    assert.equal((await client("/transactions?page_size=101")).status, 422);
  });

  test("recurring transactions are idempotent and due-today rules post at creation", async () => {
    const { client, main, expense } = await setup(site, "recurring@example.com");
    const rent = (await client("/recurring-transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "80000", title: "Rent", frequency: "monthly", start_date: "2026-08-01", execution_day: 25 } })).data;
    assert.equal(rent.next_execution_date, "2026-08-25");
    assert.equal((await client("/recurring-transactions/process?target_date=2026-08-25", { method: "POST" })).data.created, 1);
    assert.equal((await client("/recurring-transactions/process?target_date=2026-08-25", { method: "POST" })).data.created, 0);
    const today = tokyoToday();
    const [y, m, d] = today.split("-").map(Number);
    const due = (await client("/recurring-transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "500", title: "Due today", frequency: "monthly", start_date: `${today.slice(0, 7)}-01`, execution_day: d } })).data;
    assert.ok(due.next_execution_date > today);
    const posted = (await client("/transactions?keyword=Due%20today")).data.items;
    assert.equal(posted.length, 1);
    assert.equal(posted[0].occurred_at.slice(0, 10), today);
    void y; void m;
    const updated = await client(`/recurring-transactions/${rent.id}`, { method: "PATCH", body: { amount: "1500", execution_day: 20, title: "Updated" } });
    assert.equal(updated.data.amount, "1500.00");
    assert.equal(updated.data.execution_day, 20);
    assert.equal((await client(`/recurring-transactions/${rent.id}/disable`, { method: "POST" })).data.enabled, false);
    assert.equal((await client(`/recurring-transactions/${rent.id}/enable`, { method: "POST" })).data.enabled, true);
    assert.equal((await client(`/recurring-transactions/${rent.id}`, { method: "DELETE" })).status, 204);
    assert.equal((await client("/recurring-transactions", { method: "POST", body: { account_id: main.id, type: "transfer", amount: "1", title: "x", frequency: "monthly", start_date: "2026-08-01", execution_day: 1 } })).status, 422);
  });

  test("overdue recurring rules are caught up automatically when the app is opened", async () => {
    const { client, main, expense } = await setup(site, "catchup@example.com");
    const today = tokyoToday();
    const start = addDays(today, -70);
    const rule = (await client("/recurring-transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "1000", title: "Gym", frequency: "monthly", start_date: start, execution_day: Number(start.slice(8, 10)) } })).data;
    // Rewind as if the rule had been waiting while nobody opened the site.
    await site.db.prepare("UPDATE recurring_transactions SET next_execution_date = ? WHERE id = ?").bind(start, rule.id).run();
    await site.db.prepare("DELETE FROM transactions WHERE recurring_transaction_id = ?").bind(rule.id).run();
    // ...and as if the last automatic run was more than an hour ago.
    await site.db.prepare("UPDATE app_meta SET value = '2000-01-01T00:00:00.000000Z' WHERE key LIKE 'auto:%'").run();
    const first = await site.user("Owner", "catchup@example.com");
    await first("/auth/me");
    const posted = (await first("/transactions?keyword=Gym")).data.items;
    assert.ok(posted.length >= 2, `expected catch-up rows, got ${posted.length}`);
    assert.equal(posted.at(-1).occurred_at.slice(0, 10), start);
    const after = (await first("/recurring-transactions")).data.find((r) => r.id === rule.id);
    assert.ok(after.next_execution_date > today);
  });

  test("credit card settles month-end close on the 27th of the next month", async () => {
    const { client, main, expense } = await setup(site, "credit@example.com");
    const card = (await client("/accounts", { method: "POST", body: { name: "Card", account_type: "credit", credit_closing_day: 31, credit_payment_day: 27, credit_payment_account_id: main.id } })).data;
    assert.equal(card.credit_payment_month_offset, 1);
    await client("/transactions", { method: "POST", body: { account_id: card.id, category_id: expense.id, type: "expense", amount: "3000", occurred_at: "2026-08-31T23:59:59.999999+09:00", title: "Groceries" } });
    await client("/transactions", { method: "POST", body: { account_id: card.id, category_id: expense.id, type: "expense", amount: "500", occurred_at: "2026-09-01T00:00:00+09:00", title: "After closing" } });
    const process = (date) => client(`/credit-settlements/process?target_date=${date}`, { method: "POST" }).then((r) => r.data.settled);
    assert.equal(await process("2026-08-27"), 0);
    assert.equal(await process("2026-09-26"), 0);
    assert.equal(await process("2026-09-27"), 1);
    assert.equal(await balance(client, card.id), "-500.00");
    assert.equal(await balance(client, main.id), "7000.00");
    assert.equal(await process("2026-09-27"), 0);
    const settlements = (await client(`/accounts/${card.id}/credit-settlements`)).data;
    assert.deepEqual(settlements.map((s) => [s.period_key, s.amount, s.settled_on]), [["2026-08", "3000.00", "2026-09-27"]]);
    assert.equal(await process("2026-10-27"), 1);
    assert.equal(await balance(client, card.id), "0.00");
    await client("/transactions", { method: "POST", body: { account_id: card.id, category_id: expense.id, type: "expense", amount: "400", occurred_at: "2026-08-20T00:00:00Z", title: "Late entry" } });
    assert.equal(await process("2026-10-27"), 0);
    assert.equal(await process("2026-11-27"), 1);
    assert.equal((await client(`/accounts/${card.id}/credit-settlements`)).data[0].amount, "400.00");
    assert.equal((await client("/accounts", { method: "POST", body: { name: "Bad", account_type: "credit", credit_payment_day: 27 } })).status, 422);
    assert.equal((await client(`/accounts/${main.id}`, { method: "PATCH", body: { credit_closing_day: 31, credit_payment_day: 27, credit_payment_account_id: card.id } })).status, 422);
  });

  test("card top-ups are billed, bills can be corrected and late charges attached to a past bill", async () => {
    const { client, main, savings, expense } = await setup(site, "credit-fix@example.com");
    const card = (await client("/accounts", { method: "POST", body: { name: "Card", account_type: "credit", credit_closing_day: 31, credit_payment_day: 27, credit_payment_account_id: main.id } })).data;
    const process = (date) => client(`/credit-settlements/process?target_date=${date}`, { method: "POST" }).then((r) => r.data.settled);
    await client("/transactions", { method: "POST", body: { account_id: card.id, category_id: expense.id, type: "expense", amount: "1000", occurred_at: "2026-10-05T03:00:00Z", title: "Shop" } });
    // A PayPay top-up paid by card: a transfer out of the card is part of the bill.
    await client("/transactions", { method: "POST", body: { account_id: card.id, destination_account_id: savings.id, type: "transfer", amount: "5000", occurred_at: "2026-10-10T03:00:00Z", title: "PayPayチャージ" } });
    assert.equal(await process("2026-11-27"), 1);
    let [settlement] = (await client(`/accounts/${card.id}/credit-settlements`)).data;
    assert.equal(settlement.amount, "6000.00");
    assert.equal(await balance(client, card.id), "0.00");
    assert.equal(await balance(client, main.id), "4000.00");
    // The card company actually withdrew a different amount: correct the bill.
    const fixed = await client(`/accounts/${card.id}/credit-settlements/${settlement.id}`, { method: "PATCH", body: { amount: "5800" } });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.data));
    assert.equal(fixed.data.amount, "5800.00");
    assert.equal(await balance(client, main.id), "4200.00");
    assert.equal(await balance(client, card.id), "-200.00");
    // A charge found later that was in that bill is attached to it, not swept into the next one.
    const late = (await client("/transactions", { method: "POST", body: { account_id: card.id, category_id: expense.id, type: "expense", amount: "300", occurred_at: "2026-10-20T03:00:00Z", title: "Forgotten" } })).data;
    const attached = await client(`/transactions/${late.id}`, { method: "PATCH", body: { credit_settlement_id: settlement.id } });
    assert.equal(attached.data.credit_settlement_id, settlement.id);
    assert.equal(await process("2026-12-27"), 0);
    assert.equal((await client(`/transactions/${late.id}`, { method: "PATCH", body: { credit_settlement_id: crypto.randomUUID() } })).status, 422);
    assert.equal((await client(`/accounts/${main.id}/credit-settlements/${settlement.id}`, { method: "PATCH", body: { amount: "1" } })).status, 404);
  });

  test("investment valuations replace the balance from their day", async () => {
    const { client, main } = await setup(site, "invest@example.com");
    const account = (await client("/accounts", { method: "POST", body: { name: "Brokerage", account_type: "investment", initial_balance: "1000" } })).data;
    const today = tokyoToday();
    const yesterday = addDays(today, -1);
    await client(`/accounts/${account.id}/valuations`, { method: "POST", body: { valued_on: yesterday, amount: "200000" } });
    assert.equal(await balance(client, account.id), "200000.00");
    await client(`/accounts/${account.id}/valuations`, { method: "POST", body: { valued_on: today, amount: "210000" } });
    await client(`/accounts/${account.id}/valuations`, { method: "POST", body: { valued_on: today, amount: "205000" } });
    assert.equal(await balance(client, account.id), "205000.00");
    const list = (await client(`/accounts/${account.id}/valuations`)).data;
    assert.equal(list.length, 2);
    assert.equal((await client("/account-valuations")).data.length, 2);
    assert.equal((await client(`/accounts/${main.id}/valuations`, { method: "POST", body: { valued_on: today, amount: "1" } })).status, 422);
    assert.equal((await client(`/accounts/${account.id}/valuations`, { method: "POST", body: { valued_on: addDays(today, 1), amount: "1" } })).status, 422);
    await client(`/accounts/${account.id}/valuations/${list.find((v) => v.valued_on === today).id}`, { method: "DELETE" });
    assert.equal(await balance(client, account.id), "200000.00");
  });

  test("cashflow, category ranking and asset history", async () => {
    const { client, main, expense, income } = await setup(site, "analytics@example.com");
    await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: income.id, type: "income", amount: "3000", occurred_at: "2026-08-02T00:00:00Z", title: "Income" } });
    await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "1200", occurred_at: "2026-08-03T00:00:00Z", title: "Expense" } });
    const cashflow = (await client("/analytics/cashflow?from=2026-08-01&to=2026-08-31")).data;
    assert.deepEqual(cashflow, [{ period: "2026-08", income: "3000.00", expense: "1200.00", net: "1800.00" }]);
    const history = (await client("/analytics/assets?from=2026-07-01&to=2026-08-31")).data;
    assert.deepEqual(history, [{ date: "2026-07-31", assets: "15000.00" }, { date: "2026-08-31", assets: "16800.00" }]);
    const daily = (await client("/analytics/assets?from=2026-08-01&to=2026-08-03&interval=daily")).data;
    assert.deepEqual(daily.map((p) => p.assets), ["15000.00", "18000.00", "16800.00"]);
    const slice = await client("/analytics/assets?from=2026-08-02&to=2026-08-03&interval=daily");
    assert.deepEqual(slice.data, daily.slice(1));
    const single = await client("/analytics/assets?from=2026-08-03&to=2026-08-03&interval=daily");
    assert.deepEqual(single.data, daily.slice(2));
    const ranking = (await client("/analytics/categories?from=2026-08-01&to=2026-08-31")).data;
    assert.equal(ranking[0].amount, "1200.00");
    assert.equal((await client("/analytics/cashflow?from=2026-08-01")).status, 422);
  });

  test("categories: rename, recolor, switch unused type, refuse when in use or duplicate", async () => {
    const { client, main, expense, income } = await setup(site, "category@example.com");
    const renamed = await client(`/categories/${expense.id}`, { method: "PATCH", body: { name: "食料品", color: "#ff9100" } });
    assert.equal(renamed.data.name, "食料品");
    assert.equal((await client(`/categories/${expense.id}`, { method: "PATCH", body: { type: "income" } })).data.type, "income");
    await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: income.id, type: "income", amount: "2000", occurred_at: new Date().toISOString(), title: "Work" } });
    const inUse = await client(`/categories/${income.id}`, { method: "PATCH", body: { type: "expense" } });
    assert.equal(inUse.status, 409);
    assert.match(inUse.data.detail, /in use/);
    assert.equal((await client(`/categories/${income.id}`, { method: "DELETE" })).status, 409);
    assert.equal((await client("/categories", { method: "POST", body: { name: "食料品", type: "income" } })).status, 409);
    assert.equal((await client("/categories", { method: "POST", body: { name: "x", type: "expense", color: "red" } })).status, 422);
  });

  test("PayPay CSV preview filters card, wallet and charge rows (UTF-8 and Shift_JIS)", async () => {
    const { client, main } = await setup(site, "paypay@example.com");
    const card = (await client("/accounts", { method: "POST", body: { name: "PayPay card", account_type: "credit" } })).data;
    const wallet = (await client("/accounts", { method: "POST", body: { name: "PayPay", account_type: "wallet" } })).data;
    const csv = "﻿取引日,出金金額（円）,入金金額（円）,取引内容,取引先,取引方法,取引番号\n2026/09/01 10:00:00,500,-,支払い,カード店,PayPayカード Mastercard,card-1\n2026/09/01 11:00:00,\"1,300\",-,支払い,残高店,PayPay残高,wallet-1\n2026/09/01 12:00:00,-,1000,チャージ,PayPay,ゆうちょ銀行,charge-1\n";
    const upload = async (accountId, bytes) => {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "text/csv" }), "paypay.csv");
      return site.api(`/accounts/${accountId}/paypay-import/preview`, { method: "POST", raw: form, cookie: client.cookie });
    };
    const cardResponse = await upload(card.id, new TextEncoder().encode(csv));
    assert.equal(cardResponse.status, 200, JSON.stringify(cardResponse.data));
    const cardRows = cardResponse.data.items;
    assert.deepEqual(cardRows.map((r) => r.source_id), ["card-1"]);
    const walletRows = (await upload(wallet.id, new TextEncoder().encode(csv))).data.items;
    assert.deepEqual(walletRows.map((r) => r.kind), ["transaction"], "charges are entered by hand, not imported");
    assert.equal(walletRows[0].amount, "1300");
    // "取引日,出金" etc. encoded as Shift_JIS (cp932).
    const sjis = Uint8Array.from(Buffer.from("8EE688F893FA2C8F6F8BE08BE08A7A8169897E816A2C93FC8BE08BE08A7A8169897E816A2C8EE688F893E097652C8EE688F890E62C8EE688F895FB96402C8EE688F894D48D860A323032362F30392F30322031303A30303A30302C3730302C2D2C8E7895A582A22C827282698268827293582C506179506179834A815B83682C736A69732D310A", "hex"));
    const sjisRows = await upload(card.id, sjis);
    assert.equal(sjisRows.status, 200, JSON.stringify(sjisRows.data));
    assert.equal(sjisRows.data.items[0].source_id, "sjis-1");
    const applied = await client(`/accounts/${wallet.id}/paypay-import`, { method: "POST", body: { items: walletRows.map(({ source_id, occurred_at, amount, title, description, type, kind }) => ({ source_id, occurred_at, amount, title, description, type, kind, include: true })), transfer_source_account_id: main.id } });
    assert.equal(applied.data.created, 1);
    assert.equal(await balance(client, wallet.id), "-1300.00");
    const again = (await upload(wallet.id, new TextEncoder().encode(csv))).data.items;
    assert.ok(again.every((r) => r.duplicate));
  });
});

describe("backup, restore and migration", () => {
  let site;
  before(async () => { site = await startSite({ ADMIN_EMAIL: "owner@example.com" }); });
  after(() => site.dispose());

  test("backup round trip restores the same rows", async () => {
    const { client, main, expense } = await setup(site, "owner@example.com");
    await client("/transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "850", occurred_at: "2026-08-14T00:00:00Z", title: "Lunch", journal: "A good day" } });
    const exported = (await client("/backup")).data;
    assert.equal(exported.schema_version, 2);
    assert.equal((await client("/backup/restore", { method: "POST", body: exported })).status, 409);
    const restored = await client("/backup/restore?confirm=true", { method: "POST", body: exported });
    assert.equal(restored.status, 200, JSON.stringify(restored.data));
    assert.equal(restored.data.restored.transactions, 1);
    const tx = (await client("/transactions")).data.items[0];
    assert.equal(tx.amount, "850.00");
    assert.equal(tx.journal, "A good day");
    const user = await site.user("Plain", "plain@example.com");
    assert.equal((await user("/backup")).status, 403);
  });

  test("a backup exported by the old PostgreSQL deployment restores unchanged", async () => {
    const client = await site.user("Owner", "owner@example.com");
    const acc = "11111111-1111-4111-8111-111111111111", cat = "22222222-2222-4222-8222-222222222222";
    const legacy = {
      schema_version: 1, exported_at: "2026-10-01T09:00:00.123456+00:00",
      data: {
        accounts: [{ id: acc, name: "旧メイン", account_type: "bank", institution_name: "みらい銀行", initial_balance: "1080000.00", currency: "JPY", description: null, is_archived: false, credit_closing_day: null, credit_payment_day: null, credit_payment_month_offset: null, credit_payment_account_id: null, created_at: "2026-08-14T01:02:03.456789+00:00", updated_at: "2026-08-14T01:02:03.456789+00:00" }],
        categories: [{ id: cat, name: "食費", type: "expense", icon: null, color: "#00c4cc", created_at: "2026-08-14T01:02:03+00:00", updated_at: "2026-08-14T01:02:03+00:00" }],
        credit_settlements: [], recurring_transactions: [],
        transactions: [{ id: "33333333-3333-4333-8333-333333333333", account_id: acc, category_id: cat, type: "expense", amount: "4200.50", occurred_at: "2026-09-30T15:30:00+00:00", title: "スーパー", description: null, journal: "日記", transfer_group_id: null, transfer_direction: null, recurring_transaction_id: null, recurring_period_key: null, credit_settlement_id: null, created_at: "2026-09-30T15:30:00+00:00", updated_at: "2026-09-30T15:30:00+00:00" }],
      },
    };
    const res = await client("/backup/restore?confirm=true", { method: "POST", body: legacy });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(await balance(client, acc), "1075799.50");
    const tx = (await client("/transactions")).data.items[0];
    assert.equal(tx.occurred_at, "2026-09-30T15:30:00.000000Z");
    const bad = await client("/backup/restore?confirm=true", { method: "POST", body: { ...legacy, data: { accounts: [] } } });
    assert.equal(bad.status, 422);
  });

  test("admin can delete all of their finance data", async () => {
    const client = await site.user("Owner", "owner@example.com");
    assert.equal((await client("/admin/data", { method: "DELETE" })).status, 409);
    const res = await client("/admin/data?confirm=true", { method: "DELETE" });
    assert.equal(res.status, 200);
    assert.deepEqual((await client("/accounts")).data, []);
  });
});

describe("whole-database migration from PostgreSQL", () => {
  let site;
  before(async () => { site = await startSite(); });
  after(() => site.dispose());

  const userId = "00000000-0000-0000-0000-000000000001";
  const dump = {
    format: "tally-full-dump", schema_version: 1, exported_at: "2026-12-05T00:00:00+00:00", source: "postgresql",
    tables: {
      users: [{ id: userId, name: "たつま", email: "Owner@Example.com", password_hash: LEGACY_HASH, role: "admin", is_active: true, timezone: "Asia/Tokyo", currency: "JPY", created_at: "2026-08-14T01:00:00.123456+00:00", updated_at: "2026-08-14T01:00:00.123456+00:00" }],
      user_sessions: [{ id: "00000000-0000-0000-0000-0000000000a1", user_id: userId, token_hash: "f".repeat(64), expires_at: "2026-09-14T01:00:00+00:00", last_used_at: "2026-08-14T01:00:00+00:00", revoked_at: null, created_at: "2026-08-14T01:00:00+00:00", updated_at: "2026-08-14T01:00:00+00:00" }],
      password_reset_tokens: [], api_tokens: [],
      mcp_connections: [{ id: "00000000-0000-0000-0000-0000000000b1", user_id: userId, secret_hash: LEGACY_MCP_HASH, secret_prefix: LEGACY_MCP_SECRET.slice(0, 18), last_used_at: null, revoked_at: null, created_at: "2026-08-14T01:00:00+00:00", updated_at: "2026-08-14T01:00:00+00:00" }],
      accounts: [
        { id: "00000000-0000-0000-0000-0000000000c1", user_id: userId, name: "メイン銀行", account_type: "bank", institution_name: "みらい銀行", initial_balance: "1080000.00", currency: "JPY", description: null, is_archived: false, credit_closing_day: null, credit_payment_day: null, credit_payment_month_offset: null, credit_payment_account_id: null, created_at: "2026-08-14T01:00:00+00:00", updated_at: "2026-08-14T01:00:00+00:00" },
        { id: "00000000-0000-0000-0000-0000000000c2", user_id: userId, name: "メインカード", account_type: "credit", institution_name: null, initial_balance: "0.00", currency: "JPY", description: null, is_archived: false, credit_closing_day: 31, credit_payment_day: 27, credit_payment_month_offset: 1, credit_payment_account_id: "00000000-0000-0000-0000-0000000000c1", created_at: "2026-08-14T01:00:01+00:00", updated_at: "2026-08-14T01:00:01+00:00" },
      ],
      categories: [{ id: "00000000-0000-0000-0000-0000000000d1", user_id: userId, name: "食費", type: "expense", icon: null, color: "#00c4cc", created_at: "2026-08-14T01:00:00+00:00", updated_at: "2026-08-14T01:00:00+00:00" }],
      credit_settlements: [{ id: "00000000-0000-0000-0000-0000000000e1", user_id: userId, credit_account_id: "00000000-0000-0000-0000-0000000000c2", payment_account_id: "00000000-0000-0000-0000-0000000000c1", period_key: "2026-08", amount: "4200.00", transfer_group_id: "00000000-0000-0000-0000-0000000000f9", settled_on: "2026-09-27", created_at: "2026-09-27T00:00:00+00:00", updated_at: "2026-09-27T00:00:00+00:00" }],
      recurring_transactions: [{ id: "00000000-0000-0000-0000-0000000000a9", user_id: userId, account_id: "00000000-0000-0000-0000-0000000000c1", category_id: "00000000-0000-0000-0000-0000000000d1", type: "expense", amount: "80000.00", title: "家賃", description: null, journal_template: null, frequency: "monthly", start_date: "2026-01-01", end_date: null, execution_day: 25, next_execution_date: "2099-01-25", enabled: true, created_at: "2026-08-14T01:00:00+00:00", updated_at: "2026-08-14T01:00:00+00:00" }],
      transactions: [
        { id: "00000000-0000-0000-0000-000000000101", user_id: userId, account_id: "00000000-0000-0000-0000-0000000000c2", category_id: "00000000-0000-0000-0000-0000000000d1", type: "expense", amount: "4200.00", occurred_at: "2026-08-10T03:00:00.654321+00:00", title: "スーパー", description: null, journal: "今日の出来事", transfer_group_id: null, transfer_direction: null, recurring_transaction_id: null, recurring_period_key: null, credit_settlement_id: "00000000-0000-0000-0000-0000000000e1", created_at: "2026-08-10T03:00:00+00:00", updated_at: "2026-08-10T03:00:00+00:00" },
        { id: "00000000-0000-0000-0000-000000000102", user_id: userId, account_id: "00000000-0000-0000-0000-0000000000c1", category_id: null, type: "transfer", amount: "4200.00", occurred_at: "2026-09-27T00:00:00+00:00", title: "メインカード 自動引き落とし", description: null, journal: null, transfer_group_id: "00000000-0000-0000-0000-0000000000f9", transfer_direction: "debit", recurring_transaction_id: null, recurring_period_key: null, credit_settlement_id: null, created_at: "2026-09-27T00:00:00+00:00", updated_at: "2026-09-27T00:00:00+00:00" },
        { id: "00000000-0000-0000-0000-000000000103", user_id: userId, account_id: "00000000-0000-0000-0000-0000000000c2", category_id: null, type: "transfer", amount: "4200.00", occurred_at: "2026-09-27T00:00:00+00:00", title: "メインカード 自動引き落とし", description: null, journal: null, transfer_group_id: "00000000-0000-0000-0000-0000000000f9", transfer_direction: "credit", recurring_transaction_id: null, recurring_period_key: null, credit_settlement_id: null, created_at: "2026-09-27T00:00:00+00:00", updated_at: "2026-09-27T00:00:00+00:00" },
        { id: "00000000-0000-0000-0000-000000000104", user_id: userId, account_id: "00000000-0000-0000-0000-0000000000c1", category_id: "00000000-0000-0000-0000-0000000000d1", type: "expense", amount: "80000.00", occurred_at: "2026-11-25T00:00:00+00:00", title: "家賃", description: null, journal: null, transfer_group_id: null, transfer_direction: null, recurring_transaction_id: "00000000-0000-0000-0000-0000000000a9", recurring_period_key: "2026-11", credit_settlement_id: null, created_at: "2026-11-25T00:00:00+00:00", updated_at: "2026-11-25T00:00:00+00:00" },
      ],
      account_valuations: [],
    },
  };

  test("status reports an empty database", async () => {
    assert.deepEqual((await site.api("/migration/status")).data, { needs_import: true });
  });

  test("import requires the administrator's password from the dump", async () => {
    const wrong = await site.api("/migration/import", { method: "POST", body: { email: "owner@example.com", password: "nottheone123", dump } });
    assert.equal(wrong.status, 403);
    assert.equal((await site.api("/migration/import", { method: "POST", body: { email: "owner@example.com", password: LEGACY_PASSWORD, dump: { format: "other" } } })).status, 422);
  });

  test("importing keeps ids, password, MCP URL and balances, then locks", async () => {
    const res = await site.api("/migration/import", { method: "POST", body: { email: "owner@example.com", password: LEGACY_PASSWORD, dump } });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.imported.transactions, 4);
    assert.equal(res.data.user.id, userId);
    const login = await site.api("/auth/login", { method: "POST", body: { email: "owner@example.com", password: LEGACY_PASSWORD } });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const client = (p, o = {}) => site.api(p, { ...o, cookie });
    const accounts = (await client("/accounts")).data;
    assert.deepEqual(accounts.map((a) => [a.name, a.current_balance]), [["メイン銀行", "995800.00"], ["メインカード", "0.00"]]);
    assert.equal((await client("/transactions")).data.total, 4);
    assert.equal((await client(`/transactions/00000000-0000-0000-0000-000000000101`)).data.occurred_at, "2026-08-10T03:00:00.654321Z");
    assert.equal((await client("/auth/me")).data.role, "admin");
    // The MCP capability URL issued by the old server keeps working.
    const mcp = await site.request(`/mcp/${LEGACY_MCP_SECRET}`, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_accounts", arguments: {} } } });
    assert.equal(mcp.status, 200);
    assert.equal(mcp.data.result.isError, false);
    assert.equal(JSON.parse(mcp.data.result.content[0].text).length, 2);
    // Locked once users exist.
    assert.equal((await site.api("/migration/import", { method: "POST", body: { email: "owner@example.com", password: LEGACY_PASSWORD, dump } })).status, 409);
    assert.deepEqual((await site.api("/migration/status")).data, { needs_import: false });
    // And the same data can be exported again in the same format.
    const full = (await client("/admin/full-export")).data;
    assert.equal(full.format, "tally-full-dump");
    assert.equal(full.tables.transactions.length, 4);
    assert.equal(full.tables.users[0].password_hash, LEGACY_HASH);
  });
});

describe("MCP over Streamable HTTP", () => {
  let site, client, url, main, expense;
  before(async () => {
    site = await startSite();
    ({ client, main, expense } = await setup(site, "mcp@example.com"));
    const created = await client("/auth/mcp-connection", { method: "POST" });
    assert.equal(created.status, 201);
    url = new URL(created.data.url).pathname;
  });
  after(() => site.dispose());

  const rpc = (method, params, id = 1) => site.request(url, { method: "POST", body: { jsonrpc: "2.0", id, method, params }, headers: { accept: "application/json, text/event-stream" } });
  const call = async (name, args = {}) => {
    const res = await rpc("tools/call", { name, arguments: args });
    return { ...res.data.result, value: res.data.result.isError ? null : JSON.parse(res.data.result.content[0].text) };
  };

  test("initialize, tools/list and notifications", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.status, 200);
    assert.equal(init.data.result.protocolVersion, "2025-06-18");
    assert.equal(init.data.result.serverInfo.name, "Tally — personal finance and journal");
    const note = await site.request(url, { method: "POST", body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    assert.equal(note.status, 202);
    const tools = (await rpc("tools/list", {})).data.result.tools;
    const names = new Set(tools.map((t) => t.name));
    for (const removed of ["create_account", "update_account", "delete_account", "delete_transaction"]) assert.ok(!names.has(removed));
    assert.equal(names.size, 18);
    assert.match(tools.find((t) => t.name === "list_transactions").description, /journal/);
    assert.equal((await site.request(url)).status, 405);
  });

  test("tools read and write the user's data", async () => {
    const created = await call("create_transaction", { account_id: main.id, transaction_type: "expense", amount: "1500", occurred_at: "2026-10-01T15:30:00+00:00", title: "カフェ", category_id: expense.id, journal: "雨の日" });
    assert.equal(created.isError, false);
    assert.equal(created.value.amount, "1500.00");
    const updated = await call("update_transaction", { transaction_id: created.value.id, amount: "1600" });
    assert.equal(updated.value.amount, "1600.00");
    assert.equal(updated.value.journal, "雨の日", "unspecified fields stay unchanged");
    // 2026-10-01T15:30Z is 2026-10-02 in Tokyo.
    const oct2 = await call("list_transactions", { start: "2026-10-02", end: "2026-10-02" });
    assert.equal(oct2.value.total, 1);
    assert.equal(oct2.value.items[0].journal, "雨の日");
    assert.equal((await call("list_transactions", { start: "2026-10-01", end: "2026-10-01" })).value.total, 0);
    assert.deepEqual((await call("list_transactions", { start: "2026-10-03", end: "2026-10-01" })).value, { error: "end must be on or after start" });
    const assets = await call("get_current_assets");
    assert.equal(assets.value.total_assets, "13400.00");
    const recurring = await call("create_recurring_transaction", { account_id: main.id, transaction_type: "expense", amount: "980", title: "Music", frequency: "monthly", start_date: "2099-01-01", execution_day: 5, category_id: expense.id });
    assert.equal(recurring.value.next_execution_date, "2099-01-05");
    assert.deepEqual((await call("disable_recurring_transaction", { recurring_id: recurring.value.id })).value, { disabled: recurring.value.id });
    assert.equal((await call("list_recurring_transactions")).value[0].enabled, false);
    assert.equal((await call("update_recurring_transaction", { recurring_id: recurring.value.id, amount: "1080" })).value.title, "Music");
    assert.deepEqual((await call("delete_recurring_transaction", { recurring_id: recurring.value.id })).value, { deleted: recurring.value.id });
    assert.equal((await call("get_cashflow_summary", { start: "2026-10-01", end: "2026-10-31" })).value[0].expense, "1600.00");
    assert.equal((await call("get_account", { account_id: crypto.randomUUID() })).isError, true);
    assert.equal((await call("get_transaction", { transaction_id: crypto.randomUUID() })).value.error, "not_found");
  });

  test("URLs are user-scoped and rotation revokes the old one", async () => {
    const other = await site.user("Other", "mcp-other@example.com");
    const otherUrl = new URL((await other("/auth/mcp-connection", { method: "POST" })).data.url).pathname;
    const res = await site.request(otherUrl, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_accounts", arguments: {} } } });
    assert.deepEqual(JSON.parse(res.data.result.content[0].text), []);
    const status = (await client("/auth/mcp-connection")).data;
    assert.ok(status.secret_prefix.startsWith("tlly_mcpurl_"));
    const rotated = new URL((await client("/auth/mcp-connection", { method: "POST" })).data.url).pathname;
    assert.notEqual(rotated, url);
    assert.equal((await site.request(url, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 404);
    assert.equal((await client("/auth/mcp-connection", { method: "DELETE" })).status, 204);
    assert.equal((await site.request(rotated, { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status, 404);
    url = rotated;
  });
});

describe("ChatGPT plugin via the fixed /mcp endpoint", () => {
  let site;
  before(async () => { site = await startSite(); });
  after(() => site.dispose());
  const sitesMcp = (body, chatgptId) => site.request("/mcp", { method: "POST", body, headers: chatgptId ? { "oai-authenticated-user-id": chatgptId, "oai-authenticated-user-email": "me@chatgpt.example" } : {} });

  test("discovery works, tools require a linked ChatGPT identity", async () => {
    const { client } = await setup(site, "plugin@example.com");
    const discover = await sitesMcp({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }, "cgpt-user-1");
    assert.deepEqual(discover.data.result.capabilities, { tools: {} });
    assert.ok(discover.data.result.supportedVersions.includes("2026-07-28"));
    assert.equal((await sitesMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, "cgpt-user-1")).data.result.tools.length, 18);
    const call = { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_accounts", arguments: {} } };
    const anonymous = await sitesMcp(call);
    assert.equal(anonymous.data.result.isError, true);
    const unlinked = await sitesMcp(call, "cgpt-user-1");
    assert.equal(unlinked.data.result.isError, true);
    assert.match(unlinked.data.result.content[0].text, /MCP連携/);

    // Status/link calls come through the Sites gate with the viewer's identity headers.
    const headers = { "oai-authenticated-user-id": "cgpt-user-1", "oai-authenticated-user-email": "me@chatgpt.example" };
    const status = await client("/auth/chatgpt-link", { headers });
    assert.deepEqual([status.data.available, status.data.linked], [true, false]);
    assert.equal((await client("/auth/chatgpt-link", { method: "POST" })).status, 409, "needs the Sites identity");
    const linked = await client("/auth/chatgpt-link", { method: "POST", headers });
    assert.equal(linked.status, 200);
    const accounts = await sitesMcp(call, "cgpt-user-1");
    assert.equal(accounts.data.result.isError, false);
    assert.deepEqual(JSON.parse(accounts.data.result.content[0].text).map((a) => a.name), ["Main", "Savings"]);
    assert.equal((await sitesMcp(call, "someone-else")).data.result.isError, true);

    // Another tally user linking the same ChatGPT account moves the link.
    const other = await site.user("Other", "plugin-other@example.com");
    await other("/auth/chatgpt-link", { method: "POST", headers });
    const now = JSON.parse((await sitesMcp({ ...call, id: 4 }, "cgpt-user-1")).data.result.content[0].text);
    assert.deepEqual(now, []);
    assert.equal((await other("/auth/chatgpt-link", { method: "DELETE" })).status, 204);
  });
});

describe("scheduler replacement", () => {
  let site;
  before(async () => { site = await startSite({ CRON_SECRET: "s3cret" }); });
  after(() => site.dispose());

  test("cron endpoint processes every active user and is hidden without the secret", async () => {
    const { client, main, expense } = await setup(site, "cron@example.com");
    const today = tokyoToday();
    const rule = (await client("/recurring-transactions", { method: "POST", body: { account_id: main.id, category_id: expense.id, type: "expense", amount: "100", title: "Daily-ish", frequency: "monthly", start_date: addDays(today, 1), execution_day: Number(addDays(today, 1).slice(8, 10)) } })).data;
    await site.db.prepare("UPDATE recurring_transactions SET next_execution_date = ? WHERE id = ?").bind(addDays(today, -1), rule.id).run();
    assert.equal((await site.api("/cron/run", { method: "POST" })).status, 404);
    assert.equal((await site.api("/cron/run", { method: "POST", headers: { "x-cron-secret": "wrong" } })).status, 404);
    const res = await site.api("/cron/run", { method: "POST", headers: { "x-cron-secret": "s3cret" } });
    assert.equal(res.status, 200);
    assert.equal(res.data.created, 1);
  });
});
