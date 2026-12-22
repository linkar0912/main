import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";
import { WorkspacesScreen, WorkspacesUnavailable, type WorkspacesScreenProps } from "@/src/components/auth/workspaces-screen";
import type { AccessDenial } from "@/src/lib/auth/application-access";
import { authPageUrl, sanitizeInvite } from "@/src/lib/auth/auth-redirect";
import { viewInvitation } from "@/src/lib/auth/invitation-view";
import { queryText, type QueryValue } from "@/src/lib/auth/page-params";
import { checkSignedInPerson, safeNextPath } from "@/src/lib/auth/session";
import { PRODUCT_NAME } from "@/src/lib/branding";
import { getServerEnv } from "@/src/lib/env";
import { logger } from "@/src/lib/logger";
import { getRepository } from "@/src/lib/repository-provider";
import { WORKSPACES_PATH } from "@/src/lib/site-routing";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Your workspaces · ${PRODUCT_NAME}`,
  robots: { index: false, follow: false },
};

type WorkspacesPageProps = {
  searchParams: Promise<{ invite?: QueryValue; next?: QueryValue; error?: QueryValue }>;
};

type Loaded = Pick<WorkspacesScreenProps, "email" | "denied" | "workspaces" | "invitation"> | "signed-out" | "unavailable";

async function load(inviteRaw: string): Promise<Loaded> {
  const { person, access, authUnavailable } = await checkSignedInPerson();
  if (!person) return authUnavailable ? "unavailable" : "signed-out";
  const denied = access.denied as Exclude<AccessDenial, "session-ended"> | undefined;
  if (denied === "person-suspended") return { email: person.email, denied, workspaces: [] };
  const repository = getRepository();
  // A seat a manager added for this address before the person had an account.
  await repository.claimSeats(person.userId, person.email);
  const workspaces = await repository.listWorkspaceAccess(person.userId);
  return {
    email: person.email,
    denied,
    workspaces,
    invitation: inviteRaw ? await viewInvitation({ inviteRaw, email: person.email, workspaces, repository }) : null,
  };
}

export default async function WorkspacesPage({ searchParams }: WorkspacesPageProps) {
  const params = await searchParams;
  const invite = sanitizeInvite(queryText(params.invite));
  // This page itself is no place to go on to.
  const requested = safeNextPath(queryText(params.next));
  const next = requested.startsWith(WORKSPACES_PATH) ? safeNextPath(null) : requested;

  const loaded = await load(invite).catch((error: unknown): Loaded => {
    unstable_rethrow(error);
    logger.error("The workspaces page could not be loaded", { error: error instanceof Error ? error.message : String(error) });
    return "unavailable";
  });
  const page = (path: string) => {
    const url = authPageUrl(path, { invite, next }, getServerEnv().appUrl);
    return `${url.pathname}${url.search}`;
  };
  if (loaded === "signed-out") redirect(page("/login"));
  if (loaded === "unavailable") return <WorkspacesUnavailable retry={page(WORKSPACES_PATH)} />;
  return <WorkspacesScreen {...loaded} inviteRaw={invite} next={next} error={queryText(params.error)} />;
}
