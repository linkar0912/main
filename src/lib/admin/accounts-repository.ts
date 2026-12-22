import type { PlatformUserStatus, WorkspaceStatus } from "@/src/lib/repository";

export type CursorQuery = {
  limit?: number;
  cursor?: string | null;
  search?: string;
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
  /** Set when a search stopped before covering every record; results may be incomplete. */
  searchLimited?: boolean;
};

export type AdminWorkspaceSummary = {
  id: string;
  name: string;
  slug: string;
  status: WorkspaceStatus;
  createdAt: string;
  updatedAt: string;
  version: number;
  planKey: string;
  planName: string;
  /** Razorpay could not charge the customer the last time. */
  paymentFailed?: boolean;
  /** A paying customer whose custom limits give less than the plan. */
  heldBack?: boolean;
  memberCount: number;
  automationCount: number;
  instagramConnectionCount: number;
  facebookConnectionCount: number;
};

export type AdminWorkspaceDetail = AdminWorkspaceSummary & {
  suspendedAt?: string;
  suspendedReason?: string;
  deletionScheduledAt?: string;
  entitlementVersion?: number;
  liveAutomationCount?: number;
  members?: Array<{ userId?: string; email: string; role: string }>;
  instagramConnections?: Array<{ id: string; igUserId: string; username: string; status: string; connectedAt: string; tokenExpiresAt?: string | null }>;
  facebookConnections?: Array<{ id: string; pageId: string; pageName: string; status: string; connectedAt: string; tokenExpiresAt?: string | null }>;
};

export type AdminUserSummary = {
  id: string;
  email: string;
  status: PlatformUserStatus;
  createdAt: string;
  lastSignInAt: string | null;
  workspaceCount: number;
  /** Supabase Auth ban end, independent of the Linkar access status above. */
  authBannedUntil?: string | null;
};

export type AdminUserDetail = AdminUserSummary & {
  sessionInvalidBefore?: string;
  suspendedAt?: string;
  suspendedReason?: string;
  workspaces?: Array<{ id: string; name: string; status: WorkspaceStatus; role: string }>;
};

export interface AdminAccountsRepository {
  listAdminWorkspaces(query: CursorQuery): Promise<CursorPage<AdminWorkspaceSummary>>;
  getAdminWorkspace(id: string): Promise<AdminWorkspaceDetail | null>;
  listAdminUsers(query: CursorQuery): Promise<CursorPage<AdminUserSummary>>;
  getAdminUser(id: string): Promise<AdminUserDetail | null>;
}

/** Returns the Supabase Auth ban end while it is still in force. */
export function activeBanUntil(user: { banned_until?: string | null }, now = new Date()): string | null {
  const until = user.banned_until ? Date.parse(user.banned_until) : Number.NaN;
  return Number.isFinite(until) && until > now.getTime() ? new Date(until).toISOString() : null;
}

export function boundedAdminLimit(limit?: number): number {
  return Math.min(100, Math.max(1, Math.floor(limit ?? 25)));
}
