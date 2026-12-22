import { getServerEnv } from "@/src/lib/env";
import { answerDataDeletionCallback } from "@/src/lib/meta/deletion-callback";
import { getRepository } from "@/src/lib/repository-provider";

export const runtime = "nodejs";

export async function GET() {
  return Response.json({ status: "ok", message: "Linkar data deletion callback is available" });
}

export async function POST(request: Request) {
  const env = getServerEnv();
  if (!env.metaAppSecret) return new Response("Meta app secret is not configured", { status: 503 });
  return answerDataDeletionCallback(request, {
    provider: "INSTAGRAM", appSecret: env.metaAppSecret, appUrl: env.appUrl, repository: getRepository(),
  });
}
