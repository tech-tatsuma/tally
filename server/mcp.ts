// Streamable HTTP MCP server — port of backend/app/mcp/server.py (FastMCP).
//
// Each user has a revocable capability URL: /mcp/<tlly_mcpurl_...>. The server is
// stateless (JSON responses, no SSE stream, no session id), which the Streamable
// HTTP transport allows and which fits the request-scoped Workers runtime.
import { AnalyticsService, Interval } from "./analytics";
import { autoProcess, dashboardPayload } from "./api";
import { AuthService } from "./auth";
import { Db, HttpError, Row, Settings, addDays, parseCents, isoFromMillis, parseDate, parseDateTime, zoneOffsetMinutes, zonedDate, zonedDayStartMs } from "./core";
import { FinanceService } from "./finance";
import { RecurringRow, TransactionRow, TransactionType, recurringRead, transactionRead } from "./models";
import { parseRecurringCreate, parseTransactionCreate } from "./schemas";

export const SERVER_NAME = "Tally — personal finance and journal";
const SUPPORTED_VERSIONS = ["2026-07-28", "2025-06-18", "2025-03-26", "2024-11-05"];

type Json = Record<string, unknown>;
type ToolContext = { finance: FinanceService; settings: Settings };
type Tool = { name: string; description: string; inputSchema: Json; run: (args: Json, ctx: ToolContext) => Promise<unknown> };

// ------------------------------------------------------------ date helpers

/** A YYYY-MM-DD date, or a datetime, as a calendar day in the app time zone. */
export function appDay(value: string, timeZone: string): string {
  if (value.length === 10) {
    const day = parseDate(value);
    if (!day) throw new Error(`Invalid isoformat string: '${value}'`);
    return day;
  }
  const hasZone = /(Z|z|[+-]\d{2}(:?\d{2})?)$/.test(value.trim());
  let iso = parseDateTime(value);
  if (!iso) throw new Error(`Invalid isoformat string: '${value}'`);
  if (!hasZone) {
    // Naive datetimes are wall-clock time in the app zone.
    const ms = Date.parse(iso);
    iso = isoFromMillis(ms - zoneOffsetMinutes(ms, timeZone) * 60000);
  }
  return zonedDate(Date.parse(iso), timeZone);
}

/** Inclusive [start 00:00, end 23:59:59.999999] in the app time zone, as stored UTC strings. */
export function periodBounds(start: string, end: string, timeZone: string): { startAt: string; endAt: string; startDay: string; endDay: string } {
  const startDay = appDay(start, timeZone);
  const endDay = appDay(end, timeZone);
  if (endDay < startDay) throw new Error("end must be on or after start");
  return {
    startAt: isoFromMillis(zonedDayStartMs(startDay, timeZone)),
    endAt: isoFromMillis(zonedDayStartMs(addDays(endDay, 1), timeZone) - 1, 999),
    startDay, endDay,
  };
}

function isoDate(value: unknown, name: string): string {
  const day = typeof value === "string" ? parseDate(value) : null;
  if (!day) throw new Error(`${name}: Invalid isoformat string: '${String(value)}'`);
  return day;
}

// ---------------------------------------------------------------- payloads

const transactionPayload = (tx: TransactionRow) => {
  const t = transactionRead(tx);
  return { id: t.id, account_id: t.account_id, category_id: t.category_id, type: t.type, amount: t.amount, occurred_at: t.occurred_at, title: t.title, description: t.description, journal: t.journal };
};

const fullTransaction = (tx: TransactionRow) => ({
  ...transactionRead(tx), user_id: tx.user_id, recurring_transaction_id: tx.recurring_transaction_id,
  recurring_period_key: tx.recurring_period_key, created_at: tx.created_at, updated_at: tx.updated_at,
});

const fullRecurring = (r: RecurringRow) => ({ ...recurringRead(r), user_id: r.user_id, created_at: r.created_at, updated_at: r.updated_at });

// ------------------------------------------------------------------- tools

const str = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });
const optStr = (description?: string) => ({ anyOf: [{ type: "string" }, { type: "null" }], default: null, ...(description ? { description } : {}) });
const schema = (properties: Json, required: string[] = []): Json => ({ type: "object", properties, required, additionalProperties: false });

const optionalString = (args: Json, key: string): string | null => {
  const value = args[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`${key}: Input should be a valid string`);
  return value;
};

