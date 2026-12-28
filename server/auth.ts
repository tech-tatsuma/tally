// Port of backend/app/services/auth.py and backend/app/api/deps.py.
import { Db, HttpError, Settings, insertManyStatements, insertStatement, isoFromMillis, newId, nowIso } from "./core";
import { ApiTokenRow, McpConnectionRow, UserRole, UserRow } from "./models";
import { hashPassword, newToken, tokenHash, validPassword, verifyPassword } from "./security";

export const STARTER_CATEGORIES: [string, "income" | "expense", string][] = [
  ["食費", "expense", "#00c4cc"],
  ["日用品", "expense", "#ff9100"],
  ["住居費", "expense", "#2d4b9b"],
  ["交通費", "expense", "#69d7ff"],
  ["娯楽", "expense", "#e65537"],
  ["給与", "income", "#4bb47d"],
  ["その他収入", "income", "#2d7df0"],
];

const PASSWORD_RULE = "Password must be at least 10 characters and include letters and numbers";

const later = (ms: number) => isoFromMillis(Date.now() + ms);

// Short-lived per-isolate cache of resolved sessions. Revocations made in this
// isolate clear it immediately; elsewhere they take effect within this window.
const SESSION_CACHE_MS = 15_000;
const sessionCache = new Map<string, { user: UserRow; lastAutoRun: string | null; until: number }>();
export const clearSessionCache = () => sessionCache.clear();
const DAY = 86_400_000;

export class AuthService {
  constructor(private db: Db, private settings: Settings) {}

  private roleForEmail(email: string): UserRole {
    const configured = (this.settings.adminEmail ?? "").trim().toLowerCase();
    return configured && configured === email ? "admin" : "user";
  }

  user(userId: string): Promise<UserRow | null> {
    return this.db.first<UserRow>("SELECT * FROM users WHERE id = ?", userId);
  }

  async register(name: string, email: string, password: string): Promise<UserRow> {
    email = email.trim().toLowerCase();
    if (!validPassword(password)) throw new HttpError(422, PASSWORD_RULE);
    if (await this.db.first("SELECT id FROM users WHERE lower(email) = ?", email)) throw new HttpError(409, "An account with this email already exists");
    const now = nowIso();
    const user: UserRow = {
      id: newId(), name: name.trim(), email, password_hash: await hashPassword(password), role: this.roleForEmail(email), is_active: 1,
      timezone: "Asia/Tokyo", currency: "JPY", created_at: now, updated_at: now,
    };
    await this.db.batch([
      insertStatement(this.db, "users", user),
      ...insertManyStatements(this.db, "categories", ["id", "user_id", "name", "type", "color", "created_at", "updated_at"],
        STARTER_CATEGORIES.map(([n, kind, color]) => [newId(), user.id, n, kind, color, now, now])),
    ]);
    return user;
  }

  async authenticate(email: string, password: string): Promise<UserRow> {
    const user = await this.db.first<UserRow>("SELECT * FROM users WHERE lower(email) = ?", email.trim().toLowerCase());
    if (!user || !(await verifyPassword(password, user.password_hash))) throw new HttpError(401, "Email or password is incorrect");
    if (!user.is_active) throw new HttpError(403, "This account is disabled");
    return user;
  }

  async createSession(user: UserRow, rememberMe = true): Promise<string> {
    const raw = newToken("tlly_sess_");
    const now = nowIso();
    await insertStatement(this.db, "user_sessions", {
      id: newId(), user_id: user.id, token_hash: await tokenHash(raw),
      expires_at: later((rememberMe ? this.settings.sessionDays : 1) * DAY), last_used_at: now, revoked_at: null, created_at: now, updated_at: now,
    }).run();
    return raw;
  }

  async revokeSession(raw: string | null | undefined): Promise<void> {
    clearSessionCache();
    if (!raw) return;
    await this.db.run("UPDATE user_sessions SET revoked_at = ?, updated_at = ? WHERE token_hash = ? AND revoked_at IS NULL", nowIso(), nowIso(), await tokenHash(raw));
  }

  /**
   * Resolve a Bearer token or session cookie to an active user (deps.current_user).
   * Everything — lookup, last-used bookkeeping and the automatic-run marker — is
   * one D1 batch (one round trip), and a resolved session is cached in the
   * isolate for a few seconds.
   */
  async currentUser(authorization: string | null, sessionCookie: string | null): Promise<UserRow> {
    return (await this.currentUserWithMeta(authorization, sessionCookie)).user;
  }

