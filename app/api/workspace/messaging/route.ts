import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepository } from "@/src/lib/repository-provider";
import { getValidatedSession } from "@/src/lib/auth/session";
import { requireManager } from "@/src/lib/auth/require-role";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const timezoneSchema = z.string().trim().min(1).max(64);
const windowSchema = z.object({
  startHour: z.number().int().min(0).max(23),
  endHour: z.number().int().min(0).max(23),
  timezone: timezoneSchema,
});
/** Without hours only the time zone is saved, and quiet hours are off. */
const bodySchema = z.union([windowSchema, z.strictObject({ timezone: timezoneSchema })]);

// GET /api/workspace/messaging - quiet-hours window (null when disabled), and
// the workspace's time zone (null until it chose one).
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const repository = getRepository();
  const [messagingWindow, timezone] = await Promise.all([
    repository.getMessagingWindow(session.workspaceId),
    repository.getSavedTimeZone(session.workspaceId),
  ]);
  return NextResponse.json({ data: messagingWindow, timezone });
}

// PATCH /api/workspace/messaging - set or clear the window (body null clears).
export async function PATCH(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const { session } = guard;

  const repository = getRepository();
  const raw = await readJson(request).catch(() => undefined);
  if (raw === null) {
    await repository.setMessagingWindow(session.workspaceId, null);
    return NextResponse.json({ data: null });
  }

  try {
    const body = bodySchema.parse(raw);
    const messagingWindow = "startHour" in body ? body : null;
    if (messagingWindow && messagingWindow.startHour === messagingWindow.endHour) {
      return NextResponse.json({ error: "Start and end hours cannot be identical" }, { status: 400 });
    }
    // Validate the timezone by round-tripping through Intl. We only respond with
    // a generic message on RangeError to avoid leaking the bad input back to
    // the client (and any cross-site scraper reading the response).
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: body.timezone });
    } catch {
      return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
    }
    await repository.setMessagingWindow(session.workspaceId, messagingWindow, body.timezone);
    return NextResponse.json({ data: messagingWindow, timezone: body.timezone });
  } catch {
    return NextResponse.json({ error: "Invalid window" }, { status: 400 });
  }
}