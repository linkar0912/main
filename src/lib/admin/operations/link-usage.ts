import "server-only";

import { Prisma, type TrackedLink } from "@prisma/client";

import { prisma } from "@/src/lib/prisma";
import { AdminWorkspaceError } from "../workspace-service";
import type { AdminOperationEffect } from "./types";

type Link = Pick<TrackedLink, "id" | "workspaceId" | "slug" | "disabledAt" | "deletedAt">;

/** What would still send this link: “Guide” (automation), “News” (broadcast). */
async function usersOf(link: Link, client: typeof prisma): Promise<string[]> {
  // Links open in any letter case, and are typed or pasted into free text.
  const mention = `%/r/${link.slug.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await client.$queryRaw<Array<{ kind: string; name: string; content: string }>>(Prisma.sql`
    SELECT 'automation' AS "kind", "name", "definition"::text AS "content" FROM "Automation"
    WHERE "workspaceId" = ${link.workspaceId} AND "archivedAt" IS NULL AND "definition"::text ILIKE ${mention}
    UNION ALL
    SELECT 'sequence', "name", "steps"::text FROM "AutomationSequence"
    WHERE "workspaceId" = ${link.workspaceId} AND "archivedAt" IS NULL AND "steps"::text ILIKE ${mention}
    UNION ALL
    SELECT 'broadcast', "name", "text" FROM "Broadcast"
    WHERE "workspaceId" = ${link.workspaceId} AND "status" IN ('PENDING', 'RUNNING') AND "text" ILIKE ${mention}
    ORDER BY 1, 2
  `);
  // /r/sale is not /r/sale-2.
  const exactly = new RegExp(`/r/${link.slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9_-])`, "i");
  return rows.filter((row) => exactly.test(row.content)).map((row) => `“${row.name}” (${row.kind})`);
}

const TURN_OFF = "If you turn it off, it stops opening too, but its clicks stay and it can be turned on again.";

/** When the customer deleted it. Their links stay, switched off, until they are turned on here (deleteTrackedLink). */
export function deletedByCustomer(link: Pick<Link, "disabledAt" | "deletedAt">): string | undefined {
  return link.disabledAt && link.deletedAt ? link.deletedAt.toISOString() : undefined;
}

/** What deleting this link, or turning it off or on, would do. */
export async function linkEffects(link: Link, client: typeof prisma = prisma): Promise<Partial<Record<"delete" | "disable" | "enable", AdminOperationEffect>>> {
  const [users, clicks] = await Promise.all([usersOf(link, client), client.trackedLinkClick.count({ where: { linkId: link.id } })]);
  const opened = clicks === 1 ? "1 click" : `${clicks.toLocaleString("en-IN")} clicks`;
  const inUse = `Still used by ${users.join(", ")}.`;
  return {
    ...(deletedByCustomer(link) ? { enable: { lines: ["The customer deleted this link. Turned on, it opens again and is back in their list."] } } : {}),
    disable: { lines: [...(users.length ? [inUse] : []), "The link stops opening, also in messages already sent. Its clicks stay, and it can be turned on again."] },
    delete: users.length
      ? {
        lines: [inUse, `Take it out there first. Deleting it would also remove its ${opened} for good.`, ...(link.disabledAt ? [] : [TURN_OFF])],
        refused: true,
        ...(link.disabledAt ? {} : { instead: "disable" }),
      }
      : { lines: [`Goes for good: the link and its ${opened}. It stops opening in messages already sent.`, "Its name is free afterwards. Another customer could take it, and messages already sent would open their page.", "No automation, sequence or waiting broadcast uses it.", ...(link.disabledAt ? [] : [TURN_OFF])] },
  };
}

export async function assertLinkUnused(link: Link): Promise<void> {
  const users = await usersOf(link, prisma);
  if (users.length) throw new AdminWorkspaceError(409, "link_in_use", `Still used by ${users.join(", ")}. Take it out there first, or turn the link off.`);
}
