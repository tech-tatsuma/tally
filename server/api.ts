// HTTP API — port of backend/app/api/router.py, served at /api/v1/* by the Sites Worker.
import { AnalyticsService, Interval } from "./analytics";
import { AuthService, clearSessionCache } from "./auth";
import { BackupService, databaseIsEmpty, exportFullDump, importFullDump } from "./backup";
import { Db, HttpError, Row, Settings, Validator, formatCents, isUniqueViolation, newId, nowIso, normalizeUuid, parseDate, parseDateTime, readJson, updateStatement, validationError } from "./core";
import { FinanceService, appToday } from "./finance";
import {
  ApiTokenRow, CategoryRow, McpConnectionRow, RecurringRow, TRANSACTION_TYPES, TransactionType, UserRow, apiTokenRead,
  categoryRead, creditSettlementRead, mcpConnectionRead, recurringRead, transactionRead, userRead, valuationRead,
} from "./models";
import { previewPayPayImport } from "./paypay";
import {
  parseAccountCreate, parseAccountUpdate, parseAdminUserUpdate, parseApiTokenCreate, parseBulkCategory, parseBulkDelete, parseCategoryCreate,
  parseCategoryUpdate, parseForgotPassword, parseLogin, parsePasswordChange, parsePayPayApply, parseProfileUpdate, parseRecurringCreate,
  parseRecurringUpdate, parseRegister, parseResetPassword, parseTransactionCreate, parseTransactionUpdate, parseValuationCreate,
} from "./schemas";

export type Ctx = {
  db: Db;
  settings: Settings;
  request: Request;
  url: URL;
  params: Record<string, string>;
  waitUntil?: (promise: Promise<unknown>) => void;
};

type Handler = (ctx: Ctx) => Promise<Response>;

// ------------------------------------------------------------------ helpers

export const json = (data: unknown, status = 200, headers: HeadersInit = {}): Response =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

const noContent = (headers: HeadersInit = {}): Response => new Response(null, { status: 204, headers });

function cookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function sessionCookie(ctx: Ctx, token: string, rememberMe: boolean): string {
  const maxAge = (rememberMe ? ctx.settings.sessionDays : 1) * 86400;
  const secure = ctx.url.protocol === "https:" ? "; Secure" : "";
  return `${ctx.settings.cookieName}=${token}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

function clearCookie(ctx: Ctx): string {
  return `${ctx.settings.cookieName}=""; Max-Age=0; Path=/; HttpOnly; SameSite=Lax; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

const auth = (ctx: Ctx) => new AuthService(ctx.db, ctx.settings);

async function currentUser(ctx: Ctx): Promise<UserRow> {
  return auth(ctx).currentUser(ctx.request.headers.get("authorization"), cookie(ctx.request, ctx.settings.cookieName));
}

async function requireAdmin(ctx: Ctx): Promise<UserRow> {
  const user = await currentUser(ctx);
  if (user.role !== "admin") throw new HttpError(403, "Administrator permission is required");
  return user;
}

const finance = (ctx: Ctx, user: UserRow) => new FinanceService(ctx.db, user.id, ctx.settings);

function pathId(ctx: Ctx, name: string): string {
  const id = normalizeUuid(ctx.params[name]);
  if (!id) throw validationError([{ type: "uuid_parsing", loc: ["path", name], msg: "Input should be a valid UUID", input: ctx.params[name] }]);
  return id;
}

/** Query-string validation in FastAPI's error shape. */
class Query {
  issues: { type: string; loc: string[]; msg: string; input?: unknown }[] = [];
  constructor(private params: URLSearchParams) {}
  private raw(name: string) { const v = this.params.get(name); return v === null || v === "" ? null : v; }
  private fail(name: string, type: string, msg: string) { this.issues.push({ type, loc: ["query", name], msg, input: this.params.get(name) }); return undefined; }
  date(name: string, required: boolean, fallback?: string): string | undefined {
    const v = this.raw(name);
    if (v === null) return required ? this.fail(name, "missing", "Field required") : fallback;
    return parseDate(v) ?? this.fail(name, "date_parsing", "Input should be a valid date");
  }
  datetime(name: string): string | undefined {
    const v = this.raw(name);
    if (v === null) return undefined;
    return parseDateTime(v) ?? this.fail(name, "datetime_parsing", "Input should be a valid datetime");
  }
  uuid(name: string): string | undefined {
    const v = this.raw(name);
    if (v === null) return undefined;
    return normalizeUuid(v) ?? this.fail(name, "uuid_parsing", "Input should be a valid UUID");
  }
  int(name: string, fallback: number, ge: number, le?: number): number {
    const v = this.raw(name);
    if (v === null) return fallback;
    if (!/^[+-]?\d+$/.test(v)) return this.fail(name, "int_parsing", "Input should be a valid integer") ?? fallback;
    const n = Number(v);
    if (n < ge) return this.fail(name, "greater_than_equal", `Input should be greater than or equal to ${ge}`) ?? fallback;
    if (le !== undefined && n > le) return this.fail(name, "less_than_equal", `Input should be less than or equal to ${le}`) ?? fallback;
    return n;
  }
  bool(name: string, fallback: boolean): boolean {
    const v = this.raw(name)?.toLowerCase();
    if (v === undefined || v === null) return fallback;
    if (["true", "1", "yes", "on"].includes(v)) return true;
    if (["false", "0", "no", "off"].includes(v)) return false;
    return this.fail(name, "bool_parsing", "Input should be a valid boolean") ?? fallback;
  }
  str(name: string): string | undefined { return this.raw(name) ?? undefined; }
  interval(name: string): Interval {
    const v = this.raw(name) ?? "monthly";
    if (!/^(daily|monthly|yearly)$/.test(v)) return (this.fail(name, "string_pattern_mismatch", "String should match pattern '^(daily|monthly|yearly)$'") ?? "monthly") as Interval;
    return v as Interval;
  }
  check() { if (this.issues.length) throw validationError(this.issues); }
}

// ------------------------------------------------- automatic recurring runs
//
// The FastAPI deployment ran app.scheduler hourly. Sites has no background
// processes, so due recurring transactions and credit-card settlements are
// processed (idempotently) whenever the user or their MCP client touches the
// API, at most once a minute per user per isolate, plus via the optional cron
// endpoint / scheduled() handler. Posted rows carry their scheduled date, so the
// stored result is the same as with the hourly job.

const AUTO_INTERVAL_MS = 60 * 60_000; // the old scheduler ran hourly

/** Run the due work for a user if it has not run in the last hour (any isolate). */
export async function autoProcess(db: Db, settings: Settings, userId: string, lastRun: string | null): Promise<void> {
  if (lastRun && Date.now() - Date.parse(lastRun) < AUTO_INTERVAL_MS) return;
  try {
    const now = nowIso();
    await new FinanceService(db, userId, settings).processDue(undefined, [
      db.prepare(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        `auto:${userId}`, now, now),
    ]);
    clearSessionCache();
  } catch (error) {
    console.error("automatic processing failed", error);
  }
}

export async function processAllUsers(db: Db, settings: Settings): Promise<{ users: number; created: number; settled: number }> {
  const users = await db.all<{ id: string }>("SELECT id FROM users WHERE is_active = 1");
  let created = 0, settled = 0;
  for (const { id } of users) {
    const now = nowIso();
    const result = await new FinanceService(db, id, settings).processDue(undefined, [
      db.prepare(
        "INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        `auto:${id}`, now, now),
    ]);
    created += result.created;
    settled += result.settled;
  }
  await db.run(
    "INSERT INTO app_meta (key, value, updated_at) VALUES ('last_scheduler_run', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    nowIso(), nowIso());
  return { users: users.length, created, settled };
}

async function userWithAutoProcess(ctx: Ctx): Promise<UserRow> {
  const { user, lastAutoRun } = await auth(ctx).currentUserWithMeta(ctx.request.headers.get("authorization"), cookie(ctx.request, ctx.settings.cookieName));
  await autoProcess(ctx.db, ctx.settings, user.id, lastAutoRun);
  return user;
}

function publicBaseUrl(ctx: Ctx): string {
  if (ctx.settings.mcpPublicBaseUrl) return ctx.settings.mcpPublicBaseUrl.replace(/\/$/, "");
  const proto = (ctx.request.headers.get("x-forwarded-proto") ?? ctx.url.protocol.replace(":", "")).split(",")[0].trim();
  const host = (ctx.request.headers.get("x-forwarded-host") ?? ctx.url.host).split(",")[0].trim();
  return `${proto}://${host}`.replace(/\/$/, "");
}

// ------------------------------------------------------------------- routes

const routes: { method: string; pattern: string[]; handler: Handler }[] = [];
const route = (method: string, path: string, handler: Handler) => routes.push({ method, pattern: path.split("/").filter(Boolean), handler });

// auth --------------------------------------------------------------------

route("POST", "/auth/register", async (ctx) => {
  const data = parseRegister(await readJson(ctx.request));
  const service = auth(ctx);
  const user = await service.register(data.name, data.email, data.password);
  const raw = await service.createSession(user, true);
  return json(userRead(user), 201, { "set-cookie": sessionCookie(ctx, raw, true) });
});

route("POST", "/auth/login", async (ctx) => {
  const data = parseLogin(await readJson(ctx.request));
  const service = auth(ctx);
  const user = await service.authenticate(data.email, data.password);
  const raw = await service.createSession(user, data.remember_me);
  return json(userRead(user), 200, { "set-cookie": sessionCookie(ctx, raw, data.remember_me) });
});

route("POST", "/auth/logout", async (ctx) => {
  await auth(ctx).revokeSession(cookie(ctx.request, ctx.settings.cookieName));
  return noContent({ "set-cookie": clearCookie(ctx) });
});

route("GET", "/auth/me", async (ctx) => json(userRead(await userWithAutoProcess(ctx))));

route("PATCH", "/auth/me", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parseProfileUpdate(await readJson(ctx.request));
  for (const key of Object.keys(data) as (keyof typeof data)[]) if (data[key] === null) delete data[key];
  if (Object.keys(data).length) await updateStatement(ctx.db, "users", { ...data, updated_at: nowIso() }, "id = ?", user.id).run();
  return json(userRead((await auth(ctx).user(user.id))!));
});

route("POST", "/auth/change-password", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parsePasswordChange(await readJson(ctx.request));
  await auth(ctx).changePassword(user, data.current_password, data.new_password);
  return noContent();
});

route("POST", "/auth/forgot-password", async (ctx) => {
  const data = parseForgotPassword(await readJson(ctx.request));
  const token = await auth(ctx).requestPasswordReset(data.email);
  const payload: Row = { message: "If the account exists, password reset instructions have been sent." };
  if (token && ctx.settings.appEnv !== "production") payload.debug_reset_token = token;
  return json(payload);
});

route("POST", "/auth/reset-password", async (ctx) => {
  const data = parseResetPassword(await readJson(ctx.request));
  await auth(ctx).resetPassword(data.token, data.new_password);
  return noContent();
});

route("GET", "/auth/api-tokens", async (ctx) => {
  const user = await currentUser(ctx);
  const rows = await ctx.db.all<ApiTokenRow>("SELECT * FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC", user.id);
  return json(rows.map(apiTokenRead));
});

route("POST", "/auth/api-tokens", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parseApiTokenCreate(await readJson(ctx.request));
  const { item, raw } = await auth(ctx).createApiToken(user, data.name, data.expires_in_days);
  return json({ ...apiTokenRead(item), token: raw }, 201);
});

