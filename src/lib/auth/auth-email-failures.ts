import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";

/** The emails Supabase Auth sends for Linkar. */
export type AuthEmail = "confirmation" | "password reset";
type AuthEmailError = { name?: string; message?: string; status?: number; code?: string };

/** `latest` names the email and the reason of the last one, for the console. */
export type AuthEmailFailures = { lastHour: number; latest: string | null };

const KEY = "linkar:auth-email-failures";
const WINDOW_MS = 60 * 60 * 1_000;
/** Plenty to tell a few from all of them, and it keeps the list short. */
const MAX_KEPT = 500;

let redis: Redis | undefined;
let kept: { at: number; what: string }[] = [];

function connection(): Redis | null {
  const { redisUrl } = getServerEnv();
  if (!redisUrl) return null;
  if (!redis) {
    redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 3_000, commandTimeout: 1_500 });
    redis.on("error", () => undefined);
  }
  return redis;
}

/** Supabase sends one address at most one email a minute, and words that refusal differently from its hourly limit. */
export function askedAgainTooSoon(error: AuthEmailError): boolean {
  return error.code === "over_email_send_rate_limit" && /^for security purposes/i.test(error.message ?? "");
}

/**
 * Whether Supabase would have answered like this for any address: it did not
 * answer, or limits this server. Only then may a page say that nothing was
 * sent. It fails to send an email only when the address has an account.
 */
export function refusesEveryone(error: AuthEmailError): boolean {
  return error.code === "over_request_rate_limit" || !error.status || (error.status > 500 && error.status < 600);
}

function notSent(error: AuthEmailError): boolean {
  if (askedAgainTooSoon(error)) return false;
  return !error.status || error.status === 429 || error.status >= 500 || error.code === "email_address_not_authorized";
}

/**
 * Supabase Auth did not send an email somebody is waiting for. Nobody would
 * notice, because the page cannot say so without telling which addresses have
 * an account. So it is logged, and counted for the console's Service health
 * (src/lib/admin/system/auth-emails.ts).
 */
export async function noteAuthEmailFailure(email: AuthEmail, error: AuthEmailError): Promise<void> {
  const reason = error.code ?? (error.status ? `status ${error.status}` : "no answer");
  if (!notSent(error)) {
    logger.info("Supabase Auth refused to send an email", { kind: email, status: error.status, code: error.code });
    return;
  }
  logger.error("Supabase Auth did not send an email somebody asked for", { kind: email, status: error.status, code: error.code, error: error.message });
  const at = Date.now();
  const what = `${email}: ${reason}`;
  const client = connection();
  if (!client) {
    kept = [...kept.filter((failure) => failure.at > at - WINDOW_MS), { at, what }].slice(-MAX_KEPT);
    return;
  }
  try {
    await client.multi()
      .zadd(KEY, at, `${randomUUID()} ${what}`)
      .zremrangebyscore(KEY, 0, at - WINDOW_MS)
      .zremrangebyrank(KEY, 0, -MAX_KEPT - 1)
      .pexpire(KEY, WINDOW_MS)
      .exec();
  } catch (failure) {
    logger.warn("An unsent sign-in email could not be counted", { error: failure instanceof Error ? failure.message : String(failure) });
  }
}

/** The emails that did not go out in the last hour, or null when that cannot be read. */
export async function authEmailFailures(now = new Date()): Promise<AuthEmailFailures | null> {
  const since = now.getTime() - WINDOW_MS;
  const client = connection();
  if (!client) {
    const recent = kept.filter((failure) => failure.at > since);
    return { lastHour: recent.length, latest: recent.at(-1)?.what ?? null };
  }
  try {
    const recent = await client.zrangebyscore(KEY, `(${since}`, "+inf");
    return { lastHour: recent.length, latest: recent.at(-1)?.replace(/^\S+ /, "") ?? null };
  } catch {
    return null;
  }
}
