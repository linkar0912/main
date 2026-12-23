import { mcpErrorResponse, handleMcpMessage, SUPPORTED_MCP_PROTOCOL_VERSIONS } from "@/src/lib/admin/mcp/protocol";
import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import { getServerEnv } from "@/src/lib/env";
import { formatDateParts } from "@/src/lib/format-date";
import { logger } from "@/src/lib/logger";
import { readBoundedText, RequestBodyTooLargeError } from "@/src/lib/security/request-body";
import { inTurn } from "@/src/lib/workspace-mcp/at-once";
import { countWorkspaceKeyUse, WORKSPACE_KEY_LIMITS, type WorkspaceKeyLimit } from "@/src/lib/workspace-mcp/key-limits";
import { authenticateWorkspaceKey, WorkspaceKeyError } from "@/src/lib/workspace-mcp/keys";
import { runWithWorkspaceKey, type WorkspaceKeyPrincipal } from "@/src/lib/workspace-mcp/principal";

import { buildWorkspaceTools, WORKSPACE_MCP_INSTRUCTIONS } from "./tools";

export const runtime = "nodejs";

/**
 * A workspace as a stateless Streamable HTTP MCP server, the owner console's
 * (app/api/admin/mcp) for customers: each POST is one JSON-RPC message
 * answered with JSON. There is no event stream and no session, so only POST is
 * exported and Next answers 405 to GET and DELETE. Callers sign in with a key
 * from Settings, Claude; it acts as the member who made it.
 */

const MAX_BODY_BYTES = 1_000_000;
// A key is 256 random bits, so this is not against guessing: it slows down a
// client that keeps trying an ended key. A good key is never held up by it,
// since many customers can share one network address.
const FAILURE_LIMIT = 30;
const FAILURE_WINDOW_MS = 15 * 60 * 1_000;

let failureLimiter: LoginRateLimitStore | undefined;
function failures(): LoginRateLimitStore {
  failureLimiter ??= new LoginRateLimitStore(getServerEnv().redisUrl, FAILURE_LIMIT, FAILURE_WINDOW_MS, "workspace-mcp");
  return failureLimiter;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

/** The call a message makes, when it makes one. The input stays out: it holds people's names and messages. */
function toolCall(message: unknown): { id: unknown; name: string } | null {
  if (typeof message !== "object" || message === null || !("method" in message) || message.method !== "tools/call") return null;
  const params = "params" in message && typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {};
  return { id: "id" in message ? message.id : undefined, name: typeof params.name === "string" ? params.name.slice(0, 80) : "unknown" };
}

/** A tool answers in words that Claude reads; anything else gets the HTTP status a client understands. */
function tooMany(message: string, retryAfterSeconds: number, call: ReturnType<typeof toolCall>): Response {
  if (call && (typeof call.id === "string" || typeof call.id === "number")) {
    const text = JSON.stringify({ status: 429, error: "too_many_requests", message, retryAfterSeconds });
    return json({ jsonrpc: "2.0", id: call.id, result: { isError: true, content: [{ type: "text", text }] } });
  }
  return json({ error: "too_many_requests", message }, 429, { "retry-after": String(retryAfterSeconds) });
}

function overLimit(limit: WorkspaceKeyLimit, retryAt: number, call: ReturnType<typeof toolCall>): Response {
  const time = formatDateParts(new Date(retryAt), { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
  const message = limit === "changes"
    ? `This key asked for ${WORKSPACE_KEY_LIMITS.changes.max} changes this hour, the most it may. This one was not made. Stop, tell the user, and check with them that the changes so far were meant. It can make changes again at ${time} (India).`
    : `This key made ${WORKSPACE_KEY_LIMITS.requests.max} requests this minute, the most it may. Nothing was done. Wait until ${time} (India) before the next one.`;
  return tooMany(message, Math.max(1, Math.ceil((retryAt - Date.now()) / 1_000)), call);
}

function bearerToken(header: string | null): string {
  return /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "")?.[1] ?? "";
}

export async function POST(request: Request): Promise<Response> {
  const env = getServerEnv();
  // DNS rebinding: a web page must never drive this address from a browser.
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(env.appUrl).origin) return json({ error: "origin_not_allowed" }, 403);

  const protocolVersion = request.headers.get("mcp-protocol-version");
  if (protocolVersion && !SUPPORTED_MCP_PROTOCOL_VERSIONS.some((version) => version === protocolVersion)) {
    return json(mcpErrorResponse(-32600, "Unsupported MCP-Protocol-Version"), 400);
  }

  let principal: WorkspaceKeyPrincipal;
  try {
    principal = await authenticateWorkspaceKey(bearerToken(request.headers.get("authorization")));
  } catch (error) {
    if (!(error instanceof WorkspaceKeyError)) {
      logger.error("Workspace key check failed", { error: error instanceof Error ? error.message : String(error) });
      return json({ error: "mcp_unavailable" }, 503, { "retry-after": "5" });
    }
    const network = networkRateLimitKey(env.authSessionSecret, "workspace-mcp", clientAddress(request, env.trustedProxyHops));
    if (network && !(await failures().consume(network))) return json({ error: "too_many_attempts" }, 429, { "retry-after": String(FAILURE_WINDOW_MS / 1_000) });
    return json({ error: error.code }, 401, { "www-authenticate": 'Bearer realm="linkar"' });
  }

  if ((request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return json({ error: "json_required" }, 415);
  let message: unknown;
  try {
    message = JSON.parse(await readBoundedText(request, MAX_BODY_BYTES));
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return json({ error: "body_too_large" }, 413);
    return json(mcpErrorResponse(-32700, "Parse error"), 400);
  }
  if (Array.isArray(message)) return json(mcpErrorResponse(-32600, "Batch requests are not supported"), 400);

  const tools = buildWorkspaceTools(request, principal);
  const call = toolCall(message);
  if (call) logger.info("Workspace MCP tool call", { keyId: principal.keyId, workspaceId: principal.workspaceId, tool: call.name });

  const limits: WorkspaceKeyLimit[] = tools.find((tool) => tool.name === call?.name)?.access === "write" ? ["requests", "changes"] : ["requests"];
  for (const limit of limits) {
    const use = await countWorkspaceKeyUse(principal.keyId, limit);
    if (!use.over) continue;
    logger.warn("Workspace key over its limit", { keyId: principal.keyId, workspaceId: principal.workspaceId, limit });
    return overLimit(limit, use.retryAt, call);
  }

  const handle = () => runWithWorkspaceKey(principal, () => handleMcpMessage(message, {
    tools, name: "linkar", title: "Linkar", version: "1.0.0", instructions: WORKSPACE_MCP_INSTRUCTIONS,
  }));
  const turn = call ? await inTurn(principal.userId, handle) : { done: await handle() };
  if (!turn) {
    logger.warn("Workspace key asks for too much at once", { keyId: principal.keyId, workspaceId: principal.workspaceId });
    return tooMany("Too many calls came at the same moment. Nothing was done by this one. Make it again in a few seconds, and only a few at a time.", 5, call);
  }
  const response = turn.done;
  if (response === null) return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  return json(response);
}
