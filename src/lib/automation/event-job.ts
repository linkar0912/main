import { reopenForReplay, type ReplayRows } from "../admin/operations/event-replay";
import { logger } from "../logger";
import type { AutomationRepository } from "../repository";

/** A runner calls this when it starts storing the event; it does not wait for that write itself. */
export type EventStoredListener = (workspaceId: string, stored: Promise<unknown>) => void;

/** What "Replay event" in the owner console adds to an event it puts back in the queue. */
export type ReplayedEvent = { linkarReplay?: ReplayRows };

/**
 * Handles one queued event and writes down when that was done, so the owner
 * console can tell an event nobody answered from one Linkar never got to. A
 * job that throws is tried again later and stays unmarked.
 */
export async function runEventJob<T>(
  event: { id: string } & ReplayedEvent,
  repository: AutomationRepository,
  handle: (onEventStored: EventStoredListener) => Promise<T>,
): Promise<T> {
  if (event.linkarReplay) await reopenForReplay(event.linkarReplay);
  const writes: Array<{ workspaceId: string; stored: Promise<unknown> }> = [];
  const result = await handle((workspaceId, stored) => { writes.push({ workspaceId, stored }); });
  for (const { workspaceId, stored } of writes) {
    await stored;
    try {
      await repository.markWebhookEventProcessed(workspaceId, event.id, new Date().toISOString());
    } catch (error) {
      logger.warn("Could not record that an event was handled", { eventId: event.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
