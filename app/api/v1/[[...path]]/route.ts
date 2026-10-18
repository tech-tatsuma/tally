const backend = (process.env.API_PROXY_TARGET || "http://127.0.0.1:4001").replace(/\/$/, "");

type RouteContext = {
  params: Promise<{ path?: string[] }> | { path?: string[] };
};

async function proxy(request: Request, context: RouteContext) {
  const params = await context.params;
  const path = params.path?.join("/") ?? "";
  const incoming = new URL(request.url);
  const target = `${backend}/api/v1${path ? `/${path}` : ""}${incoming.search}`;
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("connection");
  headers.delete("content-length");

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  let response: Response;
  try {
    response = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
      duplex: "half",
    } as RequestInit);
  } catch {
    return Response.json({ detail: "APIに接続できませんでした" }, { status: 502 });
  }

  const out = new Headers();
  response.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name === "set-cookie" || name === "content-encoding" || name === "content-length" || name === "transfer-encoding") return;
    out.set(key, value);
  });
  const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const cookie of cookies) out.append("set-cookie", cookie);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: out,
  });
}

export const GET = proxy;
export const POST = proxy;
export const PUT = proxy;
export const PATCH = proxy;
export const DELETE = proxy;
