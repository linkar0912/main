import { z } from "zod";

const Text = z.preprocess((value) => value === "" ? undefined : value, z.string().trim().max(500).optional());
// A plain day, as a date field sends it, means that whole day in India, where the console is used.
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const dateFilter = (timeOfDay: string) => z.preprocess(
  (value) => value === "" ? undefined : typeof value === "string" && DAY.test(value) ? `${value}T${timeOfDay}+05:30` : value,
  z.string().datetime({ offset: true }).optional(),
);
/** UNFINISHED: started, and no result ever reached the log. */
export const AUDIT_PHASES = ["ATTEMPT", "SUCCESS", "FAILURE", "UNFINISHED"] as const;
export const AuditFilterFields = z.object({
  actor: Text, action: Text, targetType: Text, targetId: Text, workspaceId: Text, requestId: Text, origin: Text, mcpKeyId: Text,
  phase: z.preprocess((value) => value === "" ? undefined : value, z.enum(AUDIT_PHASES).optional()),
  from: dateFilter("00:00:00"), to: dateFilter("23:59:59.999"),
}).strict();
const validRange = (filter: { from?: string; to?: string }) => !filter.from || !filter.to || Date.parse(filter.from) <= Date.parse(filter.to);
export const AuditExportFilterSchema = AuditFilterFields.refine(validRange, "invalid_date_range");
export const AuditFilterSchema = AuditFilterFields.extend({
  cursor: z.string().max(2048).nullable().optional(),
  limit: z.number().int().min(1).max(100).optional(),
}).refine(validRange, "invalid_date_range");
