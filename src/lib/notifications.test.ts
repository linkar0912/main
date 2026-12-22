import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendEmail: vi.fn(), listMembers: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("./mailer", async () => {
  const actual = await vi.importActual<typeof import("./mailer")>("./mailer");
  return { ...actual, sendEmail: mocks.sendEmail };
});
vi.mock("./repository-provider", () => ({ getRepository: () => ({ listMembers: mocks.listMembers }) }));
vi.mock("./logger", () => ({ logger: { warn: mocks.warn, info: mocks.info, debug: vi.fn(), error: mocks.error } }));

const { notifyManagersTogether, notifyWorkspaceManagers, notificationRecentlySent, resetNotificationDedupeForTests } = await import("./notifications");

describe("notifyWorkspaceManagers", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetNotificationDedupeForTests();
    mocks.listMembers.mockResolvedValue([{ role: "OWNER", email: "owner@example.com" }]);
  });

  it("treats an undelivered result as a failure, keeps the key retryable, and masks the address", async () => {
    mocks.sendEmail.mockResolvedValue({ delivered: false, reason: "provider_error", status: 503 });

    await notifyWorkspaceManagers("w1", "token-expired", "Reconnect Instagram", "body", 1_000);

    expect(notificationRecentlySent("token-expired", 1_001)).toBe(false);
    const context = mocks.warn.mock.calls[0][1];
    expect(context.error).toBe("provider_error");
    expect(context.to).not.toContain("owner@example.com");
  });

  it("remembers the key once a send is delivered", async () => {
    mocks.sendEmail.mockResolvedValue({ delivered: true, id: "email_1" });

    await notifyWorkspaceManagers("w1", "token-expired", "Reconnect Instagram", "body", 1_000);

    expect(notificationRecentlySent("token-expired", 1_001)).toBe(true);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  const three = [
    { role: "OWNER", email: "owner@example.com" },
    { role: "ADMIN", email: "admin@example.com" },
    { role: "ADMIN", email: "second@example.com" },
    { role: "MEMBER", email: "member@example.com" },
  ];

  it("logs how many of them it reached", async () => {
    mocks.listMembers.mockResolvedValue(three);
    mocks.sendEmail.mockResolvedValueOnce({ delivered: false, reason: "provider_error" }).mockResolvedValue({ delivered: true, id: "email_1" });

    expect(await notifyWorkspaceManagers("w1", "paused", "Paused", "body", 1_000)).toBe(true);

    expect(mocks.sendEmail).toHaveBeenCalledTimes(3);
    expect(mocks.info).toHaveBeenCalledWith("workspace manager notification sent", expect.objectContaining({ recipients: 3, delivered: 2 }));
  });

  it("says so, as an error, when it reached nobody", async () => {
    mocks.listMembers.mockResolvedValue(three);
    mocks.sendEmail.mockResolvedValue({ delivered: false, reason: "not_configured" });

    expect(await notifyWorkspaceManagers("w1", "paused", "Paused", "body", 1_000)).toBe(false);

    expect(mocks.info).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith("workspace manager notification reached nobody", expect.objectContaining({ recipients: 3, delivered: 0 }));
  });

  it("sends one email to all managers together when they only need to know", async () => {
    mocks.listMembers.mockResolvedValue(three);
    mocks.sendEmail.mockResolvedValue({ delivered: true, id: "email_1" });

    expect(await notifyManagersTogether("w1", "lead", "New lead", "body", 1_000)).toBe(true);
    expect(await notifyManagersTogether("w1", "lead", "New lead", "body", 1_001)).toBe(false);

    expect(mocks.sendEmail.mock.calls).toEqual([[{ to: ["owner@example.com", "admin@example.com", "second@example.com"], subject: "New lead", body: "body" }]]);
    expect(mocks.info).toHaveBeenCalledWith("workspace manager notification sent", expect.objectContaining({ recipients: 3, delivered: 3 }));
  });
});
