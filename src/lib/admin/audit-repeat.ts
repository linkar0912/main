import { formatDateParts } from "@/src/lib/format-date";
import { prisma } from "@/src/lib/prisma";

export type AdminRepeat = {
  /** What became of the first request. UNFINISHED: no result ever reached the audit log. */
  first: "DONE" | "FAILED" | "UNFINISHED";
  at: string;
  errorCode?: string;
  /** The result as the audit log keeps it. */
  result?: unknown;
};

function sentence(repeat: AdminRepeat): string {
  const when = formatDateParts(repeat.at, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });
  if (repeat.first === "DONE") return `This is a repeat. The first request, from ${when}, went through, and nothing was done again. To do it once more, use a new idempotency key.`;
  if (repeat.first === "FAILED") return `This is a repeat of a request from ${when} that failed${repeat.errorCode ? ` (${repeat.errorCode})` : ""}. Nothing was done now. To try again, use a new idempotency key.`;
  return `This is a repeat of a request from ${when}. That one is still running, or its result never reached the audit log. Nothing was done now. Look at the record to see whether the change was made before you use a new idempotency key.`;
}

/** The answer to a request whose idempotency key was used before: nothing runs again, and it says how the first one ended. */
export async function operationAlreadyRequested(requestId: string): Promise<Error> {
  const refusal = Object.assign(new Error("operation_already_requested"), { status: 409, code: "operation_already_requested" });
  try {
    const events = await prisma.adminAuditEvent.findMany({ where: { requestId }, orderBy: { createdAt: "asc" }, select: { phase: true, createdAt: true, errorCode: true, after: true } });
    if (!events.length) return refusal;
    const done = events.find((event) => event.phase === "SUCCESS");
    const failed = events.find((event) => event.phase === "FAILURE");
    const repeat: AdminRepeat = {
      first: done ? "DONE" : failed ? "FAILED" : "UNFINISHED",
      at: events[0].createdAt.toISOString(),
      ...(failed?.errorCode && !done ? { errorCode: failed.errorCode } : {}),
      ...(done?.after ? { result: done.after } : {}),
    };
    return Object.assign(refusal, { publicMessage: sentence(repeat), repeat });
  } catch {
    return refusal;
  }
}
