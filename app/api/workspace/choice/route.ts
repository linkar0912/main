import { NextResponse } from "next/server";
import { authPageUrl } from "@/src/lib/auth/auth-redirect";
import { checkSignedInPerson, safeNextPath } from "@/src/lib/auth/session";
import { WORKSPACE_CHOICE_COOKIE, workspaceChoiceCookieOptions } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";

export const runtime = "nodejs";

// POST /api/workspace/choice { workspaceId, next? } - opens another of the
// person's own workspaces in this browser. A form gets a redirect; the shell's
// "Keep this one" asks for JSON, so the page it is on stays as it is.
export async function POST(request: Request) {
  const crossSite = rejectCrossSiteRequest(request);
  if (crossSite) return crossSite;

  const env = getServerEnv();
  const wantsJson = (request.headers.get("accept") ?? "").includes("application/json");
  const form = await readForm(request);
  const workspaceId = String(form.get("workspaceId") ?? "");
  const next = safeNextPath(String(form.get("next") ?? ""));
  const refuse = (pathname: string, status: number, error: string) => wantsJson
    ? NextResponse.json({ error }, { status })
    : NextResponse.redirect(authPageUrl(pathname, { error: status === 503 ? error : undefined, next }, env.appUrl), 303);

  try {
    const { person, authUnavailable } = await checkSignedInPerson();
    if (!person) return authUnavailable ? refuse(WORKSPACES_PATH, 503, "unavailable") : refuse("/login", 401, "unauthorized");
    const workspaces = await getRepository().listWorkspaceAccess(person.userId);
    // The workspaces page says why one of theirs cannot be opened.
    if (!workspaces.some((workspace) => workspace.workspaceId === workspaceId && workspace.status === "ACTIVE")) {
      return refuse(WORKSPACES_PATH, 404, "not_found");
    }
    const response = wantsJson ? NextResponse.json({ ok: true }) : NextResponse.redirect(new URL(next, env.appUrl), 303);
    response.cookies.set(WORKSPACE_CHOICE_COOKIE, workspaceId, workspaceChoiceCookieOptions(env.appUrl));
    return response;
  } catch (error) {
    logger.error("Opening another workspace failed", { error: error instanceof Error ? error.message : String(error) });
    return refuse(WORKSPACES_PATH, 503, "unavailable");
  }
}
