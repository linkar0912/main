import { Prisma, type PrismaClient } from "@prisma/client";
import { REPLY_KINDS } from "./reply-counts";
import type { AutomationParticipantRecord, OutboundDeliveryRecord, ParticipantState } from "./repository";

/** What the Insights file is made from: a comment a campaign picked up, or a reply that went out. */
export type ReplyLogEntry = {
  type: "comment" | "reply";
  id: string;
  createdAt: string;
  automationId?: string;
  /** The comment itself, or the one a campaign's reply belongs to. */
  participantId?: string;
  /** Who commented or got the reply. A campaign's first messages can name only the comment. */
  personId?: string;
  instagramUsername?: string;
  /** A reply whose comment is still on record, and so further down this list. */
  hasComment?: boolean;
  state?: ParticipantState;
  matchedKeyword?: string;
  mediaId?: string;
  deliveredAt?: string;
  clickedAt?: string;
};

export type ReplyLogQuery = {
  automationId?: string;
  /** The last entry of the page before. */
  after?: Pick<ReplyLogEntry, "createdAt" | "type" | "id">;
  limit: number;
};

export interface ReplyExportStore {
  /** Comments and sent replies in one list, newest first, `limit` at a time. */
  listReplyLog(workspaceId: string, query: ReplyLogQuery): Promise<ReplyLogEntry[]>;
}

export type ReplyExportRow = ReplyLogEntry & { personId: string; repliesSent: number };

const PAGE_SIZE = 5_000;

/**
 * The lines of the Insights file, newest first: every campaign comment with
 * the number of replies it got, and every other reply on a line of its own. So
 * `repliesSent` adds up to the "Replies sent" of the screens, and the different
 * people with at least one are the "People reached" (reply-counts.ts).
 */
export async function* replyExportRows(
  store: ReplyExportStore,
  workspaceId: string,
  { automationId, pageSize = PAGE_SIZE }: { automationId?: string; pageSize?: number } = {},
): AsyncGenerator<ReplyExportRow> {
  const read = (after?: ReplyLogEntry) => store.listReplyLog(workspaceId, { automationId, after, limit: pageSize });
  // A comment's replies are newer than the comment, so they come first and
  // are counted here until its line.
  const replies = new Map<string, number>();
  // Some of a campaign's replies name only the comment. When that is deleted,
  // another reply to it, on this page or the next, still tells who it was.
  const people = new Map<string, string>();
  let page = await read();
  while (page.length > 0) {
    const next = page.length === pageSize ? await read(page.at(-1)) : [];
    for (const { type, participantId, personId } of [...page, ...next]) {
      if (type === "reply" && participantId && personId) people.set(participantId, personId);
    }
    for (const entry of page) {
      const { type, id, participantId } = entry;
      if (entry.hasComment) {
        replies.set(participantId!, (replies.get(participantId!) ?? 0) + 1);
        continue;
      }
      const personId = entry.personId ?? (participantId && people.get(participantId)) ?? participantId ?? id;
      yield { ...entry, personId, repliesSent: type === "reply" ? 1 : replies.get(id) ?? 0 };
      if (type === "comment") {
        replies.delete(id);
        people.delete(id);
      }
    }
    page = next;
  }
}

type ReplyLogRow = { [Field in keyof Omit<ReplyLogEntry, "createdAt" | "deliveredAt" | "clickedAt">]-?: ReplyLogEntry[Field] | null }
  & { type: ReplyLogEntry["type"]; id: string; createdAt: Date; deliveredAt: Date | null; clickedAt: Date | null };

