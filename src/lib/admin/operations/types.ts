export const adminOperationKinds = ["automation", "sequence", "broadcast", "contact", "tracked_link", "delivery", "webhook"] as const;
export type AdminOperationKind = typeof adminOperationKinds[number];

/** Commands each resource kind accepts; any other action is refused with action_not_allowed. */
export const adminOperationActions: Record<AdminOperationKind, readonly string[]> = {
  automation: ["update", "activate", "pause", "archive", "restore_version"],
  sequence: ["update", "activate", "pause", "archive"], broadcast: ["cancel_pending", "retry_failed"],
  contact: ["update", "suppress", "unsuppress", "delete", "export_one"],
  tracked_link: ["update_destination", "disable", "enable", "delete"],
  delivery: ["retry", "cancel_pending", "release_stale_claim"], webhook: ["reprocess"],
};

/** States each resource kind can be filtered by; the list endpoint rejects any other value. */
export const adminOperationStatuses: Record<AdminOperationKind, readonly string[]> = {
  automation: ["DRAFT", "ACTIVE", "PAUSED"],
  sequence: ["DRAFT", "ACTIVE", "PAUSED"],
  broadcast: ["PENDING", "RUNNING", "COMPLETED", "CANCELLED"],
  contact: ["ACTIVE", "SUPPRESSED"],
  tracked_link: ["ACTIVE", "DISABLED"],
  delivery: ["PENDING", "CLAIMED", "SENT", "FAILED", "SKIPPED", "UNKNOWN", "CANCELLED"],
  webhook: ["RECEIVED", "PROCESSED"],
};

export type AdminOperationFilter = {
  workspaceId?: string;
  status?: string;
  text?: string;
  provider?: "instagram" | "facebook";
  from?: string;
  to?: string;
  cursor?: string | null;
  limit?: number;
};

export type AdminOperationItem = {
  id: string;
  kind: AdminOperationKind;
  workspace: { id: string; name: string };
  title: string;
  status: string;
  provider?: "instagram" | "facebook";
  version: number;
  createdAt: string;
  updatedAt: string;
  metrics?: Record<string, number>;
  safeErrorCode?: string;
};

/** A saved version of an automation; `number` is what restore_version takes. */
export type AdminAutomationVersion = { number: number; name: string; status: string; savedAt: string };

/** One thing an automation did, or passed on, when an event came in. */
export type AdminEventStep = { automation: string; step: string; outcome: "SENT" | "FAILED" | "UNKNOWN" | "SKIPPED" | "RUNNING" | "PENDING"; reason: string | null };

/** What a command would do to this very record, or why it is refused and which command to use instead. */
export type AdminOperationEffect = { lines: string[]; refused?: true; instead?: string };

export type AdminOperationDetail = AdminOperationItem & {
  attributes: Record<string, string | number | boolean | null>;
  allowedActions: string[];
  /** By command, for the commands where it depends on the record. */
  effects?: Record<string, AdminOperationEffect>;
  /** Automations only, newest first. */
  versions?: AdminAutomationVersion[];
  /** Incoming events only: what the automations did with it. */
  steps?: AdminEventStep[];
};

export type AdminOperationPage<T = AdminOperationItem> = { items: T[]; nextCursor: string | null };
