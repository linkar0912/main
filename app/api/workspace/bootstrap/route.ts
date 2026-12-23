import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { mayConnectFacebookPages } from "@/src/lib/facebook/access";
import { getRuntimeMode } from "@/src/lib/health";
import { loadProfilePictureUrl, peekProfilePictureUrl } from "@/src/lib/meta/profile-picture";
import { getRepository } from "@/src/lib/repository-provider";
import { getEntitlementService } from "@/src/lib/entitlements/service";
import { measureServerOperation } from "@/src/lib/server-timing";
import { deriveOnboardingSummary } from "@/src/lib/onboarding/status";
import { planIntentFromRequest } from "@/src/lib/billing/plan-intent-cookie";

export const runtime = "nodejs";

// GET /api/workspace/bootstrap - one round trip for the app shell: account
// identity, plan, and the connected Instagram avatar (null when unavailable).
export async function GET(request: Request) {
    const session = await getValidatedSession(request);
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const env = getServerEnv();
    const repository = getRepository();
    const [role, connections, entitlements, workspaceOnboarding, memberOnboarding, workspaces, facebookPages] = await measureServerOperation(
        "workspace.bootstrap.repository",
        () => Promise.all([
            repository.getMemberRole(session.workspaceId, session.email),
            repository.listConnections(session.workspaceId).catch(() => []),
            getEntitlementService().getEffectiveEntitlements(session.workspaceId),
            // Two primary-key reads. The "needs onboarding" flag rides this
            // payload so the shell can redirect without another round trip.
            // A failed read is `undefined` (a missing row is null): never redirect on an error.
            repository.getWorkspaceOnboarding(session.workspaceId).catch(() => undefined),
            repository.getMemberOnboarding(session.workspaceId, session.email).catch(() => undefined),
            // For the switcher only; the shell works without it.
            repository.listWorkspaceAccess(session.userId).catch(() => []),
            mayConnectFacebookPages(session).catch(() => null),
        ]),
    );
    const onboarding = workspaceOnboarding === undefined || memberOnboarding === undefined
        ? null
        : deriveOnboardingSummary({ role, workspace: workspaceOnboarding, member: memberOnboarding });

    // The avatar rides the payload only when it's already cached: awaiting a
    // live Meta Graph call here used to hold up the whole shell (sidebar chip,
    // dashboard greeting) on every cold fetch. On a miss we warm the cache in
    // the background so the next bootstrap (or window-focus refresh) serves it.
    const first = connections[0];
    let igAvatarUrl: string | null = null;
    if (first) {
        const cached = peekProfilePictureUrl(env, first.igUserId);
        if (cached !== undefined) {
            igAvatarUrl = cached;
        } else {
            void loadProfilePictureUrl(env, first.igUserId, first.accessTokenEncrypted);
        }
    }

    const { planKey: plan, planName, ...limits } = entitlements;
    return NextResponse.json({
        data: {
            email: session.email,
            role: role ?? "MEMBER",
            plan,
            planName,
            // What the plan allows, so a screen can say no before any work is done.
            limits,
            igAvatarUrl,
            platformOwner: env.platformOwnerUserIds.includes(session.userId.toLowerCase()),
            // Whether the screens offer Facebook Pages; null when it could not be read.
            facebookPages,
            // Read at request time (never baked into the image build) so the
            // help centre can render statically and still show the deployment value.
            supportEmail: env.supportEmail,
            // Without a mail key no email an automation promises can go out.
            emailReady: Boolean(env.emailApiKey && env.emailFrom),
            // Config-only, no I/O. Home and Settings used to call /api/health
            // for this one field, paying a Redis connect plus a `SELECT 1` on
            // every mount and every window focus.
            mode: getRuntimeMode(),
            // null when it could not be read: the shell then never redirects.
            onboarding,
            // The paid plan picked on /pricing before signing in or up, while
            // it is still waiting for checkout. Only the owner can pay.
            planIntent: role === "OWNER" ? planIntentFromRequest(request) : null,
            workspaceId: session.workspaceId,
            workspaces: workspaces.map(({ workspaceId, label, status }) => ({ id: workspaceId, name: label, open: status === "ACTIVE" })),
        },
    });
}
