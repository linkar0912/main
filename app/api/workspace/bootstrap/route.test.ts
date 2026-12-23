import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ session: vi.fn(), role: vi.fn(), connections: vi.fn(), entitlements: vi.fn(), avatar: vi.fn(), peekAvatar: vi.fn(), workspaceOnboarding: vi.fn(), memberOnboarding: vi.fn(), workspaces: vi.fn(), hadPage: vi.fn() }));
vi.mock("@/src/lib/facebook/availability", () => import("@/src/test/facebook-waiting"));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.session }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ getMemberRole: mocks.role, listConnections: mocks.connections, getWorkspaceOnboarding: mocks.workspaceOnboarding, getMemberOnboarding: mocks.memberOnboarding, listWorkspaceAccess: mocks.workspaces, hasHadFacebookPage: mocks.hadPage }) }));
vi.mock("@/src/lib/entitlements/service", () => ({ getEntitlementService: () => ({ getEffectiveEntitlements: mocks.entitlements }) }));
vi.mock("@/src/lib/meta/profile-picture", () => ({ loadProfilePictureUrl: mocks.avatar, peekProfilePictureUrl: mocks.peekAvatar }));
const mail: { emailApiKey?: string; emailFrom?: string } = {};
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => ({ supportEmail: "help@linkar.in", platformOwnerUserIds: [], databaseUrl: "postgres://x", ...mail }) }));
vi.mock("@/src/lib/health", () => ({ getRuntimeMode: () => "configured" }));
const { GET } = await import("./route");
describe("workspace bootstrap plan", () => { beforeEach(() => { mocks.session.mockResolvedValue({ userId: "u1", email: "owner@acme.test", workspaceId: "w1" }); mocks.role.mockResolvedValue("OWNER"); mocks.connections.mockResolvedValue([]); mocks.entitlements.mockResolvedValue({ planKey: "growth", planName: "Growth" }); mocks.workspaceOnboarding.mockResolvedValue(null); mocks.memberOnboarding.mockResolvedValue(null); mocks.workspaces.mockResolvedValue([]); mocks.hadPage.mockResolvedValue(false); }); it("returns the persisted effective plan instead of a hard-coded free label", async () => { const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap")); expect(await response.json()).toMatchObject({ data: { plan: "growth", planName: "Growth" } }); });

  it("lists the person's workspaces for the switcher, and still answers when they cannot be read", async () => {
    const seat = { email: "owner@acme.test", role: "OWNER", closedAt: null, deletionScheduledAt: null };
    mocks.workspaces.mockResolvedValue([{ ...seat, workspaceId: "w1", label: "Acme", status: "ACTIVE" }, { ...seat, workspaceId: "w2", label: "@acme.studio", status: "SUSPENDED" }]);
    const request = () => new Request("https://app.linkar.in/api/workspace/bootstrap");
    expect((await (await GET(request())).json()).data).toMatchObject({
      workspaceId: "w1",
      workspaces: [{ id: "w1", name: "Acme", open: true }, { id: "w2", name: "@acme.studio", open: false }],
    });
    mocks.workspaces.mockRejectedValue(new Error("pool timeout"));
    expect((await (await GET(request())).json()).data).toMatchObject({ email: "owner@acme.test", workspaceId: "w1", workspaces: [] });
  });

  it("carries what the plan allows, so a screen can say no before any work is done", async () => {
    mocks.entitlements.mockResolvedValue({ planKey: "partner", planName: "Partner", automationLimit: null, exportsEnabled: true, linkarLineEnabled: false });
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    expect((await response.json()).data).toMatchObject({ plan: "partner", planName: "Partner", limits: { automationLimit: null, exportsEnabled: true, linkarLineEnabled: false } });
  });

  it("tells the screens whether to offer Facebook Pages, and nothing when that cannot be read", async () => {
    const offered = async () => (await (await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"))).json()).data.facebookPages;
    expect(await offered()).toBe(false);
    mocks.hadPage.mockResolvedValue(true);
    expect(await offered()).toBe(true);
    mocks.hadPage.mockRejectedValue(new Error("pool timeout"));
    expect(await offered()).toBeNull();
  });

  // /help and Home both used to pay a request-time server render or an
  // /api/health probe for these two fields. They ride the shell payload now, so
  // they must actually be on it.
  it("carries the runtime support email and deployment mode so /help and Home need no extra request", async () => {
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    expect(await response.json()).toMatchObject({ data: { supportEmail: "help@linkar.in", mode: "configured" } });
  });

  it("says whether emails can be sent, so nothing promises one that cannot go out", async () => {
    const request = () => new Request("https://app.linkar.in/api/workspace/bootstrap");
    expect((await (await GET(request())).json()).data.emailReady).toBe(false);
    mail.emailApiKey = "test-key";
    expect((await (await GET(request())).json()).data.emailReady).toBe(false);
    mail.emailFrom = "Linkar <hello@example.com>";
    expect((await (await GET(request())).json()).data.emailReady).toBe(true);
  });

  it("sends a new workspace owner into onboarding through the shell payload", async () => {
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    expect(await response.json()).toMatchObject({ data: { onboarding: { required: true, flow: "owner", invite: false } } });
  });

  it("never forces a workspace that existed before onboarding shipped, and invites it instead", async () => {
    mocks.workspaceOnboarding.mockResolvedValue({ workspaceId: "w1", answers: {}, step: 1, existingWorkspace: true, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" });
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    expect(await response.json()).toMatchObject({ data: { onboarding: { required: false, invite: true } } });
  });

  it("carries the saved goals and name once onboarding is finished", async () => {
    mocks.workspaceOnboarding.mockResolvedValue({ workspaceId: "w1", answers: { name: "Priya", goals: ["sell", "faq"] }, step: 9, completedAt: "2026-10-12T00:00:00.000Z", existingWorkspace: false, createdAt: "2026-10-12T00:00:00.000Z", updatedAt: "2026-10-12T00:00:00.000Z" });
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    expect(await response.json()).toMatchObject({ data: { onboarding: { required: false, planCard: true, goals: ["sell", "faq"], displayName: "Priya" } } });
  });

  it("does not redirect anyone when onboarding cannot be read", async () => {
    mocks.workspaceOnboarding.mockRejectedValue(new Error("relation does not exist"));
    const response = await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"));
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.data.onboarding).toBeNull();
  });

  it("carries the owner's plan picked on /pricing, so the shell can hand over to checkout", async () => {
    const issued = Math.floor(Date.now() / 1000);
    const request = () => new Request("https://app.linkar.in/api/workspace/bootstrap", { headers: { cookie: `linkar_plan_intent=growth.annual.${issued}` } });
    expect((await (await GET(request())).json()).data.planIntent).toEqual({ plan: "growth", interval: "ANNUAL" });

    mocks.role.mockResolvedValue("ADMIN");
    expect((await (await GET(request())).json()).data.planIntent).toBeNull();
  });

  it("has no plan intent without a valid, unexpired cookie", async () => {
    expect((await (await GET(new Request("https://app.linkar.in/api/workspace/bootstrap"))).json()).data.planIntent).toBeNull();
    const stale = new Request("https://app.linkar.in/api/workspace/bootstrap", { headers: { cookie: `linkar_plan_intent=growth.annual.${Math.floor(Date.now() / 1000) - 25 * 3600}` } });
    expect((await (await GET(stale)).json()).data.planIntent).toBeNull();
  });
});
