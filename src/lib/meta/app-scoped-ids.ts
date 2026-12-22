import { logger } from "../logger";
import type { AutomationRepository } from "../repository";
import { unsealSecret } from "../security/secrets";
import type { MetaConnection } from "./types";

/**
 * Accounts connected before Linkar kept both of Meta's ids have only one. Asks
 * Meta for the other, once per account, while its token still works: when
 * someone removes the app, Meta may name the account by that id only.
 */
export async function fillAppScopedIds(
  repository: AutomationRepository,
  encryptionKey: string,
  readProfile: (connection: MetaConnection) => Promise<{ id: string; appScopedId?: string }>,
): Promise<{ filled: number; failed: number }> {
  let filled = 0;
  let failed = 0;
  for (const connection of await repository.listConnectionsWithoutAppScopedId()) {
    try {
      const accessToken = unsealSecret(connection.accessTokenEncrypted, encryptionKey);
      const profile = await readProfile({ igUserId: connection.igUserId, accessToken });
      if (!profile.appScopedId || profile.id !== connection.igUserId) throw new Error("app_scoped_id_missing");
      await repository.updateConnectionAppScopedId(connection.id, profile.appScopedId);
      filled += 1;
    } catch (error) {
      failed += 1;
      logger.warn("Could not read an Instagram account's app-scoped id", {
        connectionId: connection.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { filled, failed };
}
