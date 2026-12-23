import { NextResponse } from "next/server";
import { WORKSPACE_NAME_MAX } from "@/src/lib/auth/membership";
import { requireManager } from "@/src/lib/auth/require-role";
import { getRepository } from "@/src/lib/repository-provider";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

// PATCH /api/workspace/name { name } - what the switcher, invitations and the
// sidebar call the workspace. Cross-site requests are refused by proxy.ts.
export async function PATCH(request: Request) {
  const guard = await requireManager(request);
  if (!guard.ok) return guard.error;
  const body = await readJson(request).catch(() => null) as { name?: unknown } | null;
  // One line: line breaks and other control characters become spaces.
  const name = typeof body?.name === "string" ? body.name.replace(/[\p{Cc}\s]+/gu, " ").trim() : "";
  if (name.length > WORKSPACE_NAME_MAX || !/[\p{L}\p{N}]/u.test(name)) {
    return NextResponse.json({ error: "invalid_name" }, { status: 400 });
  }
  if (!await getRepository().renameWorkspace(guard.session.workspaceId, name)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ data: { name } });
}
