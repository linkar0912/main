import { logger } from "../logger";
import type { AutomationRepository, RecordSentMessageInput } from "../repository";

/**
 * Adds one of Linkar's own free notices to the conversation, which also tells
 * its echo apart from a reply by the team. The person has it already, so a
 * failure here must not count as a failed send.
 */
export async function recordNotice(repository: AutomationRepository, notice: Omit<RecordSentMessageInput, "sentAt">): Promise<void> {
  try {
    await repository.recordSentMessage({ ...notice, sentAt: new Date().toISOString() });
  } catch (error) {
    logger.warn("A notice was sent but could not be added to the conversation", {
      accountId: notice.instagramAccountId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
