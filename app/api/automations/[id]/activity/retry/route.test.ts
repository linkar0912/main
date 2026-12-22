import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getValidatedSession: vi.fn(),
  getAutomation: vi.fn(),
  getParticipantById: vi.fn(),
  findWorkspaceByInstagramAccount: vi.fn(),
  retryCampaignParticipant: vi.fn(),
  env: {
    metaApiVersion: "v25.0",
    metaAppId: "app" as string | undefined,
    metaAppSecret: "secret",
    metaTokenEncryptionKey: "key",
    followGatedCampaignsEnabled: true,
  },
}));

vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: mocks.getValidatedSession }));
vi.mock("@/src/lib/repository-provider", () => ({
  getRepository: () => ({
    getAutomation: mocks.getAutomation,
    getParticipantById: mocks.getParticipantById,
    findWorkspaceByInstagramAccount: mocks.findWorkspaceByInstagramAccount,
  }),
}));
vi.mock("@/src/lib/automation/campaign-retry", () => ({ retryCampaignParticipant: mocks.retryCampaignParticipant }));
vi.mock("@/src/lib/env", () => ({ getServerEnv: () => mocks.env }));

const { POST } = await import("./route");

const participant = {
  id: "participant_1",
  workspaceId: "workspace_1",
  automationId: "automation_1",
  instagramAccountId: "ig_1",
  state: "FAILED",
};

function retry(body: unknown = { participantId: "participant_1" }) {
  return POST(new Request("http://localhost/api/automations/automation_1/activity/retry", {
    method: "POST",
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: "automation_1" }) });
}

// What a retry does and says is tested end to end in
// src/lib/automation/conformance/campaign-journeys.test.ts.
describe("POST /api/automations/[id]/activity/retry", () => {
  beforeEach(() => {
    mocks.getValidatedSession.mockReset().mockResolvedValue({ userId: "user_1", workspaceId: "workspace_1" });
    mocks.getAutomation.mockReset().mockResolvedValue({ id: "automation_1", status: "ACTIVE" });
    mocks.getParticipantById.mockReset().mockResolvedValue(participant);
    mocks.findWorkspaceByInstagramAccount.mockReset().mockResolvedValue({ workspaceId: "workspace_1", connection: {} });
    mocks.retryCampaignParticipant.mockReset().mockResolvedValue({ outcome: "sent", message: "Sent." });
    mocks.env.metaAppId = "app";
  });

  it("answers with what became of the retry", async () => {
    const response = await retry();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { outcome: "sent", message: "Sent." } });
  });

  it.each([
    ["nobody is signed in", () => mocks.getValidatedSession.mockResolvedValue(null), 401],
    ["the automation is not theirs", () => mocks.getAutomation.mockResolvedValue(null), 404],
    ["the person belongs to another workspace", () => mocks.getParticipantById.mockResolvedValue({ ...participant, workspaceId: "workspace_2" }), 404],
    ["the person belongs to another automation", () => mocks.getParticipantById.mockResolvedValue({ ...participant, automationId: "automation_2" }), 404],
    ["the account is no longer connected", () => mocks.findWorkspaceByInstagramAccount.mockResolvedValue(null), 409],
    ["the server cannot send", () => { mocks.env.metaAppId = undefined; }, 409],
  ])("sends nothing when %s", async (_case, arrange, status) => {
    arrange();
    expect((await retry()).status).toBe(status);
    expect(mocks.retryCampaignParticipant).not.toHaveBeenCalled();
  });

  it("needs to know who", async () => {
    expect((await retry({})).status).toBe(400);
  });
});