  async currentUserWithMeta(authorization: string | null, sessionCookie: string | null): Promise<{ user: UserRow; lastAutoRun: string | null }> {
    const raw = authorization?.startsWith("Bearer ") ? authorization.slice(7).trim() : sessionCookie;
    if (!raw) throw new HttpError(401, "Authentication required");
    const hash = await tokenHash(raw);
    const cached = sessionCache.get(hash);
    if (cached && cached.until > Date.now()) return { user: cached.user, lastAutoRun: cached.lastAutoRun };
    const now = nowIso();
    const stale = isoFromMillis(Date.now() - 10 * 60_000);
    const table = raw.startsWith("tlly_mcp_") ? "api_tokens" : "user_sessions";
    const valid = table === "api_tokens"
      ? "t.token_hash = ? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)"
      : "t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > ?";
    const [, users, meta] = await this.db.batch([
      this.db.prepare(`UPDATE ${table} AS t SET last_used_at = ? WHERE ${valid} AND (t.last_used_at IS NULL OR t.last_used_at < ?)`, now, hash, now, stale),
      this.db.prepare(`SELECT u.* FROM ${table} t JOIN users u ON u.id = t.user_id WHERE ${valid}`, hash, now),
      this.db.prepare(`SELECT m.value FROM ${table} t JOIN app_meta m ON m.key = 'auto:' || t.user_id WHERE ${valid}`, hash, now),
    ]);
    const user = (users.results?.[0] as UserRow | undefined) ?? null;
    if (!user || !user.is_active) throw new HttpError(401, "Session is invalid or expired");
    const lastAutoRun = ((meta.results?.[0] as { value?: string } | undefined)?.value) ?? null;
    sessionCache.set(hash, { user, lastAutoRun, until: Date.now() + SESSION_CACHE_MS });
    return { user, lastAutoRun };
  }

  async requestPasswordReset(email: string): Promise<string | null> {
    const user = await this.db.first<UserRow>("SELECT * FROM users WHERE lower(email) = ? AND is_active = 1", email.trim().toLowerCase());
    if (!user) return null;
    const raw = await this.issueResetToken(user);
    if (this.settings.resendApiKey && this.settings.mailFrom) await this.sendResetEmail(user, raw);
    return raw;
  }

  async issueResetToken(user: UserRow): Promise<string> {
    const raw = newToken("tlly_reset_");
    const now = nowIso();
    await insertStatement(this.db, "password_reset_tokens", {
      id: newId(), user_id: user.id, token_hash: await tokenHash(raw), expires_at: later(this.settings.passwordResetMinutes * 60_000),
      used_at: null, created_at: now, updated_at: now,
    }).run();
    return raw;
  }

  resetLink(origin: string, raw: string): string {
    return `${(this.settings.frontendUrl ?? origin).replace(/\/$/, "")}/reset-password?token=${encodeURIComponent(raw)}`;
  }