route("DELETE", "/auth/api-tokens/:token_id", async (ctx) => {
  const user = await currentUser(ctx);
  const changes = await ctx.db.run("UPDATE api_tokens SET revoked_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
    nowIso(), nowIso(), pathId(ctx, "token_id"), user.id);
  if (!changes) throw new HttpError(404, "API token not found");
  return noContent();
});

route("GET", "/auth/mcp-connection", async (ctx) => {
  const user = await currentUser(ctx);
  const row = await ctx.db.first<McpConnectionRow>(
    "SELECT * FROM mcp_connections WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1", user.id);
  return json(row ? mcpConnectionRead(row) : null);
});

route("POST", "/auth/mcp-connection", async (ctx) => {
  const user = await currentUser(ctx);
  const { item, raw } = await auth(ctx).rotateMcpConnection(user);
  return json({ ...mcpConnectionRead(item), url: `${publicBaseUrl(ctx)}/mcp/${raw}` }, 201);
});

route("DELETE", "/auth/mcp-connection", async (ctx) => {
  const user = await currentUser(ctx);
  await ctx.db.run("UPDATE mcp_connections SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL", nowIso(), nowIso(), user.id);
  return noContent();
});

// ChatGPT plugin link ------------------------------------------------------
// On Sites every page request carries the viewer's "Sign in with ChatGPT"
// identity. Linking stores it on the tally user so the ChatGPT plugin, which
// calls the fixed /mcp endpoint with the same identity, acts as this user.

function chatgptIdentity(ctx: Ctx) {
  const id = ctx.request.headers.get("oai-authenticated-user-id");
  return id ? { id, email: ctx.request.headers.get("oai-authenticated-user-email") } : null;
}

