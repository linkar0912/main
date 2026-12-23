import type { McpToolResult } from "@/src/lib/admin/mcp/protocol";
import type { RouteResult } from "@/src/lib/mcp/call-route";

import { answer, isRecord, type Fields } from "../tool";

/** What broadcasts and sequences both need. */

/** The record a route answered with. */
export function dataOf(result: RouteResult): Fields {
  return isRecord(result.body) && isRecord(result.body.data) ? result.body.data : {};
}

/** The list a route answered with. */
export function rowsOf(result: RouteResult): Fields[] {
  return isRecord(result.body) && Array.isArray(result.body.data) ? result.body.data.filter(isRecord) : [];
}

/** A refusal that shows what is there already. Names and texts in it are marked as somebody's words. */
export function refuseWith(error: string, message: string, more: Fields): McpToolResult {
  return { ...answer({ error, message, ...more }), isError: true };
}
