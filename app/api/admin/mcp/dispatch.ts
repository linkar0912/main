import { getServerEnv } from "@/src/lib/env";
import { callRoute, type RouteCall, type RouteHandler, type RouteMethod, type RouteResult } from "@/src/lib/mcp/call-route";

export type AdminRouteHandler = RouteHandler;
export type AdminRouteMethod = Exclude<RouteMethod, "PUT">;
export type AdminRouteCall = Omit<RouteCall, "headers" | "method"> & { method: AdminRouteMethod; write?: { reason: string; idempotencyKey: string } };
export type AdminRouteResult = RouteResult;

/** Calls an admin route handler in-process, as the console's own fetch would; a change brings its reason and idempotency key. */
export async function callAdminRoute(handler: AdminRouteHandler, { write, ...call }: AdminRouteCall, incoming: Request): Promise<AdminRouteResult> {
  const headers = write ? { "x-admin-reason": encodeURIComponent(write.reason), "idempotency-key": write.idempotencyKey } : undefined;
  return callRoute(handler, { ...call, ...(headers ? { headers } : {}) }, { incoming, baseUrl: getServerEnv().adminUrl });
}
