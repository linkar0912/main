import "server-only";

import { prisma } from "@/src/lib/prisma";

/** The worker leaves out every message of a cancelled broadcast, so retrying or cancelling one would change nothing. */
export async function cancelledBroadcastReason(broadcastId: string | null, client: typeof prisma = prisma): Promise<string | null> {
  if (!broadcastId) return null;
  const broadcast = await client.broadcast.findUnique({ where: { id: broadcastId }, select: { name: true, status: true } });
  return broadcast?.status === "CANCELLED" ? `The broadcast “${broadcast.name}” was cancelled, so this message will not be sent.` : null;
}
