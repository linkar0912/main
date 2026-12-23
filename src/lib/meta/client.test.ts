import { describe, expect, it, vi } from "vitest";
import { withLine } from "@/src/test/linkar-line";
import { MetaApiError, MetaClient, buildDirectMessagePayload, buildPrivateReplyPayload } from "./client";
import { META_RATE_LIMIT_CODES } from "./errors";

describe("Meta message payloads", () => {
  it("rejects Meta client versions other than Instagram Login v25.0", () => {
    expect(() => new MetaClient({ apiVersion: "v24.0" })).toThrow(/v25\.0/);
  });

  it("builds a private reply addressed by comment ID", () => {
    expect(buildPrivateReplyPayload("comment_1", "Here is the link")).toEqual({
      recipient: { comment_id: "comment_1" },
      message: { text: "Here is the link" },
    });
  });

  it("adds a quick reply to a private reply addressed by comment ID", () => {
    expect(buildPrivateReplyPayload("comment_1", {
      text: "Reply below so I can check your follow status.",
      quickReply: { title: "Check follow", payload: "signed-opt-in" },
    })).toEqual({
      recipient: { comment_id: "comment_1" },
      message: {
        text: "Reply below so I can check your follow status.",
        quick_replies: [{ content_type: "text", title: "Check follow", payload: "signed-opt-in" }],
      },
    });
  });

  it("attaches a persistent postback button to a comment-triggered private reply", () => {
    expect(buildPrivateReplyPayload("comment_1", {
      text: "Tap below and I’ll send access shortly.",
      buttons: [{ type: "postback", title: "Send me the access", payload: "signed-opt-in" }],
    })).toEqual({
      recipient: { comment_id: "comment_1" },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text: "Tap below and I’ll send access shortly.",
            buttons: [{ type: "postback", title: "Send me the access", payload: "signed-opt-in" }],
          },
        },
      },
    });
  });

  it("builds a button message for a direct-message recipient", () => {
    expect(
      buildDirectMessagePayload("person_1", {
        type: "button",
        text: "Choose a plan",
        buttonLabel: "View plans",
        url: "https://example.com/plans",
      }),
    ).toEqual({
      recipient: { id: "person_1" },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text: "Choose a plan",
            buttons: [{ type: "web_url", url: "https://example.com/plans", title: "View plans" }],
          },
        },
      },
    });
  });

  it("builds a two-action button card for the follow prompt", () => {
    expect(buildDirectMessagePayload("person_1", {
      type: "button_template",
      text: "Follow this account, then tap below.",
      buttons: [
        { type: "web_url", title: "Visit Profile", url: "https://www.instagram.com/creator/" },
        { type: "postback", title: "I'm following", payload: "signed-recheck" },
      ],
    })).toEqual({
      recipient: { id: "person_1" },
      message: {
        attachment: {
          type: "template",
          payload: {
            template_type: "button",
            text: "Follow this account, then tap below.",
            buttons: [
              { type: "web_url", title: "Visit Profile", url: "https://www.instagram.com/creator/" },
              { type: "postback", title: "I'm following", payload: "signed-recheck" },
            ],
          },
        },
      },
    });
  });

  it("maps a provider 429 response to a retryable error", async () => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () =>
        new Response(JSON.stringify({ error: { message: "Rate limited", code: 4 } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    });

    await expect(
      client.sendPrivateReply(
        { igUserId: "ig_1", accessToken: "secret" },
        "comment_1",
        "Hello",
      ),
    ).rejects.toMatchObject({ retryable: true, status: 429 });
  });

  it("keeps Meta's usage headers on a rejected request, without another call", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Application request limit reached", code: 4 } }), {
        status: 400,
        headers: {
          "x-app-usage": JSON.stringify({ call_count: 100, total_time: 40, total_cputime: 10 }),
          "x-business-use-case-usage": JSON.stringify({
            ig_1: [{ type: "instagram", call_count: 96, total_cputime: 5, total_time: 8, estimated_time_to_regain_access: 12 }],
          }),
        },
      }),
    );
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });
    await expect(client.sendDirectMessage({ igUserId: "ig_1", accessToken: "secret" }, "person_1", { type: "text", text: "Hi" }))
      .rejects.toMatchObject({ code: 4, usage: { highestPercent: 100, regainAccessMs: 12 * 60_000 } });
    expect(fetcher).toHaveBeenCalledOnce();

    // No headers (or a body Meta could not send as JSON) leaves it empty.
    const plain = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response("<html>busy</html>", { status: 503 }),
    });
    await expect(plain.sendDirectMessage({ igUserId: "ig_1", accessToken: "secret" }, "person_1", { type: "text", text: "Hi" }))
      .rejects.toMatchObject({ status: 503, retryable: true, usage: null });
  });

  it("maps network and provider transient failures to retryable errors", async () => {
    const networkClient = new MetaClient({ apiVersion: "v25.0", fetcher: async () => { throw new TypeError("fetch failed"); } });
    await expect(networkClient.sendPrivateReply({ igUserId: "ig_1", accessToken: "secret" }, "comment_1", "Hello")).rejects.toMatchObject({ retryable: true });

    const graphClient = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error: { message: "Try again", code: 2, is_transient: true } }), { status: 400 }),
    });
    await expect(graphClient.sendPrivateReply({ igUserId: "ig_1", accessToken: "secret" }, "comment_1", "Hello")).rejects.toMatchObject({ retryable: true, status: 400 });
  });

  // Meta sends throttling as HTTP 400, often without is_transient. Reads
  // (follow status, media) are not routed through the send ledger, so the
  // client's own flag is what decides whether they are retried.
  it.each([1, 2, 4, 17, 32, 341, 613, 80002, 80006])("marks Graph code %i on HTTP 400 as retryable", async (code) => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error: { message: "Slow down", code } }), { status: 400 }),
    });
    await expect(client.getUserFollowStatus({ igUserId: "ig_1", accessToken: "secret" }, "person_1"))
      .rejects.toMatchObject({ status: 400, code, responseReceived: true, retryable: true });
  });

  it("treats every code the send path reads as throttling as retryable, so the two cannot drift apart", async () => {
    expect([...META_RATE_LIMIT_CODES]).toEqual(expect.arrayContaining([80002, 80006]));
    for (const code of META_RATE_LIMIT_CODES) {
      const client = new MetaClient({
        apiVersion: "v25.0",
        fetcher: async () => new Response(JSON.stringify({ error: { message: "Slow down", code } }), { status: 400 }),
      });
      const error = await client.getMedia({ igUserId: "ig_1", accessToken: "secret" }, "media_1").catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(MetaApiError);
      expect((error as MetaApiError).retryable).toBe(true);
    }
  });

  it.each([10, 100, 190, 200, 368, 551])("leaves Graph code %i on HTTP 400 not retryable", async (code) => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error: { message: "Rejected", code } }), { status: 400 }),
    });
    await expect(client.sendPrivateReply({ igUserId: "ig_1", accessToken: "secret" }, "comment_1", "Hello"))
      .rejects.toMatchObject({ status: 400, code, retryable: false });
  });

  it("records whether a Meta HTTP response was received", async () => {
    const networkClient = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => { throw new TypeError("fetch failed"); },
    });
    await expect(networkClient.sendPrivateReply(
      { igUserId: "ig_1", accessToken: "secret" },
      "comment_1",
      "Hello",
    )).rejects.toMatchObject({ status: 0, responseReceived: false });

    const rejectedClient = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error: { message: "Denied" } }), { status: 400 }),
    });
    await expect(rejectedClient.sendPrivateReply(
      { igUserId: "ig_1", accessToken: "secret" },
      "comment_1",
      "Hello",
    )).rejects.toMatchObject({ status: 400, responseReceived: true });
  });

  it("asks Meta for English errors on every call", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ recipient_id: "p", message_id: "m" }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });
    await client.sendPrivateReply({ igUserId: "ig_1", accessToken: "secret" }, "comment_1", "Hello");
    await client.getUserFollowStatus({ igUserId: "ig_1", accessToken: "secret" }, "igsid_1").catch(() => undefined);
    for (const [url] of fetcher.mock.calls) {
      expect(new URL(String(url)).searchParams.get("locale")).toBe("en_US");
    }
  });

  it.each([
    [{ message: "Не удается найти запрошенного пользователя.", code: 100, error_subcode: 2534014 }, /couldn't find this person/],
    [{ message: "Der gesuchte Nutzer wurde nicht gefunden.", code: 100, error_subcode: 2018001 }, /couldn't find this person/],
    [{ message: "Diese Person ist gerade nicht verfügbar.", code: 551, error_subcode: 1545041 }, /can't receive messages/],
    [{ message: "(#10) Diese Nachricht wird außerhalb des zulässigen Zeitfensters gesendet.", code: 10, error_subcode: 2534022 }, /more than 24 hours/],
    [{ message: "Unsupported post request. Object does not exist", code: 100, error_subcode: 33 }, /no longer exists/],
    [{ message: "(#200) Требуется разрешение", code: 200 }, /missing an Instagram permission/],
    [{ message: "Application request limit reached", code: 4 }, /limiting how fast/],
    [{ message: "Error validating access token: Session has expired", code: 190, error_subcode: 463 }, /expired\. Reconnect/],
  ])("stores a stable English reason for Meta error %#, never the localized text", async (error, expected) => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error }), { status: 400 }),
    });
    const rejection = await client.sendDirectMessage({ igUserId: "ig_1", accessToken: "secret" }, "igsid_1", { type: "text", text: "Hi" })
      .catch((caught: unknown) => caught as MetaApiError);
    expect(rejection).toBeInstanceOf(MetaApiError);
    expect((rejection as MetaApiError).message).toMatch(expected);
    expect((rejection as MetaApiError).message).not.toContain(error.message);
    expect((rejection as MetaApiError).code).toBe(error.code);
  });

  it("aborts provider requests at the configured deadline", async () => {
    const fetcher = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    }));
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher,
      requestTimeoutMs: 5,
    });

    await expect(client.sendDirectMessage(
      { igUserId: "ig_1", accessToken: "secret" },
      "person_1",
      { type: "text", text: "hello" },
    )).rejects.toMatchObject({
      name: "MetaApiError",
      status: 0,
      responseReceived: false,
      retryable: true,
    });
    expect(fetcher.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("subscribes the professional account to the campaign webhook fields", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.subscribeToWebhooks({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual({
      fields: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
      requested: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
    });
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toContain("/v25.0/ig_1/subscribed_apps");
    expect(String(url)).toContain("subscribed_fields=comments%2Cmessages%2Cmessaging_postbacks%2Cmessaging_optins%2Cmessaging_referral");
    expect(init).toMatchObject({ method: "POST", headers: { authorization: "Bearer secret" } });
  });

  it("falls back to the core webhook fields when Meta rejects Messenger-era names", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "(#100) Invalid parameter", code: 100 } }), { status: 400 }))
      .mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.subscribeToWebhooks({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual({
      fields: ["comments", "messages"],
      requested: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1][0])).toContain("subscribed_fields=comments%2Cmessages");
  });

  it("never fails the connection over a rejected subscription - it reports the gap instead", async () => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ error: { message: "(#100) Invalid parameter", code: 100 } }), { status: 400 }),
    });

    await expect(client.subscribeToWebhooks({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual({
      fields: [],
      requested: ["comments", "messages", "messaging_postbacks", "messaging_optins", "messaging_referral"],
      error: expect.stringContaining("error 100"),
    });
  });

  it("reads back the currently subscribed webhook fields for the connected account", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ data: [{ subscribed_fields: ["comments", "messages"], id: "app_1" }] }),
        { status: 200 },
      ),
    );
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.getSubscribedFields({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual([
      "comments",
      "messages",
    ]);
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toContain("/v25.0/ig_1/subscribed_apps");
    expect(init).not.toMatchObject({ method: "POST" });
  });

  it("returns no fields when Meta reports an empty or malformed subscription list", async () => {
    for (const body of ["null", "{}", JSON.stringify({ data: [] }), JSON.stringify({ data: [{ id: "app_1" }] })]) {
      const client = new MetaClient({
        apiVersion: "v25.0",
        fetcher: async () => new Response(body, { status: 200 }),
      });
      await expect(client.getSubscribedFields({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual([]);
    }
  });

  it("bootstraps the canonical professional account through /me", async () => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ user_id: "ig_1", username: "creator" }), { status: 200 }),
    });

    await expect(client.getOwnProfile({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual({ id: "ig_1", username: "creator" });
  });

  it("reads Meta's app-scoped id beside the professional account id", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ id: "app_1", user_id: "ig_1", username: "creator" }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.getOwnProfile({ igUserId: "ig_1", accessToken: "secret" })).resolves.toEqual({ id: "ig_1", username: "creator", appScopedId: "app_1" });
    expect(new URL(String(fetcher.mock.calls[0][0])).searchParams.get("fields")).toBe("id,user_id,username");
  });

  it("unsubscribes the professional account from webhooks", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.unsubscribeFromWebhooks({ igUserId: "ig_1", accessToken: "secret" })).resolves.toBeUndefined();
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "DELETE" });
  });

  it("posts a public reply to a comment", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ id: "reply_1" }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.replyToComment({ igUserId: "ig_1", accessToken: "access-token" }, "comment_1", "Check your DMs")).resolves.toEqual({ id: "reply_1" });

    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toContain("/v25.0/comment_1/replies");
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ message: "Check your DMs" }) });
  });

  it("sends a private reply with an opt-in quick reply", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ recipient_id: "commenter_1", message_id: "message_1" }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await client.sendPrivateReply(
      { igUserId: "ig_1", accessToken: "access-token" },
      "comment_1",
      { text: "Reply below so I can check your follow status.", quickReply: { title: "Check follow", payload: "signed-opt-in" } },
    );

    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toContain("/v25.0/ig_1/messages");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        recipient: { comment_id: "comment_1" },
        message: {
          text: "Reply below so I can check your follow status.",
          quick_replies: [{ content_type: "text", title: "Check follow", payload: "signed-opt-in" }],
        },
      }),
    });
  });

  it("sends a response quick reply to an Instagram-scoped recipient", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ recipient_id: "igsid_1", message_id: "message_1" }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await client.sendQuickReply(
      { igUserId: "ig_1", accessToken: "access-token" },
      "igsid_1",
      "Follow this account, then tap below.",
      { title: "I've followed", payload: "signed-value" },
    );

    expect(fetcher.mock.calls[0][1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({
        recipient: { id: "igsid_1" },
        messaging_type: "RESPONSE",
        message: {
          text: "Follow this account, then tap below.",
          quick_replies: [{ content_type: "text", title: "I've followed", payload: "signed-value" }],
        },
      }),
    });
  });

  it("normalizes media pages and sends the cursor only as an after query parameter", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [{
        id: "media_1",
        caption: "A reel",
        media_type: "VIDEO",
        media_product_type: "REELS",
        permalink: "https://www.instagram.com/reel/media_1/",
        media_url: "https://cdn.instagram.com/media_1.mp4",
        thumbnail_url: "https://cdn.instagram.com/media_1.jpg",
        timestamp: "2026-08-21T10:00:00+0000",
      }],
      paging: { cursors: { after: "next-page" } },
    }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.listMedia({ igUserId: "ig_1", accessToken: "access-token" }, "current-page")).resolves.toEqual({
      data: [{
        id: "media_1",
        caption: "A reel",
        mediaType: "VIDEO",
        mediaProductType: "REELS",
        permalink: "https://www.instagram.com/reel/media_1/",
        mediaUrl: "https://cdn.instagram.com/media_1.mp4",
        thumbnailUrl: "https://cdn.instagram.com/media_1.jpg",
        timestamp: "2026-08-21T10:00:00+0000",
      }],
      after: "next-page",
    });

    const requestUrl = new URL(String(fetcher.mock.calls[0][0]));
    expect(requestUrl.pathname).toBe("/v25.0/ig_1/media");
    expect(requestUrl.searchParams.get("fields")).toBe("id,caption,media_type,media_product_type,permalink,media_url,thumbnail_url,timestamp,comments_count");
    expect(requestUrl.searchParams.get("after")).toBe("current-page");
  });

  it("reads a valid comment count and ignores a malformed one without failing the list", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      data: [
        { id: "media_1", media_type: "IMAGE", permalink: "https://www.instagram.com/p/1/", timestamp: "2026-08-21T10:00:00+0000", comments_count: 240 },
        { id: "media_2", media_type: "IMAGE", permalink: "https://www.instagram.com/p/2/", timestamp: "2026-08-20T10:00:00+0000", comments_count: "many" },
      ],
    }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });
    const page = await client.listMedia({ igUserId: "ig_1", accessToken: "access-token" });
    expect(page.data[0].commentsCount).toBe(240);
    expect(page.data[1]).not.toHaveProperty("commentsCount");
  });

  it("preserves an explicitly supplied empty media cursor", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.listMedia({ igUserId: "ig_1", accessToken: "access-token" }, "")).resolves.toEqual({ data: [] });

    const requestUrl = new URL(String(fetcher.mock.calls[0][0]));
    expect(requestUrl.searchParams.has("after")).toBe(true);
    expect(requestUrl.searchParams.get("after")).toBe("");
  });

  it("asks for as many posts as it is told to, and for no number when it is not", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });
    const connection = { igUserId: "ig_1", accessToken: "access-token" };

    await client.listMedia(connection, undefined, 50);
    await client.listMedia(connection, "current-page");

    const [asked, usual] = fetcher.mock.calls.map(([url]) => new URL(String(url)).searchParams);
    expect(asked!.get("limit")).toBe("50");
    expect(asked!.has("after")).toBe(false);
    expect(usual!.has("limit")).toBe(false);
  });

  it("normalizes one media item", async () => {
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({
        id: "media_1",
        media_type: "IMAGE",
        permalink: "https://www.instagram.com/p/media_1/",
        timestamp: "2026-08-21T10:00:00+0000",
      }), { status: 200 }),
    });

    await expect(client.getMedia({ igUserId: "ig_1", accessToken: "access-token" }, "media_1")).resolves.toEqual({
      id: "media_1",
      mediaType: "IMAGE",
      permalink: "https://www.instagram.com/p/media_1/",
      timestamp: "2026-08-21T10:00:00+0000",
    });
  });

  it("returns the literal follower status supplied by Meta", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ is_user_follow_business: true }), { status: 200 }));
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.getUserFollowStatus({ igUserId: "ig_1", accessToken: "access-token" }, "igsid_1")).resolves.toEqual({ isUserFollowingBusiness: true });

    const requestUrl = new URL(String(fetcher.mock.calls[0][0]));
    expect(requestUrl.pathname).toBe("/v25.0/igsid_1");
    expect(requestUrl.searchParams.get("fields")).toBe("is_user_follow_business");
  });

  it("loads an Instagram user's public handle from their scoped user id", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: "igsid_1", username: "maya.creates", profile_pic: "https://cdn.example/maya.jpg" }), { status: 200 }),
    );
    const client = new MetaClient({ apiVersion: "v25.0", fetcher });

    await expect(client.getUserProfile(
      { igUserId: "ig_1", accessToken: "access-token" },
      "igsid_1",
    )).resolves.toEqual({ username: "maya.creates", profilePictureUrl: "https://cdn.example/maya.jpg" });

    const requestUrl = new URL(String(fetcher.mock.calls[0][0]));
    expect(requestUrl.pathname).toBe("/v25.0/igsid_1");
    expect(requestUrl.searchParams.get("fields")).toBe("username,profile_pic");
  });

  it("rejects malformed media, public reply, and follower-status responses", async () => {
    const malformedMedia = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ data: [{ id: "media_1", media_type: "VIDEO" }] }), { status: 200 }),
    });
    await expect(malformedMedia.listMedia({ igUserId: "ig_1", accessToken: "access-token" })).rejects.toEqual(
      new MetaApiError("Meta did not return valid media", 502),
    );

    const malformedReply = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({}), { status: 200 }),
    });
    await expect(malformedReply.replyToComment({ igUserId: "ig_1", accessToken: "access-token" }, "comment_1", "Check your DMs")).rejects.toEqual(
      new MetaApiError("Meta did not return comment reply ID", 502),
    );

    const malformedFollowStatus = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response(JSON.stringify({ is_user_follow_business: "true" }), { status: 200 }),
    });
    await expect(malformedFollowStatus.getUserFollowStatus({ igUserId: "ig_1", accessToken: "access-token" }, "igsid_1")).rejects.toEqual(
      new MetaApiError("Meta did not return follower status", 502),
    );
  });

  it("fails closed for null and primitive top-level Meta responses", async () => {
    const nullReply = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response("null", { status: 200 }),
    });
    await expect(nullReply.replyToComment({ igUserId: "ig_1", accessToken: "access-token" }, "comment_1", "Check your DMs")).rejects.toEqual(
      new MetaApiError("Meta did not return comment reply ID", 502),
    );

    const nullPage = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response("null", { status: 200 }),
    });
    await expect(nullPage.listMedia({ igUserId: "ig_1", accessToken: "access-token" })).rejects.toEqual(
      new MetaApiError("Meta did not return valid media", 502),
    );

    const primitiveFollowStatus = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async () => new Response("false", { status: 200 }),
    });
    await expect(primitiveFollowStatus.getUserFollowStatus({ igUserId: "ig_1", accessToken: "access-token" }, "igsid_1")).rejects.toEqual(
      new MetaApiError("Meta did not return follower status", 502),
    );
  });

  it("rejects malformed media paging containers", async () => {
    for (const paging of [null, { cursors: "not-an-object" }]) {
      const client = new MetaClient({
        apiVersion: "v25.0",
        fetcher: async () => new Response(JSON.stringify({ data: [], paging }), { status: 200 }),
      });

      await expect(client.listMedia({ igUserId: "ig_1", accessToken: "access-token" })).rejects.toEqual(
        new MetaApiError("Meta did not return valid media", 502),
      );
    }
  });
});