  /**
   * SMTP needs raw TCP, which Sites does not allow; e-mail goes through an HTTPS
   * mail API (Resend) when RESEND_API_KEY and MAIL_FROM are configured.
   */
  private async sendResetEmail(user: UserRow, raw: string): Promise<void> {
    if (!this.settings.frontendUrl) return;
    const link = this.resetLink(this.settings.frontendUrl, raw);
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${this.settings.resendApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: this.settings.mailFrom, to: [user.email], subject: "tally パスワード再設定",
          text: `${user.name}さん\n\n次のリンクから${this.settings.passwordResetMinutes}分以内にパスワードを再設定してください。\n${link}\n\n心当たりがない場合は、このメールを無視してください。`,
        }),
      });
    } catch {
      // Same outcome as before for the caller: a generic acknowledgement.
    }
  }

  async resetPassword(raw: string, password: string): Promise<void> {
    if (!validPassword(password)) throw new HttpError(422, PASSWORD_RULE);
    const now = nowIso();
    const record = await this.db.first<{ id: string; user_id: string; expires_at: string }>(
      "SELECT id, user_id, expires_at FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL", await tokenHash(raw));
    if (!record || record.expires_at <= now) throw new HttpError(400, "Reset link is invalid or expired");
    const user = await this.user(record.user_id);
    if (!user || !user.is_active) throw new HttpError(400, "Reset link is invalid or expired");
    const hash = await hashPassword(password);
    clearSessionCache();
    await this.db.batch([
      this.db.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hash, now, user.id),
      this.db.prepare("UPDATE password_reset_tokens SET used_at = ?, updated_at = ? WHERE id = ? AND used_at IS NULL", now, now, record.id),
      this.db.prepare("UPDATE user_sessions SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL", now, now, user.id),
    ]);
  }

  async changePassword(user: UserRow, current: string, next: string): Promise<void> {
    if (!(await verifyPassword(current, user.password_hash))) throw new HttpError(400, "Current password is incorrect");
    if (!validPassword(next)) throw new HttpError(422, PASSWORD_RULE);
    await this.db.run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", await hashPassword(next), nowIso(), user.id);
  }

  async createApiToken(user: UserRow, name: string, days: number | null): Promise<{ item: ApiTokenRow; raw: string }> {
    const raw = newToken("tlly_mcp_");
    const now = nowIso();
    const item: ApiTokenRow = {
      id: newId(), user_id: user.id, name: name.trim(), token_hash: await tokenHash(raw), token_prefix: raw.slice(0, 14),
      last_used_at: null, expires_at: days ? later(days * DAY) : null, revoked_at: null, created_at: now, updated_at: now,
    };
    await insertStatement(this.db, "api_tokens", item).run();
    return { item, raw };
  }

  /** Issue one new MCP capability URL secret and revoke any older one. */
  async rotateMcpConnection(user: UserRow): Promise<{ item: McpConnectionRow; raw: string }> {
    const now = nowIso();
    const raw = newToken("tlly_mcpurl_");
    const item: McpConnectionRow = {
      id: newId(), user_id: user.id, secret_hash: await tokenHash(raw), secret_prefix: raw.slice(0, 18), last_used_at: null,
      revoked_at: null, created_at: now, updated_at: now,
    };
    await this.db.batch([
      this.db.prepare("UPDATE mcp_connections SET revoked_at = ?, updated_at = ? WHERE user_id = ? AND revoked_at IS NULL", now, now, user.id),
      insertStatement(this.db, "mcp_connections", item),
    ]);
    return { item, raw };
  }

  /** Resolve a linked Sign-in-with-ChatGPT identity to an active user (one round trip). */
  async userForChatGPT(chatgptUserId: string): Promise<{ user: UserRow; lastAutoRun: string | null }> {
    const key = `chatgpt:${chatgptUserId}`;
    const cached = sessionCache.get(key);
    if (cached && cached.until > Date.now()) return { user: cached.user, lastAutoRun: cached.lastAutoRun };
    const [users, meta] = await this.db.batch([
      this.db.prepare("SELECT * FROM users WHERE chatgpt_user_id = ? AND is_active = 1", chatgptUserId),
      this.db.prepare("SELECT m.value FROM users u JOIN app_meta m ON m.key = 'auto:' || u.id WHERE u.chatgpt_user_id = ?", chatgptUserId),
    ]);
    const user = (users.results?.[0] as UserRow | undefined) ?? null;
    if (!user) throw new HttpError(403, "This ChatGPT account is not linked to a tally user. Open tally → 設定 → MCP連携 and link this ChatGPT account.");
    const lastAutoRun = ((meta.results?.[0] as { value?: string } | undefined)?.value) ?? null;
    sessionCache.set(key, { user, lastAutoRun, until: Date.now() + SESSION_CACHE_MS });
    return { user, lastAutoRun };
  }

  /** Resolve an MCP capability URL secret to an active user (one round trip). */
  async userForMcpSecret(raw: string): Promise<{ user: UserRow; lastAutoRun: string | null }> {
    if (!raw.startsWith("tlly_mcpurl_")) throw new HttpError(404, "MCP URL is invalid or has been revoked");
    const hash = await tokenHash(raw);
    const cached = sessionCache.get(`mcp:${hash}`);
    if (cached && cached.until > Date.now()) return { user: cached.user, lastAutoRun: cached.lastAutoRun };
    const now = nowIso();
    const [, users, meta] = await this.db.batch([
      this.db.prepare("UPDATE mcp_connections SET last_used_at = ? WHERE secret_hash = ? AND revoked_at IS NULL", now, hash),
      this.db.prepare("SELECT u.* FROM mcp_connections c JOIN users u ON u.id = c.user_id WHERE c.secret_hash = ? AND c.revoked_at IS NULL", hash),
      this.db.prepare("SELECT m.value FROM mcp_connections c JOIN app_meta m ON m.key = 'auto:' || c.user_id WHERE c.secret_hash = ? AND c.revoked_at IS NULL", hash),
    ]);
    const user = (users.results?.[0] as UserRow | undefined) ?? null;
    if (!user || !user.is_active) throw new HttpError(404, "MCP URL is invalid, revoked, or its user is disabled");
    const lastAutoRun = ((meta.results?.[0] as { value?: string } | undefined)?.value) ?? null;
    sessionCache.set(`mcp:${hash}`, { user, lastAutoRun, until: Date.now() + SESSION_CACHE_MS });
    return { user, lastAutoRun };
  }
}
