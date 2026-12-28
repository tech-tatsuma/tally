// Shared primitives for the tally API running inside the Sites Worker.
// Ported from the FastAPI backend (backend/app); behaviour is kept identical
// unless a comment says otherwise.

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class HttpError extends Error {
  constructor(
    public status: number,
    public detail: unknown = defaultDetail(status),
  ) {
    super(typeof detail === "string" ? detail : `HTTP ${status}`);
  }
}

function defaultDetail(status: number): string {
  return status === 404 ? "Not Found" : status === 401 ? "Unauthorized" : "Error";
}

export type ValidationIssue = { type: string; loc: (string | number)[]; msg: string; input?: unknown };

export function validationError(issues: ValidationIssue[]): HttpError {
  return new HttpError(422, issues);
}

// ---------------------------------------------------------------------------
// Settings (hosted environment variables on Sites, `.env` locally)
// ---------------------------------------------------------------------------

export type Settings = {
  appEnv: string;
  appTimezone: string;
  sessionDays: number;
  passwordResetMinutes: number;
  cookieName: string;
  adminEmail: string | null;
  mcpPublicBaseUrl: string | null;
  frontendUrl: string | null;
  cronSecret: string | null;
  resendApiKey: string | null;
  mailFrom: string | null;
};

type EnvLike = Record<string, unknown>;

export function readSettings(env: EnvLike): Settings {
  const get = (key: string): string | null => {
    const value = env[key] ?? (typeof process !== "undefined" ? process.env?.[key] : undefined);
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  return {
    // Sites deployments are production unless explicitly configured otherwise.
    appEnv: get("APP_ENV") ?? "production",
    appTimezone: get("APP_TIMEZONE") ?? "Asia/Tokyo",
    sessionDays: Number(get("SESSION_DAYS") ?? 30),
    passwordResetMinutes: Number(get("PASSWORD_RESET_MINUTES") ?? 30),
    cookieName: "tally_session",
    adminEmail: get("ADMIN_EMAIL"),
    mcpPublicBaseUrl: get("MCP_PUBLIC_BASE_URL"),
    frontendUrl: get("FRONTEND_URL"),
    cronSecret: get("CRON_SECRET"),
    resendApiKey: get("RESEND_API_KEY"),
    mailFrom: get("MAIL_FROM"),
  };
}

// ---------------------------------------------------------------------------
// IDs and tokens
// ---------------------------------------------------------------------------

export const newId = (): string => crypto.randomUUID();

const UUID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** Normalise a UUID the way Python's uuid.UUID(str(...)) does; null if invalid. */
export function normalizeUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/^urn:uuid:/i, "").replace(/^\{|\}$/g, "");
  if (!UUID_RE.test(raw)) return null;
  const hex = raw.replace(/-/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Money: integer minor units (1/100). PostgreSQL used NUMERIC(18,2).
// ---------------------------------------------------------------------------

const MONEY_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** Parse a decimal into cents; returns null when not a valid number with ≤2 decimals / ≤18 digits. */
export function parseCents(value: unknown): number | null {
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    text = String(value);
    if (/e/i.test(text)) return null;
  } else if (typeof value === "string") {
    text = value.trim();
  } else return null;
  const match = MONEY_RE.exec(text);
  if (!match) return null;
  const [, sign, whole, fractionRaw = ""] = match;
  const fraction = fractionRaw.replace(/0+$/, "");
  if (fraction.length > 2) return null;
  const digits = whole.replace(/^0+(?=\d)/, "");
  if (digits.length + fraction.length > 18) return null;
  const cents = Number(digits) * 100 + Number(fraction.padEnd(2, "0") || 0);
  if (!Number.isSafeInteger(cents)) return null;
  return sign === "-" ? -cents : cents;
}