route("GET", "/auth/chatgpt-link", async (ctx) => {
  const user = await currentUser(ctx);
  const identity = chatgptIdentity(ctx);
  const fresh = await auth(ctx).user(user.id);
  return json({
    available: !!identity,
    chatgpt_email: identity?.email ?? null,
    linked: !!fresh?.chatgpt_user_id,
    linked_to_this_chatgpt: !!identity && fresh?.chatgpt_user_id === identity.id,
    mcp_url: `${publicBaseUrl(ctx)}/mcp`,
  });
});

route("POST", "/auth/chatgpt-link", async (ctx) => {
  const user = await currentUser(ctx);
  const identity = chatgptIdentity(ctx);
  if (!identity) throw new HttpError(409, "Open this site through ChatGPT sign-in to link your ChatGPT account");
  try {
    await ctx.db.batch([
      ctx.db.prepare("UPDATE users SET chatgpt_user_id = NULL, updated_at = ? WHERE chatgpt_user_id = ? AND id <> ?", nowIso(), identity.id, user.id),
      ctx.db.prepare("UPDATE users SET chatgpt_user_id = ?, updated_at = ? WHERE id = ?", identity.id, nowIso(), user.id),
    ]);
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "This ChatGPT account is already linked to another user");
    throw error;
  }
  clearSessionCache();
  return json({ linked: true, linked_to_this_chatgpt: true, chatgpt_email: identity.email });
});

route("DELETE", "/auth/chatgpt-link", async (ctx) => {
  const user = await currentUser(ctx);
  await ctx.db.run("UPDATE users SET chatgpt_user_id = NULL, updated_at = ? WHERE id = ?", nowIso(), user.id);
  clearSessionCache();
  return noContent();
});

// admin -------------------------------------------------------------------

route("GET", "/admin/users", async (ctx) => {
  await requireAdmin(ctx);
  return json((await ctx.db.all<UserRow>("SELECT * FROM users ORDER BY created_at")).map(userRead));
});

route("PATCH", "/admin/users/:target_id", async (ctx) => {
  const admin = await requireAdmin(ctx);
  const targetId = pathId(ctx, "target_id");
  const data = parseAdminUserUpdate(await readJson(ctx.request));
  const target = await auth(ctx).user(targetId);
  if (!target) throw new HttpError(404, "User not found");
  if (target.id === admin.id && data.is_active === false) throw new HttpError(409, "You cannot disable your own account");
  if (target.role === "admin" && data.role === "user") {
    const row = await ctx.db.first<{ n: number }>("SELECT COUNT(id) AS n FROM users WHERE role = 'admin' AND is_active = 1");
    if (Number(row?.n ?? 0) <= 1) throw new HttpError(409, "At least one active administrator is required");
  }
  const values: Row = {};
  if (data.role) values.role = data.role;
  if (data.is_active !== undefined && data.is_active !== null) values.is_active = data.is_active ? 1 : 0;
  if (Object.keys(values).length) await updateStatement(ctx.db, "users", { ...values, updated_at: nowIso() }, "id = ?", target.id).run();
  clearSessionCache();
  return json(userRead((await auth(ctx).user(target.id))!));
});

// Replacement for SMTP password-reset mail: an administrator issues a one-time link.
route("POST", "/admin/users/:target_id/reset-link", async (ctx) => {
  await requireAdmin(ctx);
  const target = await auth(ctx).user(pathId(ctx, "target_id"));
  if (!target || !target.is_active) throw new HttpError(404, "User not found");
  const service = auth(ctx);
  const raw = await service.issueResetToken(target);
  return json({ url: service.resetLink(ctx.url.origin, raw), expires_in_minutes: ctx.settings.passwordResetMinutes }, 201);
});

// Whole-database export (all users, identity tables included) for migrating away again.
route("GET", "/admin/full-export", async (ctx) => {
  await requireAdmin(ctx);
  return json(await exportFullDump(ctx.db));
});

route("DELETE", "/admin/data", async (ctx) => {
  const user = await requireAdmin(ctx);
  const q = new Query(ctx.url.searchParams);
  const confirm = q.bool("confirm", false);
  q.check();
  if (!confirm) throw new HttpError(409, "Set confirm=true to delete all finance data");
  return json(await new BackupService(ctx.db, user.id).deleteAll());
});

// migration from the PostgreSQL deployment ----------------------------------

route("GET", "/migration/status", async (ctx) => json({ needs_import: await databaseIsEmpty(ctx.db) }));

