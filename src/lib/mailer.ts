import { logger } from "./logger";
import { getServerEnv } from "./env";

export type OutboundEmail = {
  /** One address, or several people who get the same email together and see each other. */
  to: string | string[];
  /** Where an answer goes. Without it, to the address the email comes from. */
  replyTo?: string;
  subject: string;
  body: string;
  idempotencyKey?: string;
};

export type EmailDeliveryResult =
  | { delivered: true; id: string }
  | { delivered: false; reason: "not_configured" | "provider_error" | "network_error"; status?: number };

type Fetch = typeof fetch;

/**
 * Recipient addresses are personal data and must not land in log drains in
 * full: keep the first character of the local part and the domain, which is
 * enough to correlate a delivery problem with a mailbox provider.
 */
export function maskEmailAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${address[0]}***@${address.slice(at + 1)}`;
}

/** Every recipient of an email, masked, for the log. */
function maskRecipients(to: string | string[]): string {
  return [to].flat().map(maskEmailAddress).join(", ");
}

export function createMailer(configuration: {
  apiKey?: string;
  from?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}) {
  return {
    async send(email: OutboundEmail): Promise<EmailDeliveryResult> {
      if (!configuration.apiKey || !configuration.from) {
        logger.warn("email delivery unavailable", { to: maskRecipients(email.to), subject: email.subject, reason: "not_configured" });
        return { delivered: false, reason: "not_configured" };
      }

      try {
        const response = await (configuration.fetch ?? fetch)("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${configuration.apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": "Linkar/1.0 production-alerts",
            ...(email.idempotencyKey ? { "Idempotency-Key": email.idempotencyKey.slice(0, 256) } : {}),
          },
          body: JSON.stringify({
            from: configuration.from,
            to: [email.to].flat(),
            ...(email.replyTo ? { reply_to: email.replyTo } : {}),
            subject: email.subject,
            text: email.body,
          }),
          signal: AbortSignal.timeout(configuration.timeoutMs ?? 10_000),
        });
        if (!response.ok) {
          logger.error("email provider rejected request", { to: maskRecipients(email.to), subject: email.subject, status: response.status });
          return { delivered: false, reason: "provider_error", status: response.status };
        }
        const result = await response.json().catch(() => null) as { id?: unknown } | null;
        if (!result || typeof result.id !== "string") {
          logger.error("email provider returned invalid response", { to: maskRecipients(email.to), subject: email.subject });
          return { delivered: false, reason: "provider_error", status: response.status };
        }
        logger.info("email delivered", { to: maskRecipients(email.to), subject: email.subject, providerId: result.id });
        return { delivered: true, id: result.id };
      } catch (error) {
        logger.error("email delivery failed", {
          to: maskRecipients(email.to),
          subject: email.subject,
          error: error instanceof Error ? error.name : "UnknownError",
        });
        return { delivered: false, reason: "network_error" };
      }
    },
  };
}

export async function sendEmail(email: OutboundEmail): Promise<EmailDeliveryResult> {
  const env = getServerEnv();
  return createMailer({ apiKey: env.emailApiKey, from: env.emailFrom }).send(email);
}
