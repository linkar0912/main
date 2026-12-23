/**
 * When the queue tries a lead email or webhook again that did not get through:
 * after 45 seconds, then after twice as long each time, for about a day. So a
 * lead survives an evening on which the customer's own system is down.
 */
export const LEAD_DELIVERY_RETRY = {
  attempts: 12,
  backoff: { type: "exponential" as const, delay: 45_000 },
} as const;

/** By then the last of those tries is over. */
export const LEAD_RETRY_SPAN_MS = 26 * 60 * 60_000;