route("POST", "/migration/import", async (ctx) => {
  const body = await readJson(ctx.request);
  const v = new Validator(body);
  const email = v.str("email", { required: true, min: 3 }) as string;
  const password = v.str("password", { required: true, min: 1 }) as string;
  if (!v.has("dump")) v.issues.push({ type: "missing", loc: ["body", "dump"], msg: "Field required" });
  v.check();
  const result = await importFullDump(ctx.db, body.dump, email, password);
  const service = auth(ctx);
  const user = await service.authenticate(email, password);
  const raw = await service.createSession(user, true);
  return json({ ...result, user: userRead(user) }, 201, { "set-cookie": sessionCookie(ctx, raw, true) });
});

// accounts ----------------------------------------------------------------

route("GET", "/accounts", async (ctx) => {
  const user = await userWithAutoProcess(ctx);
  const q = new Query(ctx.url.searchParams);
  const includeArchived = q.bool("include_archived", false);
  q.check();
  return json(await finance(ctx, user).listAccounts(includeArchived));
});

route("POST", "/accounts", async (ctx) => {
  const user = await currentUser(ctx);
  return json(await finance(ctx, user).createAccount(parseAccountCreate(await readJson(ctx.request))), 201);
});

route("GET", "/accounts/:account_id", async (ctx) => json(await finance(ctx, await currentUser(ctx)).getAccount(pathId(ctx, "account_id"))));

route("PATCH", "/accounts/:account_id", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "account_id");
  return json(await finance(ctx, user).updateAccount(id, parseAccountUpdate(await readJson(ctx.request))));
});

route("DELETE", "/accounts/:account_id", async (ctx) => {
  await finance(ctx, await currentUser(ctx)).archiveAccount(pathId(ctx, "account_id"));
  return noContent();
});

route("GET", "/accounts/:account_id/balance", async (ctx) => {
  const id = pathId(ctx, "account_id");
  const account = await finance(ctx, await currentUser(ctx)).getAccount(id);
  return json({ account_id: id, balance: account.current_balance, currency: account.currency });
});

route("GET", "/accounts/:account_id/credit-settlements", async (ctx) => {
  const rows = await finance(ctx, await currentUser(ctx)).listCreditSettlements(pathId(ctx, "account_id"));
  return json(rows.map(creditSettlementRead));
});

route("PATCH", "/accounts/:account_id/credit-settlements/:settlement_id", async (ctx) => {
  const user = await currentUser(ctx);
  const accountId = pathId(ctx, "account_id"), settlementId = pathId(ctx, "settlement_id");
  const v = new Validator(await readJson(ctx.request));
  const amount = v.money("amount", { required: true, gt: 0 }) as number;
  v.check();
  return json(creditSettlementRead(await finance(ctx, user).updateCreditSettlementAmount(accountId, settlementId, amount)));
});

route("GET", "/account-valuations", async (ctx) => json((await finance(ctx, await currentUser(ctx)).listValuations()).map(valuationRead)));

route("GET", "/accounts/:account_id/valuations", async (ctx) =>
  json((await finance(ctx, await currentUser(ctx)).listValuations(pathId(ctx, "account_id"))).map(valuationRead)));

route("POST", "/accounts/:account_id/valuations", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "account_id");
  const row = await finance(ctx, user).recordValuation(id, parseValuationCreate(await readJson(ctx.request)));
  return json(valuationRead(row), 201);
});

route("DELETE", "/accounts/:account_id/valuations/:valuation_id", async (ctx) => {
  await finance(ctx, await currentUser(ctx)).deleteValuation(pathId(ctx, "account_id"), pathId(ctx, "valuation_id"));
  return noContent();
});

route("POST", "/accounts/:account_id/paypay-import/preview", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "account_id");
  let form: FormData;
  try {
    form = await ctx.request.formData();
  } catch {
    throw validationError([{ type: "missing", loc: ["body", "file"], msg: "Field required" }]);
  }
  const file = form.get("file");
  if (!file || typeof file === "string") throw validationError([{ type: "missing", loc: ["body", "file"], msg: "Field required" }]);
  if (!file.name || !file.name.toLowerCase().endsWith(".csv")) throw new HttpError(422, "Please select a CSV file");
  const content = await file.arrayBuffer();
  if (content.byteLength > 10 * 1024 * 1024) throw new HttpError(413, "CSV must be 10 MB or smaller");
  const service = finance(ctx, user);
  const account = await service.account(id);
  if (!account) throw new HttpError(404, "Account not found");
  return json({ items: await previewPayPayImport(service, account, content) });
});

