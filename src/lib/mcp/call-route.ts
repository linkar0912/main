/**
 * Any route handler. `Promise<never>` accepts every handler's own
 * RouteContext; the route template and params below keep them consistent.
 */
export type RouteHandler = (request: Request, context: { params: Promise<never> }) => Promise<Response>;

export type RouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RouteCall = {
  method: RouteMethod;
  /** The route's file path, e.g. /api/automations/[id]. */
  route: string;
  params?: Record<string, string>;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
};

/** `cut`: the body is only the start of a long file. */
export type RouteResult = { ok: boolean; status: number; body: unknown; cut?: boolean };

/** More than a tool result can hold (tool-result.ts); the rest of a long file is never read. */
const MAX_FILE_CHARACTERS = 100_000;

async function readFile(response: Response): Promise<{ text: string; cut: boolean }> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > MAX_FILE_CHARACTERS) {
      await reader.cancel();
      return { text, cut: true };
    }
  }
  return { text, cut: false };
}

// Enough for a route to see the MCP client's network and user agent the way
// it sees a browser's. The key, cookies and everything else stay out.
const FORWARDED_HEADERS = ["user-agent", "cf-connecting-ip", "x-forwarded-for", "x-real-ip"] as const;

function routePath(route: string, params: Record<string, string>): string {
  return route.replace(/\[([A-Za-z]+)\]/g, (_segment, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`missing route parameter ${name}`);
    return encodeURIComponent(value);
  });
}

/**
 * Calls a route handler in-process, as the app's own fetch would.
 * Inside the call, `headers()` and `cookies()` from next/headers still return
 * the outer MCP request, bearer key included: a route must read the Request it
 * is handed, never those.
 */
export async function callRoute(handler: RouteHandler, call: RouteCall, { incoming, baseUrl }: { incoming: Request; baseUrl: string }): Promise<RouteResult> {
  const params = call.params ?? {};
  const url = new URL(routePath(call.route, params), baseUrl);
  for (const [name, value] of Object.entries(call.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
  }

  const headers = new Headers(call.headers);
  for (const name of FORWARDED_HEADERS) {
    const value = incoming.headers.get(name);
    if (value) headers.set(name, value);
  }
  let body: string | undefined;
  if (call.method !== "GET") {
    headers.set("content-type", "application/json");
    body = JSON.stringify(call.body ?? {});
  }

  const response = await handler(
    new Request(url, { method: call.method, headers, body }),
    { params: Promise.resolve(params) as Promise<never> },
  );
  if (!(response.headers.get("content-type") ?? "").includes("application/json")) {
    const { text, cut } = await readFile(response);
    return { ok: response.ok, status: response.status, body: text, ...(cut ? { cut } : {}) };
  }
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Kept as text.
  }
  return { ok: response.ok, status: response.status, body: parsed };
}
