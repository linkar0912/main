import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { FacebookClient } from "@/src/lib/facebook/client";
import { getRepository } from "@/src/lib/repository-provider";
import { refuseTooManyPictures } from "@/src/lib/security/request-limits";
import { unsealSecret } from "@/src/lib/security/secrets";

export const runtime = "nodejs";

/**
 * The browser keeps a picture's address for an hour, and the word that there
 * is none for ten minutes. Without this, every commenter's picture asked
 * Facebook again each time the Activity tab was opened.
 */
const KEEP_PICTURE = { "Cache-Control": "private, max-age=3600" };
const KEEP_NONE = { "Cache-Control": "private, max-age=600" };

export async function GET(request: Request) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const refused = await refuseTooManyPictures(session.userId);
  if (refused) return refused;

  const params = new URL(request.url).searchParams;
  const pageId = params.get("pageId");
  const profileId = params.get("profileId");
  if (!pageId || !profileId) return NextResponse.json({ error: "Page and profile are required" }, { status: 400 });
  // profileId is interpolated into a Graph API path; only a numeric Facebook
  // id may reach it (no "../", query strings, or other Graph edges).
  if (!/^\d{1,32}$/.test(profileId)) return NextResponse.json({ error: "Invalid profile" }, { status: 400 });

  const env = getServerEnv();
  if (!env.facebookTokenEncryptionKey) return new Response(null, { status: 404 });
  const page = (await getRepository().listFacebookPages(session.workspaceId))
    .find((item) => item.pageId === pageId && item.status === "CONNECTED");
  if (!page) return new Response(null, { status: 404 });

  try {
    const pictureUrl = await new FacebookClient({
      apiVersion: env.facebookApiVersion,
      appSecret: env.facebookAppSecret,
    }).getProfilePictureUrl({
      pageId: page.pageId,
      accessToken: unsealSecret(page.accessTokenEncrypted, env.facebookTokenEncryptionKey),
    }, profileId);
    if (!pictureUrl) return new Response(null, { status: 404, headers: KEEP_NONE });
    return NextResponse.redirect(pictureUrl, { status: 307, headers: KEEP_PICTURE });
  } catch {
    return new Response(null, { status: 404 });
  }
}
