import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getRepository } from "@/src/lib/repository-provider";

export const runtime = "nodejs";

const MAX_CHATS = 20;

// GET /api/inbox/assigned - the chats a teammate gave to whoever asks, that
// they have not opened yet. The inbox marks one as seen when it is opened.
export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const repository = getRepository();
  const notices = await repository.listAssignmentNotices(session.workspaceId, session.userId, MAX_CHATS);
  const members = notices.some((notice) => notice.byUserId) ? await repository.listMembers(session.workspaceId) : [];
  return NextResponse.json({ data: notices.map(({ contactId, username, byUserId, reason, createdAt }) => ({
    contactId, username, by: members.find((member) => member.userId && member.userId === byUserId)?.email, reason, createdAt,
  })) });
}
