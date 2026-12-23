import type { MetaConnection, MetaMedia, MetaMediaPage, MetaMessage, MetaPrivateReply, MetaSendResult, MetaTemplateButton } from "./types";
import { describeMetaError, isMetaRateLimit, isUnexplainedRefusal, parseMetaUsageHeaders, type MetaUsage } from "./errors";
import { withLinkarButton } from "../automation/linkar-line";
import { logger } from "../logger";

type MetaClientOptions = {
  apiVersion: string;
  baseUrl?: string;
  fetcher?: typeof fetch;
  requestTimeoutMs?: number;
};

export class MetaApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly responseReceived: boolean;
  /** Graph error code when Meta returned one (e.g. 190 = invalid access token, 4/17/32/613 = throttled). */
  readonly code?: number;
  readonly subcode?: number;
  /**
   * Meta's usage headers on the rejected response (X-App-Usage and
   * X-Business-Use-Case-Usage), when it sent them. The send path reads them
   * after a throttle to decide how long the account should wait.
   */
  readonly usage?: MetaUsage | null;

  /**
   * For Graph errors `message` is the stable English reason from
   * describeMetaError - it is stored and shown, so never Meta's own
   * (localized) wording.
   */
  constructor(
    message: string,
    status: number,
    responseReceived = status > 0,
    retryable = status === 0 || status === 408 || status === 429 || status >= 500,
    code?: number,
    subcode?: number,
    usage?: MetaUsage | null,
  ) {
    super(message);
    this.name = "MetaApiError";
    this.status = status;
    this.responseReceived = responseReceived;
    this.retryable = retryable;
    this.code = code;
    this.subcode = subcode;
    this.usage = usage ?? null;
  }
}

// comments_count feeds the onboarding plan's "your last 12 posts got N
// comments" line; it is optional and never fails a media read.
const MEDIA_FIELDS = "id,caption,media_type,media_product_type,permalink,media_url,thumbnail_url,timestamp,comments_count";
const MEDIA_TYPES = new Set<MetaMedia["mediaType"]>(["IMAGE", "VIDEO", "CAROUSEL_ALBUM"]);
const MEDIA_PRODUCT_TYPES = new Set<NonNullable<MetaMedia["mediaProductType"]>>(["AD", "FEED", "REELS", "STORY"]);
export const INSTAGRAM_LOGIN_API_VERSION = "v25.0";

/**
 * Webhook fields every connection needs: comment triggers and campaigns ride on
 * `comments`, and all DM-side automation (messages, quick replies, postbacks,
 * referrals, story mentions) arrives through `messages`.
 */
const CORE_WEBHOOK_FIELDS = ["comments", "messages"] as const;

/**
 * Messenger-era field names kept for parity wherever the platform accepts them.
 * Business Login for Instagram (graph.instagram.com) rejects unknown names with
 * #100, so they are attempted first and dropped on rejection.
 */
const EXTENDED_WEBHOOK_FIELDS = [...CORE_WEBHOOK_FIELDS, "messaging_postbacks", "messaging_optins", "messaging_referral"] as const;

export type WebhookSubscriptionResult = {
  /** Fields Meta confirmed subscribed (best effort - empty when nothing stuck). */
  fields: string[];
  /** The set originally requested, for diagnosing degraded results. */
  requested: string[];
  /** Present when Meta rejected every attempt or never confirmed success. */
  error?: string;
};

function buttonTemplate(text: string, buttons: MetaTemplateButton[]) {
  return {
    attachment: {
      type: "template" as const,
      payload: { template_type: "button" as const, text, buttons },
    },
  };
}

export function buildPrivateReplyPayload(commentId: string, message: string | MetaPrivateReply) {
  const normalized = typeof message === "string" ? { text: message } : message;
  if (normalized.buttons?.length) {
    return { recipient: { comment_id: commentId }, message: buttonTemplate(normalized.text, normalized.buttons) };
  }
  return {
    recipient: { comment_id: commentId },
    message: {
      text: normalized.text,
      ...(normalized.quickReply ? {
        quick_replies: [{
          content_type: "text" as const,
          title: normalized.quickReply.title,
          payload: normalized.quickReply.payload,
        }],
      } : {}),
    },
  };
}

