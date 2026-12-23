import { NextResponse } from "next/server";
import { authPageUrl, sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { resolveInvitation } from "@/src/lib/auth/invitations";
import { SeatLimitError } from "@/src/lib/auth/membership";
import { teamSeatLimit } from "@/src/lib/auth/seat-limit";
import { checkSignedInPerson, safeNextPath } from "@/src/lib/auth/session";
import { WORKSPACE_CHOICE_COOKIE, workspaceChoiceCookieOptions } from "@/src/lib/auth/workspace-choice";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { readForm } from "@/src/lib/security/request-body";
import { rejectCrossSiteRequest } from "@/src/lib/security/same-origin";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";

export const runtime = "nodejs";

// POST /api/team/invitations/accept - the "Join workspace" button on the
// workspaces page. A signed-in person joins only by pressing it; a first
// sign-in that brings its invitation along joins on the way in
// (complete-oauth-signin.ts).
export async function POST(request: Request) {
  const crossSite = rejectCrossSiteRequest(request);
  if (crossSite) return crossSite;

  const env = getServerEnv();
  const form = await readForm(request);
  const inviteRaw = sanitizeInvite(String(form.get("invite") ?? ""));
  const next = safeNextPath(String(form.get("next") ?? ""));
  const back = (pathname: string, error?: string) =>
    NextResponse.redirect(authPageUrl(pathname, { error, invite: inviteRaw, next }, env.appUrl), 303);

  try {
    const { person, access, authUnavailable } = await checkSignedInPerson();
    if (!person) return authUnavailable ? back(WORKSPACES_PATH, "unavailable") : back("/login");
    if (access.denied === "person-suspended") return back(WORKSPACES_PATH);

    const repository = getRepository();
    const resolution = await resolveInvitation({ inviteRaw, email: person.email.trim().toLowerCase(), repository });
    // The page says what is wrong with an invitation that cannot be used.
    if (resolution.status !== "valid") return back(WORKSPACES_PATH);
    const { id, workspaceId } = resolution.invitation;
    const accepted = await repository.acceptInvitation(id, new Date().toISOString(), person.userId, await teamSeatLimit(workspaceId));
    if (!accepted) return back(WORKSPACES_PATH);

    logger.info("Team invitation accepted", { workspaceId, invitationId: id, userId: person.userId });
    const response = NextResponse.redirect(new URL(next, env.appUrl), 303);
    response.cookies.set(WORKSPACE_CHOICE_COOKIE, workspaceId, workspaceChoiceCookieOptions(env.appUrl));
    return response;
  } catch (error) {
    if (error instanceof SeatLimitError) return back(WORKSPACES_PATH, "full");
    logger.error("Accepting an invitation failed", { error: error instanceof Error ? error.message : String(error) });
    return back(WORKSPACES_PATH, "unavailable");
  }
}
