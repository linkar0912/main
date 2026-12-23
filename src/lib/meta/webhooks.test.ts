import { describe, expect, it } from "vitest";
import { normalizeUnsentMessages, normalizeWebhook } from "./webhooks";

describe("normalizeWebhook", () => {
  it("normalizes a comment webhook", () => {
    const events = normalizeWebhook({
      object: "instagram",
      entry: [
        {
          id: "ig_business_1",
          time: 1710000000,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "GUIDE please",
                media: { id: "media_1" },
                from: { id: "person_1", username: "creator" },
              },
            },
          ],
        },
      ],
    });

    expect(events).toEqual([
      {
        id: "comment_1",
        accountId: "ig_business_1",
        type: "comment.created",
        text: "GUIDE please",
        commentId: "comment_1",
        mediaId: "media_1",
        recipientId: "person_1",
        senderUsername: "creator",
        timestamp: 1710000000000,
      },
    ]);
  });

  it("normalizes Instagram Login comments carried directly on the entry", () => {
    expect(normalizeWebhook({
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        field: "comments",
        value: { id: "comment_direct", text: "guide", media: { id: "media_1" }, from: { id: "person_1" } },
      }],
    })).toEqual([{
      id: "comment_direct",
      accountId: "ig_business_1",
      type: "comment.created",
      text: "guide",
      commentId: "comment_direct",
      mediaId: "media_1",
      recipientId: "person_1",
      timestamp: 1710000000000,
    }]);
  });

  it("keeps the kind and link of text-less DMs such as photos, reels and hearts", () => {
    const message = (mid: string, body: Record<string, unknown>) => ({
      sender: { id: "person_1" }, recipient: { id: "ig_business_1" }, timestamp: 1710000000000, message: { mid, ...body },
    });
    const events = normalizeWebhook({
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          message("m_photo", { attachments: [{ type: "image", payload: { url: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" } }] }),
          message("m_reel", { attachments: [{ type: "ig_reel", payload: { url: "https://www.instagram.com/reel/abc/", title: "A reel" } }] }),
          message("m_heart", { attachments: [{ type: "like_heart" }] }),
          message("m_unsupported", { is_unsupported: true }),
          message("m_text", { text: "hello" }),
        ],
      }],
    });

    expect(events.map(({ id, type, text, attachmentType, attachmentUrl }) => ({ id, type, text, attachmentType, attachmentUrl }))).toEqual([
      { id: "m_photo", type: "message.received", text: "", attachmentType: "image", attachmentUrl: "https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=1" },
      { id: "m_reel", type: "message.received", text: "", attachmentType: "ig_reel", attachmentUrl: "https://www.instagram.com/reel/abc/" },
      { id: "m_heart", type: "message.received", text: "", attachmentType: "like_heart", attachmentUrl: undefined },
      { id: "m_unsupported", type: "message.received", text: "", attachmentType: "unsupported", attachmentUrl: undefined },
      { id: "m_text", type: "message.received", text: "hello", attachmentType: undefined, attachmentUrl: undefined },
    ]);
  });

  it("normalizes an inbound message and skips unsupported changes", () => {
    const events = normalizeWebhook({
      object: "instagram",
      entry: [
        {
          id: "ig_business_1",
          time: 1710000001,
          changes: [{ field: "mentions", value: { id: "mention_1" } }],
          messaging: [
            {
              sender: { id: "person_1" },
              recipient: { id: "ig_business_1" },
              timestamp: 1710000002000,
              message: { mid: "mid_1", text: "PRICE" },
            },
          ],
        },
      ],
    });

    expect(events).toEqual([
      {
        id: "mid_1",
        accountId: "ig_business_1",
        type: "message.received",
        text: "PRICE",
        recipientId: "person_1",
        timestamp: 1710000002000,
      },
    ]);
    expect(events[0]).not.toHaveProperty("interactionPayload");
  });

  it("normalizes inbound interaction records while preserving opaque payloads", () => {
    expect(normalizeWebhook({
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          {
            sender: { id: "igsid_1" },
            recipient: { id: "ig_business_1" },
            timestamp: 1710000001000,
            message: {
              mid: "quick_reply_1",
              text: "Yes, send it",
              quick_reply: { payload: "signed-value" },
            },
          },
          {
            sender: { id: "igsid_2" },
            recipient: { id: "ig_business_1" },
            timestamp: 1710000002000,
            postback: { mid: "postback_1", title: "Check again", payload: "recheck-value" },
          },
          {
            sender: { id: "igsid_3" },
            recipient: { id: "ig_business_1" },
            timestamp: 1710000003000,
            optin: { ref: "optin-value" },
          },
          {
            sender: { id: "igsid_4" },
            recipient: { id: "ig_business_1" },
            timestamp: 1710000004000,
            referral: { ref: "referral-value" },
          },
        ],
      }],
    })).toEqual([
      {
        id: "quick_reply_1",
        accountId: "ig_business_1",
        type: "quick_reply.received",
        text: "Yes, send it",
        interactionPayload: "signed-value",
        recipientId: "igsid_1",
        timestamp: 1710000001000,
      },
      {
        id: "postback_1",
        accountId: "ig_business_1",
        type: "postback.received",
        text: "Check again",
        interactionPayload: "recheck-value",
        recipientId: "igsid_2",
        timestamp: 1710000002000,
      },
      {
        id: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        accountId: "ig_business_1",
        type: "optin.received",
        text: "optin-value",
        interactionPayload: "optin-value",
        recipientId: "igsid_3",
        timestamp: 1710000003000,
      },
      {
        id: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        accountId: "ig_business_1",
        type: "referral.received",
        text: "referral-value",
        interactionPayload: "referral-value",
        recipientId: "igsid_4",
        timestamp: 1710000004000,
      },
    ]);
  });

  it("creates unique but retry-stable IDs for same-timestamp opt-in and referral interactions", () => {
    const payload = {
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          { sender: { id: "igsid_1" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, optin: { ref: "signed-a" } },
          { sender: { id: "igsid_2" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, optin: { ref: "signed-b" } },
          { sender: { id: "igsid_3" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, referral: { ref: "signed-c" } },
        ],
      }],
    };

    const firstDelivery = normalizeWebhook(payload);
    const retry = normalizeWebhook(payload);

    expect(firstDelivery.map((event) => event.id)).toEqual([
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    ]);
    expect(new Set(firstDelivery.map((event) => event.id)).size).toBe(3);
    expect(retry.map((event) => event.id)).toEqual(firstDelivery.map((event) => event.id));
  });

  it("creates unique retry-stable IDs for identifier-less messages and postbacks", () => {
    const payload = {
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          { sender: { id: "igsid_1" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, message: { text: "first" } },
          { sender: { id: "igsid_2" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, message: { text: "second" } },
          { sender: { id: "igsid_3" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, postback: { title: "First", payload: "first-action" } },
          { sender: { id: "igsid_4" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, postback: { title: "Second", payload: "second-action" } },
        ],
      }],
    };

    const firstDelivery = normalizeWebhook(payload);
    const retry = normalizeWebhook(payload);

    expect(firstDelivery.map((event) => event.id)).toEqual([
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    ]);
    expect(new Set(firstDelivery.map((event) => event.id)).size).toBe(4);
    expect(retry.map((event) => event.id)).toEqual(firstDelivery.map((event) => event.id));
  });

  it("classifies quick replies only when their payload is a string and preserves empty payloads", () => {
    const events = normalizeWebhook({
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          { sender: { id: "igsid_1" }, recipient: { id: "ig_business_1" }, timestamp: 1710000001000, message: { mid: "empty", text: "empty", quick_reply: { payload: "" } } },
          { sender: { id: "igsid_2" }, recipient: { id: "ig_business_1" }, timestamp: 1710000002000, message: { mid: "missing", text: "missing", quick_reply: {} } },
          { sender: { id: "igsid_3" }, recipient: { id: "ig_business_1" }, timestamp: 1710000003000, message: { mid: "malformed", text: "malformed", quick_reply: { payload: 42 } } },
        ],
      }],
    });

    expect(events.map((event) => event.type)).toEqual([
      "quick_reply.received",
      "message.received",
      "message.received",
    ]);
    expect(events[0]).toMatchObject({
      id: "empty",
      text: "empty",
      interactionPayload: "",
      recipientId: "igsid_1",
    });
    expect(events[0]).toHaveProperty("interactionPayload", "");
    expect(events[1]).not.toHaveProperty("interactionPayload");
    expect(events[2]).not.toHaveProperty("interactionPayload");
  });

  it("ignores comments authored by the connected business account itself", () => {
    const events = normalizeWebhook({
      object: "instagram",
      entry: [
        {
          id: "ig_business_1",
          time: 1710000000,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_self",
                text: "Check your DMs for the guide",
                media: { id: "media_1" },
                from: { id: "ig_business_1", username: "business" },
              },
            },
            {
              field: "comments",
              value: {
                id: "comment_other",
                text: "guide please",
                media: { id: "media_1" },
                from: { id: "person_1", username: "customer" },
              },
            },
          ],
        },
      ],
    });

    expect(events).toEqual([
      {
        id: "comment_other",
        accountId: "ig_business_1",
        type: "comment.created",
        text: "guide please",
        commentId: "comment_other",
        mediaId: "media_1",
        recipientId: "person_1",
        senderUsername: "customer",
        timestamp: 1710000000000,
      },
    ]);
  });

  it("ignores outbound echoes, self messages and the notices of Meta's Business Agent", () => {
    expect(normalizeWebhook({
      object: "instagram",
      entry: [{
        id: "ig_business_1",
        time: 1710000000,
        messaging: [
          { sender: { id: "ig_business_1" }, recipient: { id: "person_1" }, message: { mid: "outbound", text: "sent by business", quick_reply: { payload: "signed-value" }, is_echo: true } },
          { sender: { id: "ig_business_1" }, recipient: { id: "ig_business_1" }, message: { mid: "self", text: "self", is_self: true } },
          { sender: { id: "person_1" }, recipient: { id: "ig_business_1" }, message: { admin_text: "The agent left" } },
          { sender: { id: "person_1" }, recipient: { id: "ig_business_1" }, message: { mid: "inbound", text: "price" } },
        ],
      }],
    })).toEqual([{
      id: "inbound",
      accountId: "ig_business_1",
      type: "message.received",
      text: "price",
      recipientId: "person_1",
      timestamp: 1710000000000,
    }]);
  });
  it("converts second-based comment timestamps to milliseconds (regression)", () => {
    // Realistic Meta payload: changes-based webhooks send entry.time and
    // created_time in Unix seconds; messaging timestamps are already ms.
    const events = normalizeWebhook({
      object: "instagram",
      entry: [
        {
          id: "ig_business_1",
          time: 1760090400,
          changes: [
            { field: "comments", value: { id: "c_entry_time", text: "guide", media: { id: "m" }, from: { id: "p1" } } },
            { field: "comments", value: { id: "c_created", text: "guide", media: { id: "m" }, from: { id: "p2" }, created_time: 1760090399 } },
          ],
        },
        {
          id: "ig_business_1",
          time: 1760090400123,
          messaging: [
            { sender: { id: "p3" }, recipient: { id: "ig_business_1" }, timestamp: 1760090400456, message: { mid: "m_1", text: "hi" } },
          ],
        },
      ],
    });

    expect(events.map((event) => [event.id, event.timestamp])).toEqual([
      ["c_entry_time", 1760090400000],
      ["c_created", 1760090399000],
      ["m_1", 1760090400456],
    ]);
    // A comment that arrived "just now" must be inside the 7-day private reply window.
    const age = 1760090460000 - events[0]!.timestamp;
    expect(age).toBe(60_000);
  });
});

