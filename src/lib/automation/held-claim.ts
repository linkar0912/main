import { executionClaimEndsAt, type ExecutionRecord } from "../repository";
import { SendDeferredError } from "./send-deferral";

/**
 * What a runner throws when the claim it needs is already held for this very
 * event: by a worker that is on it right now, or by one that stopped half-way.
 * Nobody can tell the two apart before the claim runs out, so the job comes
 * back then. If the other worker did finish, there is nothing left to do. If
 * not, the claim can be taken over, and the send ledger says how far it got.
 */
export function waitForClaim(claim: ExecutionRecord): SendDeferredError {
  return new SendDeferredError("Another try is still running", executionClaimEndsAt(claim) - Date.now());
}
