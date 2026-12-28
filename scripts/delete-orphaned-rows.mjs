import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import { databaseAdapter } from "../src/lib/database-adapter.ts";

const DEFAULT_BATCH_SIZE = 1000;
const DEFAULT_PAUSE_MS = 100;
const MAX_BATCHES = 1_000_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deletions used to leave three kinds of rows behind, because no foreign key
 * ties them to what was deleted: the invitations and saved automation versions
 * of a deleted workspace, and the name and focus of people who are no longer in
 * a team. New deletions take them along. This counts the ones left from before,
 * or deletes them in small committed batches when `apply` is set, and can be
 * run again. The versions of a single deleted automation stay as long as its
 * workspace does: links in messages already delivered still need them.
 */
const LEFTOVERS = {
  automationVersions: {
    count: (prisma) => prisma.$queryRaw`
      SELECT COUNT(*)::int AS "rows" FROM "AutomationVersion" version
      WHERE NOT EXISTS (SELECT 1 FROM "Workspace" workspace WHERE workspace."id" = version."workspaceId")`,
    remove: (prisma, batchSize) => prisma.$executeRaw`
      DELETE FROM "AutomationVersion" WHERE "id" IN (
        SELECT version."id" FROM "AutomationVersion" version
        WHERE NOT EXISTS (SELECT 1 FROM "Workspace" workspace WHERE workspace."id" = version."workspaceId")
        LIMIT ${batchSize}
      )`,
  },
  invitations: {
    count: (prisma) => prisma.$queryRaw`
      SELECT COUNT(*)::int AS "rows" FROM "WorkspaceInvitation" invitation
      WHERE NOT EXISTS (SELECT 1 FROM "Workspace" workspace WHERE workspace."id" = invitation."workspaceId")`,
    remove: (prisma, batchSize) => prisma.$executeRaw`
      DELETE FROM "WorkspaceInvitation" WHERE "id" IN (
        SELECT invitation."id" FROM "WorkspaceInvitation" invitation
        WHERE NOT EXISTS (SELECT 1 FROM "Workspace" workspace WHERE workspace."id" = invitation."workspaceId")
        LIMIT ${batchSize}
      )`,
  },
  memberDetails: {
    count: (prisma) => prisma.$queryRaw`
      SELECT COUNT(*)::int AS "rows" FROM "MemberOnboarding" details
      WHERE NOT EXISTS (
        SELECT 1 FROM "WorkspaceMember" member
        WHERE member."workspaceId" = details."workspaceId" AND lower(member."email") = lower(details."email")
      )`,
    remove: (prisma, batchSize) => prisma.$executeRaw`
      DELETE FROM "MemberOnboarding" WHERE ("workspaceId", "email") IN (
        SELECT details."workspaceId", details."email" FROM "MemberOnboarding" details
        WHERE NOT EXISTS (
          SELECT 1 FROM "WorkspaceMember" member
          WHERE member."workspaceId" = details."workspaceId" AND lower(member."email") = lower(details."email")
        )
        LIMIT ${batchSize}
      )`,
  },
};

export async function deleteOrphanedRows({
  prisma,
  apply = false,
  batchSize = DEFAULT_BATCH_SIZE,
  pauseMs = DEFAULT_PAUSE_MS,
} = {}) {
  if (!prisma) throw new Error("prisma_client_required");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50_000) throw new Error("invalid_batch_size");

  const result = {};
  for (const [kind, { count, remove }] of Object.entries(LEFTOVERS)) {
    if (!apply) {
      result[kind] = (await count(prisma))[0].rows;
      continue;
    }
    result[kind] = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const removed = await remove(prisma, batchSize);
      result[kind] += removed;
      if (removed < batchSize) break;
      if (pauseMs > 0) await sleep(pauseMs);
    }
  }
  return result;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required (use the direct connection)");
  const apply = process.argv.includes("--delete");

  const prisma = new PrismaClient({ adapter: databaseAdapter(databaseUrl) });
  try {
    const result = await deleteOrphanedRows({ prisma, apply });
    process.stdout.write(JSON.stringify({ [apply ? "deleted" : "found"]: result }) + "\n");
    if (!apply) process.stderr.write("Nothing was deleted. Run it again with --delete to do that.\n");
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "cleanup_failed"}\n`);
    process.exitCode = 1;
  });
}
