import { storedEvent } from "../admin/operations/event-replay";
import { enqueueFacebookEvents, enqueueWebhookEvents } from "../queue";
import type { WebhookEventRecord } from "../repository";

/** Part of the job's id, so the queue takes one event once, however many of its runs were cut short. */
const RETRY_ID = "interrupted";

/** Puts a stored event in the queue once more. False when what was stored is not enough to handle it again. */
export async function queueInterruptedEvent(record: WebhookEventRecord): Promise<boolean> {
  const stored = storedEvent(record);
  if ("refused" in stored) return false;
  const queued = stored.channel === "facebook"
    ? await enqueueFacebookEvents([stored.event], RETRY_ID)
    : await enqueueWebhookEvents([stored.event], RETRY_ID);
  // Not now: the next sweep tries again.
  if (!queued) throw new Error("queue_unavailable");
  return true;
}
