import { NextResponse } from "next/server";
import { getServerEnv } from "@/src/lib/env";
import { getValidatedSession, type AppSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";
import { SeatLimitError } from "@/src/lib/auth/membership";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { teamSeatLimit } from "@/src/lib/auth/seat-limit";
import { hashToken, createRawToken } from "@/src/lib/auth/tokens";
import { sendEmail } from "@/src/lib/mailer";
import { logger } from "@/src/lib/logger";
import type { InvitationRecord, MemberRole } from "@/src/lib/repository";
import { EntitlementError, getEntitlementService } from "@/src/lib/entitlements/service";
import { entitlementErrorResponse } from "@/src/lib/entitlements/http";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const INVITABLE_ROLES = new Set(["ADMIN", "MEMBER"]);
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
/** The longest address a mailbox can have (RFC 5321). */
const EMAIL_MAX = 254;

// Per workspace. The biggest plan has 10 seats, so 20 an hour leaves room for
// typos and new links, and nobody can use Linkar to write to strangers.
let inviteLimiter: LoginRateLimitStore | undefined;

type ManagerGuard =
    | { ok: true; session: AppSession; role: "OWNER" | "ADMIN" }
    | { ok: false; error: NextResponse };

async function requireManager(request: Request): Promise<ManagerGuard> {
    const session = await getValidatedSession(request);
    if (!session) return { ok: false, error: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
    const repository = getRepository();
    const role = await repository.getMemberRole(session.workspaceId, session.email);
    if (role !== "OWNER" && role !== "ADMIN") {
        return { ok: false, error: NextResponse.json({ error: "forbidden" }, { status: 403 }) };
    }
    return { ok: true, session, role };
}

export async function GET(request: Request) {
    const guard = await requireManager(request);
    if (!guard.ok) return guard.error;
    const repository = getRepository();
    const [members, invitations] = await Promise.all([
        repository.listMembers(guard.session.workspaceId),
        repository.listInvitations(guard.session.workspaceId),
    ]);
    return NextResponse.json({
        members: members.map(({ id, email, role, userId }) => ({ id, email, role, joined: Boolean(userId) })),
        invitations: invitations.map(({ id, email, role, expiresAt }) => ({ id, email, role, expiresAt })),
    });
}

export async function POST(request: Request): Promise<NextResponse> {
    const env = getServerEnv();
    const guard = await requireManager(request);
    if (!guard.ok) return guard.error;

    const body = await readJson(request).catch(() => null) as { email?: string; role?: string } | null;
    const email = String(body?.email ?? "").trim().toLowerCase();
    const role = String(body?.role ?? "MEMBER");
    if (email.length > EMAIL_MAX || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return NextResponse.json({ error: "invalid_email" }, { status: 400 });
    }
    if (!INVITABLE_ROLES.has(role)) {
        return NextResponse.json({ error: "invalid_role" }, { status: 400 });
    }

    const repository = getRepository();
    // An existing member cannot be re-invited; an OWNER seat is immutable.
    const members = await repository.listMembers(guard.session.workspaceId);
    if (members.some((member) => member.email === email)) {
        return NextResponse.json({ error: "already_member" }, { status: 409 });
    }

    let memberLimit: number | null;
    try {
        // Whether the plan has teammates at all; the seats are counted below.
        await getEntitlementService().assertEntitled(guard.session.workspaceId, "members", 0);
        memberLimit = await teamSeatLimit(guard.session.workspaceId);
    } catch (error) {
        return entitlementErrorResponse(error)
            ?? NextResponse.json({ error: "entitlement_check_failed" }, { status: 500 });
    }

    inviteLimiter ??= new LoginRateLimitStore(env.redisUrl, 20, 60 * 60 * 1_000, "team-invite");
    if (!await inviteLimiter.consume(guard.session.workspaceId)) {
        return NextResponse.json({ error: "rate_limited" }, { status: 429 });
    }

    const raw = createRawToken();
    const link = `${env.appUrl}/signup?invite=${encodeURIComponent(raw)}`;
    let invitation: InvitationRecord;
    try {
        // Counts the seats and writes the row under one lock, and replaces an
        // earlier invitation for this address, whose link stops working.
        invitation = await repository.createInvitation({
            workspaceId: guard.session.workspaceId,
            email,
            role: role as Exclude<MemberRole, "OWNER">,
            tokenHash: hashToken(raw),
            invitedByUserId: guard.session.userId,
            expiresAt: new Date(Date.now() + INVITATION_TTL_MS).toISOString(),
        }, memberLimit);
    } catch (error) {
        if (!(error instanceof SeatLimitError)) throw error;
        return entitlementErrorResponse(new EntitlementError("limit_reached", "members", error.used, error.limit))!;
    }
    // The invitation row already exists, so a mail failure must not turn into
    // a 500 the client would retry (and hit already-invited state with no
    // email sent). Report it on the 201 so the UI can tell the inviter.
    let emailDelivered = false;
    try {
        const delivery = await sendEmail({
            to: email,
            subject: "You're invited to a Linkar workspace",
            body: `${guard.session.email} invited you to their team on Linkar. Open this link to join:
${link}

It works for 7 days, and only for ${email}. If you already use Linkar, sign in with that address and you will have both workspaces.

If you did not expect this, you can ignore this email.`,
        });
        emailDelivered = delivery.delivered;
    } catch (error) {
        logger.error("Invitation email could not be sent", {
            workspaceId: guard.session.workspaceId,
            invitationId: invitation.id,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    return NextResponse.json({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        // Only now: the store keeps a fingerprint, so it cannot be shown again.
        link,
        emailDelivered,
        ...(emailDelivered ? {} : { warning: "invitation_email_not_sent" }),
    }, { status: 201 });
}

export async function DELETE(request: Request) {
    const guard = await requireManager(request);
    if (!guard.ok) return guard.error;
    const id = new URL(request.url).searchParams.get("id") ?? "";
    const revoked = await getRepository().revokeInvitation(guard.session.workspaceId, id);
    return revoked
        ? NextResponse.json({ ok: true })
        : NextResponse.json({ error: "not_found" }, { status: 404 });
}
