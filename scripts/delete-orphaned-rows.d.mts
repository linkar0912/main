export interface OrphanedRows {
  automationVersions: number;
  invitations: number;
  memberDetails: number;
}

/** Counts what earlier deletions left behind, or deletes it when `apply` is set. */
export function deleteOrphanedRows(input: {
  prisma: {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
  };
  apply?: boolean;
  batchSize?: number;
  pauseMs?: number;
}): Promise<OrphanedRows>;
