import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Something this server established about a browser and hands it in a cookie,
 * to be believed again for a short while. `purpose` keeps a proof made for
 * one use from counting for another, and from every other use of the secret.
 */
function sign(purpose: string, payload: string, secret: string): string {
  return createHmac("sha256", secret).update(`${purpose}\0${payload}`).digest("base64url");
}

export function sealProof(purpose: string, claims: Record<string, unknown>, ttlSeconds: number, secret: string, now = new Date()): string {
  const payload = Buffer.from(JSON.stringify({ ...claims, exp: now.getTime() + ttlSeconds * 1_000 })).toString("base64url");
  return `${payload}.${sign(purpose, payload, secret)}`;
}

/** What the proof says, or null when it is missing, expired, or was not made here for this purpose. */
export function openProof(purpose: string, value: string | undefined | null, secret: string, now = new Date()): Record<string, unknown> | null {
  if (!value) return null;
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;
  const expected = sign(purpose, payload, secret);
  if (signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof claims.exp === "number" && claims.exp > now.getTime() ? claims : null;
  } catch {
    return null;
  }
}

/** Cookie options for a proof. `path` limits where the browser sends it. */
export function proofCookieOptions(appUrl: string, maxAge: number, path = "/") {
  return {
    httpOnly: true,
    secure: appUrl.startsWith("https://"),
    sameSite: "lax" as const,
    path,
    maxAge,
  };
}
