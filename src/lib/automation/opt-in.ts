import { createId } from "../id";
import { logger } from "../logger";
import type { AutomationContactRecord, AutomationRepository } from "../repository";
import { unsealSecret } from "../security/secrets";
import { checkAccountSendGate } from "./account-pause";
import type { CampaignMapping, CampaignRunnerOptions } from "./campaign-runner";
import { classifyProviderFailure } from "./outbound-delivery";
import type { NormalizedEvent } from "./types";

/**
 * The way back in after a STOP: "START" and the usual ways of saying it, in
 * English, Hinglish and Hindi. As with STOP the WHOLE message must be the
 * request, so "when do you start" or "start mat karo" changes nothing. It is
 * stricter than STOP on purpose, and any "?" cancels it: a START that is missed
 * costs one more message, one that was never meant breaks a promise.
 */
const START = "(?:start|restart|unstop)";
const MESSAGES = "(?:messages?|msgs?|mssg|dms?|texts?|sms|updates|notifications)";
const THE = "(?:(?:the|your|my|all) )*";
const HI_ME = "(?:(?:mujhe|muje|mujhko|hume|humein|hamein) )?";
const HI_AGAIN = "(?:(?:phir|fir|wapas|vapas|wapis|dobara|dubara)(?: se)? )?";
const HI_ON = "(?:shuru|suru|shuroo|chalu|chaalu|start|restart|subscribe)";
const HI_DO = "(?:karo|kro|kar do|kardo|kr do|krdo|kariye|kijiye|kijie|kare|karen|karein|kar den|kar dein|kar dijiye|kar dijie|kar dena)";
const HI_SEND = "(?:bhejo|bhjo|bhej do|bhejdo|bhejiye|bhejie|bheje|bhejen|bhejein|bhej dijiye|chahiye|chaiye)";
const DV_ME = "(?:(?:मुझे|मुझको|हमें|हमे) )?";
const DV_AGAIN = "(?:(?:फिर|फ़िर|वापस|दोबारा|दुबारा)(?: से)? )?";
const DV_MESSAGES = "(?:मैसेज|मेसेज|मैसेजेस|मेसेजेस|मैसेजस|संदेश|एसएमएस)";
const DV_ON = "(?:शुरू|शुरु|चालू|स्टार्ट|सब्सक्राइब|सबस्क्राइब)";
const DV_DO = "(?:करो|करें|करे|करिए|करिये|कीजिए|कीजिये|कर दो|करदो|कर दें|कर दीजिए|कर दीजिये|कर देना)";
const DV_SEND = "(?:भेजो|भेजें|भेजे|भेजिए|भेजिये|भेज दो|भेज दें|भेज दीजिए|भेज दीजिये|चाहिए|चाहिये)";
const OPT_IN_PHRASES = [
  // "START", "start messages", "start sending me messages", "message me again"
  `${START}(?: ${START})*(?: all)?`,
  `(?:start|restart|resume) ${THE}${MESSAGES}`,
  `(?:start|restart|resume) (?:messaging|msging|texting|dming|sending)(?: me)?(?: ${THE}${MESSAGES})?`,
  `(?:send me|i want(?: to (?:get|receive))?) ${THE}${MESSAGES}`,
  "(?:you can )?(?:message|msg|text|dm) me again",
  "(?:re ?)?subscribe(?: me)?",
  "opt ?in",
  "opt me (?:back )?in",
  // "shuru karo", "message bhejna phir se chalu kar do", "mujhe message bhejo"
  `${HI_ME}${HI_AGAIN}(?:${MESSAGES} )?(?:bhejna )?${HI_AGAIN}${HI_ON} ${HI_DO}(?: na)?`,
  `${HI_ME}${HI_AGAIN}${MESSAGES} ${HI_AGAIN}(?:(?:on|resume) ${HI_DO}|${HI_SEND})(?: na)?`,
  // The same in Devanagari: "शुरू करो", "मैसेज भेजना फिर से शुरू कर दो", "मुझे मैसेज भेजो"
  `${DV_ME}${DV_AGAIN}(?:${DV_MESSAGES} )?(?:भेजना )?${DV_AGAIN}${DV_ON}(?: ${DV_DO})?(?: ना)?`,
  `${DV_ME}${DV_AGAIN}${DV_MESSAGES} ${DV_AGAIN}${DV_SEND}(?: ना)?`,
];
const POLITENESS = "(?:please|pls|plz|plzz|plss|kindly|hi|hello|hey|yes|yeah|ok|okay|now|again|sir|thanks|thank you|kripya|kripaya|haan|han|ji|jee|bhai|bhaiya|yaar|yar|ab|abhi|कृपया|प्लीज|प्लीज़|हाँ|हां|जी|भाई|यार|अब|अभी)";
const OPT_IN = new RegExp(`^(?:${POLITENESS} )*(?:${OPT_IN_PHRASES.join("|")})(?: ${POLITENESS})*$`.normalize("NFKC"), "u");

