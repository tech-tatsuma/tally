#!/usr/bin/env node
// Export every row of the old PostgreSQL database (Docker Compose deployment)
// into the "tally-full-dump" JSON that the Sites version imports on first start
// (settings screen of an empty site → 「既存データを移行」, or POST /api/v1/migration/import).
//
//   node scripts/export-postgres-dump.mjs                     # docker container tally-db-1
//   node scripts/export-postgres-dump.mjs --container my-db --out dump.json
//   node scripts/export-postgres-dump.mjs --psql "psql postgresql://tally:tally@localhost:5432/tally"
//
// The dump contains password hashes and all finance data — keep it private and
// delete it after the import.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const container = option("container", "tally-db-1");
const pgUser = option("user", "tally");
const pgDatabase = option("db", "tally");
const psqlCommand = option("psql", null);
const out = resolve(option("out", "outputs/tally-full-dump.json"));

// Insert order (foreign keys first). Money columns are exported as decimal text.
const TABLES = [
  ["users", []],
  ["user_sessions", []],
  ["password_reset_tokens", []],
  ["api_tokens", []],
  ["mcp_connections", []],
  ["accounts", ["initial_balance"]],
  ["categories", []],
  ["credit_settlements", ["amount"]],
  ["recurring_transactions", ["amount"]],
  ["transactions", ["amount"]],
  ["account_valuations", ["amount"]],
];

function query(sql) {
  const full = `SET TIME ZONE 'UTC'; ${sql}`;
  if (psqlCommand) {
    const [bin, ...rest] = psqlCommand.split(" ");
    return execFileSync(bin, [...rest, "-At", "-q", "-c", full], { encoding: "utf8", maxBuffer: 1 << 30 });
  }
  return execFileSync("docker", ["exec", container, "psql", "-U", pgUser, "-d", pgDatabase, "-At", "-q", "-c", full], {
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
}

const revision = query("SELECT version_num FROM alembic_version").trim();
if (revision !== "0006_account_valuations") {
  console.warn(`warning: expected alembic revision 0006_account_valuations, found ${revision || "(none)"}`);
}

const tables = {};
for (const [table, moneyColumns] of TABLES) {
  const overrides = moneyColumns.map((c) => `'${c}', t.${c}::text`).join(", ");
  const row = overrides ? `to_jsonb(t) || jsonb_build_object(${overrides})` : "to_jsonb(t)";
  const text = query(`SELECT coalesce(jsonb_agg(${row} ORDER BY t.created_at, t.id), '[]'::jsonb) FROM ${table} t`).trim();
  tables[table] = JSON.parse(text);
  console.log(`${table.padEnd(24)} ${tables[table].length}`);
}

const dump = {
  format: "tally-full-dump",
  schema_version: 1,
  exported_at: new Date().toISOString(),
  source: `postgresql (alembic ${revision})`,
  tables,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(dump), { mode: 0o600 });
console.log(`\nwrote ${out}`);
