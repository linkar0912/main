// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ version: 1 }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), notFound: vi.fn() }));
vi.mock("@/src/components/admin/admin-route-guard", () => ({ AdminRouteGuard: ({ children }: { children: unknown }) => children }));
vi.mock("@/src/lib/admin/accounts-provider", () => ({ getAdminAccountsRepository: () => ({ getAdminWorkspace: async () => ({
  id: "w1", name: "Acme", slug: "acme", status: "ACTIVE", createdAt: "2026-08-31T00:00:00Z", updatedAt: "2026-08-31T00:00:00Z", version: state.version, planKey: "growth", planName: "Growth",
  memberCount: 1, automationCount: 4, liveAutomationCount: 3, instagramConnectionCount: 1, facebookConnectionCount: 0, members: [],
}) }) }));
vi.mock("@/src/lib/admin/workspace-service", () => ({ AdminWorkspaceError: class extends Error {} }));
vi.mock("@/src/lib/admin/plan-service", () => ({ listAdminPlans: async () => [], loadAdminWorkspaceEntitlement: async () => undefined }));
vi.mock("@/src/lib/admin/audit/repository", () => ({ listAdminAuditEvents: async () => ({ items: [], nextCursor: null }) }));
vi.mock("@/src/lib/admin/workspace-sends", () => ({ loadSendProblems: async () => { throw new Error("database is down"); } }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ getWorkspaceOnboarding: async () => null }) }));
const { default: AdminWorkspacePage } = await import("./page");
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** What the browser gets: the guard's child with its data loaded. */
async function load(): Promise<ReactElement> {
  const page = AdminWorkspacePage as unknown as (props: unknown) => Promise<ReactElement<{ children: ReactElement<Record<string, unknown>> }>>;
  const { children } = (await page({ params: Promise.resolve({ workspaceId: "w1" }), searchParams: Promise.resolve({}) })).props;
  return (children.type as (props: Record<string, unknown>) => Promise<ReactElement>)(children.props);
}

it("keeps the outcome of a command on the page after the refresh that follows it", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ data: { paused: 3 } })));
  const { rerender } = render(await load());
  // Sends that can't be read must not look like "no problems".
  expect(screen.getByText("Failed sends could not be checked. Reload the page to try again.")).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: "Actions" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Pause live automations" }));
  const dialog = screen.getByRole("dialog");
  await userEvent.type(within(dialog).getByRole("textbox", { name: /^Reason/ }), "Loop reported");
  await userEvent.click(within(dialog).getByRole("button", { name: "Pause live automations" }));
  await screen.findByText("3 live automations paused.");

  state.version += 1;
  rerender(await load());
  expect(screen.getByRole("status").textContent).toBe("3 live automations paused.");
});
