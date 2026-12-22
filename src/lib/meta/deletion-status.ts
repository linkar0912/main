import { PRODUCT_NAME } from "../branding";
import type { DataDeletionRequestRecord } from "../repository";

/**
 * What the public status page says about a request: what was really done, never
 * more. Some requests name an account Linkar has nothing for, and older ones
 * did not keep what was found; those offer a way to ask.
 */
export function describeDataDeletion(
  request: Pick<DataDeletionRequestRecord, "status" | "provider" | "matchedAccounts">,
): { text: string; offerHelp: boolean } {
  const facebook = request.provider === "FACEBOOK";
  const found = request.matchedAccounts;
  if (request.status !== "COMPLETED") {
    return {
      text: `${PRODUCT_NAME} has this request and is deleting the data. That usually takes a few minutes. This page changes when it is done.`,
      offerHelp: false,
    };
  }
  if (found === undefined) {
    return { text: `${PRODUCT_NAME} deleted the data it found for the account in this request.`, offerHelp: true };
  }
  if (found === 0) {
    return {
      text: `${PRODUCT_NAME} looked for data stored for the ${facebook ? "Facebook" : "Instagram"} account in this request and found none, so there was nothing to delete.`,
      offerHelp: true,
    };
  }
  if (facebook) {
    return {
      text: found === 1
        ? `${PRODUCT_NAME} deleted the connection to the Facebook Page with its access token, the comments it received and answered there, the automations set to that Page, and their history.`
        : `${PRODUCT_NAME} deleted the connections to ${found} Facebook Pages with their access tokens, the comments it received and answered there, the automations set to those Pages, and their history.`,
      offerHelp: false,
    };
  }
  return {
    text: `${PRODUCT_NAME} deleted the connection to the Instagram account with its access token, its contacts, messages and comments, the automations set to it, and their history.`,
    offerHelp: false,
  };
}
