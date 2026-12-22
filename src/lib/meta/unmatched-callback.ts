import { getServerEnv } from "../env";
import { logger } from "../logger";
import type { AutomationProvider } from "../repository";

/** One incident for all of them; the console keeps it open for a while (admin/system/incidents.ts). */
export const UNMATCHED_CALLBACK_FINGERPRINT = "meta:callbacks:unmatched";
export const UNMATCHED_CALLBACK_SOURCE = "meta:callbacks";

/**
 * Meta said that someone removed the app, or wants their data deleted, and the
 * id it sent belongs to nothing Linkar knows. Nothing could be done for that
 * person, so the owner has to hear about it. `reference` is what the log needs
 * to find the request again; the incident itself names no one.
 */
export async function reportUnmatchedMetaCallback(input: {
  provider: AutomationProvider;
  callback: "deauthorize" | "data_deletion";
  reference: string;
}): Promise<void> {
  logger.error("Meta callback matched no account", input);
  // Incidents live in the database; without one (tests, a local run) the log is all there is.
  if (!getServerEnv().databaseUrl) return;
  try {
    const { prisma } = await import("../prisma");
    const now = new Date();
    const channel = input.provider === "FACEBOOK" ? "Facebook" : "Instagram";
    const detail = input.callback === "deauthorize"
      ? `${channel} said that someone removed Linkar, but no connected account has the id it sent. That account may still show as connected. The id is in the server log.`
      : `${channel} passed on a request to delete someone's data, but Linkar found nothing under the id it sent. The request is listed under Data deletions.`;
    await prisma.adminIncident.upsert({
      where: { activeKey: UNMATCHED_CALLBACK_FINGERPRINT },
      create: {
        fingerprint: UNMATCHED_CALLBACK_FINGERPRINT,
        activeKey: UNMATCHED_CALLBACK_FINGERPRINT,
        source: UNMATCHED_CALLBACK_SOURCE,
        title: "A request from Meta matched no account",
        detail,
        severity: "WARNING",
        firstSeenAt: now,
        lastSeenAt: now,
      },
      update: { detail, lastSeenAt: now, occurrenceCount: { increment: 1 } },
    });
  } catch (error) {
    logger.error("Could not raise the incident for an unmatched Meta callback", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