describe("comments on ads", () => {
  const onMedia = (media: Record<string, unknown>) => {
    const [{ mediaId, adMediaId }] = normalizeWebhook({
      object: "instagram",
      entry: [{ id: "ig_1", time: 1760090400, changes: [{ field: "comments", value: { id: "c_1", text: "guide", from: { id: "person" }, media } }] }],
    });
    return { mediaId, adMediaId };
  };

  it("belong to the post the ad promotes, and remember the ad", () => {
    expect(onMedia({ id: "ad_media", ad_id: "1202", ad_title: "Autumn", original_media_id: "post", media_product_type: "AD" })).toEqual({ mediaId: "post", adMediaId: "ad_media" });
  });

  it("stay on the ad when it promotes no post", () => {
    expect(onMedia({ id: "ad_media", ad_id: "1202", media_product_type: "AD" })).toEqual({ mediaId: "ad_media", adMediaId: undefined });
    expect(onMedia({ id: "post", original_media_id: "post" })).toEqual({ mediaId: "post", adMediaId: undefined });
  });
});

describe("where somebody new came from", () => {
  const referralOf = (part: Record<string, unknown>) => normalizeWebhook({
    object: "instagram",
    entry: [{ id: "ig_1", time: 1760090400123, messaging: [{ sender: { id: "person" }, recipient: { id: "ig_1" }, timestamp: 1760090400456, ...part }] }],
  }).map(({ type, text, referral }) => ({ type, text, referral }));

  it.each([
    ["a link, in a message", { message: { mid: "m", text: "Hi", referral: { ref: "store_qr", source: "SHORTLINKS", type: "OPEN_THREAD" } } }, "message.received", "Hi", "store_qr"],
    ["an ad, in a message", { message: { mid: "m", text: "Hi", referral: { ad_id: "1202", source: "ADS", type: "OPEN_THREAD" } } }, "message.received", "Hi", "1202"],
    ["a link, in a tap", { postback: { mid: "m", title: "Prices", payload: "P", referral: { ref: "store_qr" } } }, "postback.received", "Prices", "store_qr"],
    ["a shop product, which is no referral", { message: { mid: "m", text: "Hi", referral: { product: { id: "1" } } } }, "message.received", "Hi", undefined],
  ])("reads %s", (_label, part, type, text, referral) => {
    expect(referralOf(part)).toEqual([{ type, text, referral }]);
  });
});

