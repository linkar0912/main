import type { AutomationRepository } from "../repository";
import { parseSignedRequest } from "./data-deletion";

export type DeauthorizationResult =
  | { ok: true; instagramUserId: string; matchedAccounts: number }
  | { ok: false; reason: "invalid-signed-request" };

export async function processDeauthorization(
  signedRequest: string,
  appSecret: string,
  repository: AutomationRepository,
): Promise<DeauthorizationResult> {
  const payload = parseSignedRequest(signedRequest, appSecret);
  if (!payload) return { ok: false, reason: "invalid-signed-request" };

  // Meta has two ids for an Instagram account and does not say which one this is.
  const accounts = await repository.findMetaAccounts("INSTAGRAM", payload.user_id);
  for (const { accountId, connected } of accounts) {
    if (!connected) continue;
    await repository.expireParticipantsByInstagramAccount(accountId, "Instagram account deauthorized");
    await repository.deleteConnectionByInstagramAccount(accountId);
  }
  return { ok: true, instagramUserId: payload.user_id, matchedAccounts: accounts.length };
}
