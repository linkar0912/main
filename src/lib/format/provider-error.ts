/**
 * Meta's Graph API returns error messages localized to the connected
 * account's language, so raw `lastError` strings can land in the failure
 * feed in any language (observed: Russian) with no English explanation.
 * This maps the handful of messages we've actually seen to a stable
 * English sentence, and falls back to a generic one for anything else
 * written in a non-Latin script - the raw string is always preserved
 * alongside it for support/debugging.
 */

const KNOWN_PATTERNS: Array<{ match: RegExp; text: string }> = [
  {
    // Not a Meta error: the plan's allowance ran out, so nothing was sent.
    match: /^monthly delivery limit reached$/i,
    text: "Your plan's monthly message limit was reached, so this wasn't sent. Upgrade in Billing or wait for next month.",
  },
  {
    match: /не удается найти запрошенного пользователя|der gesuchte nutzer wurde nicht gefunden/i,
    text: "Meta couldn't find that Instagram user - they may have blocked the account, deleted it, or the ID has expired.",
  },
  {
    match: /unsupported post request.*does not exist/i,
    text: "Meta says the linked post is no longer available (deleted, made private, or missing permission to read it).",
  },
  {
    match: /outside of allowed window/i,
    text: "This person last messaged more than 24 hours ago, so Meta doesn't allow an automated DM.",
  },
  {
    match: /application request limit reached|^\(#4\)/i,
    text: "Meta is limiting how fast messages can go out right now. It will be retried.",
  },
  {
    match: /^\(#551\)|isn't available right now/i,
    text: "This person can't receive messages right now - they may have limited who can message them.",
  },
  {
    match: /webhook (responded with|returned) http \d{3}/i,
    text: "Your lead webhook didn't accept the data - check that its address is right and the service is up.",
  },
  {
    match: /^lead webhook could not be reached/i,
    text: "Linkar couldn't reach your lead webhook - check that its address is right and the service is up.",
  },
  {
    match: /^lead webhook did not answer/i,
    text: "Your lead webhook took the data but didn't answer in time - check there whether the lead arrived.",
  },
  {
    match: /^outbound destination is not publicly routable/i,
    text: "Your lead webhook's address is not on the public internet, so Linkar can't send leads to it.",
  },
  {
    match: /^delivery claim expired before confirmation$|^provider succeeded but the delivery claim could not be completed$/i,
    text: "Linkar was interrupted while sending this, so it may or may not have arrived. Linkar won't send it again.",
  },
  {
    match: /^meta (request timed out|network request failed)$/i,
    text: "Meta didn't answer in time, so this may or may not have arrived. Linkar won't send it again.",
  },
];

const NON_LATIN_SCRIPT = /[Ѐ-ӿͰ-Ͽ一-鿿぀-ヿ가-힯֐-׿؀-ۿ]/;

export type HumanizedProviderError = {
  /** English sentence to show as the primary message. */
  text: string;
  /** True when `text` differs from the raw provider message. */
  translated: boolean;
  /** The untouched string from the provider, always available for detail/support use. */
  raw: string;
};

export function humanizeProviderError(raw: string): HumanizedProviderError {
  const trimmed = raw.trim();
  for (const { match, text } of KNOWN_PATTERNS) {
    if (match.test(trimmed)) return { text, translated: true, raw: trimmed };
  }
  if (NON_LATIN_SCRIPT.test(trimmed)) {
    return {
      text: "Meta rejected this delivery and returned an error message in another language.",
      translated: true,
      raw: trimmed,
    };
  }
  return { text: trimmed, translated: false, raw: trimmed };
}
