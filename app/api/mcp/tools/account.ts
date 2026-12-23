import * as facebookRoute from "@/app/api/facebook/connection/route";
import * as instagramRoute from "@/app/api/meta/connection/route";
import * as bootstrapRoute from "@/app/api/workspace/bootstrap/route";
import type { RouteResult } from "@/src/lib/mcp/call-route";

import { answer, defineTool, fromRoute, isRecord, type Fields } from "../tool";

/** The list a route answered with, or words when it could not be loaded. */
function listOf(result: RouteResult, pick: (row: Fields) => Fields): Fields[] | string {
  if (!result.ok || !isRecord(result.body) || !Array.isArray(result.body.data)) return "Could not be loaded just now.";
  return result.body.data.filter(isRecord).map(pick);
}

const whoami = defineTool({
  name: "whoami",
  title: "This workspace",
  description: "The workspace this key opens: its name, the member the key acts for and their role, whether the key may change things and until when it works, the plan with its limits, and the connected Instagram accounts and Facebook Pages with their ids. Call this first.",
  access: "read",
  input: {},
  async run(_input, { key, call }) {
    const [workspace, accounts, pages] = await Promise.all([
      call(bootstrapRoute.GET, { method: "GET", route: "/api/workspace/bootstrap" }),
      call(instagramRoute.GET, { method: "GET", route: "/api/meta/connection" }),
      call(facebookRoute.GET, { method: "GET", route: "/api/facebook/connection" }),
    ]);
    if (!workspace.ok) return fromRoute(workspace);
    const data = isRecord(workspace.body) && isRecord(workspace.body.data) ? workspace.body.data : {};
    const workspaces = Array.isArray(data.workspaces) ? data.workspaces.filter(isRecord) : [];
    return answer({
      workspace: { id: key.workspaceId, name: workspaces.find((one) => one.id === key.workspaceId)?.name ?? null },
      actingAs: { email: key.email, role: key.role },
      key: { label: key.label, mayChangeThings: key.canWrite, worksUntil: key.expiresAt },
      plan: { key: data.plan ?? null, name: data.planName ?? null, limits: data.limits ?? null },
      instagramAccounts: listOf(accounts, ({ igUserId, username, status, planLimited }) => ({ instagramAccountId: igUserId, username, status, ...(planLimited ? { pausedByPlanLimit: true } : {}) })),
      facebookPages: listOf(pages, ({ pageId, pageName, status, planLimited }) => ({ facebookPageId: pageId, name: pageName, status, ...(planLimited ? { pausedByPlanLimit: true } : {}) })),
    });
  },
});

export const ACCOUNT_TOOLS = [whoami];
