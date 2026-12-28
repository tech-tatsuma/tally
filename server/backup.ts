// Port of backend/app/services/backup.py plus the whole-database migration dump.
//
// The portable JSON format is unchanged from the PostgreSQL version: money as
// decimal strings ("850.00"), timestamps as ISO-8601, dates as YYYY-MM-DD,
// enums as their value. Backups exported from the old Docker deployment can be
// restored here, and vice versa.
import {
  Db, HttpError, Row, formatCents, insertManyStatements, nowIso, normalizeUuid, parseCents, parseDate, parseDateTime,
} from "./core";
import { verifyPassword } from "./security";

type Kind = "uuid" | "text" | "money" | "datetime" | "date" | "bool" | "int" | { enum: readonly string[] };
type Column = { json: string; db: string; kind: Kind; nullable?: boolean };
type TableSpec = { name: string; columns: Column[]; userScoped: boolean };

const c = (json: string, kind: Kind, nullable = false, db = json): Column => ({ json, db, kind, nullable });
const ts = [c("created_at", "datetime"), c("updated_at", "datetime")];

export const FINANCE_TABLES: TableSpec[] = [
  { name: "accounts", userScoped: true, columns: [
    c("id", "uuid"), c("name", "text"), c("account_type", { enum: ["bank", "cash", "wallet", "investment", "credit", "other"] }),
    c("institution_name", "text", true), c("initial_balance", "money", false, "initial_balance_cents"), c("currency", "text"),
    c("description", "text", true), c("is_archived", "bool"), c("credit_closing_day", "int", true), c("credit_payment_day", "int", true),
    c("credit_payment_month_offset", "int", true), c("credit_payment_account_id", "uuid", true), ...ts] },
  { name: "categories", userScoped: true, columns: [
    c("id", "uuid"), c("name", "text"), c("type", { enum: ["income", "expense"] }), c("icon", "text", true), c("color", "text", true), ...ts] },
  { name: "credit_settlements", userScoped: true, columns: [
    c("id", "uuid"), c("credit_account_id", "uuid"), c("payment_account_id", "uuid"), c("period_key", "text"),
    c("amount", "money", false, "amount_cents"), c("transfer_group_id", "uuid", true), c("settled_on", "date"), ...ts] },
  { name: "recurring_transactions", userScoped: true, columns: [
    c("id", "uuid"), c("account_id", "uuid"), c("category_id", "uuid", true), c("type", { enum: ["income", "expense", "transfer"] }),
    c("amount", "money", false, "amount_cents"), c("title", "text"), c("description", "text", true), c("journal_template", "text", true),
    c("frequency", { enum: ["monthly", "yearly"] }), c("start_date", "date"), c("end_date", "date", true), c("execution_day", "int"),
    c("next_execution_date", "date"), c("enabled", "bool"), ...ts] },
  { name: "transactions", userScoped: true, columns: [
    c("id", "uuid"), c("account_id", "uuid"), c("category_id", "uuid", true), c("type", { enum: ["income", "expense", "transfer"] }),
    c("amount", "money", false, "amount_cents"), c("occurred_at", "datetime"), c("title", "text"), c("description", "text", true),
    c("journal", "text", true), c("transfer_group_id", "uuid", true), c("transfer_direction", { enum: ["debit", "credit"] }, true),
    c("recurring_transaction_id", "uuid", true), c("recurring_period_key", "text", true), c("credit_settlement_id", "uuid", true), ...ts] },
  { name: "account_valuations", userScoped: true, columns: [
    c("id", "uuid"), c("account_id", "uuid"), c("valued_on", "date"), c("amount", "money", false, "amount_cents"), ...ts] },
];

const userIdColumn = c("user_id", "uuid");

/** Identity tables, only part of the whole-database migration dump. */
export const IDENTITY_TABLES: TableSpec[] = [
  { name: "users", userScoped: false, columns: [
    c("id", "uuid"), c("name", "text"), c("email", "text"), c("password_hash", "text", true), c("role", { enum: ["admin", "user"] }),
    c("is_active", "bool"), c("timezone", "text"), c("currency", "text"), c("chatgpt_user_id", "text", true), ...ts] },
  { name: "user_sessions", userScoped: true, columns: [
    c("id", "uuid"), c("token_hash", "text"), c("expires_at", "datetime"), c("last_used_at", "datetime"), c("revoked_at", "datetime", true), ...ts] },
  { name: "password_reset_tokens", userScoped: true, columns: [
    c("id", "uuid"), c("token_hash", "text"), c("expires_at", "datetime"), c("used_at", "datetime", true), ...ts] },
  { name: "api_tokens", userScoped: true, columns: [
    c("id", "uuid"), c("name", "text"), c("token_hash", "text"), c("token_prefix", "text"), c("last_used_at", "datetime", true),
    c("expires_at", "datetime", true), c("revoked_at", "datetime", true), ...ts] },
  { name: "mcp_connections", userScoped: true, columns: [
    c("id", "uuid"), c("secret_hash", "text"), c("secret_prefix", "text"), c("last_used_at", "datetime", true),
    c("revoked_at", "datetime", true), ...ts] },
];