describe("normalizeUnsentMessages", () => {
  const item = (sender: string, recipient: string, message: Record<string, unknown>) =>
    ({ sender: { id: sender }, recipient: { id: recipient }, timestamp: 1760090400456, message });

  it("reads messages taken back by the person and by the account, and nothing else", () => {
    const payload = {
      object: "instagram",
      entry: [{
        id: "ig_1", time: 1760090400123,
        messaging: [
          item("person", "ig_1", { mid: "m_theirs", is_deleted: true }),
          item("ig_1", "person", { mid: "m_ours", is_deleted: true, is_echo: true }),
          item("person", "ig_1", { mid: "m_plain", text: "hi" }),
          item("ig_1", "ig_1", { mid: "m_self", is_deleted: true, is_self: true }),
          item("person", "ig_1", { is_deleted: true }),
        ],
      }],
    };

    expect(normalizeUnsentMessages(payload)).toEqual([
      { messageId: "m_theirs", accountId: "ig_1", personId: "person", byAccount: false, timestamp: 1760090400456 },
      { messageId: "m_ours", accountId: "ig_1", personId: "person", byAccount: true, timestamp: 1760090400456 },
    ]);
    expect(normalizeWebhook(payload).map(({ id }) => id)).toEqual(["m_plain"]);
  });

  it.each([null, {}, { entry: "x" }, { entry: [null, { id: "ig_1" }, { messaging: [item("person", "ig_1", { mid: "m", is_deleted: true })] }] }])("ignores %j", (payload) => {
    expect(normalizeUnsentMessages(payload)).toEqual([]);
  });
});