export function buildDirectMessagePayload(recipientId: string, message: MetaMessage) {
  if (message.type === "text") {
    return { recipient: { id: recipientId }, message: { text: message.text } };
  }
  if (message.type === "image") {
    return {
      recipient: { id: recipientId },
      message: {
        attachment: {
          type: "image" as const,
          payload: { url: message.imageUrl, is_reusable: true },
        },
      },
    };
  }
  if (message.type === "button_template") {
    return { recipient: { id: recipientId }, message: buttonTemplate(message.text, message.buttons) };
  }
  const title = message.type === "link" ? "Open link" : message.buttonLabel;
  return { recipient: { id: recipientId }, message: buttonTemplate(message.text, [{ type: "web_url", url: message.url, title }]) };
}

export class MetaClient {
  private readonly apiVersion: string;
  private readonly baseUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(options: MetaClientOptions) {
    if (options.apiVersion !== INSTAGRAM_LOGIN_API_VERSION) {
      throw new Error(`Meta client requires Instagram Login API version ${INSTAGRAM_LOGIN_API_VERSION}`);
    }
    this.apiVersion = options.apiVersion;
    this.baseUrl = options.baseUrl ?? "https://graph.instagram.com";
    this.fetcher = options.fetcher ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    if (!Number.isInteger(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) {
      throw new Error("Meta request timeout must be a positive integer");
    }
  }

  async replyToComment(connection: MetaConnection, commentId: string, text: string): Promise<{ id: string }> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${commentId}/replies`);
    const data = asRecord(await this.request(url, connection.accessToken, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: text }),
    }));
    if (!data || typeof data.id !== "string" || !data.id) {
      throw new MetaApiError("Meta did not return comment reply ID", 502);
    }
    return { id: data.id };
  }

  async sendPrivateReply(connection: MetaConnection, commentId: string, message: string | MetaPrivateReply): Promise<MetaSendResult> {
    return this.postWithLinkarButton(connection, buildPrivateReplyPayload(commentId, message));
  }

  async sendDirectMessage(connection: MetaConnection, recipientId: string, message: MetaMessage): Promise<MetaSendResult> {
    return this.postWithLinkarButton(connection, buildDirectMessagePayload(recipientId, message));
  }

  async sendQuickReply(
    connection: MetaConnection,
    recipientId: string,
    text: string,
    reply: NonNullable<MetaPrivateReply["quickReply"]>,
  ): Promise<MetaSendResult> {
    return this.post(connection, {
      recipient: { id: recipientId },
      messaging_type: "RESPONSE",
      message: {
        text,
        quick_replies: [{ content_type: "text", title: reply.title, payload: reply.payload }],
      },
    });
  }

  /**
   * One DM carrying up to four tappable reply chips (Instagram allows up to 13;
   * flows are capped lower for readability). Titles mirror Instagram's 20-char
   * chip budget; payloads carry the full reply text.
   */
  async sendQuickReplies(
    connection: MetaConnection,
    recipientId: string,
    text: string,
    replies: string[],
  ): Promise<MetaSendResult> {
    return this.post(connection, {
      recipient: { id: recipientId },
      messaging_type: "RESPONSE",
      message: {
        text,
        quick_replies: replies.slice(0, 4).map((reply) => ({
          content_type: "text" as const,
          title: reply.trim().slice(0, 20),
          payload: reply.trim().slice(0, 1000),
        })),
      },
    });
  }

  /** `limit` is how many posts to ask for; Instagram decides how many it sends. */
  async listMedia(connection: MetaConnection, after?: string, limit?: number): Promise<MetaMediaPage> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}/media`);
    url.searchParams.set("fields", MEDIA_FIELDS);
    if (after !== undefined) url.searchParams.set("after", after);
    if (limit !== undefined) url.searchParams.set("limit", String(limit));
    const data = asRecord(await this.request(url, connection.accessToken));
    if (!data || !Array.isArray(data.data)) throw new MetaApiError("Meta did not return valid media", 502);
    const paging = asRecord(data.paging);
    if (data.paging !== undefined && !paging) throw new MetaApiError("Meta did not return valid media", 502);
    const cursors = paging ? asRecord(paging.cursors) : undefined;
    if (paging?.cursors !== undefined && !cursors) throw new MetaApiError("Meta did not return valid media", 502);
    if (cursors?.after !== undefined && typeof cursors.after !== "string") {
      throw new MetaApiError("Meta did not return valid media", 502);
    }
    return {
      data: data.data.map(normalizeMedia),
      ...(typeof cursors?.after === "string" ? { after: cursors.after } : {}),
    };
  }

  async getMedia(connection: MetaConnection, mediaId: string): Promise<MetaMedia> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${mediaId}`);
    url.searchParams.set("fields", MEDIA_FIELDS);
    return normalizeMedia(await this.request(url, connection.accessToken));
  }

  /** Who published a post. Meta names an owner only to the account that did; others get at most its username. */
  async getMediaPublisher(connection: MetaConnection, mediaId: string, signal?: AbortSignal): Promise<{ own: boolean; username?: string }> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${encodeURIComponent(mediaId)}`);
    url.searchParams.set("fields", "id,owner,username");
    const data = await this.request(url, connection.accessToken, signal ? { signal } : {});
    return { own: Boolean(data.owner), ...(typeof data.username === "string" ? { username: data.username } : {}) };
  }

  async getUserFollowStatus(connection: MetaConnection, igScopedUserId: string): Promise<{ isUserFollowingBusiness: boolean }> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${igScopedUserId}`);
    url.searchParams.set("fields", "is_user_follow_business");
    const data = asRecord(await this.request(url, connection.accessToken));
    if (!data || typeof data.is_user_follow_business !== "boolean") {
      throw new MetaApiError("Meta did not return follower status", 502);
    }
    return { isUserFollowingBusiness: data.is_user_follow_business };
  }

  async getUserProfile(connection: MetaConnection, igScopedUserId: string): Promise<{ username: string; profilePictureUrl?: string }> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${igScopedUserId}`);
    url.searchParams.set("fields", "username,profile_pic");
    const data = asRecord(await this.request(url, connection.accessToken));
    if (!data || typeof data.username !== "string" || !data.username.trim()) {
      throw new MetaApiError("Meta did not return an Instagram username", 502);
    }
    return {
      username: data.username,
      ...(typeof data.profile_pic === "string" && data.profile_pic ? { profilePictureUrl: data.profile_pic } : {}),
    };
  }

  async subscribeToWebhooks(connection: MetaConnection): Promise<WebhookSubscriptionResult> {
    const attempts: readonly (readonly string[])[] = [EXTENDED_WEBHOOK_FIELDS, CORE_WEBHOOK_FIELDS];
    let lastError = "Meta did not confirm any webhook subscription";
    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
      const fields = attempts[attemptIndex];
      try {
        const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}/subscribed_apps`);
        url.searchParams.set("subscribed_fields", fields.join(","));
        const data = asRecord(await this.request(url, connection.accessToken, { method: "POST" }));
        if (!data || data.success !== true) throw new MetaApiError("Meta did not confirm the webhook subscription", 502);
        return { fields: [...fields], requested: [...EXTENDED_WEBHOOK_FIELDS] };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    // Subscription is best-effort: the OAuth connection itself stays valid, and the
    // settings health check surfaces whatever Meta is not sending. Business Login
    // for Instagram rejects some Messenger-era field names with #100, so degrading
    // here beats failing the whole connect flow.
    return { fields: [], requested: [...EXTENDED_WEBHOOK_FIELDS], error: lastError };
  }

  async getSubscribedFields(connection: MetaConnection): Promise<string[]> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}/subscribed_apps`);
    const data = asRecord(await this.request(url, connection.accessToken));
    const entries = data && Array.isArray(data.data) ? data.data : [];
    const fields = new Set<string>();
    for (const entry of entries) {
      const record = asRecord(entry);
      if (!record || !Array.isArray(record.subscribed_fields)) continue;
      for (const field of record.subscribed_fields) {
        if (typeof field === "string") fields.add(field);
      }
    }
    return [...fields];
  }

  async unsubscribeFromWebhooks(connection: MetaConnection): Promise<void> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}/subscribed_apps`);
    const data = await this.request(url, connection.accessToken, { method: "DELETE" });
    if (data.success !== true) throw new MetaApiError("Meta did not confirm the webhook removal", 502);
  }

  /**
   * `id` is the professional account id that webhooks use. `appScopedId` is
   * Meta's other id for the same account (the profile's own `id` field), which
   * the deauthorize and data deletion callbacks may use.
   */
  async getOwnProfile(connection: MetaConnection): Promise<{ id: string; username: string; appScopedId?: string }> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/me`);
    url.searchParams.set("fields", "id,user_id,username");
    const data = await this.request(url, connection.accessToken);
    const id = typeof data.user_id === "string" ? data.user_id :
      typeof data.user_id === "number" ? String(data.user_id) : "";
    if (!id || typeof data.username !== "string") {
      throw new MetaApiError("Meta did not return the connected Instagram profile", 502);
    }
    return { id, username: data.username, ...(typeof data.id === "string" && data.id ? { appScopedId: data.id } : {}) };
  }

  /** Best-effort avatar lookup for a connected professional account; null when Meta declines. */
  async getProfilePictureUrl(connection: MetaConnection): Promise<string | null> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}`);
    url.searchParams.set("fields", "profile_picture_url");
    try {
      const data = await this.request(url, connection.accessToken);
      return typeof data.profile_picture_url === "string" && data.profile_picture_url ? data.profile_picture_url : null;
    } catch {
      return null;
    }
  }

  private async request(url: URL, accessToken: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    // Graph error messages follow the account's language unless asked otherwise.
    url.searchParams.set("locale", "en_US");
    let response: Response;
    try {
      response = await this.fetcher(url, {
        ...init,
        headers: { authorization: `Bearer ${accessToken}`, ...init.headers },
        signal: init.signal ?? AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof DOMException
        && (error.name === "AbortError" || error.name === "TimeoutError");
      throw new MetaApiError(timedOut ? "Meta request timed out" : "Meta network request failed", 0, false);
    }
    let data: Record<string, unknown>;
    try {
      data = await response.json() as Record<string, unknown>;
    } catch {
      if (!response.ok) {
        throw new MetaApiError(
          `Meta request failed (${response.status})`,
          response.status,
          true,
          undefined,
          undefined,
          undefined,
          responseUsage(response),
        );
      }
      throw new MetaApiError("Meta response could not be parsed", 0, true);
    }
    if (!response.ok) {
      const error = typeof data.error === "object" && data.error !== null ? data.error as Record<string, unknown> : {};
      const code = typeof error.code === "number" ? error.code : undefined;
      const subcode = typeof error.error_subcode === "number" ? error.error_subcode : undefined;
      const providerMessage = typeof error.message === "string" ? error.message.slice(0, 500) : undefined;
      // Meta's own wording stays in the logs for support; what is stored and
      // shown is the stable English reason.
      logger.warn("Meta API request rejected", {
        status: response.status,
        ...(code !== undefined ? { code } : {}),
        ...(subcode !== undefined ? { subcode } : {}),
        ...(providerMessage ? { providerMessage } : {}),
        ...(typeof error.fbtrace_id === "string" ? { fbtraceId: error.fbtrace_id } : {}),
      });
      throw new MetaApiError(
        describeMetaError({ status: response.status, code, subcode, message: providerMessage }),
        response.status,
        true,
        isTransientMetaError(error, response.status),
        code,
        subcode,
        responseUsage(response),
      );
    }
    return data;
  }

  /**
   * Under a message with buttons the address of Linkar's line goes out as one
   * more button. Instagram may refuse that, and the message itself matters more
   * than the line, so then it goes out as it was, with the address in its text.
   */
  private async postWithLinkarButton(
    connection: MetaConnection,
    payload: ReturnType<typeof buildPrivateReplyPayload> | ReturnType<typeof buildDirectMessagePayload>,
  ): Promise<MetaSendResult> {
    const attachment = "attachment" in payload.message ? payload.message.attachment : undefined;
    const linked = attachment?.type === "template" ? withLinkarButton(attachment.payload.text, attachment.payload.buttons) : null;
    if (!linked) return this.post(connection, payload);
    try {
      return await this.post(connection, { ...payload, message: buttonTemplate(linked.text, linked.buttons) });
    } catch (error) {
      if (!(error instanceof MetaApiError) || !isUnexplainedRefusal(error)) throw error;
      logger.warn("Meta refused a message with Linkar's link button; sending it without", { ...(error.code !== undefined ? { code: error.code } : {}) });
      return this.post(connection, payload);
    }
  }

  private async post(connection: MetaConnection, payload: unknown): Promise<MetaSendResult> {
    const url = new URL(`${this.baseUrl}/${this.apiVersion}/${connection.igUserId}/messages`);
    const data = await this.request(url, connection.accessToken, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    return {
      recipient_id: typeof data.recipient_id === "string" ? data.recipient_id : undefined,
      message_id: typeof data.message_id === "string" ? data.message_id : undefined,
    };
  }
}

function normalizeMedia(value: unknown): MetaMedia {
  const media = asRecord(value);
  if (
    !media ||
    typeof media.id !== "string" || !media.id ||
    typeof media.media_type !== "string" || !MEDIA_TYPES.has(media.media_type as MetaMedia["mediaType"]) ||
    typeof media.permalink !== "string" || !media.permalink ||
    typeof media.timestamp !== "string" || !media.timestamp ||
    (media.caption !== undefined && typeof media.caption !== "string") ||
    (media.media_product_type !== undefined &&
      (typeof media.media_product_type !== "string" || !MEDIA_PRODUCT_TYPES.has(media.media_product_type as NonNullable<MetaMedia["mediaProductType"]>))) ||
    (media.media_url !== undefined && typeof media.media_url !== "string") ||
    (media.thumbnail_url !== undefined && typeof media.thumbnail_url !== "string")
  ) {
    throw new MetaApiError("Meta did not return valid media", 502);
  }
  return {
    id: media.id,
    mediaType: media.media_type as MetaMedia["mediaType"],
    permalink: media.permalink,
    timestamp: media.timestamp,
    ...(typeof media.caption === "string" ? { caption: media.caption } : {}),
    ...(typeof media.media_product_type === "string" ? { mediaProductType: media.media_product_type as NonNullable<MetaMedia["mediaProductType"]> } : {}),
    ...(typeof media.media_url === "string" ? { mediaUrl: media.media_url } : {}),
    ...(typeof media.thumbnail_url === "string" ? { thumbnailUrl: media.thumbnail_url } : {}),
    ...(typeof media.comments_count === "number" && Number.isInteger(media.comments_count) && media.comments_count >= 0
      ? { commentsCount: media.comments_count }
      : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Graph codes Meta uses for a temporary failure that is not throttling. The
 * throttling codes (4, 17, 32, 613, 80002, 80006) come from
 * META_RATE_LIMIT_CODES through isMetaRateLimit below, so a code added there
 * is retryable here too and the two lists cannot drift apart.
 */
const TRANSIENT_META_CODES = new Set([1, 2, 341]);

/** Meta's usage headers from a response already in hand; never throws, null when absent. */
function responseUsage(response: Response): MetaUsage | null {
  try {
    return response.headers ? parseMetaUsageHeaders(response.headers) : null;
  } catch {
    return null;
  }
}

function isTransientMetaError(error: Record<string, unknown>, status: number): boolean {
  const code = typeof error.code === "number" ? error.code : undefined;
  return status === 429 || status >= 500 || error.is_transient === true ||
    (code !== undefined && TRANSIENT_META_CODES.has(code)) ||
    // Meta sends throttling as HTTP 400, often without is_transient.
    isMetaRateLimit({ status, code });
}
