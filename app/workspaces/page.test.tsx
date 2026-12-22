// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";
import { hashToken } from "@/src/lib/auth/tokens";

const HOUR = 3_600_000;
const mocks = vi.hoisted(() => ({ check: vi.fn(), redirect: vi.fn() }));
let repository = createMemoryRepository();

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({ publicSiteUrl: "https://linkar.in", appUrl: "https://app.linkar.in", supportEmail: "help@example.com" }),
}));
vi.mock("@/src/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/src/lib/auth/session")>()),
  checkSignedInPerson: mocks.check,
}));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    mocks.redirect(path);
    throw new Error("NEXT_REDIRECT");
  },
  usePathname: () => "/workspaces",
  unstable_rethrow: () => {},
}));

const { default: WorkspacesPage } = await import("./page");

const signedInAs = (userId: string, email: string, denied?: string) => mocks.check.mockResolvedValue({
  person: { userId, email, issuedAt: null, signedInAt: null },
  access: denied ? { denied } : { workspaceId: "ws_own", email },
  authUnavailable: false,
});
const open = async (params: Record<string, string> = {}) => render(await WorkspacesPage({ searchParams: Promise.resolve(params) }));
const invite = (email: string, expiresInMs = HOUR) => repository.createInvitation({
  workspaceId: "ws_team", email, role: "ADMIN", tokenHash: hashToken("raw-token"), invitedByUserId: "user-founder",
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
});
const row = (name: string) => screen.getByText(name).closest("li")!;
const field = (form: HTMLFormElement | null, name: string) => form?.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value;

