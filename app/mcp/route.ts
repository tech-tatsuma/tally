// Fixed MCP endpoint for the ChatGPT plugin Sites generates for this site
// (`mcp` capability in .openai/hosting.json). See server/mcp.ts handleSitesMcp.
import { handleSitesMcp } from "../../server/mcp";
import { runtime } from "../../server/env";

async function handle(request: Request): Promise<Response> {
  const { db, settings } = runtime();
  return handleSitesMcp(request, db, settings);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
