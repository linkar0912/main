import { NextResponse } from "next/server";
import { authPageUrl } from "@/src/lib/auth/auth-redirect";
import { checkSignedInPerson } from "@/src/lib/auth/session";
import { WORKSPACE_CHOICE_COOKIE, workspaceChoiceCookieOptions } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";

export const runtime = "nodejs";

// POST /api/workspace/reopen { workspaceId } - the owner of a closed workspace
// changes their mind before its data goes.
export async function POST(request: Request) {
  const crossSite = rejectCrossSiteRequest(request);
  if (crossSite) return crossSite;

  const env = getServerEnv();
  const back = (pathname: string, error?: string) => NextResponse.redirect(authPageUrl(pathname, { error }, env.appUrl), 303);
  const workspaceId = String((await readForm(request)).get("workspaceId") ?? "");
  try {
    const { person, access, authUnavailable } = await checkSignedInPerson();
    if (!person) return authUnavailable ? back(WORKSPACES_PATH, "unavailable") : back("/login");
    if (access.denied === "person-suspended") return back(WORKSPACES_PATH);
    const outcome = await getRepository().reopenWorkspace({ workspaceId, ownerUserId: person.userId, at: new Date().toISOString() });
    if (outcome !== "reopened") return back(WORKSPACES_PATH, outcome === "disconnecting" ? "disconnecting" : "not-reopened");
    logger.info("Workspace reopened by its owner", { workspaceId, userId: person.userId });
    // Its accounts were disconnected, so that comes first.
    const response = NextResponse.redirect(new URL("/settings", env.appUrl), 303);
    response.cookies.set(WORKSPACE_CHOICE_COOKIE, workspaceId, workspaceChoiceCookieOptions(env.appUrl));
    return response;
  } catch (error) {
    logger.error("Reopening a workspace failed", { workspaceId, error: error instanceof Error ? error.message : String(error) });
    return back(WORKSPACES_PATH, "unavailable");
  }
}