route("POST", "/accounts/:account_id/paypay-import", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "account_id");
  const data = parsePayPayApply(await readJson(ctx.request));
  const service = finance(ctx, user);
  const account = await service.account(id);
  if (!account || (account.account_type !== "credit" && account.account_type !== "wallet")) throw new HttpError(422, "PayPay CSV import is available for this account only");
  const created: string[] = [];
  for (const item of data.items) {
    if (!item.include) continue;
    let tx;
    if (item.kind === "transfer") {
      if (account.account_type !== "wallet" || !data.transfer_source_account_id) throw new HttpError(422, "Select a transfer source account for PayPay charges");
      if (data.transfer_source_account_id === account.id) throw validationError([{ type: "value_error", loc: ["body"], msg: "Value error, transfer accounts must be different" }]);
      tx = await service.createTransaction({
        account_id: data.transfer_source_account_id, destination_account_id: account.id, category_id: null, type: "transfer",
        amount_cents: item.amount_cents, occurred_at: item.occurred_at, title: item.title, description: item.description, journal: null,
      });
    } else {
      if (item.type === "transfer") throw validationError([{ type: "value_error", loc: ["body"], msg: "Value error, destination_account_id is required for transfers" }]);
      tx = await service.createTransaction({
        account_id: account.id, destination_account_id: null, category_id: null, type: item.type, amount_cents: item.amount_cents,
        occurred_at: item.occurred_at, title: item.title, description: item.description, journal: null,
      });
    }
    created.push(tx.id);
  }
  return json({ created: created.length, transaction_ids: created });
});

route("POST", "/credit-settlements/process", async (ctx) => {
  const user = await currentUser(ctx);
  const q = new Query(ctx.url.searchParams);
  const target = q.date("target_date", false, appToday(ctx.settings))!;
  q.check();
  return json({ settled: await finance(ctx, user).processDueCreditSettlements(target) });
});

// categories --------------------------------------------------------------

route("GET", "/categories", async (ctx) => {
  const user = await currentUser(ctx);
  const type = ctx.url.searchParams.get("type");
  const rows = type
    ? await ctx.db.all<CategoryRow>("SELECT * FROM categories WHERE user_id = ? AND type = ? ORDER BY name", user.id, type)
    : await ctx.db.all<CategoryRow>("SELECT * FROM categories WHERE user_id = ? ORDER BY name", user.id);
  return json(rows.map(categoryRead));
});

route("POST", "/categories", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parseCategoryCreate(await readJson(ctx.request));
  const now = nowIso();
  const row: CategoryRow = { id: newId(), user_id: user.id, ...data, created_at: now, updated_at: now };
  try {
    await ctx.db.run("INSERT INTO categories (id, user_id, name, type, icon, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      row.id, row.user_id, row.name, row.type, row.icon, row.color, now, now);
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "A category with this name already exists");
    throw error;
  }
  return json(categoryRead(row), 201);
});

async function categoryInUse(ctx: Ctx, userId: string, categoryId: string): Promise<boolean> {
  const row = await ctx.db.first<{ n: number }>(
    `SELECT (SELECT COUNT(id) FROM transactions WHERE user_id = ? AND category_id = ?) +
            (SELECT COUNT(id) FROM recurring_transactions WHERE user_id = ? AND category_id = ?) AS n`, userId, categoryId, userId, categoryId);
  return Number(row?.n ?? 0) > 0;
}

route("PATCH", "/categories/:category_id", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "category_id");
  const data = parseCategoryUpdate(await readJson(ctx.request));
  const category = await ctx.db.first<CategoryRow>("SELECT * FROM categories WHERE id = ? AND user_id = ?", id, user.id);
  if (!category) throw new HttpError(404, "Category not found");
  if (data.type && data.type !== category.type && (await categoryInUse(ctx, user.id, id))) throw new HttpError(409, "Category is in use");
  const values: Row = { ...data };
  if (values.name === null) delete values.name;
  if (values.type === null) delete values.type;
  try {
    if (Object.keys(values).length) await updateStatement(ctx.db, "categories", { ...values, updated_at: nowIso() }, "id = ? AND user_id = ?", id, user.id).run();
  } catch (error) {
    if (isUniqueViolation(error)) throw new HttpError(409, "A category with this name already exists");
    throw error;
  }
  return json(categoryRead((await ctx.db.first<CategoryRow>("SELECT * FROM categories WHERE id = ?", id))!));
});