describe("the link of Linkar's line in a message with buttons", () => {
  const account = { igUserId: "ig_1", accessToken: "secret" };
  const getIt = { type: "postback" as const, title: "Get it", payload: "signed" };
  const link = { type: "web_url", title: "Visit linkar.in", url: "https://linkar.in" };
  const opening = { text: withLine("Want the link?"), buttons: [getIt] };
  type Template = { text: string; buttons: unknown[] };

  /** Meta answers each request with the next of these, then takes everything. */
  function meta(...refusals: { status: number; error: Record<string, unknown> }[]) {
    const sent: (Template | { text: string })[] = [];
    const client = new MetaClient({
      apiVersion: "v25.0",
      fetcher: async (_url, init) => {
        const { message } = JSON.parse(String(init?.body)) as { message: { text: string } & { attachment?: { payload: Template } } };
        sent.push(message.attachment ? { text: message.attachment.payload.text, buttons: message.attachment.payload.buttons } : { text: message.text });
        const refusal = refusals.shift();
        return refusal ? Response.json({ error: refusal.error }, { status: refusal.status }) : Response.json({ message_id: "mid_1", recipient_id: "person_1" });
      },
    });
    return { client, sent };
  }

  it("is a button after the message's own, in the answer to a comment and in every later message", async () => {
    const { client, sent } = meta();
    await client.sendPrivateReply(account, "comment_1", opening);
    await client.sendDirectMessage(account, "person_1", { type: "button_template", text: withLine("Follow us first"), buttons: [{ type: "web_url", title: "Visit Profile", url: "https://instagram.com/acme" }, getIt] });
    await client.sendDirectMessage(account, "person_1", { type: "link", text: withLine("The list"), url: "https://example.com" });
    await client.sendDirectMessage(account, "person_1", { type: "button", text: withLine("The shop"), buttonLabel: "Open", url: "https://example.com" });
    const question = "\n\nNeed automation like this?";
    expect(sent).toEqual([
      { text: `Want the link?${question}`, buttons: [getIt, link] },
      { text: `Follow us first${question}`, buttons: [{ type: "web_url", title: "Visit Profile", url: "https://instagram.com/acme" }, getIt, link] },
      { text: `The list${question}`, buttons: [{ type: "web_url", title: "Open link", url: "https://example.com" }, link] },
      { text: `The shop${question}`, buttons: [{ type: "web_url", title: "Open", url: "https://example.com" }, link] },
    ]);
  });

  it("stays in the text of a message without buttons, and is not added where there is no line", async () => {
    const { client, sent } = meta();
    await client.sendDirectMessage(account, "person_1", { type: "text", text: withLine("From 499") });
    await client.sendPrivateReply(account, "comment_1", withLine("Thanks"));
    await client.sendPrivateReply(account, "comment_1", { text: "Want the link?", buttons: [getIt] });
    expect(sent).toEqual([{ text: withLine("From 499") }, { text: withLine("Thanks") }, { text: "Want the link?", buttons: [getIt] }]);
  });

  it("gives way when Instagram refuses the message with it", async () => {
    const { client, sent } = meta({ status: 400, error: { message: "(#100) Invalid parameter", code: 100 } });
    await expect(client.sendPrivateReply(account, "comment_1", opening)).resolves.toEqual({ message_id: "mid_1", recipient_id: "person_1" });
    expect(sent).toEqual([{ text: "Want the link?\n\nNeed automation like this?", buttons: [getIt, link] }, opening]);
  });

  it("is not the reason when the message is refused without it too", async () => {
    const refusal = { status: 400, error: { message: "(#100) Invalid parameter", code: 100 } };
    const { client, sent } = meta(refusal, refusal);
    await expect(client.sendPrivateReply(account, "comment_1", opening)).rejects.toMatchObject({ status: 400, code: 100, retryable: false });
    expect(sent).toHaveLength(2);
  });

  it.each([
    ["the account is slowed down", 400, { message: "Slow down", code: 613 }],
    ["the account is blocked", 400, { message: "Blocked", code: 368 }],
    ["the sign-in ended", 400, { message: "Expired", code: 190 }],
    ["the 24 hours are over", 400, { message: "Outside", code: 10, error_subcode: 2534022 }],
    ["the comment was answered already", 400, { message: "Only one private reply is allowed", code: 100 }],
    ["the person cannot be found", 400, { message: "No matching user found", code: 100, error_subcode: 2018001 }],
    ["Instagram has a problem of its own", 500, { message: "Try again", code: 2 }],
  ])("asks only once when %s", async (_what, status, error) => {
    const { client, sent } = meta({ status, error });
    await expect(client.sendPrivateReply(account, "comment_1", opening)).rejects.toBeInstanceOf(MetaApiError);
    expect(sent).toHaveLength(1);
  });

  it("asks only once when nobody knows whether the message arrived", async () => {
    let asked = 0;
    const client = new MetaClient({ apiVersion: "v25.0", fetcher: async () => { asked += 1; throw new TypeError("fetch failed"); } });
    await expect(client.sendPrivateReply(account, "comment_1", opening)).rejects.toMatchObject({ responseReceived: false });
    expect(asked).toBe(1);
  });
});
