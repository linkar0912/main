import { getRepository } from "@/src/lib/repository-provider";
import type { ApplicationAccessState, AutomationRepository, PlatformUserControlState } from "@/src/lib/repository";
import { sessionHasEnded, sessionTimes, type SessionTimes } from "./session-cutoff";

/** The person a verified Supabase session belongs to. */
export type SignedInPerson = SessionTimes & {
  userId: string;
  email: string;
};

/** Why someone with a valid Supabase session cannot open the app. */
export type AccessDenial =
  /** Signed out everywhere since this session began, so they sign in again. */
  | "session-ended"
  | "person-suspended"
  | "workspace-suspended"
  /** Closed by its owner, or being deleted. */
  | "workspace-closing"
  /** Their email's seat belongs to an older sign-in account. */
  | "other-account"
  | "no-workspace";

export type ApplicationAccess =
  | { workspaceId: string; email: string; denied?: undefined }
  | { denied: AccessDenial };

type AccessRepository = Pick<
  AutomationRepository,
  "getSessionAccessSnapshot" | "findWorkspaceIdByMemberEmail" | "bindMemberUserId" | "getApplicationAccessState" | "getPlatformUserControlState"
>;

export function personFromClaims(claims: Record<string, unknown>): SignedInPerson {
  return { userId: String(claims.sub), email: String(claims.email), ...sessionTimes(claims) };
}

function personDenial(person: SessionTimes, control: PlatformUserControlState): AccessDenial | null {
  if (control.status !== "ACTIVE") return "person-suspended";
  return sessionHasEnded(person, control) ? "session-ended" : null;
}

function accessDenial(person: SessionTimes, access: ApplicationAccessState): AccessDenial | null {
  const denied = personDenial(person, { ...access, status: access.userStatus });
  if (denied) return denied;
  if (access.workspaceStatus === "SUSPENDED") return "workspace-suspended";
  return access.workspaceStatus === "ACTIVE" ? null : "workspace-closing";
}

/**
 * Which workspace a signed-in person opens, or why they cannot open any.
 * `workspaceChoice` (workspace-choice.ts) counts only when they are a member
 * there and it is open.
 */
export async function resolveApplicationAccess(
  person: SignedInPerson,
  options: { workspaceChoice?: string | null; repository?: AccessRepository } = {},
): Promise<ApplicationAccess> {
  const repository = options.repository ?? getRepository();
  // Fast path: one snapshot call (membership + workspace status + platform
  // control flags, two queries in parallel) covers users with a bound member
  // row - which is every request after first login.
  const snapshot = await repository.getSessionAccessSnapshot(person.userId, options.workspaceChoice ?? null);
  if (snapshot) {
    const denied = accessDenial(person, snapshot);
    return denied ? { denied } : { workspaceId: snapshot.workspaceId, email: snapshot.email.toLowerCase() };
  }

  const denied = personDenial(person, await repository.getPlatformUserControlState(person.userId));
  if (denied) return { denied };
  // Backfill path: a member row that predates userId binding. Claim it once,
  // then the fast path serves every later request.
  const email = person.email.trim().toLowerCase();
  const workspaceId = await repository.findWorkspaceIdByMemberEmail(email);
  if (!workspaceId) return { denied: "no-workspace" };
  if (!await repository.bindMemberUserId(workspaceId, email, person.userId)) return { denied: "other-account" };
  const access = await repository.getApplicationAccessState(person.userId, workspaceId);
  if (!access) return { denied: "no-workspace" };
  const closed = accessDenial(person, access);
  return closed ? { denied: closed } : { workspaceId, email };
}
