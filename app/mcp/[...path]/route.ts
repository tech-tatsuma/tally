// Per-user Streamable HTTP MCP endpoint: /mcp/<capability secret> (see server/mcp.ts).
import { handleMcp } from "../../../server/mcp";
import { runtime } from "../../../server/env";

type RouteContext = {
  params: Promise<{ path?: string[] }> | { path?: string[] };
};

async function handle(request: Request, context: RouteContext): Promise<Response> {
  const params = await context.params;
  const segments = params.path ?? [];
  if (segments.length !== 1) return new Response("Not Found", { status: 404 });
  const { db, settings } = runtime();
  return handleMcp(request, decodeURIComponent(segments[0]), db, settings);
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