async function toggleOrDelete(ctx: ToolContext, recurringId: string, action: "delete" | "enable" | "disable") {
  const item = await ctx.finance.recurring(recurringId);
  if (!item) return { error: "not_found" };
  if (action === "delete") await ctx.finance.deleteRecurring(item.id);
  else await ctx.finance.setRecurringEnabled(item.id, action === "enable");
  return { [`${action}d`]: recurringId };
}

export const TOOLS: Tool[] = [
  {
    name: "list_accounts", description: "List the user's active accounts with balances calculated from transactions.", inputSchema: schema({}),
    run: (_a, ctx) => ctx.finance.listAccounts(),
  },
  {
    name: "get_account", description: "Get one account and its current calculated balance by exact account ID.",
    inputSchema: schema({ account_id: str() }, ["account_id"]),
    run: (a, ctx) => ctx.finance.getAccount(String(a.account_id)),
  },
  {
    name: "get_account_balance", description: "Get the calculated balance for one account by exact ID.",
    inputSchema: schema({ account_id: str() }, ["account_id"]),
    run: (a, ctx) => ctx.finance.getAccount(String(a.account_id)),
  },
  {
    name: "list_transactions",
    description: "List transactions in an inclusive date range, including each transaction's journal. start and end are YYYY-MM-DD in Asia/Tokyo. Optional filters: account, category, type, and keyword.",
    inputSchema: schema({
      start: str(), end: str(), account_id: optStr(), category_id: optStr(), transaction_type: optStr(), keyword: optStr(),
      page: { type: "integer", default: 1 }, page_size: { type: "integer", default: 200 },
    }, ["start", "end"]),
    run: async (a, ctx) => {
      let bounds;
      try {
        bounds = periodBounds(String(a.start), String(a.end), ctx.settings.appTimezone);
      } catch (error) {
        return { error: (error as Error).message };
      }
      const page = Math.max(Number(a.page ?? 1) || 1, 1);
      const pageSize = Math.min(Math.max(Number(a.page_size ?? 200) || 200, 1), 1000);
      const type = optionalString(a, "transaction_type");
      if (type && !["income", "expense", "transfer"].includes(type)) throw new Error(`'${type}' is not a valid TransactionType`);
      const [items, total] = await ctx.finance.listTransactions({
        start: bounds.startAt, end: bounds.endAt, accountId: optionalString(a, "account_id"), categoryId: optionalString(a, "category_id"),
        type: type as TransactionType | null, keyword: optionalString(a, "keyword"), page, pageSize,
      });
      return { items: items.map(transactionPayload), total, page, page_size: pageSize, start: bounds.startDay, end: bounds.endDay };
    },
  },
  {
    name: "get_transaction", description: "Get one transaction by exact ID, including description and journal.",
    inputSchema: schema({ transaction_id: str() }, ["transaction_id"]),
    run: async (a, ctx) => {
      const tx = await ctx.finance.transaction(String(a.transaction_id));
      return tx ? fullTransaction(tx) : { error: "not_found" };
    },
  },
  {
    name: "create_transaction",
    description: "Create an income, expense, or transfer. Amount is a positive decimal string; occurred_at must include an ISO date/time offset.",
    inputSchema: schema({
      account_id: str(), transaction_type: str(), amount: str(), occurred_at: str(), title: str(),
      category_id: optStr(), destination_account_id: optStr(), description: optStr(), journal: optStr(),
    }, ["account_id", "transaction_type", "amount", "occurred_at", "title"]),
    run: async (a, ctx) => {
      const data = parseTransactionCreate({
        account_id: a.account_id, destination_account_id: a.destination_account_id ?? null, type: a.transaction_type, amount: a.amount,
        occurred_at: a.occurred_at, title: a.title, category_id: a.category_id ?? null, description: a.description ?? null, journal: a.journal ?? null,
      }, []);
      return fullTransaction(await ctx.finance.createTransaction(data));
    },
  },
  {
    name: "update_transaction", description: "Update one transaction by exact ID. Use list_transactions first if the description is ambiguous.",
    inputSchema: schema({ transaction_id: str(), amount: optStr(), title: optStr(), description: optStr(), journal: optStr() }, ["transaction_id"]),
    run: async (a, ctx) => {
      // Only arguments the caller actually supplied are changed.
      const values: Row = {};
      const amount = optionalString(a, "amount");
      if (amount) {
        const cents = parseCents(amount);
        if (cents === null || cents <= 0) throw new Error("amount: Input should be a positive decimal");
        values.amount_cents = cents;
      }
      for (const key of ["title", "description", "journal"]) {
        const value = optionalString(a, key);
        if (value !== null) values[key] = value;
      }
      if (typeof values.title === "string" && (values.title.length < 1 || values.title.length > 160)) throw new Error("title: String should have 1-160 characters");
      return fullTransaction(await ctx.finance.updateTransaction(String(a.transaction_id), values));
    },
  },
  {
    name: "list_recurring_transactions", description: "List fixed expenses and recurring income with enabled state and next run date.", inputSchema: schema({}),
    run: async (_a, ctx) => (await ctx.finance.db.all<RecurringRow>("SELECT * FROM recurring_transactions WHERE user_id = ?", ctx.finance.userId)).map(fullRecurring),
  },
  {
    name: "create_recurring_transaction", description: "Create a monthly or yearly recurring income/expense.",
    inputSchema: schema({
      account_id: str(), transaction_type: str(), amount: str(), title: str(), frequency: str(), start_date: str(),
      execution_day: { type: "integer" }, category_id: optStr(),
    }, ["account_id", "transaction_type", "amount", "title", "frequency", "start_date", "execution_day"]),
    run: async (a, ctx) => {
      const data = parseRecurringCreate({
        account_id: a.account_id, type: a.transaction_type, amount: a.amount, title: a.title, frequency: a.frequency,
        start_date: isoDate(a.start_date, "start_date"), execution_day: a.execution_day, category_id: a.category_id ?? null,
      });
      return fullRecurring(await ctx.finance.createRecurring(data));
    },
  },
  {
    name: "update_recurring_transaction", description: "Update a recurring transaction by exact ID.",
    inputSchema: schema({ recurring_id: str(), amount: optStr(), title: optStr() }, ["recurring_id"]),
    run: async (a, ctx) => {
      const values: Row = {};
      const amount = optionalString(a, "amount");
      if (amount) {
        const cents = parseCents(amount);
        if (cents === null || cents <= 0) throw new Error("amount: Input should be a positive decimal");
        values.amount_cents = cents;
      }
      const title = optionalString(a, "title");
      if (title) values.title = title;
      return fullRecurring(await ctx.finance.updateRecurring(String(a.recurring_id), values));
    },
  },
  {
    name: "delete_recurring_transaction", description: "Delete a recurring rule by exact ID.", inputSchema: schema({ recurring_id: str() }, ["recurring_id"]),
    run: (a, ctx) => toggleOrDelete(ctx, String(a.recurring_id), "delete"),
  },
  {
    name: "enable_recurring_transaction", description: "Enable a recurring rule by exact ID.", inputSchema: schema({ recurring_id: str() }, ["recurring_id"]),
    run: (a, ctx) => toggleOrDelete(ctx, String(a.recurring_id), "enable"),
  },
  {
    name: "disable_recurring_transaction", description: "Disable a recurring rule by exact ID.", inputSchema: schema({ recurring_id: str() }, ["recurring_id"]),
    run: (a, ctx) => toggleOrDelete(ctx, String(a.recurring_id), "disable"),
  },
  {
    name: "get_current_assets", description: "Get current total assets and per-account balances.", inputSchema: schema({}),
    run: (_a, ctx) => dashboardPayload(ctx.finance),
  },
  {
    name: "get_asset_history", description: "Get calculated total asset history for a date range.",
    inputSchema: schema({ start: str(), end: str(), interval: { type: "string", default: "monthly" } }, ["start", "end"]),
    run: (a, ctx) => new AnalyticsService(ctx.finance).assetHistory(isoDate(a.start, "start"), isoDate(a.end, "end"), interval(a.interval)),
  },
  {
    name: "get_cashflow_summary", description: "Get income, expenses, and net savings for daily, monthly, or yearly periods.",
    inputSchema: schema({ start: str(), end: str(), interval: { type: "string", default: "monthly" } }, ["start", "end"]),
    run: (a, ctx) => new AnalyticsService(ctx.finance).cashflow(isoDate(a.start, "start"), isoDate(a.end, "end"), interval(a.interval)),
  },
  {
    name: "get_category_spending", description: "Rank spending categories for the requested date range.",
    inputSchema: schema({ start: str(), end: str() }, ["start", "end"]),
    run: (a, ctx) => new AnalyticsService(ctx.finance).categorySpending(isoDate(a.start, "start"), isoDate(a.end, "end")),
  },
  {
    name: "get_dashboard_summary", description: "Get the complete dashboard summary: assets, current month cashflow, accounts, and recent transactions.",
    inputSchema: schema({}),
    run: (_a, ctx) => dashboardPayload(ctx.finance),
  },
];