export function isOptInCommand(text: string): boolean {
  if (!text || text.length > 200) return false;
  const folded = text.normalize("NFKC").toLowerCase();
  if (folded.includes("?")) return false;
  return OPT_IN.test(folded
    // Joiners some keyboards put inside Hindi words, and emoji variants.
    .replace(/[\p{Cf}\u{fe00}-\u{fe0f}\u{20e3}]/gu, "")
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim());
}

const OPT_IN_CONFIRMATION = "Welcome back - you'll get our automated messages again. Reply STOP at any time to end them.";
const CLAIM_LEASE_MS = 30_000;

/**
 * Tells them it worked. Like the answer to a STOP it is free and sent once, and
 * it is in the ledger before it goes out: the inbox shows it, and its echo is
 * not taken for a teammate's reply. Their choice is stored already and stands
 * whatever becomes of this.
 */
async function confirmOptIn(
  event: NormalizedEvent,
  recipientId: string,
  mapping: CampaignMapping,
  repository: AutomationRepository,
  { client, tokenEncryptionKey }: CampaignRunnerOptions,
): Promise<void> {
  if (!client || !tokenEncryptionKey) return;
  // It only means something now, so it is skipped while Meta holds the account.
  if ((await checkAccountSendGate({ channel: "instagram", accountId: event.accountId })).status !== "open") return;
  const deliveryKey = `opt-in:${mapping.workspaceId}:${event.id}`;
  const owner = createId("delivery_claim");
  const message = { type: "text" as const, text: OPT_IN_CONFIRMATION };
  await repository.ensureOutboundDelivery({
    deliveryKey, workspaceId: mapping.workspaceId, kind: "CLASSIC_ACTION", instagramAccountId: event.accountId, recipientId, payload: message,
  });
  if (!(await repository.claimOutboundDelivery(deliveryKey, owner, new Date(Date.now() + CLAIM_LEASE_MS).toISOString())).claimed) return;
  try {
    const connection = { igUserId: mapping.connection.igUserId, accessToken: unsealSecret(mapping.connection.accessTokenEncrypted, tokenEncryptionKey) };
    const { message_id: messageId } = await client.sendDirectMessage(connection, recipientId, message);
    await repository.completeOutboundDelivery(deliveryKey, owner, messageId, new Date().toISOString());
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await (classifyProviderFailure(error) === "AMBIGUOUS"
      ? repository.markOutboundDeliveryUnknown(deliveryKey, owner, reason)
      : repository.failOutboundDelivery(deliveryKey, owner, reason, false, "PROVIDER_REJECTED"));
    throw error;
  }
}

function isOptIn(event: NormalizedEvent): boolean {
  return (event.type === "message.received" || event.type === "quick_reply.received") && isOptInCommand(event.text);
}

/** Takes a START at its word. False when a later STOP is stored already: their last word counts. */
export async function liftOwnOptOut(workspaceId: string, event: NormalizedEvent, repository: AutomationRepository): Promise<boolean> {
  return Boolean(event.recipientId) && isOptIn(event)
    && await repository.liftOptOut(workspaceId, event.accountId, event.recipientId!, new Date(event.timestamp).toISOString());
}

/**
 * Lets somebody who opted out back in, on their own word only. Returns the
 * handled result when the message was a START; for everybody else "start" is a
 * word like any other, and an automation may answer it.
 */
export async function processOptIn(
  event: NormalizedEvent,
  mapping: CampaignMapping,
  contact: AutomationContactRecord | null,
  repository: AutomationRepository,
  options: CampaignRunnerOptions,
): Promise<{ matched: number; sent: number; skipped: number; failed: number } | null> {
  const { accountId, recipientId } = event;
  if (!recipientId || !isOptIn(event)) return null;
  const { workspaceId } = mapping;
  // The contact may have been deleted since the STOP; that is remembered apart from it.
  if (!contact?.suppressedAt && !await repository.findMessagingOptOut(workspaceId, accountId, recipientId)) return null;

  if (!await liftOwnOptOut(workspaceId, event, repository)) return { matched: 0, sent: 0, skipped: 0, failed: 0 };
  await confirmOptIn(event, recipientId, mapping, repository, options).catch((error: unknown) => {
    logger.error("Opt-in confirmation DM failed", { accountId, error: error instanceof Error ? error.message : String(error) });
  });
  logger.info("Contact opted back in", { workspaceId, accountId });
  return { matched: 1, sent: options.client ? 1 : 0, skipped: 0, failed: 0 };
}
