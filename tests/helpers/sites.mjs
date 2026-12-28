// Runs the built Sites Worker (dist/server) in workerd via Miniflare with a
// fresh local D1 database migrated from drizzle/*.sql — the same runtime and
// migration files the Sites platform uses.
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const root = fileURLToPath(new URL("../../", import.meta.url));
let counter = 0;

// The bundle uses dynamic imports with computed specifiers, so list every module.
async function workerModules() {
  const base = `${root}dist/server/`;
  const files = (await readdir(base, { recursive: true })).filter((f) => /\.(m?js)$/.test(f));
  files.sort((a, b) => (a === "index.js" ? -1 : b === "index.js" ? 1 : a.localeCompare(b)));
  return Promise.all(files.map(async (file) => ({ type: "ESModule", path: `${base}${file}`, contents: await readFile(`${base}${file}`, "utf8") })));
}

export async function startSite(bindings = {}) {
  const mf = new Miniflare({
    modules: await workerModules(),
    modulesRoot: `${root}dist/server`,
    compatibilityDate: "2026-05-15",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: `test-db-${process.pid}-${counter++}` },
    d1Persist: false,
    bindings: { APP_ENV: "test", ...bindings },
  });
  const db = await mf.getD1Database("DB");
  const migrations = (await readdir(`${root}drizzle`)).filter((f) => f.endsWith(".sql")).sort();
  for (const file of migrations) {
    const sql = await readFile(`${root}drizzle/${file}`, "utf8");
    for (const statement of sql.split("--> statement-breakpoint")) {
      if (statement.trim()) await db.prepare(statement).run();
    }
  }
  return new Site(mf, db);
}

export class Site {
  constructor(mf, db) {
    this.mf = mf;
    this.db = db;
  }

  async request(path, { method = "GET", body, cookie, headers = {}, raw } = {}) {
    const init = { method, headers: { ...headers } };
    if (cookie) init.headers.cookie = cookie;
    if (raw instanceof FormData) {
      const encoded = new Request("http://local/", { method: "POST", body: raw });
      init.headers["content-type"] = encoded.headers.get("content-type");
      init.body = new Uint8Array(await encoded.arrayBuffer());
    } else if (raw !== undefined) init.body = raw;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers["content-type"] = "application/json";
    }
    const response = await this.mf.dispatchFetch(`https://tally.example${path}`, init);
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: response.status, data, headers: response.headers };
  }

  api(path, options) {
    return this.request(`/api/v1${path}`, options);
  }

  /** Register (or log in) and return a cookie-bound client. */
  async user(name, email, password = "StrongPassword123") {
    let res = await this.api("/auth/register", { method: "POST", body: { name, email, password } });
    if (res.status === 409) res = await this.api("/auth/login", { method: "POST", body: { email, password } });
    if (res.status >= 300) throw new Error(`auth failed ${res.status} ${JSON.stringify(res.data)}`);
    const cookie = res.headers.get("set-cookie").split(";")[0];
    const client = (path, options = {}) => this.api(path, { ...options, cookie });
    client.cookie = cookie;
    client.user = res.data;
    return client;
  }

  async dispose() {
    await this.mf.dispose();
  }
}