function interval(value: unknown): Interval {
  return value === "daily" || value === "yearly" ? value : "monthly";
}

// --------------------------------------------------------------- transport

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

function describeError(error: unknown): string {
  if (error instanceof HttpError) {
    if (typeof error.detail === "string") return `${error.status}: ${error.detail}`;
    return (error.detail as { loc?: unknown[]; msg?: string }[]).map((i) => `${(i.loc ?? []).join(".")}: ${i.msg}`).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

async function dispatch(message: Json, resolveUser: () => Promise<ToolContext>): Promise<Json | null> {
  const id = message.id;
  const isNotification = id === undefined;
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return isNotification ? null : rpcError(id, -32600, "Invalid Request");
  const params = (message.params ?? {}) as Json;
  switch (message.method) {
    case "initialize": {
      const requested = String(params.protocolVersion ?? "");
      return {
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: "1.0.0" },
        },
      };
    }
    case "server/discover":
      // MCP 2026-07-28 stateless discovery (used by ChatGPT Sites plugins).
      return {
        jsonrpc: "2.0", id,
        result: { supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: "1.0.0" } },
      };
    case "ping":
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`);
      const args = (params.arguments ?? {}) as Json;
      const missing = ((tool.inputSchema.required as string[]) ?? []).filter((k) => args[k] === undefined || args[k] === null);
      try {
        if (missing.length) throw new Error(`Missing required argument(s): ${missing.join(", ")}`);
        const ctx = await resolveUser();
        const value = await tool.run(args, ctx);
        const structured = value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : { result: value };
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: structured, isError: false } };
      } catch (error) {
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error calling tool '${tool.name}': ${describeError(error)}` }], isError: true } };
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `Method not found: ${message.method}`);
  }
}

