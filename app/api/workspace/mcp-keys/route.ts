import { NextResponse } from "next/server";
import { z } from "zod";

import { afterResponse } from "@/src/lib/after-response";
import { requireRole } from "@/src/lib/auth/require-role";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import type { MemberRole } from "@/src/lib/repository";
import { readJson } from "@/src/lib/security/request-body";
import { emailMemberAboutKey } from "@/src/lib/workspace-mcp/key-created-email";
import { listWorkspaceKeys, mintWorkspaceKey, WORKSPACE_KEY_DAYS, WorkspaceKeyError } from "@/src/lib/workspace-mcp/keys";
import { currentWorkspaceKey } from "@/src/lib/workspace-mcp/principal";

export const runtime = "nodejs";

const EVERYONE: readonly MemberRole[] = ["OWNER", "ADMIN", "MEMBER"];
const NewKey = z.object({ label: z.string().trim().min(2).max(60), canWrite: z.boolean(), days: z.literal(WORKSPACE_KEY_DAYS) }).strict();

// Keys are made, listed and ended in the browser only: a key can never make
// another one or extend itself.
function keysNeedTheBrowser(): NextResponse | null {
  return currentWorkspaceKey() ? NextResponse.json({ error: "forbidden" }, { status: 403 }) : null;
}

/** GET /api/workspace/mcp-keys: the caller's keys; an owner or admin sees everybody's. */
export async function GET(request: Request) {
  const guard = await requireRole(request, EVERYONE);
  if (!guard.ok) return guard.error;
  const refused = keysNeedTheBrowser();
  if (refused) return refused;
  const seesAll = guard.role !== "MEMBER";
  return NextResponse.json({
    data: {
      address: new URL("/api/mcp", getServerEnv().appUrl).href,
      days: WORKSPACE_KEY_DAYS,
      seesAll,
      keys: await listWorkspaceKeys({ workspaceId: guard.session.workspaceId, userId: guard.session.userId, everyone: seesAll }),
    },
  });
}

/** POST /api/workspace/mcp-keys: a new key of the caller's own. The key itself is in this answer only. */
export async function POST(request: Request) {
  const guard = await requireRole(request, EVERYONE);
  if (!guard.ok) return guard.error;
  const refused = keysNeedTheBrowser();
  if (refused) return refused;
  const input = NewKey.safeParse(await readJson(request).catch(() => null));
  if (!input.success) return NextResponse.json({ error: "Give the key a name of 2 to 60 characters and choose how long it works." }, { status: 400 });
  try {
    const made = await mintWorkspaceKey({ workspaceId: guard.session.workspaceId, userId: guard.session.userId, ...input.data });
    logger.info("Workspace key made", { workspaceId: guard.session.workspaceId, keyId: made.key.id, canWrite: made.key.canWrite });
    afterResponse("Email about a new workspace key", () => emailMemberAboutKey(guard.session.email, made.key));
    return NextResponse.json({ data: made }, { status: 201, headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof WorkspaceKeyError && error.code === "key_limit") {
      return NextResponse.json({ error: "You already have 10 working keys in this workspace. End one you no longer use first." }, { status: 409 });
    }
    throw error;
  }
}
