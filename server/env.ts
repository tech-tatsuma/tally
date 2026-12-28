// Bridges the Sites Worker bindings (D1 `DB`, hosted environment variables) to the API.
import { env } from "cloudflare:workers";
import { Db, Settings, readSettings } from "./core";

type WorkerEnv = Record<string, unknown> & { DB?: D1Database };

export function runtime(): { db: Db; settings: Settings } {
  const bindings = env as unknown as WorkerEnv;
  if (!bindings.DB) {
    throw new Error("Cloudflare D1 binding `DB` is unavailable. Set `d1` to `DB` in .openai/hosting.json.");
  }
  return { db: new Db(bindings.DB), settings: readSettings(bindings) };
}
