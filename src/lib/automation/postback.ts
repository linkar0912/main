import { createHmac, timingSafeEqual } from "node:crypto";

/** Written into every button as its end. Linkar only reads from it when the button was made: see readInteractionPayload. */
const INTERACTION_PAYLOAD_TTL_MS = 24 * 60 * 60 * 1_000;

type InteractionAction = "opt_in" | "recheck";

type InteractionPayloadBody = {
  v: 1;
  p: string;
  a: InteractionAction;
  exp: number;
};

export function isCanonicalBase64Url(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value) && Buffer.from(value, "base64url").toString("base64url") === value;
}

function sign(value: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(value).digest();
}

/** `now` is when the button is made; under "please follow" that is the time of the tap it answers. */
export function createInteractionPayload(
  input: { participantId: string; action: InteractionAction },
  secret: string,
  now = Date.now(),
): string {
  const body = {
    v: 1,
    p: input.participantId,
    a: input.action,
    exp: now + INTERACTION_PAYLOAD_TTL_MS,
  } satisfies InteractionPayloadBody;
  const encoded = Buffer.from(JSON.stringify(body)).toString("base64url");
  const signature = sign(encoded, secret).toString("base64url");
  return `${encoded}.${signature}`;
}

/**
 * Decodes and structurally validates the encoded payload half WITHOUT verifying the
 * signature or expiry. Used to cheaply recognize Linkar interaction payloads
 * (e.g. to distinguish them from arbitrary user text before spending a signature check).
 */
export function decodeInteractionPayloadShape(encoded: string): { participantId: string; action: InteractionAction; madeAt: number } | null {
  try {
    if (!isCanonicalBase64Url(encoded)) return null;
    const body = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<InteractionPayloadBody>;
    if (
      body.v !== 1 ||
      typeof body.p !== "string" ||
      !body.p ||
      (body.a !== "opt_in" && body.a !== "recheck")
    ) return null;
    return { participantId: body.p, action: body.a, madeAt: typeof body.exp === "number" ? body.exp - INTERACTION_PAYLOAD_TTL_MS : 0 };
  } catch {
    return null;
  }
}

/**
 * What a tapped button stands for, or null when Linkar did not sign it. A
 * button does not wear out: a tap opens a new 24-hour window with the person,
 * so one from last week is as good as one from this morning.
 */
export function readInteractionPayload(
  value: string,
  secret: string,
): { participantId: string; action: InteractionAction; madeAt: number } | null {
  if (typeof value !== "string") return null;

  const parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [encoded, encodedSignature] = parts;

  try {
    if (!isCanonicalBase64Url(encoded) || !isCanonicalBase64Url(encodedSignature)) return null;

    const expected = sign(encoded, secret);
    const actual = Buffer.from(encodedSignature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

    return decodeInteractionPayloadShape(encoded);
  } catch {
    return null;
  }
}
