import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import { countKeyUse, KEY_LIMITS, type KeyLimit } from "@/src/lib/admin/mcp/key-limits";
import { AdminMcpKeyError, authenticateAdminMcpKey } from "@/src/lib/admin/mcp/keys";
import { runWithAdminKeyPrincipal } from "@/src/lib/admin/mcp/principal";
import { handleMcpMessage, mcpErrorResponse, SUPPORTED_MCP_PROTOCOL_VERSIONS } from "@/src/lib/admin/mcp/protocol";
import { getServerEnv } from "@/src/lib/env";
import { formatDateParts } from "@/src/lib/format-date";
import { logger } from "@/src/lib/logger";

import { ADMIN_MCP_INSTRUCTIONS, buildAdminMcpTools } from "./tools";

/**
 * The owner console as a stateless Streamable HTTP MCP server: each POST is
 * one JSON-RPC message answered with JSON. There is no event stream and no
 * session, so only POST is exported and Next answers 405 to GET and DELETE.
 * Callers authenticate with an MCP key minted on the Security page; like every
 * admin API route, this one is not behind the proxy's browser session gate.
 */

const SERVER_NAME = "linkar-admin";
const SERVER_VERSION = "1.0.0";
const MAX_BODY_BYTES = 1_000_000;
const FAILURE_LIMIT = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1_000;

let failureLimiter: LoginRateLimitStore | undefined;
function failures(): LoginRateLimitStore {
  failureLimiter ??= new LoginRateLimitStore(getServerEnv().redisUrl, FAILURE_LIMIT, FAILURE_WINDOW_MS, "admin-mcp");
  return failureLimiter;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
}

/** The call a message makes, when it makes one: its id, the tool and the input. */
function toolCall(message: unknown): { id: unknown; name: string; input: Record<string, unknown> } | null {
  if (typeof message !== "object" || message === null || !("method" in message) || message.method !== "tools/call") return null;
  const params = "params" in message && typeof message.params === "object" && message.params !== null ? message.params as Record<string, unknown> : {};
  const input = typeof params.arguments === "object" && params.arguments !== null ? params.arguments as Record<string, unknown> : {};
  return { id: "id" in message ? message.id : undefined, name: typeof params.name === "string" ? params.name.slice(0, 80) : "unknown", input };
}

// Enough to see afterwards which records a key looked at. Searches, names and
// addresses are personal data and stay out of the log.
const RECORD_FIELDS = ["userId", "workspaceId", "kind", "provider", "id", "planId", "queue"] as const;

function recordOf(input: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(RECORD_FIELDS.flatMap((field) => {
    const value = input[field];
    return typeof value === "string" && /^[\w-]{1,128}$/.test(value) ? [[field, value]] : [];
  }));
}

/** A tool answers in words that Claude reads; anything else gets the HTTP status a client understands. */
function overLimit(limit: KeyLimit, retryAt: number, call: ReturnType<typeof toolCall>): Response {
  const time = formatDateParts(new Date(retryAt), { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
  const message = limit === "changes"
    ? `This key asked for ${KEY_LIMITS.changes.max} changes this hour, the most it may. This one was not made. Stop, tell the user, and check with them that the changes so far were meant. It can make changes again at ${time} (India).`
    : `This key made ${KEY_LIMITS.requests.max} requests this minute, the most it may. Nothing was done. Wait until ${time} (India) before the next one.`;
  const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1_000));
  if (call && (typeof call.id === "string" || typeof call.id === "number")) {
    const text = JSON.stringify({ status: 429, error: "too_many_requests", message, retryAfterSeconds }, null, 2);
    return json({ jsonrpc: "2.0", id: call.id, result: { isError: true, content: [{ type: "text", text }] } });
  }
  return json({ error: "too_many_requests", message }, 429, { "retry-after": String(retryAfterSeconds) });
}

function bearerToken(header: string | null): string {
  const match = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? "");
  return match?.[1] ?? "";
}

export async function POST(request: Request): Promise<Response> {
  const env = getServerEnv();
  // DNS rebinding: a web page must never drive this endpoint from a browser.
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(env.adminUrl).origin) return json({ error: "origin_not_allowed" }, 403);

  const protocolVersion = request.headers.get("mcp-protocol-version");
  if (protocolVersion && !SUPPORTED_MCP_PROTOCOL_VERSIONS.some((version) => version === protocolVersion)) {
    return json(mcpErrorResponse(-32600, "Unsupported MCP-Protocol-Version"), 400);
  }

  const limiterKey = networkRateLimitKey(env.authSessionSecret, "admin-mcp", clientAddress(request, env.trustedProxyHops));
  if (limiterKey && !(await failures().isAllowed(limiterKey))) return json({ error: "too_many_attempts" }, 429, { "retry-after": String(FAILURE_WINDOW_MS / 1_000) });

  let principal;
  try {
    principal = await authenticateAdminMcpKey(bearerToken(request.headers.get("authorization")));
  } catch (error) {
    if (!(error instanceof AdminMcpKeyError)) {
      logger.error("Admin MCP key check failed", { error: error instanceof Error ? error.message : String(error) });
      return json({ error: "mcp_unavailable" }, 503, { "retry-after": "5" });
    }
    if (limiterKey) await failures().recordFailure(limiterKey);
    return json({ error: error.code }, 401, { "www-authenticate": 'Bearer realm="linkar-admin"' });
  }

  if ((request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
    return json({ error: "json_required" }, 415);
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ error: "body_too_large" }, 413);
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return json({ error: "body_too_large" }, 413);

  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return json(mcpErrorResponse(-32700, "Parse error"), 400);
  }
  if (Array.isArray(message)) return json(mcpErrorResponse(-32600, "Batch requests are not supported"), 400);

  const authorized = principal;
  const tools = buildAdminMcpTools(request, authorized);
  const call = toolCall(message);
  if (call) logger.info("Admin MCP tool call", { keyId: authorized.keyId, tool: call.name, ...recordOf(call.input) });

  const limits: KeyLimit[] = tools.find((tool) => tool.name === call?.name)?.access === "write" ? ["requests", "changes"] : ["requests"];
  for (const limit of limits) {
    const use = await countKeyUse(authorized.keyId, limit);
    if (!use.over) continue;
    logger.warn("Admin MCP key over its limit", { keyId: authorized.keyId, limit });
    return overLimit(limit, use.retryAt, call);
  }

  const response = await runWithAdminKeyPrincipal(authorized, () => handleMcpMessage(message, {
    tools,
    name: SERVER_NAME,
    version: SERVER_VERSION,
    instructions: ADMIN_MCP_INSTRUCTIONS,
  }));
  if (response === null) return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  return json(response);
}
