// The FastAPI backend now runs in-process inside the Sites Worker (see server/api.ts).
import { errorResponse, handleApi } from "../../../../server/api";
import { runtime } from "../../../../server/env";

type RouteContext = {
  params: Promise<{ path?: string[] }> | { path?: string[] };
};

async function handle(request: Request, context: RouteContext): Promise<Response> {
  try {
    const params = await context.params;
    const { db, settings } = runtime();
    return await handleApi(request, (params.path ?? []).join("/"), db, settings);
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
