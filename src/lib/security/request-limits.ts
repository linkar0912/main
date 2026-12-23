import { clientAddress } from "@/src/lib/auth/client-address";
import { LoginRateLimitStore, networkRateLimitKey } from "@/src/lib/auth/rate-limit";
import type { ServerEnv } from "@/src/lib/env";

/**
 * Links anybody can open, and the pictures on the app's screens, are cheap to
 * ask for but cost database reads, so nobody may keep the server busy with
 * them. The limits are far above what people do, also when a whole office or
 * a mobile network shares one address. They are counted in this process:
 * nobody should wait for Valkey to open a link.
 */
const MINUTE_MS = 60_000;
const links = new LoginRateLimitStore(undefined, 1_200, MINUTE_MS);
const pictures = new LoginRateLimitStore(undefined, 600, MINUTE_MS);

function tooMany(text: string | null): Response {
  return new Response(text, { status: 429, headers: { "retry-after": "60", "cache-control": "no-store" } });
}

/** Counts a link being opened, and answers when this visitor opened too many. Someone whose address is unknown never does. */
export async function refuseTooManyLinks(
  request: Request,
  env: Pick<ServerEnv, "authSessionSecret" | "trustedProxyHops">,
): Promise<Response | null> {
  const key = networkRateLimitKey(env.authSessionSecret, "link", clientAddress(request, env.trustedProxyHops));
  return !key || await links.consume(key) ? null : tooMany("Too many links were opened from your network. Try again in a minute.");
}

/** Counts a picture for a signed-in person. Screens show initials when none comes. */
export async function refuseTooManyPictures(userId: string): Promise<Response | null> {
  return await pictures.consume(userId) ? null : tooMany(null);
}