route("DELETE", "/categories/:category_id", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "category_id");
  const category = await ctx.db.first<CategoryRow>("SELECT * FROM categories WHERE id = ? AND user_id = ?", id, user.id);
  if (!category) throw new HttpError(404, "Category not found");
  if (await categoryInUse(ctx, user.id, id)) throw new HttpError(409, "Category is in use");
  await ctx.db.run("DELETE FROM categories WHERE id = ? AND user_id = ?", id, user.id);
  return noContent();
});

// transactions ------------------------------------------------------------

route("GET", "/transactions", async (ctx) => {
  const user = await userWithAutoProcess(ctx);
  const q = new Query(ctx.url.searchParams);
  const start = q.datetime("start"), end = q.datetime("end"), accountId = q.uuid("account_id"), categoryId = q.uuid("category_id");
  const typeRaw = q.str("type");
  if (typeRaw && !(TRANSACTION_TYPES as readonly string[]).includes(typeRaw)) q.issues.push({ type: "enum", loc: ["query", "type"], msg: "Input should be 'income', 'expense' or 'transfer'", input: typeRaw });
  const keyword = q.str("keyword");
  const page = q.int("page", 1, 1);
  const pageSize = q.int("page_size", 50, 1, 100);
  q.check();
  const [items, total] = await finance(ctx, user).listTransactions({
    start, end, accountId, categoryId, type: (typeRaw as TransactionType | undefined) ?? null, keyword, page, pageSize,
  });
  return json({ items: items.map(transactionRead), total, page, page_size: pageSize });
});

route("POST", "/transactions", async (ctx) => {
  const user = await currentUser(ctx);
  const tx = await finance(ctx, user).createTransaction(parseTransactionCreate(await readJson(ctx.request)));
  return json(transactionRead(tx), 201);
});

route("POST", "/transactions/bulk-category", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parseBulkCategory(await readJson(ctx.request));
  return json((await finance(ctx, user).updateTransactionCategories(data.transaction_ids, data.category_id)).map(transactionRead));
});

route("POST", "/transactions/bulk-delete", async (ctx) => {
  const user = await currentUser(ctx);
  const data = parseBulkDelete(await readJson(ctx.request));
  return json({ deleted: await finance(ctx, user).deleteTransactions(data.transaction_ids) });
});

route("GET", "/transactions/:transaction_id", async (ctx) => {
  const tx = await finance(ctx, await currentUser(ctx)).transaction(pathId(ctx, "transaction_id"));
  if (!tx) throw new HttpError(404, "Transaction not found");
  return json(transactionRead(tx));
});

route("PATCH", "/transactions/:transaction_id", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "transaction_id");
  return json(transactionRead(await finance(ctx, user).updateTransaction(id, parseTransactionUpdate(await readJson(ctx.request)))));
});

route("DELETE", "/transactions/:transaction_id", async (ctx) => {
  await finance(ctx, await currentUser(ctx)).deleteTransaction(pathId(ctx, "transaction_id"));
  return noContent();
});

// recurring ---------------------------------------------------------------

route("GET", "/recurring-transactions", async (ctx) => {
  const user = await userWithAutoProcess(ctx);
  const rows = await ctx.db.all<RecurringRow>("SELECT * FROM recurring_transactions WHERE user_id = ? ORDER BY next_execution_date", user.id);
  return json(rows.map(recurringRead));
});

route("POST", "/recurring-transactions", async (ctx) => {
  const user = await currentUser(ctx);
  return json(recurringRead(await finance(ctx, user).createRecurring(parseRecurringCreate(await readJson(ctx.request)))), 201);
});

route("POST", "/recurring-transactions/process", async (ctx) => {
  const user = await currentUser(ctx);
  const q = new Query(ctx.url.searchParams);
  const target = q.date("target_date", false, appToday(ctx.settings))!;
  q.check();
  return json({ created: await finance(ctx, user).processDueRecurringTransactions(target) });
});

route("PATCH", "/recurring-transactions/:recurring_id", async (ctx) => {
  const user = await currentUser(ctx);
  const id = pathId(ctx, "recurring_id");
  return json(recurringRead(await finance(ctx, user).updateRecurring(id, parseRecurringUpdate(await readJson(ctx.request)))));
});

route("DELETE", "/recurring-transactions/:recurring_id", async (ctx) => {
  await finance(ctx, await currentUser(ctx)).deleteRecurring(pathId(ctx, "recurring_id"));
  return noContent();
});

route("POST", "/recurring-transactions/:recurring_id/:action", async (ctx) => {
  const user = await currentUser(ctx);
  const action = ctx.params.action;
  if (action !== "enable" && action !== "disable") throw new HttpError(404);
  return json(recurringRead(await finance(ctx, user).setRecurringEnabled(pathId(ctx, "recurring_id"), action === "enable")));
});

