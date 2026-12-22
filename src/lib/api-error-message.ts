import { readRefusal, refusalMessage } from "./entitlements/refusal";

/**
 * Turns an API route's error code into a sentence for the screen. Lives apart
 * from ./validation-error, which imports zod, because every workspace screen
 * calls it in the browser.
 */
const API_ERROR_MESSAGES: Record<string, string> = {
  invalid_channel_target: "Choose a connected Instagram account or Facebook Page.",
  invalid_channel_definition: "This automation has settings that are not supported by the selected channel.",
  unauthorized: "You’ve been signed out. Sign in again to carry on.",
  forbidden: "Only workspace owners and admins can do this. Ask one of them to make the change.",
  // Answers that say what they are about get a full sentence below.
  entitlement_required: "Your plan does not include this. See Billing.",
  limit_reached: "Your plan has no room for more of these. See Billing.",
  account_over_limit: "This account is over your plan's limit, so its automations wait. Upgrade, or disconnect another account.",
};

/** `error` is the code or sentence the server sent, or its whole answer, which says more when the plan is in the way. */
export function toReadableApiError(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null) {
    const refusal = readRefusal(error);
    return refusal ? refusalMessage(refusal) : toReadableApiError((error as { error?: unknown }).error, fallback);
  }
  if (typeof error !== "string" || !error.trim()) return fallback;
  const normalized = error.trim();
  const known = API_ERROR_MESSAGES[normalized.toLowerCase()];
  if (known) return known;
  if (/^[a-z0-9_]+$/.test(normalized)) {
    const readable = normalized.replaceAll("_", " ");
    return `${readable.charAt(0).toUpperCase()}${readable.slice(1)}.`;
  }
  return normalized;
}

/**
 * What to say about a request that failed: the reason the server gave, or that
 * no answer came, or only part of one. The browser's own words for the latter
 * ("Failed to fetch", "signal timed out", "Unexpected end of JSON input") are
 * never shown.
 */
export function requestErrorMessage(cause: unknown, fallback: string): string {
  const answered = cause instanceof Error && !(cause instanceof TypeError) && !/^(Timeout|Abort|Syntax)Error$/.test(cause.name);
  return answered ? cause.message : `${fallback.replace(/\.$/, "")}. Check your connection and try again.`;
}