export function createPrismaReplyExportStore(client: Pick<PrismaClient, "$queryRaw">): ReplyExportStore {
  return {
    async listReplyLog(workspaceId, { automationId, after, limit }) {
      // One short walk along an index for comments and for each kind of reply,
      // then the newest of them all. Of a comment and its reply in the same
      // millisecond the reply comes first ("reply" sorts after "comment").
      const newest = (row: Prisma.Sql, type: ReplyLogEntry["type"]) => Prisma.sql`
        ${automationId ? Prisma.sql`AND ${row}."automationId" = ${automationId}` : Prisma.empty}
        ${after ? Prisma.sql`AND (${row}."createdAt", ${type}::text, ${row}."id") < ((${after.createdAt}::timestamptz AT TIME ZONE 'UTC'), ${after.type}::text, ${after.id})` : Prisma.empty}
        ORDER BY ${row}."createdAt" DESC, ${row}."id" DESC
        LIMIT ${limit}`;
      const replies = REPLY_KINDS.map((kind) => Prisma.sql`(
        SELECT 'reply' AS "type", d."id", d."createdAt", d."automationId", d."instagramAccountId", d."participantId", d."recipientId" AS "personId",
          NULL AS "state", NULL AS "matchedKeyword", NULL AS "mediaId", d."sentAt" AS "deliveredAt", NULL::timestamp AS "clickedAt"
        FROM "OutboundDelivery" d
        WHERE d."workspaceId" = ${workspaceId} AND d."kind" = ${kind} AND d."state" = 'SENT' AND d."sentAt" IS NOT NULL AND d."automationId" IS NOT NULL
        ${newest(Prisma.raw("d"), "reply")}
      )`);
      const rows = await client.$queryRaw<ReplyLogRow[]>(Prisma.sql`
        SELECT entry."type", entry."id", entry."createdAt", entry."automationId", entry."participantId",
          COALESCE(entry."personId", p."igScopedUserId") AS "personId", c."instagramUsername",
          p."id" IS NOT NULL AS "hasComment",
          entry."state", entry."matchedKeyword", entry."mediaId", entry."deliveredAt", entry."clickedAt"
        FROM (
          (
            SELECT 'comment' AS "type", p."id", p."createdAt", p."automationId", p."instagramAccountId", p."id" AS "participantId", p."igScopedUserId" AS "personId",
              p."state"::text AS "state", p."matchedKeyword", p."sourceMediaId" AS "mediaId", p."finalDeliveredAt" AS "deliveredAt", p."deliveryClickedAt" AS "clickedAt"
            FROM "AutomationParticipant" p
            WHERE p."workspaceId" = ${workspaceId}
            ${newest(Prisma.raw("p"), "comment")}
          )
          UNION ALL ${Prisma.join(replies, " UNION ALL ")}
          ORDER BY "createdAt" DESC, "type" DESC, "id" DESC
          LIMIT ${limit}
        ) entry
        LEFT JOIN "AutomationParticipant" p ON entry."type" = 'reply' AND p."id" = entry."participantId" AND p."createdAt" <= entry."createdAt"
        LEFT JOIN "AutomationContact" c ON c."workspaceId" = ${workspaceId}
          AND c."instagramAccountId" = entry."instagramAccountId"
          AND c."igScopedUserId" = COALESCE(entry."personId", p."igScopedUserId")
        ORDER BY entry."createdAt" DESC, entry."type" DESC, entry."id" DESC
      `);
      return rows.map((row) => ({
        type: row.type,
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        automationId: row.automationId ?? undefined,
        participantId: row.participantId ?? undefined,
        personId: row.personId ?? undefined,
        instagramUsername: row.instagramUsername ?? undefined,
        hasComment: row.hasComment ?? undefined,
        state: row.state ?? undefined,
        matchedKeyword: row.matchedKeyword ?? undefined,
        mediaId: row.mediaId ?? undefined,
        deliveredAt: row.deliveredAt?.toISOString(),
        clickedAt: row.clickedAt?.toISOString(),
      }));
    },
  };
}

/** The same list from the memory store's own records. */
export function createMemoryReplyExportStore(state: {
  comments: (workspaceId: string, automationId?: string) => AutomationParticipantRecord[];
  replies: (workspaceId: string, automationId?: string) => OutboundDeliveryRecord[];
  participants: ReadonlyMap<string, AutomationParticipantRecord>;
  usernameOf: (workspaceId: string, instagramAccountId: string | undefined, personId: string | undefined) => string | undefined;
}): ReplyExportStore {
  return {
    async listReplyLog(workspaceId, { automationId, after, limit }) {
      const entries: ReplyLogEntry[] = [
        ...state.comments(workspaceId, automationId).map((comment) => ({
          type: "comment" as const,
          id: comment.id,
          createdAt: comment.createdAt,
          automationId: comment.automationId,
          participantId: comment.id,
          personId: comment.igScopedUserId,
          instagramUsername: state.usernameOf(workspaceId, comment.instagramAccountId, comment.igScopedUserId),
          hasComment: false,
          state: comment.state,
          matchedKeyword: comment.matchedKeyword,
          mediaId: comment.sourceMediaId,
          deliveredAt: comment.finalDeliveredAt,
          clickedAt: comment.deliveryClickedAt,
        })),
        ...state.replies(workspaceId, automationId).map((reply) => {
          const own = reply.participantId ? state.participants.get(reply.participantId) : undefined;
          const comment = own && own.createdAt <= reply.createdAt ? own : undefined;
          const personId = reply.recipientId ?? comment?.igScopedUserId;
          return {
            type: "reply" as const,
            id: reply.id,
            createdAt: reply.createdAt,
            automationId: reply.automationId,
            participantId: reply.participantId,
            personId,
            instagramUsername: state.usernameOf(workspaceId, reply.instagramAccountId, personId),
            hasComment: Boolean(comment),
            deliveredAt: reply.sentAt,
          };
        }),
      ];
      const newestFirst = (a: Pick<ReplyLogEntry, "createdAt" | "type" | "id">, b: Pick<ReplyLogEntry, "createdAt" | "type" | "id">) =>
        b.createdAt.localeCompare(a.createdAt) || b.type.localeCompare(a.type) || b.id.localeCompare(a.id);
      return entries.sort(newestFirst).filter((entry) => !after || newestFirst(after, entry) < 0).slice(0, limit);
    },
  };
}
