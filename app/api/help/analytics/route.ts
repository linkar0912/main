import { z } from "zod";
import { LoginRateLimitStore } from "@/src/lib/auth/rate-limit";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { normalizeHelpQuery } from "@/src/lib/help-search";
import { getRepository } from "@/src/lib/repository-provider";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const payloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("search"),
    query: z.string().trim().min(1).max(120),
    resultCount: z.number().int().min(0).max(10_000),
  }),
  z.object({
    kind: z.literal("feedback"),
    articleKey: z.string().trim().min(1).max(160),
    helpful: z.boolean(),
  }),
]);

// Per workspace: more searches and thumbs than a team gives in an hour.
let noteLimiter: LoginRateLimitStore | undefined;

export async function POST(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return Response.json({ error: "unauthorized" }, { status: 401 });

  const body = await readJson(request).catch(() => null);
  const parsed = payloadSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "invalid help analytics payload" }, { status: 400 });

  noteLimiter ??= new LoginRateLimitStore(getServerEnv().redisUrl, 60, 60 * 60 * 1_000, "help-notes");
  if (!await noteLimiter.consume(session.workspaceId)) return Response.json({ error: "rate_limited" }, { status: 429 });

  const repository = getRepository();
  const createdAt = new Date().toISOString();
  if (parsed.data.kind === "search") {
    await repository.recordHelpSearch(session.workspaceId, {
      query: normalizeHelpQuery(parsed.data.query),
      resultCount: parsed.data.resultCount,
      createdAt,
    });
  } else {
    await repository.recordHelpFeedback(session.workspaceId, {
      articleKey: parsed.data.articleKey,
      helpful: parsed.data.helpful,
      createdAt,
    });
  }

  return Response.json({ data: { recorded: true } }, { status: 201 });
}
