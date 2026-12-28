import { PrismaClient } from "@prisma/client";
import { pathToFileURL } from "node:url";
import { databaseAdapter } from "../src/lib/database-adapter.ts";

const DEFAULT_BATCH_SIZE = 2000;
const DEFAULT_PAUSE_MS = 100;
const MAX_BATCHES = 1_000_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Opening messages used to be stored without the person they went to, so a
 * conversation in the inbox began with the answer to a message nobody could
 * see. New ones have it; this fills it in for the earlier ones, from the
 * participant the message belongs to. It walks the deliveries by id in small
 * committed batches and only fills what is empty, so it can be run again.
 * Public replies stay without a person: everyone can read them.
 */
export async function backfillOpeningMessageRecipients({
  prisma,
  batchSize = DEFAULT_BATCH_SIZE,
  pauseMs = DEFAULT_PAUSE_MS,
  onBatch = () => {},
} = {}) {
  if (!prisma) throw new Error("prisma_client_required");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50_000) throw new Error("invalid_batch_size");

  let updated = 0;
  let batches = 0;
  let after = "";
  for (; batches < MAX_BATCHES; ) {
    const [{ scanned, lastId, changed }] = await prisma.$queryRaw`
      WITH batch AS (
        SELECT id, "participantId", "deliveryKey" FROM "OutboundDelivery"
        WHERE "kind" = 'CAMPAIGN_ACTION' AND "recipientId" IS NULL AND id > ${after}
        ORDER BY id
        LIMIT ${batchSize}
      ), filled AS (
        UPDATE "OutboundDelivery" delivery
        SET "recipientId" = participant."igScopedUserId"
        FROM batch
        JOIN "AutomationParticipant" participant ON participant.id = batch."participantId"
        WHERE delivery.id = batch.id
          AND delivery."recipientId" IS NULL
          AND batch."deliveryKey" = 'campaign:' || participant.id || ':action:opening_reply'
          AND participant."igScopedUserId" IS NOT NULL
        RETURNING 1
      )
      SELECT (SELECT COUNT(*) FROM batch)::int AS scanned,
             (SELECT MAX(id) FROM batch) AS "lastId",
             (SELECT COUNT(*) FROM filled)::int AS changed`;
    if (scanned === 0) break;
    batches += 1;
    updated += changed;
    after = lastId;
    onBatch({ batch: batches, changed, updated });
    if (scanned < batchSize) break;
    if (pauseMs > 0) await sleep(pauseMs);
  }
  return { updated, batches };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required (use the direct connection)");
  const batchSize = process.env.BACKFILL_BATCH_SIZE ? Number(process.env.BACKFILL_BATCH_SIZE) : DEFAULT_BATCH_SIZE;

  const prisma = new PrismaClient({ adapter: databaseAdapter(databaseUrl) });
  try {
    const result = await backfillOpeningMessageRecipients({
      prisma,
      batchSize,
      onBatch: ({ batch, changed, updated }) => process.stderr.write(`batch ${batch}: ${changed} rows (${updated} total)\n`),
    });
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : "backfill_failed"}\n`);
    process.exitCode = 1;
  });
}