// Insert order respects foreign keys; deletes run in reverse.
export const ALL_TABLES: TableSpec[] = [...IDENTITY_TABLES, ...FINANCE_TABLES];

function toJson(column: Column, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (column.kind) {
    case "money": return formatCents(Number(value));
    case "bool": return !!value;
    default: return value;
  }
}

function toDb(table: string, column: Column, value: unknown): unknown {
  const where = `${table}.${column.json}`;
  if (value === null || value === undefined) {
    if (column.nullable) return null;
    // Old exports always include timestamps; tolerate a missing updated_at/created_at.
    if (column.kind === "datetime" && (column.json === "created_at" || column.json === "updated_at")) return nowIso();
    throw new Error(`${where} is required`);
  }
  const kind = column.kind;
  if (typeof kind === "object") {
    if (typeof value === "string" && kind.enum.includes(value)) return value;
    throw new Error(`${where} must be one of ${kind.enum.join(", ")}`);
  }
  switch (kind) {
    case "uuid": { const id = normalizeUuid(value); if (!id) throw new Error(`${where} is not a UUID`); return id; }
    case "text": if (typeof value !== "string") throw new Error(`${where} must be text`); return value;
    case "money": { const cents = parseCents(value); if (cents === null) throw new Error(`${where} is not a decimal`); return cents; }
    case "datetime": { const at = parseDateTime(value); if (!at) throw new Error(`${where} is not a datetime`); return at; }
    case "date": { const d = parseDate(value); if (!d) throw new Error(`${where} is not a date`); return d; }
    case "bool": if (typeof value === "boolean") return value ? 1 : 0; if (value === 0 || value === 1) return value; throw new Error(`${where} must be a boolean`);
    case "int": if (typeof value === "number" && Number.isInteger(value)) return value; throw new Error(`${where} must be an integer`);
  }
}

async function exportTable(db: Db, spec: TableSpec, userId: string | null, includeUserId: boolean) {
  const rows = userId === null
    ? await db.all<Row>(`SELECT * FROM ${spec.name}`)
    : await db.all<Row>(`SELECT * FROM ${spec.name} WHERE user_id = ?`, userId);
  const columns = includeUserId && spec.userScoped ? [userIdColumn, ...spec.columns] : spec.columns;
  return rows.map((row) => Object.fromEntries(columns.map((col) => [col.json, toJson(col, row[col.db])])));
}

function insertRows(db: Db, spec: TableSpec, rows: Row[], userId: string | null): D1PreparedStatement[] {
  const columns = spec.userScoped ? [userIdColumn, ...spec.columns] : spec.columns;
  const values = rows.map((row) => columns.map((col) => {
    if (col === userIdColumn && userId !== null) return userId;
    return toDb(spec.name, col, row[col.json]);
  }));
  return insertManyStatements(db, spec.name, columns.map((col) => col.db), values);
}

// --------------------------------------------------------- per-user backup

export class BackupService {
  constructor(private db: Db, private userId: string) {}

  async export() {
    const data: Record<string, Row[]> = {};
    for (const spec of FINANCE_TABLES) data[spec.name] = await exportTable(this.db, spec, this.userId, false);
    return { schema_version: 2, exported_at: nowIso(), data };
  }

  async restore(payload: unknown) {
    const envelope = validateEnvelope(payload);
    const required = new Set(FINANCE_TABLES.map((t) => t.name));
    const present = new Set(Object.keys(envelope.data));
    if (envelope.schema_version < 2) present.add("account_valuations");
    if (present.size !== required.size || [...present].some((name) => !required.has(name))) throw new HttpError(422, "Backup tables do not match this version");
    const counts: Record<string, number> = {};
    let statements: D1PreparedStatement[];
    try {
      statements = [
        ...this.deleteStatements(),
        ...FINANCE_TABLES.flatMap((spec) => {
          const rows = envelope.data[spec.name] ?? [];
          counts[spec.name] = rows.length;
          return insertRows(this.db, spec, rows, this.userId);
        }),
      ];
    } catch (error) {
      throw new HttpError(422, `Backup could not be restored: ${(error as Error).message}`);
    }
    try {
      await this.db.batch(statements);
    } catch (error) {
      throw new HttpError(422, `Backup could not be restored: ${(error as Error).message}`);
    }
    return { restored: counts, schema_version: envelope.schema_version };
  }