const MCP_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };

/** Handle /mcp/<connection key>. */
type ResolvedUser = { user: { id: string }; lastAutoRun: string | null };

/** Shared stateless JSON-RPC handling once the caller has been resolved to a tally user. */
async function serveRpc(request: Request, db: Db, settings: Settings, resolve: () => Promise<ResolvedUser>, notFound: string): Promise<Response> {
  if (request.method !== "POST") {
    // No server-initiated stream and no sessions in this stateless server.
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), { status: 400, headers: MCP_HEADERS });
  }
  let toolContext: ToolContext | null = null;
  const resolveUser = async () => {
    if (!toolContext) {
      let resolved: ResolvedUser;
      try {
        resolved = await resolve();
      } catch (error) {
        throw new Error(error instanceof HttpError && typeof error.detail === "string" ? error.detail : notFound);
      }
      await autoProcess(db, settings, resolved.user.id, resolved.lastAutoRun);
      toolContext = { finance: new FinanceService(db, resolved.user.id, settings), settings };
    }
    return toolContext;
  };
  const messages = Array.isArray(body) ? body : [body];
  const responses: Json[] = [];
  for (const message of messages) {
    const response = await dispatch((message ?? {}) as Json, resolveUser);
    if (response) responses.push(response);
  }
  if (!responses.length) return new Response(null, { status: 202 });
  const payload = Array.isArray(body) ? responses : responses[0];
  return new Response(JSON.stringify(payload), { status: 200, headers: MCP_HEADERS });
}

/** Handle /mcp/<connection key> (capability URL for any MCP client). */
export async function handleMcp(request: Request, connectionKey: string, db: Db, settings: Settings): Promise<Response> {
  let resolved: ResolvedUser;
  try {
    resolved = await new AuthService(db, settings).userForMcpSecret(connectionKey);
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32001, "MCP URL is invalid, revoked, or its user is disabled")), { status: 404, headers: MCP_HEADERS });
  }
  return serveRpc(request, db, settings, async () => resolved, "MCP URL is invalid");
}

/**
 * Handle the fixed /mcp endpoint used by the ChatGPT plugin that Sites creates
 * for this site. Sites authenticates the caller, checks they may view the site
 * and forwards the "Sign in with ChatGPT" identity headers; the identity must be
 * linked to a tally user in Settings → MCP連携.
 */
export async function handleSitesMcp(request: Request, db: Db, settings: Settings): Promise<Response> {
  const chatgptUserId = request.headers.get("oai-authenticated-user-id");
  return serveRpc(request, db, settings, async () => {
    if (!chatgptUserId) throw new HttpError(401, "Sign in with ChatGPT is required to use this tool");
    return new AuthService(db, settings).userForChatGPT(chatgptUserId);
  }, "This ChatGPT account is not linked to a tally user. Open tally → 設定 → MCP連携 and link this ChatGPT account.");
}
