import { z } from "zod";

import * as activityRoute from "@/app/api/activity/route";

import { defineTool, fromRoute, isRecord, type WorkspaceToolSpec } from "../tool";
import { INSIGHT_TOOLS } from "./results-insights";
import { LINK_TOOLS } from "./results-links";

const EVENTS = [
  "comment.created", "facebook.comment.created", "message.received", "quick_reply.received",
  "postback.received", "optin.received", "referral.received", "story_mention.received",
] as const;

type ActivityItem = { channel: string; contactId?: string; type: string; at: string; account?: string; from?: string; summary?: string };

const listActivity = defineTool({
  name: "list_activity",
  title: "What came in",
  description: "What people did on the connected Instagram accounts and Facebook Pages, newest first: comments, direct messages, taps on buttons and quick replies, opt-ins, story mentions and visits through a link into the chat. Kept for about 90 days. Shows the start of each text only. Use it to see whether something arrived at all; whole conversations and people have tools of their own.",
  access: "read",
  input: {
    type: z.enum(EVENTS).optional().describe("Only one kind. message.received is a direct message, postback.received a tap on a button, referral.received a visit through a link into the chat."),
    limit: z.int().min(1).max(100).optional().describe("How many, 25 when left out."),
    cursor: z.string().optional().describe("nextCursor of the answer before, for older ones."),
  },
  async run({ type, limit = 25, cursor }, { call }) {
    const result = await call(activityRoute.GET, { method: "GET", route: "/api/activity", query: { type, limit, cursor } });
    if (isRecord(result.body) && result.body.error === "invalid_cursor") {
      return fromRoute({ ...result, body: { ...result.body, message: "This cursor does not work. Leave it out to start from the newest." } });
    }
    return fromRoute(result, (body) => {
      const { items, nextCursor } = body.data as { items: ActivityItem[]; nextCursor?: string };
      return {
        activity: items.map((item) => ({
          at: item.at,
          type: item.type,
          ...(item.channel === "facebook" ? { facebookPageId: item.account } : { instagramAccountId: item.account }),
          contactId: item.contactId,
          from: item.from,
          text: item.summary,
        })),
        ...(nextCursor ? { nextCursor } : {}),
      };
    });
  },
});

export const RESULT_TOOLS: readonly WorkspaceToolSpec[] = [...LINK_TOOLS, ...INSIGHT_TOOLS, listActivity];