  private deleteStatements(): D1PreparedStatement[] {
    return [...FINANCE_TABLES].reverse().map((spec) => this.db.prepare(`DELETE FROM ${spec.name} WHERE user_id = ?`, this.userId));
  }

  async deleteAll() {
    const results = await this.db.batch(this.deleteStatements());
    const names = [...FINANCE_TABLES].reverse().map((t) => t.name);
    return { deleted: Object.fromEntries(names.map((name, i) => [name, results[i].meta?.changes ?? 0])) };
  }
}

function validateEnvelope(payload: unknown): { schema_version: number; data: Record<string, Row[]> } {
  const fail = (msg: string) => new HttpError(422, `Invalid backup: ${msg}`);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw fail("backup must be a JSON object");
  const body = payload as Row;
  const extra = Object.keys(body).filter((k) => !["schema_version", "exported_at", "data"].includes(k));
  if (extra.length) throw fail(`unexpected fields: ${extra.join(", ")}`);
  const version = body.schema_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || version > 2) throw fail("schema_version must be 1 or 2");
  if (!parseDateTime(body.exported_at)) throw fail("exported_at must be a datetime");
  const data = body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail("data must be an object");
  for (const [name, rows] of Object.entries(data as Row)) {
    if (!Array.isArray(rows) || rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) throw fail(`data.${name} must be a list of objects`);
  }
  return { schema_version: version, data: data as Record<string, Row[]> };
}

// ------------------------------------------------- whole-database migration

export const DUMP_FORMAT = "tally-full-dump";

export async function exportFullDump(db: Db) {
  const tables: Record<string, Row[]> = {};
  for (const spec of ALL_TABLES) tables[spec.name] = await exportTable(db, spec, null, true);
  return { format: DUMP_FORMAT, schema_version: 1, exported_at: nowIso(), source: "sites-d1", tables };
}

export async function databaseIsEmpty(db: Db): Promise<boolean> {
  const row = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM users");
  return Number(row?.n ?? 0) === 0;
}

/**
 * One-time import of every row (users with their password hashes, MCP URL
 * secrets, finance data — same UUIDs) into an empty database. Ownership is
 * proven by signing in with an administrator's e-mail and password *from the
 * dump itself*, so no deploy-time secret is required.
 */
export async function importFullDump(db: Db, payload: unknown, email: string, password: string) {
  if (!(await databaseIsEmpty(db))) throw new HttpError(409, "This site already has users; migration import is only available on an empty database");
  if (!payload || typeof payload !== "object" || (payload as Row).format !== DUMP_FORMAT) throw new HttpError(422, "This is not a tally full migration dump");
  const tables = (payload as Row).tables as Record<string, Row[]> | undefined;
  if (!tables || typeof tables !== "object") throw new HttpError(422, "Dump has no tables");
  for (const spec of ALL_TABLES) {
    if (!Array.isArray(tables[spec.name])) throw new HttpError(422, `Dump is missing table ${spec.name}`);
  }
  const normalizedEmail = email.trim().toLowerCase();
  const admin = tables.users.find((u) => String(u.email ?? "").toLowerCase() === normalizedEmail);
  if (!admin || admin.role !== "admin" || !admin.is_active || !(await verifyPassword(password, admin.password_hash as string | null))) {
    throw new HttpError(403, "Sign in with an active administrator account contained in the dump");
  }
  const counts: Record<string, number> = {};
  let statements: D1PreparedStatement[];
  try {
    statements = ALL_TABLES.flatMap((spec) => {
      counts[spec.name] = tables[spec.name].length;
      return insertRows(db, spec, tables[spec.name], null);
    });
  } catch (error) {
    throw new HttpError(422, `Dump could not be imported: ${(error as Error).message}`);
  }
  try {
    await db.batch(statements);
  } catch (error) {
    throw new HttpError(422, `Dump could not be imported: ${(error as Error).message}`);
  }
  return { imported: counts };
}

