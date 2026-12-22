import type { EntitlementCapability } from "./types";

export type EntitlementErrorCode =
  /** The plan does not include it. */
  | "entitlement_required"
  /** The plan includes it, and all of it is in use. */
  | "limit_reached"
  /** Its account is one more than the plan allows: it stays connected, but does not answer. */
  | "account_over_limit";

export class EntitlementError extends Error {
  constructor(
    public readonly code: EntitlementErrorCode,
    public readonly capability: EntitlementCapability | "deliveries",
    public readonly used?: number,
    public readonly limit?: number,
  ) {
    super(code);
    this.name = "EntitlementError";
  }
}

/** Refuses one more when all of it is in use; null is unlimited. */
export function assertRoom(capability: EntitlementCapability, used: number, limit: number | null): void {
  if (limit !== null && used >= limit) throw new EntitlementError("limit_reached", capability, used, limit);
}

/** Recorded beside a message that was not sent because of it. */
export const ACCOUNT_OVER_LIMIT = "The plan has no room for this account";