/** Format cents like a NUMERIC(18,2) Decimal serialised by Pydantic: "850.00", "-500.00". */
export function formatCents(cents: number | null | undefined): string {
  const value = Math.round(Number(cents ?? 0));
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Time. Stored timestamps are fixed-width UTC strings: YYYY-MM-DDTHH:MM:SS.ffffffZ
// ---------------------------------------------------------------------------

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

export function isoFromMillis(ms: number, micros = 0): string {
  const d = new Date(ms);
  const frac = pad(d.getUTCMilliseconds(), 3) + pad(micros % 1000, 3);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${frac}Z`;
}

export const nowIso = (): string => isoFromMillis(Date.now());

const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * Parse an ISO-8601 datetime (as Pydantic would) into the stored UTC format.
 * Naive values are treated as UTC, matching PostgreSQL `timestamptz` with the
 * server's UTC session time zone. Returns null when invalid.
 */
export function parseDateTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = DATETIME_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "", zone] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(h), minute = Number(mi), second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== "Z") {
    const sign = zone[0] === "-" ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0));
  }
  const micros = Number((frac + "000000").slice(0, 6));
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, Math.floor(micros / 1000)) - offsetMinutes * 60000;
  return isoFromMillis(ms, micros % 1000);
}

export const millisOf = (iso: string): number => Date.parse(iso);

// Calendar dates (YYYY-MM-DD) ------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = DATE_RE.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export const ymd = (year: number, month: number, day: number): string => `${pad(year, 4)}-${pad(month)}-${pad(day)}`;

export function dateParts(date: string): [number, number, number] {
  return [Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10))];
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = dateParts(date);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** Wall-clock calendar date of an instant in an IANA time zone. */
export function zonedDate(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Offset (minutes east of UTC) of a time zone at an instant. */
export function zoneOffsetMinutes(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - (ms - (ms % 1000))) / 60000);
}

/** UTC instant (ms) of local midnight / end-of-day for a calendar date in a zone. */
export function zonedDayStartMs(date: string, timeZone: string): number {
  const [y, m, d] = dateParts(date);
  const guess = Date.UTC(y, m - 1, d);
  return guess - zoneOffsetMinutes(guess, timeZone) * 60000;
}

export const utcDayStart = (date: string): string => `${date}T00:00:00.000000Z`;
export const utcDayEnd = (date: string): string => `${date}T23:59:59.999999Z`;

// ---------------------------------------------------------------------------
// D1 helpers
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>;

export class Db {
  constructor(public d1: D1Database) {}

  prepare(sql: string, ...params: unknown[]): D1PreparedStatement {
    return this.d1.prepare(sql).bind(...params.map(bindable));
  }

  async all<T = Row>(sql: string, ...params: unknown[]): Promise<T[]> {
    const result = await this.prepare(sql, ...params).all<T>();
    return result.results ?? [];
  }

  async first<T = Row>(sql: string, ...params: unknown[]): Promise<T | null> {
    return (await this.prepare(sql, ...params).first<T>()) ?? null;
  }

  async run(sql: string, ...params: unknown[]): Promise<number> {
    const result = await this.prepare(sql, ...params).run();
    return result.meta?.changes ?? 0;
  }

  /** Run statements atomically (D1 batches execute inside one transaction). */
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    if (!statements.length) return [];
    return this.d1.batch(statements);
  }
}

function bindable(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** Build one INSERT statement (column order taken from `values`). */
export function insertStatement(db: Db, table: string, values: Row, conflict = ""): D1PreparedStatement {
  const columns = Object.keys(values);
  const sql = `INSERT ${conflict} INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
  return db.prepare(sql, ...columns.map((c) => values[c]));
}

/** Multi-row INSERTs chunked under D1's 100 bound-parameter limit. */
export function insertManyStatements(db: Db, table: string, columns: string[], rows: unknown[][]): D1PreparedStatement[] {
  const perStatement = Math.max(1, Math.floor(100 / columns.length));
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += perStatement) {
    const chunk = rows.slice(i, i + perStatement);
    const placeholders = chunk.map(() => `(${columns.map(() => "?").join(", ")})`).join(", ");
    statements.push(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES ${placeholders}`, ...chunk.flat()));
  }
  return statements;
}

export function updateStatement(db: Db, table: string, values: Row, where: string, ...whereParams: unknown[]): D1PreparedStatement {
  const columns = Object.keys(values);
  const sql = `UPDATE ${table} SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE ${where}`;
  return db.prepare(sql, ...columns.map((c) => values[c]), ...whereParams);
}

export const placeholders = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

export function isUniqueViolation(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${(error.cause as Error | undefined)?.message ?? ""}` : String(error);
  return /UNIQUE constraint failed/i.test(text);
}

// ---------------------------------------------------------------------------
// Request validation (subset of the Pydantic rules used by the old schemas)
// ---------------------------------------------------------------------------

type Opts = { min?: number; max?: number };

export class Validator {
  issues: ValidationIssue[] = [];
  constructor(public body: Row, private prefix: (string | number)[] = ["body"]) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      this.issues.push({ type: "model_attributes_type", loc: prefix, msg: "Input should be a valid dictionary or object", input: body });
      this.body = {};
    }
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.body, key);
  }

  private fail(key: string, type: string, msg: string): undefined {
    this.issues.push({ type, loc: [...this.prefix, key], msg, input: this.body[key] });
    return undefined;
  }

  private missing(key: string, required: boolean): boolean {
    if (!this.has(key)) {
      if (required) this.fail(key, "missing", "Field required");
      return true;
    }
    return false;
  }

  /** Returns undefined when absent (and not required); null when explicitly null. */
  str(key: string, opts: Opts & { required?: boolean; pattern?: RegExp } = {}): string | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "string_type", "Input should be a valid string") : null;
    if (typeof value !== "string") return this.fail(key, "string_type", "Input should be a valid string");
    const length = [...value].length;
    if (opts.min !== undefined && length < opts.min) return this.fail(key, "string_too_short", `String should have at least ${opts.min} character${opts.min === 1 ? "" : "s"}`);
    if (opts.max !== undefined && length > opts.max) return this.fail(key, "string_too_long", `String should have at most ${opts.max} characters`);
    if (opts.pattern && !opts.pattern.test(value)) return this.fail(key, "string_pattern_mismatch", `String should match pattern '${opts.pattern.source}'`);
    return value;
  }

  int(key: string, opts: { required?: boolean; ge?: number; le?: number } = {}): number | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    let value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "int_type", "Input should be a valid integer") : null;
    if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) value = Number(value);
    if (typeof value !== "number" || !Number.isInteger(value)) return this.fail(key, "int_type", "Input should be a valid integer");
    if (opts.ge !== undefined && value < opts.ge) return this.fail(key, "greater_than_equal", `Input should be greater than or equal to ${opts.ge}`);
    if (opts.le !== undefined && value > opts.le) return this.fail(key, "less_than_equal", `Input should be less than or equal to ${opts.le}`);
    return value;
  }

  bool(key: string, opts: { required?: boolean } = {}): boolean | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "bool_type", "Input should be a valid boolean") : null;
    if (typeof value === "boolean") return value;
    if (value === 1 || value === 0) return value === 1;
    if (typeof value === "string") {
      const v = value.toLowerCase();
      if (["true", "1", "yes", "on", "t", "y"].includes(v)) return true;
      if (["false", "0", "no", "off", "f", "n"].includes(v)) return false;
    }
    return this.fail(key, "bool_parsing", "Input should be a valid boolean");
  }

  /** Decimal money → cents. */
  money(key: string, opts: { required?: boolean; gt?: number; ge?: number } = {}): number | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "decimal_type", "Decimal input should be an integer, float, string or Decimal object") : null;
    const cents = parseCents(value);
    if (cents === null) return this.fail(key, "decimal_parsing", "Input should be a valid decimal");
    if (opts.gt !== undefined && cents <= opts.gt * 100) return this.fail(key, "greater_than", `Input should be greater than ${opts.gt}`);
    if (opts.ge !== undefined && cents < opts.ge * 100) return this.fail(key, "greater_than_equal", `Input should be greater than or equal to ${opts.ge}`);
    return cents;
  }

  uuid(key: string, opts: { required?: boolean } = {}): string | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "uuid_type", "UUID input should be a string, bytes or UUID object") : null;
    return normalizeUuid(value) ?? this.fail(key, "uuid_parsing", "Input should be a valid UUID");
  }

  enumOf<T extends string>(key: string, allowed: readonly T[], opts: { required?: boolean } = {}): T | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "enum", `Input should be ${allowed.map((a) => `'${a}'`).join(", ")}`) : null;
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    return this.fail(key, "enum", `Input should be ${allowed.map((a) => `'${a}'`).join(" or ")}`);
  }

  datetime(key: string, opts: { required?: boolean } = {}): string | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "datetime_type", "Input should be a valid datetime") : null;
    return parseDateTime(value) ?? this.fail(key, "datetime_parsing", "Input should be a valid datetime");
  }

  date(key: string, opts: { required?: boolean } = {}): string | null | undefined {
    if (this.missing(key, !!opts.required)) return undefined;
    const value = this.body[key];
    if (value === null) return opts.required ? this.fail(key, "date_type", "Input should be a valid date") : null;
    return parseDate(value) ?? this.fail(key, "date_parsing", "Input should be a valid date");
  }

  uuidList(key: string, opts: { min: number; max: number }): string[] | undefined {
    if (this.missing(key, true)) return undefined;
    const value = this.body[key];
    if (!Array.isArray(value)) return this.fail(key, "list_type", "Input should be a valid list");
    if (value.length < opts.min) return this.fail(key, "too_short", `List should have at least ${opts.min} item after validation, not ${value.length}`);
    if (value.length > opts.max) return this.fail(key, "too_long", `List should have at most ${opts.max} items after validation, not ${value.length}`);
    const out: string[] = [];
    value.forEach((item, index) => {
      const id = normalizeUuid(item);
      if (!id) this.issues.push({ type: "uuid_parsing", loc: [...this.prefix, key, index], msg: "Input should be a valid UUID", input: item });
      else out.push(id);
    });
    return out;
  }

  /** Model-level validator error (Pydantic "value_error" at the model root). */
  modelError(message: string) {
    this.issues.push({ type: "value_error", loc: this.prefix, msg: `Value error, ${message}`, input: this.body });
  }

  get ok(): boolean {
    return this.issues.length === 0;
  }

  check(): void {
    if (this.issues.length) throw validationError(this.issues);
  }
}

/** Parse a JSON body, returning FastAPI-style errors for malformed JSON. */
export async function readJson(request: Request): Promise<Row> {
  const text = await request.text();
  if (!text.trim()) throw validationError([{ type: "missing", loc: ["body"], msg: "Field required", input: null }]);
  try {
    return JSON.parse(text);
  } catch {
    throw validationError([{ type: "json_invalid", loc: ["body", 0], msg: "JSON decode error", input: {} }]);
  }
}
