// Password hashing and tokens, byte-compatible with backend/app/core/security.py
// so password hashes migrated from PostgreSQL keep working unchanged.
import { scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

function scrypt(password: string, salt: Uint8Array, n: number, r: number, p: number, keylen: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, { N: n, r, p, maxmem: 256 * n * r + 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(new Uint8Array(key)),
    );
  });
}

// Python's base64.urlsafe_b64encode keeps "=" padding.
function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const digest = await scrypt(password, salt, 2 ** 14, 8, 1, 32);
  return `scrypt$16384$8$1$${b64urlEncode(salt)}$${b64urlEncode(digest)}`;
}

export async function verifyPassword(password: string, encoded: string | null | undefined): Promise<boolean> {
  if (!encoded) return false;
  try {
    const parts = encoded.split("$");
    if (parts.length !== 6) return false;
    const [algorithm, n, r, p, salt, expected] = parts;
    if (algorithm !== "scrypt") return false;
    const want = b64urlDecode(expected);
    const digest = await scrypt(password, b64urlDecode(salt), Number(n), Number(r), Number(p), 32);
    return digest.length === want.length && timingSafeEqual(digest, want);
  } catch {
    return false;
  }
}

/** Equivalent of `prefix + secrets.token_urlsafe(32)`. */
export function newToken(prefix = ""): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return prefix + b64urlEncode(bytes).replace(/=+$/, "");
}

/** Hex SHA-256 of the token (matches hashlib.sha256(token.encode()).hexdigest()). */
export async function tokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function validPassword(password: string): boolean {
  return [...password].length >= 10 && /\p{L}/u.test(password) && /\p{Nd}/u.test(password);
}