beforeEach(async () => {
  mocks.check.mockReset();
  mocks.redirect.mockReset();
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  })));
  vi.stubGlobal("IntersectionObserver", undefined);
  repository = createMemoryRepository();
  await repository.ensureWorkspace("ws_team", "founder@example.com", "user-founder");
  await repository.renameWorkspace("ws_team", "Priya's bakery");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the workspaces page", () => {
  it("lists every workspace of the person and opens the one they press", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await repository.addMember("ws_team", "sam@example.com", "MEMBER", "user-sam");
    signedInAs("user-sam", "sam@example.com");
    await open({ next: "/automations" });

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your workspaces");
    const form = within(row("Priya's bakery")).getByRole("button", { name: "Open" }).closest("form");
    expect(form?.getAttribute("action")).toBe("/api/workspace/choice");
    expect([field(form, "workspaceId"), field(form, "next")]).toEqual(["ws_team", "/automations"]);
    expect(row("Priya's bakery").textContent).toContain("Member");
    // They have one of their own already.
    expect(screen.queryByRole("button", { name: "Start your own workspace" })).toBeNull();
    expect(screen.getByText("Signed in as sam@example.com")).toBeTruthy();
  });

  it("asks before joining a team, and names it", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await invite("sam@example.com");
    signedInAs("user-sam", "sam@example.com");
    await open({ invite: "raw-token", next: "/automations" });

    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Join Priya's bakery");
    expect(document.body.textContent).toContain("founder@example.com invited you to work in this workspace as an admin.");
    const form = screen.getByRole("button", { name: "Join workspace" }).closest("form");
    expect(form?.getAttribute("action")).toBe("/api/team/invitations/accept");
    expect([field(form, "invite"), field(form, "next")]).toEqual(["raw-token", "/automations"]);
    expect(await repository.listMembers("ws_team")).toHaveLength(1);
  });

  it("says an invitation has expired and offers a workspace of their own", async () => {
    await invite("sam@example.com", -HOUR);
    signedInAs("user-sam", "sam@example.com", "no-workspace");
    await open({ invite: "raw-token" });

    expect(screen.getByRole("status").textContent).toBe("Your invitation to Priya's bakery has expired. Ask your team for a new link.");
    expect(screen.getByRole("button", { name: "Start your own workspace" }).closest("form")?.getAttribute("action")).toBe("/api/workspace/start");
    expect(screen.queryByRole("button", { name: "Join workspace" })).toBeNull();
  });

  it("does not say whose invitation it is when it was sent to someone else, and helps switch accounts", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    await invite("work@example.com");
    signedInAs("user-sam", "sam@example.com");
    await open({ invite: "raw-token" });

    expect(screen.getByRole("status").textContent).toContain("sent to a different email address");
    expect(document.body.textContent).not.toContain("Priya's bakery");
    expect(document.body.textContent).not.toContain("work@example.com");
    const form = screen.getByRole("button", { name: "Sign in with another account" }).closest("form");
    expect([form?.getAttribute("action"), field(form, "invite")]).toEqual(["/api/auth/logout", "raw-token"]);
  });

  it("says when an invitation was withdrawn, and when it was used", async () => {
    await repository.ensureWorkspace("ws_own", "sam@example.com", "user-sam");
    signedInAs("user-sam", "sam@example.com");
    const { id } = await invite("sam@example.com");
    await repository.revokeInvitation("ws_team", id);
    await open({ invite: "raw-token" });
    expect(screen.getByRole("status").textContent).toContain("no longer works");
    cleanup();

    const again = await invite("sam@example.com");
    await repository.acceptInvitation(again.id, new Date().toISOString(), "user-sam");
    await open({ invite: "raw-token" });
    expect(screen.getByRole("status").textContent).toBe("You are already in Priya's bakery. Open it below.");
  });

  it("gives a suspended person the support address and a way out, not their workspaces", async () => {
    signedInAs("user-founder", "founder@example.com", "person-suspended");
    await open();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your account is suspended");
    expect(screen.getByRole("link", { name: "help@example.com" }).getAttribute("href")).toBe("mailto:help@example.com");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("Priya's bakery");
    expect(screen.queryByRole("button", { name: "Start your own workspace" })).toBeNull();
  });

  it("explains a suspended workspace and does not offer to open it", async () => {
    await repository.setWorkspaceLifecycle("ws_team", { status: "SUSPENDED", reason: "test", actorUserId: "admin", at: new Date().toISOString() });
    signedInAs("user-founder", "founder@example.com", "workspace-suspended");
    await open({ next: "/dashboard" });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your workspace is suspended");
    expect(screen.getByRole("link", { name: "help@example.com" })).toBeTruthy();
    expect(row("Priya's bakery").textContent).toContain("Suspended");
    expect(screen.queryByRole("button", { name: "Open" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Back to Linkar" })).toBeNull();
  });

  describe("a closed workspace", () => {
    const DAY = 24 * HOUR;
    const close = (daysLeft: number, workspaceId = "ws_team", ownerUserId = "user-founder") => repository.closeWorkspace({
      workspaceId, ownerUserId, at: new Date().toISOString(), deleteAt: new Date(Date.now() + daysLeft * DAY).toISOString(),
    });
    const dayMonth = (daysLeft: number) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "long", timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + daysLeft * DAY));

    it("can be reopened by its owner until its day, who can also start a new one", async () => {
      await close(5);
      signedInAs("user-founder", "founder@example.com", "workspace-closing");
      await open();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your workspace is closed");
      expect(document.body.textContent).toContain(`Its automations have stopped, and its data is deleted on ${dayMonth(5)}. Until then you can reopen it and connect your accounts again.`);
      expect(row("Priya's bakery").textContent).toContain(`Owner · Closed, deleted on ${dayMonth(5)}`);
      const form = within(row("Priya's bakery")).getByRole("button", { name: "Reopen" }).closest("form");
      expect([form?.getAttribute("action"), field(form, "workspaceId")]).toEqual(["/api/workspace/reopen", "ws_team"]);
      expect(screen.getByRole("button", { name: "Start your own workspace" })).toBeTruthy();
    });

    it("sends the rest of the team to its owner", async () => {
      await repository.addMember("ws_team", "sam@example.com", "ADMIN", "user-sam");
      await close(5);
      signedInAs("user-sam", "sam@example.com", "workspace-closing");
      await open();
      expect(document.body.textContent).toContain(`Its owner closed it, and its data is deleted on ${dayMonth(5)}. Until then only the owner can reopen it.`);
      expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
    });

    it("says that its data is going once the day has come", async () => {
      await close(-1);
      signedInAs("user-founder", "founder@example.com", "workspace-closing");
      await open({ error: "not-reopened" });
      expect(screen.getByRole("alert").textContent).toBe("This workspace can no longer be reopened, because its data is being deleted.");
      expect(document.body.textContent).toContain("Its automations have stopped and its data is being deleted.");
      expect(row("Priya's bakery").textContent).toContain("Owner · Being deleted");
      expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
    });

    it("stands in the list beside the ones that are open", async () => {
      await repository.ensureWorkspace("ws_own", "founder@example.com", "user-founder");
      await close(5);
      signedInAs("user-founder", "founder@example.com");
      await open();
      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your workspaces");
      expect(within(row("Priya's bakery")).getByRole("button", { name: "Reopen" })).toBeTruthy();
      expect(within(row("founder@example.com")).getByRole("button", { name: "Open" })).toBeTruthy();
    });
  });

  it.each([
    [{ error: "constructor" }],
    [{ error: ["full", "full"], next: ["/automations", "/x"], invite: ["a", "b"] }],
  ])("opens with an address nobody at Linkar wrote (%o)", async (params) => {
    signedInAs("user-founder", "founder@example.com");
    await open(params as Record<string, string>);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Your workspaces");
  });

  it("finds a place a manager added for the address before the person had an account", async () => {
    await repository.addMember("ws_team", "sam@example.com", "MEMBER");
    signedInAs("user-sam", "sam@example.com", "no-workspace");
    await open();
    expect(within(row("Priya's bakery")).getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("asks someone who is not signed in to sign in, and brings them back", async () => {
    mocks.check.mockResolvedValue({ person: null, authUnavailable: false });
    await expect(WorkspacesPage({ searchParams: Promise.resolve({ invite: "raw-token", next: "/automations" }) })).rejects.toThrow("NEXT_REDIRECT");
    expect(mocks.redirect).toHaveBeenCalledWith("/login?invite=raw-token&next=%2Fautomations");
  });

  it.each([
    ["Supabase could not answer", () => mocks.check.mockResolvedValue({ person: null, authUnavailable: true })],
    ["the database fails", () => mocks.check.mockRejectedValue(new Error("db down"))],
  ])("does not call anyone signed out when %s", async (_why, fail) => {
    fail();
    await open({ next: "/automations" });
    expect(document.body.textContent).toContain("you have not been signed out");
    expect(screen.getByRole("link", { name: "Try again" }).getAttribute("href")).toBe("/workspaces?next=%2Fautomations");
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("never leads back to itself", async () => {
    signedInAs("user-founder", "founder@example.com");
    await open({ next: "/workspaces?next=/workspaces" });
    expect(screen.getByRole("link", { name: "Back to Linkar" }).getAttribute("href")).toBe("/dashboard");
  });
});
