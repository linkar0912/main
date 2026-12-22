import { logger } from "@/src/lib/logger";
import { appendAdminAuditEvent, type AdminAuditInput } from "./audit";

const RETRY_WAITS_MS = [250, 1_000];

/**
 * Writes how an audited action ended. The action itself can't be undone by
 * then, so a log that can't be written must not be mistaken for an action that
 * failed: the write is tried again, then the gap becomes an incident. False
 * means the log does not have it.
 */
export async function recordAuditOutcome(input: AdminAuditInput): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await appendAdminAuditEvent(input);
      return true;
    } catch (error) {
      if (attempt < RETRY_WAITS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_WAITS_MS[attempt]));
        continue;
      }
      logger.error("An admin action's result could not be written to the audit log", {
        requestId: input.requestId,
        action: input.action,
        phase: input.phase,
        targetType: input.targetType,
        targetId: input.targetId,
        workspaceId: input.workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
      await openUnrecordedIncident();
      return false;
    }
  }
}

/** Shown at once in Service health. The monitor finds the gap by itself too, in case this fails as well. */
async function openUnrecordedIncident(): Promise<void> {
  try {
    const { prismaIncidentRepository, unrecordedActionsIncident } = await import("./system/incidents");
    await prismaIncidentRepository.open(unrecordedActionsIncident(1), new Date());
  } catch (error) {
    logger.error("The incident about a missing audit entry could not be opened", { error: error instanceof Error ? error.message : String(error) });
  }
}