// dashboard & analytics ----------------------------------------------------

export async function dashboardPayload(service: FinanceService) {
  const d = await service.dashboard();
  return {
    total_assets: formatCents(d.totalCents), accounts: d.accounts,
    month: { income: formatCents(d.incomeCents), expense: formatCents(d.expenseCents), balance: formatCents(d.incomeCents - d.expenseCents) },
    recent_transactions: d.recent.map(transactionRead),
  };
}

route("GET", "/dashboard", async (ctx) => json(await dashboardPayload(finance(ctx, await userWithAutoProcess(ctx)))));

function rangeQuery(ctx: Ctx, withInterval: boolean) {
  const q = new Query(ctx.url.searchParams);
  const from = q.date("from", true)!, to = q.date("to", true)!;
  const interval = withInterval ? q.interval("interval") : "monthly";
  q.check();
  return { from, to, interval };
}

route("GET", "/analytics/cashflow", async (ctx) => {
  const user = await currentUser(ctx);
  const { from, to, interval } = rangeQuery(ctx, true);
  return json(await new AnalyticsService(finance(ctx, user)).cashflow(from, to, interval));
});

route("GET", "/analytics/assets", async (ctx) => {
  const user = await currentUser(ctx);
  const { from, to, interval } = rangeQuery(ctx, true);
  return json(await new AnalyticsService(finance(ctx, user)).assetHistory(from, to, interval));
});

route("GET", "/analytics/categories", async (ctx) => {
  const user = await currentUser(ctx);
  const { from, to } = rangeQuery(ctx, false);
  return json(await new AnalyticsService(finance(ctx, user)).categorySpending(from, to));
});

// backup ------------------------------------------------------------------

route("GET", "/backup", async (ctx) => json(await new BackupService(ctx.db, (await requireAdmin(ctx)).id).export()));

route("POST", "/backup/restore", async (ctx) => {
  const user = await requireAdmin(ctx);
  const q = new Query(ctx.url.searchParams);
  const confirm = q.bool("confirm", false);
  q.check();
  const payload = await readJson(ctx.request);
  if (!confirm) throw new HttpError(409, "Set confirm=true after reviewing the backup; restore replaces current data");
  return json(await new BackupService(ctx.db, user.id).restore(payload));
});

// scheduler trigger (replacement for the hourly app.scheduler container) -----

route("POST", "/cron/run", async (ctx) => {
  const secret = ctx.settings.cronSecret;
  const given = ctx.request.headers.get("x-cron-secret") ?? (ctx.request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!secret || given !== secret) throw new HttpError(404);
  return json(await processAllUsers(ctx.db, ctx.settings));
});

route("GET", "/health", async () => json({ status: "ok" }));

// ----------------------------------------------------------------- dispatch

function match(pattern: string[], segments: string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i].startsWith(":")) params[pattern[i].slice(1)] = decodeURIComponent(segments[i]);
    else if (pattern[i] !== segments[i]) return null;
  }
  return params;
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) return json({ detail: error.detail }, error.status);
  console.error("unhandled API error", error);
  return json({ detail: "Internal Server Error" }, 500);
}

/** Handle a request whose path is relative to /api/v1. */
export async function handleApi(request: Request, path: string, db: Db, settings: Settings, waitUntil?: Ctx["waitUntil"]): Promise<Response> {
  const segments = path.split("/").filter(Boolean);
  const url = new URL(request.url);
  let methodMismatch = false;
  // Static segments win over parameters (e.g. /transactions/bulk-delete vs /transactions/:id).
  const candidates = routes
    .map((r) => ({ r, params: match(r.pattern, segments) }))
    .filter((x): x is { r: (typeof routes)[number]; params: Record<string, string> } => x.params !== null)
    .sort((a, b) => b.r.pattern.filter((p) => !p.startsWith(":")).length - a.r.pattern.filter((p) => !p.startsWith(":")).length);
  for (const { r, params } of candidates) {
    if (r.method !== request.method && !(request.method === "HEAD" && r.method === "GET")) { methodMismatch = true; continue; }
    try {
      return await r.handler({ db, settings, request, url, params, waitUntil });
    } catch (error) {
      return errorResponse(error);
    }
  }
  return methodMismatch ? json({ detail: "Method Not Allowed" }, 405) : json({ detail: "Not Found" }, 404);
}

