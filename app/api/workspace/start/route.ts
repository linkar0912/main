import { NextResponse } from "next/server";
import { authPageUrl } from "@/src/lib/auth/auth-redirect";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { checkSignedInPerson } from "@/src/lib/auth/session";
import { WORKSPACE_CHOICE_COOKIE, workspaceChoiceCookieOptions } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { createId } from "@/src/lib/id";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";

export const runtime = "nodejs";

// Closing one and starting the next must not go on without end.
let limiter: LoginRateLimitStore | undefined;
const STARTS_PER_DAY = 5;

// POST /api/workspace/start - a workspace of their own for someone who is only
// a member elsewhere, was removed from a team, or closed the one they had.
export async function POST(request: Request) {
  const crossSite = rejectCrossSiteRequest(request);
  if (crossSite) return crossSite;

  const env = getServerEnv();
  limiter ??= new LoginRateLimitStore(env.redisUrl, STARTS_PER_DAY, 24 * 60 * 60 * 1_000, "start-workspace");
  const back = (pathname: string, error?: string) => NextResponse.redirect(authPageUrl(pathname, { error }, env.appUrl), 303);

  try {
    const { person, access, authUnavailable } = await checkSignedInPerson();
    if (!person) return authUnavailable ? back(WORKSPACES_PATH, "unavailable") : back("/login");
    if (access.denied === "person-suspended") return back(WORKSPACES_PATH);
    if (!await limiter.consume(person.userId)) return back(WORKSPACES_PATH, "locked");

    const started = await getRepository().startWorkspace({
      workspaceId: createId("workspace"),
      email: person.email,
      userId: person.userId,
      unless: "owner",
    });
    logger.info("Workspace started", { workspaceId: started.workspaceId, userId: person.userId, created: started.created });
    const response = NextResponse.redirect(new URL("/dashboard", env.appUrl), 303);
    response.cookies.set(WORKSPACE_CHOICE_COOKIE, started.workspaceId, workspaceChoiceCookieOptions(env.appUrl));
    return response;
  } catch (error) {
    logger.error("Starting a workspace failed", { error: error instanceof Error ? error.message : String(error) });
    return back(WORKSPACES_PATH, "unavailable");
  }
}
