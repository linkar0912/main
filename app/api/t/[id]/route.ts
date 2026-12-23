import { NextResponse } from "next/server";
import { afterResponse } from "@/src/lib/after-response";
import { findDeliveredLink } from "@/src/lib/delivered-link";
import { getServerEnv } from "@/src/lib/env";
import { isPersonOpeningLink } from "@/src/lib/link-visitor";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { isSafeOutboundUrl } from "@/src/lib/security/outbound-url";
import { refuseTooManyLinks } from "@/src/lib/security/request-limits";

export const runtime = "nodejs";

const PARTICIPANT_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;

/**
 * GET /api/t/<participantId> - public click-tracking redirect. Delivery DMs
 * link here instead of the target URL; the first tap records `deliveryClickedAt`
 * and every tap forwards to the automation's real delivery link. The
 * participant id doubles as the capability token (unguessable random id).
 */
export async function GET(
    request: Request,
    context: { params: Promise<{ id: string }> },
) {
    const { id } = await context.params;
    if (!PARTICIPANT_ID_PATTERN.test(id)) {
        return new Response("Not found", { status: 404 });
    }

    const refused = await refuseTooManyLinks(request, getServerEnv());
    if (refused) return refused;

    // Only a link that may have reached someone forwards, so an id nobody was
    // sent never leads anywhere.
    const repository = getRepository();
    const link = await findDeliveredLink(repository, id);
    if (!link) return new Response("Not found", { status: 404 });
    const { workspaceId, automationId, automationStatus, targetUrl } = link;

    // Treat the same outbound-URL contract as the rest of the app: a definition
    // that was edited (or compromised) to a javascript:/data:/private address
    // must never reach the browser. If validation fails we log and 404 instead
    // of bouncing the visitor to an unverified destination.
    if (!isSafeOutboundUrl(targetUrl)) {
        logger.warn("Rejected unsafe delivery redirect", { participantId: id, automationId, workspaceId });
        return new Response("Not found", { status: 404 });
    }

    // First click wins; repeat taps still forward but do not double-count.
    // Counting happens after the redirect is sent, so the tap isn't held on
    // a database write the visitor doesn't need.
    if (isPersonOpeningLink(request)) {
        afterResponse("Delivery click recording", async () => {
            const recorded = await repository.markDeliveryClicked(id, new Date().toISOString());
            if (recorded) {
                logger.info("delivery link clicked", { participantId: id, automationId, workspaceId, automationStatus });
            } else if (automationStatus !== "ACTIVE") {
                // Detect lingering clicks against a paused, draft or deleted
                // campaign. The visitor still gets redirected (the message was sent
                // earlier and cannot be recalled), but the log line lets operators
                // see that a pause did not stop a follow-up click.
                logger.info("delivery link clicked after automation was paused", { participantId: id, automationId, workspaceId, automationStatus });
            }
        });
    }

    return NextResponse.redirect(targetUrl, 302);
}
