import "server-only";

import { createSupabaseAdminClient } from "@/src/lib/supabase/admin";
import { getServerEnv } from "@/src/lib/env";
import { bestOfPlans, customRestrictions, parseCustomExtras } from "@/src/lib/entitlements/effective";
import { parseStoredOverrides, type PlanEntitlements } from "@/src/lib/entitlements/types";
import { prisma } from "@/src/lib/prisma";
import type { PlatformUserStatus, WorkspaceStatus } from "@/src/lib/repository";
import {
  activeBanUntil,
  boundedAdminLimit,
  type AdminAccountsRepository,
  type AdminUserSummary,
  type AdminWorkspaceSummary,
} from "./accounts-repository";
import { searchStoredAccounts, type AuthAccount } from "./account-search";
import { AdminCursorError, decodeAdminCursor, encodeAdminCursor } from "./cursor";
import { readAdminUserId } from "./ids";

const withPlans = { include: { plan: true, grantPlan: true } } as const;

/** The plan's name as the customer sees it, and what the owner should know about their payments. */
function planInList(record: { entitlement: { plan: PlanEntitlements; grantPlan: PlanEntitlements | null; overrides: unknown; overrideFloors: unknown } | null; billingSubscription?: { status: string } | null }) {
  const { entitlement } = record;
  if (!entitlement) return { planKey: "unassigned", planName: "Unassigned" };
  const plan = bestOfPlans(entitlement.plan, [entitlement.grantPlan]);
  const status = record.billingSubscription?.status ?? "";
  const custom = parseStoredOverrides(entitlement.overrides).data ?? {};
  return {
    planKey: plan.key,
    planName: plan.name,
    ...(["PENDING", "HALTED"].includes(status) ? { paymentFailed: true } : {}),
    ...(status === "ACTIVE" && customRestrictions(plan, custom, parseCustomExtras(entitlement.overrideFloors)).length ? { heldBack: true } : {}),
  };
}

function workspaceSummary(record: {
  id: string;
  name: string;
  slug: string;
  status: WorkspaceStatus;
  createdAt: Date;
  updatedAt: Date;
  version: number;
  entitlement: Parameters<typeof planInList>[0]["entitlement"];
  billingSubscription?: { status: string } | null;
  _count: { members: number; automations: number; connections: number; facebookPages: number };
}): AdminWorkspaceSummary {
  return {
    id: record.id,
    name: record.name,
    slug: record.slug,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    version: record.version,
    ...planInList(record),
    memberCount: record._count.members,
    automationCount: record._count.automations,
    instagramConnectionCount: record._count.connections,
    facebookConnectionCount: record._count.facebookPages,
  };
}

function authCreatedAt(user: AuthAccount): string {
  return new Date(user.created_at).toISOString();
}

// Where the database cannot be searched (account-search.ts), a search reads Auth
// one page at a time and stops after this many pages, so a large identity table
// cannot turn one admin page view into a full scan.
const SEARCH_PAGE_SIZE = 1_000;
const MAX_SEARCH_PAGES = 5;
const MEMBER_SEARCH_LIMIT = 50;
// The unfiltered listing pages through Auth by page number. The signed cursor
// carries the page in its id slot; the timestamp slot is fixed and unused.
const PAGE_CURSOR_EPOCH = new Date(0).toISOString();

