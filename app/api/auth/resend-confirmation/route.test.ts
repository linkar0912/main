import { AuthApiError, AuthRetryableFetchError } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resend: vi.fn(), resetPasswordForEmail: vi.fn(), findWorkspaceIdByMemberEmail: vi.fn(), noteAuthEmailFailure: vi.fn() }));

vi.mock("@/src/lib/env", () => ({
  getServerEnv: () => ({
    appUrl: "http://localhost:3000",
    redisUrl: undefined,
    trustedProxyHops: 0,
    authSessionSecret: "test-secret-at-least-32-characters",
  }),
}));
vi.mock("@/src/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({ auth: { resend: mocks.resend, resetPasswordForEmail: mocks.resetPasswordForEmail } }),
}));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => ({ findWorkspaceIdByMemberEmail: mocks.findWorkspaceIdByMemberEmail }) }));
vi.mock("@/src/lib/auth/auth-email-failures", async (original) => ({
  ...(await original<typeof import("@/src/lib/auth/auth-email-failures")>()),
  noteAuthEmailFailure: mocks.noteAuthEmailFailure,
}));

const { POST } = await import("./route");

function resendRequest(fields: Record<string, string>): Request {
  return new Request("http://localhost:3000/api/auth/resend-confirmation", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("POST /api/auth/resend-confirmation", () => {
  beforeEach(() => {
    mocks.resend.mockReset().mockResolvedValue({ error: null });
    mocks.resetPasswordForEmail.mockReset().mockResolvedValue({ error: null });
    mocks.findWorkspaceIdByMemberEmail.mockReset().mockResolvedValue(null);
    mocks.noteAuthEmailFailure.mockReset().mockResolvedValue(undefined);
  });

  it("re-sends the signup confirmation carrying next and invite into the new link", async () => {
    const response = await POST(resendRequest({ email: "new@example.com", next: "/automations", invite: "raw" }));

    expect(response.headers.get("location")).toBe("http://localhost:3000/login?notice=resent&next=%2Fautomations&invite=raw");
    const call = mocks.resend.mock.calls[0]?.[0];
    expect(call).toMatchObject({ type: "signup", email: "new@example.com" });
    const confirmUrl = new URL(call.options.emailRedirectTo);
    expect(confirmUrl.searchParams.get("next")).toBe("/automations");
    expect(confirmUrl.searchParams.get("invite")).toBe("raw");
  });

  it.each([
    ["the address is unknown", new AuthApiError("User not found", 400, "user_not_found")],
    ["the email could not be sent", new AuthRetryableFetchError("Error sending confirmation email", 500)],
    ["the hourly limit is reached", new AuthApiError("email rate limit exceeded", 429, "over_email_send_rate_limit")],
  ])("answers the same way when %s, which only an address with an account would run into, and has it noted", async (why, error) => {
    mocks.resend.mockResolvedValue({ error });
    const response = await POST(resendRequest({ email: `${why.replaceAll(" ", "-")}@example.com` }));
    expect(response.headers.get("location")).toBe("http://localhost:3000/login?notice=resent&next=%2Fdashboard");
    expect(mocks.noteAuthEmailFailure).toHaveBeenCalledWith("confirmation", error);
  });

  it.each([
    ["does not answer", new AuthRetryableFetchError("fetch failed", 0)],
    ["limits this server", new AuthApiError("Request rate limit reached", 429, "over_request_rate_limit")],
  ])("says that nothing was sent when Supabase %s, as it does for every address", async (why, error) => {
    mocks.resend.mockResolvedValue({ error });
    const response = await POST(resendRequest({ email: `${why.replaceAll(" ", "-")}@example.com`, from: "signup" }));
    expect(response.headers.get("location")).toContain("/signup?sent=1");
    expect(response.headers.get("location")).toContain("error=resend-unavailable");
  });

  it("sends an address that had an account before signing up the link it was sent first", async () => {
    mocks.findWorkspaceIdByMemberEmail.mockResolvedValue("workspace_1");
    const response = await POST(resendRequest({ email: "known@example.com", from: "signup" }));
    expect(mocks.resetPasswordForEmail).toHaveBeenCalledWith("known@example.com", { redirectTo: "http://localhost:3000/auth/confirm?type=recovery" });
    expect(mocks.resend).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toBe("http://localhost:3000/signup?sent=1&email=known%40example.com&notice=resent&next=%2Fdashboard");
  });

  it("still sends the confirmation when the database cannot tell", async () => {
    mocks.findWorkspaceIdByMemberEmail.mockRejectedValue(new Error("Timed out fetching a new connection from the connection pool."));
    await POST(resendRequest({ email: "new3@example.com", from: "signup" }));
    expect(mocks.resend).toHaveBeenCalledTimes(1);
  });

  it("returns to the signup confirmation screen when sent from there", async () => {
    const response = await POST(resendRequest({ email: "new2@example.com", from: "signup" }));
    expect(response.headers.get("location")).toBe(
      "http://localhost:3000/signup?sent=1&email=new2%40example.com&notice=resent&next=%2Fdashboard",
    );
  });

  it("caps sends per address", async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) await POST(resendRequest({ email: "busy@example.com" }));
    const response = await POST(resendRequest({ email: "busy@example.com" }));
    expect(response.headers.get("location")).toContain("error=resend-locked");
    expect(mocks.resend).toHaveBeenCalledTimes(3);
  });
});
