import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { appendAdminAuditEvent } from "./audit";
import { recordAuditOutcome } from "./audit-outcome";
import { assertKeyMayChange } from "./mcp/confirmation";
import type { AdminWriteContext } from "./request-guard";

export function adminJson(body: unknown, init: ResponseInit = {}): NextResponse {
  const response = NextResponse.json(body, init);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export function adminRouteError(error: unknown, fallback = "admin_operation_failed"): NextResponse {
  if (
    typeof error === "object" && error !== null &&
    "status" in error && typeof error.status === "number" &&
    "code" in error && typeof error.code === "string"
  ) {
    // Only a sentence written for the operator (AdminWorkspaceError's
    // publicMessage) goes out; an error's own message stays private.
    const message = "publicMessage" in error && typeof error.publicMessage === "string" && error.publicMessage.trim()
      ? error.publicMessage.trim()
      : undefined;
    const repeat = "repeat" in error ? { repeat: error.repeat } : {};
    return adminJson({ error: error.code, ...(message ? { message } : {}), ...repeat }, { status: error.status });
  }
  if (error instanceof SyntaxError || error instanceof ZodError) {
    return adminJson({ error: "invalid_request" }, { status: 422 });
  }
  return adminJson({ error: fallback }, { status: 500 });
}

function auditInput(context: AdminWriteContext, phase: "ATTEMPT" | "SUCCESS" | "FAILURE", data: {
  before?: unknown;
  after?: unknown;
  errorCode?: string;
}) {
  return {
    requestId: context.requestId,
    phase,
    actorUserId: context.owner.userId,
    actorEmail: context.owner.email,
    sessionId: context.owner.sessionId,
    action: context.action,
    targetType: context.targetType,
    targetId: context.targetId,
    workspaceId: context.workspaceId,
    reason: context.reason,
    before: data.before,
    after: data.after,
    errorCode: data.errorCode,
    ipHash: context.ipHash,
    userAgent: context.userAgent,
    origin: context.origin,
  };
}

const NOT_LOGGED = "This was done, but the result could not be written to the audit log. Don't do it again: open the record to see the change. Service health lists the gap.";

export type AuditedMutationOptions<T> = {
  before?: unknown;
  summarize?: (result: T) => unknown;
  allowReplay?: boolean;
  /** For a change that makes the record itself: its id, and its workspace, are known only afterwards. */
  created?: (result: T) => { targetId: string; workspaceId?: string };
};

export async function runAuditedAdminMutation<T>(
  context: AdminWriteContext,
  operation: () => Promise<T>,
  options: AuditedMutationOptions<T> = {},
): Promise<T> {
  if (options.allowReplay) await appendAdminAuditEvent(auditInput(context, "ATTEMPT", { before: options.before }), { allowReplay: true });
  else await appendAdminAuditEvent(auditInput(context, "ATTEMPT", { before: options.before }));
  let result: T;
  try {
    await assertKeyMayChange(context);
    result = await operation();
  } catch (error) {
    await recordAuditOutcome(auditInput(context, "FAILURE", {
      before: options.before,
      errorCode: typeof error === "object" && error !== null && "code" in error
        && typeof error.code === "string" && /^[a-zA-Z][a-zA-Z0-9_]{1,79}$/.test(error.code)
        ? error.code : "operation_failed",
    }));
    throw error;
  }
  // The change is made. Whatever goes wrong from here is about the log only,
  // and the answer has to say so.
  const logged = await recordAuditOutcome({
    ...auditInput(context, "SUCCESS", { before: options.before, after: await summary(result, options) }),
    ...options.created?.(result),
  });
  if (!logged) throw Object.assign(new Error("change_not_logged"), { status: 500, code: "change_not_logged", publicMessage: NOT_LOGGED });
  return result;
}

/** `summarize` may read the changed record back; the change stands even when that read fails. */
async function summary<T>(result: T, options: AuditedMutationOptions<T>): Promise<unknown> {
  if (!options.summarize) return result;
  try {
    return await options.summarize(result) ?? result;
  } catch {
    return { summary: "unavailable" };
  }
}