export function createPrismaAdminAccountsRepository(
  client = prisma,
  authAdmin = createSupabaseAdminClient(),
  cursorSecret = getServerEnv().authSessionSecret,
): AdminAccountsRepository {
  async function pageAuthUsers(limit: number, cursorValue: string | null | undefined) {
    let page = 1;
    if (cursorValue) {
      const match = /^page:(\d{1,6})$/.exec(decodeAdminCursor(cursorValue, cursorSecret).id);
      if (!match) throw new AdminCursorError();
      page = Number(match[1]);
    }
    const result = await authAdmin.auth.admin.listUsers({ page, perPage: limit });
    if (result.error) throw result.error;
    const hasMore = result.data.nextPage ? result.data.nextPage > page : result.data.users.length === limit;
    return {
      users: result.data.users.filter((user) => user.email),
      nextCursor: hasMore ? encodeAdminCursor({ id: `page:${page + 1}`, createdAt: PAGE_CURSOR_EPOCH }, cursorSecret) : null,
      searchLimited: false,
    };
  }

  async function authUserWithId(id: string) {
    const result = await authAdmin.auth.admin.getUserById(id);
    if (result.error && result.error.status !== 404) throw result.error;
    return { users: result.data.user?.email ? [result.data.user] : [], nextCursor: null, searchLimited: false };
  }

  async function searchAuthUsers(search: string, limit: number, cursorValue: string | null | undefined) {
    const cursor = cursorValue ? decodeAdminCursor(cursorValue, cursorSecret) : null;
    const stored = await searchStoredAccounts(client, { text: search, limit: limit + 1, after: cursor });
    if (stored) return searchPage(stored, limit, false);
    const found = new Map<string, AuthAccount>();
    let exhausted = false;
    for (let page = 1; page <= MAX_SEARCH_PAGES; page += 1) {
      const result = await authAdmin.auth.admin.listUsers({ page, perPage: SEARCH_PAGE_SIZE });
      if (result.error) throw result.error;
      for (const user of result.data.users) {
        if (user.email?.toLowerCase().includes(search)) found.set(user.id, user);
      }
      if (result.data.users.length < SEARCH_PAGE_SIZE) {
        exhausted = true;
        break;
      }
    }
    if (!exhausted) {
      // Identities beyond the scanned pages are still found when they belong
      // to a workspace, through Linkar's own membership emails.
      const members = await client.workspaceMember.findMany({
        where: { userId: { not: null }, email: { contains: search, mode: "insensitive" } },
        select: { userId: true },
        distinct: ["userId"],
        take: MEMBER_SEARCH_LIMIT,
      });
      const missing = members.flatMap((member) => member.userId && !found.has(member.userId) ? [member.userId] : []);
      const lookups = await Promise.all(missing.map((userId) => authAdmin.auth.admin.getUserById(userId)));
      for (const lookup of lookups) {
        if (!lookup.error && lookup.data.user?.email) found.set(lookup.data.user.id, lookup.data.user);
      }
    }
    const filtered = [...found.values()]
      .filter((user) => !cursor || authCreatedAt(user) < cursor.createdAt || (authCreatedAt(user) === cursor.createdAt && user.id > cursor.id))
      .sort((a, b) => authCreatedAt(b).localeCompare(authCreatedAt(a)) || a.id.localeCompare(b.id));
    return searchPage(filtered, limit, !exhausted);
  }

  function searchPage(found: AuthAccount[], limit: number, searchLimited: boolean) {
    const users = found.slice(0, limit);
    const last = users.at(-1);
    return {
      users,
      nextCursor: found.length > limit && last ? encodeAdminCursor({ id: last.id, createdAt: authCreatedAt(last) }, cursorSecret) : null,
      searchLimited,
    };
  }

  return {
    async listAdminWorkspaces(query) {
      const limit = boundedAdminLimit(query.limit);
      const cursor = query.cursor ? decodeAdminCursor(query.cursor, cursorSecret) : null;
      const search = query.search?.trim();
      const records = await client.workspace.findMany({
        where: {
          AND: [
            ...(search ? [{ OR: [
              { name: { contains: search, mode: "insensitive" as const } },
              { slug: { contains: search, mode: "insensitive" as const } },
              { id: { contains: search, mode: "insensitive" as const } },
              // From a payment in the Razorpay dashboard to the customer.
              { billingSubscription: { is: { providerSubscriptionId: search } } },
              { billingCheckoutAttempts: { some: { providerSubscriptionId: search } } },
            ] }] : []),
            ...(cursor ? [{ OR: [
              { createdAt: { lt: new Date(cursor.createdAt) } },
              { createdAt: new Date(cursor.createdAt), id: { gt: cursor.id } },
            ] }] : []),
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit + 1,
        include: {
          entitlement: withPlans,
          billingSubscription: { select: { status: true } },
          _count: { select: { members: true, automations: true, connections: true, facebookPages: true } },
        },
      });
      const hasMore = records.length > limit;
      const items = records.slice(0, limit).map((record) => workspaceSummary({ ...record, status: record.status as WorkspaceStatus }));
      const last = items.at(-1);
      return { items, nextCursor: hasMore && last ? encodeAdminCursor({ id: last.id, createdAt: last.createdAt }, cursorSecret) : null };
    },

    async getAdminWorkspace(id) {
      const record = await client.workspace.findUnique({
        where: { id },
        include: {
          entitlement: withPlans,
          members: { orderBy: [{ role: "asc" }, { email: "asc" }], select: { userId: true, email: true, role: true } },
          connections: { orderBy: { connectedAt: "desc" }, select: { id: true, igUserId: true, username: true, status: true, connectedAt: true, tokenExpiresAt: true } },
          facebookPages: { orderBy: { connectedAt: "desc" }, select: { id: true, pageId: true, pageName: true, status: true, connectedAt: true, tokenExpiresAt: true } },
          _count: { select: { members: true, automations: true, connections: true, facebookPages: true } },
        },
      });
      if (!record) return null;
      const liveAutomationCount = await client.automation.count({ where: { workspaceId: id, status: "ACTIVE" } });
      return {
        ...workspaceSummary({ ...record, status: record.status as WorkspaceStatus }),
        suspendedAt: record.suspendedAt?.toISOString(),
        suspendedReason: record.suspendedReason ?? undefined,
        deletionScheduledAt: record.deletionScheduledAt?.toISOString(),
        entitlementVersion: record.entitlement?.version,
        liveAutomationCount,
        members: record.members.map((member) => ({ userId: member.userId ?? undefined, email: member.email, role: member.role })),
        instagramConnections: record.connections.map((connection) => ({ ...connection, status: String(connection.status), connectedAt: connection.connectedAt.toISOString(), tokenExpiresAt: connection.tokenExpiresAt?.toISOString() ?? null })),
        facebookConnections: record.facebookPages.map((connection) => ({ ...connection, status: String(connection.status), connectedAt: connection.connectedAt.toISOString(), tokenExpiresAt: connection.tokenExpiresAt?.toISOString() ?? null })),
      };
    },

    async listAdminUsers(query) {
      const limit = boundedAdminLimit(query.limit);
      const search = query.search?.trim().toLowerCase();
      const id = search ? readAdminUserId(search) : null;
      const { users: selected, nextCursor, searchLimited } = !search
        ? await pageAuthUsers(limit, query.cursor)
        : id ? await authUserWithId(id) : await searchAuthUsers(search, limit, query.cursor);
      const ids = selected.map((user) => user.id);
      const [controls, memberships] = await Promise.all([
        client.platformUserControl.findMany({ where: { userId: { in: ids } }, select: { userId: true, status: true } }),
        client.workspaceMember.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _count: { _all: true } }),
      ]);
      const statusById = new Map(controls.map((control) => [control.userId, control.status as PlatformUserStatus]));
      const countById = new Map(memberships.flatMap((membership) => membership.userId ? [[membership.userId, membership._count._all] as const] : []));
      const items: AdminUserSummary[] = selected.map((user) => ({
        id: user.id,
        email: user.email!,
        status: statusById.get(user.id) ?? "ACTIVE",
        createdAt: authCreatedAt(user),
        lastSignInAt: user.last_sign_in_at ? new Date(user.last_sign_in_at).toISOString() : null,
        workspaceCount: countById.get(user.id) ?? 0,
        authBannedUntil: activeBanUntil(user),
      }));
      return { items, nextCursor, ...(searchLimited ? { searchLimited } : {}) };
    },

    async getAdminUser(id) {
      const result = await authAdmin.auth.admin.getUserById(id);
      if (result.error && result.error.status !== 404) throw Object.assign(new Error("auth_provider_unavailable"), { status: 502, code: "auth_provider_unavailable" });
      const email = result.data.user?.email;
      if (result.error || !email) return null;
      const [control, memberships] = await Promise.all([
        client.platformUserControl.findUnique({ where: { userId: id } }),
        client.workspaceMember.findMany({
          where: { userId: id },
          include: { workspace: { select: { id: true, name: true, status: true } } },
          orderBy: { workspaceId: "asc" },
        }),
      ]);
      const user = result.data.user;
      return {
        id: user.id,
        email,
        status: (control?.status as PlatformUserStatus | undefined) ?? "ACTIVE",
        authBannedUntil: activeBanUntil(user),
        createdAt: authCreatedAt(user),
        lastSignInAt: user.last_sign_in_at ? new Date(user.last_sign_in_at).toISOString() : null,
        workspaceCount: memberships.length,
        sessionInvalidBefore: control?.sessionInvalidBefore?.toISOString(),
        suspendedAt: control?.suspendedAt?.toISOString(),
        suspendedReason: control?.suspendedReason ?? undefined,
        workspaces: memberships.map((membership) => ({
          id: membership.workspace.id,
          name: membership.workspace.name,
          status: membership.workspace.status as WorkspaceStatus,
          role: membership.role,
        })),
      };
    },
  };
}
