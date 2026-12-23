// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/profile",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const { ProfileScreen } = await import("./profile-screen");
const { AppShell } = await import("./app-shell");
const { clearWorkspaceDataCache } = await import("@/src/lib/client/workspace-data");

/** Answers by the end of the path; anything else fails. */
function answers(byPath: Record<string, unknown>) {
  const answer = vi.fn(async (input: RequestInfo | URL) => {
    const data = byPath[String(input)];
    return data === undefined ? Response.json({ error: "x" }, { status: 500 }) : Response.json({ data });
  });
  vi.stubGlobal("fetch", answer);
  return byPath;
}
const ACCOUNT = { id: "user_1", email: "mira@example.com", workspaceId: "workspace_1", role: "OWNER", plan: "growth", planName: "Growth", memberSince: "2026-08-20T00:00:00.000Z", emailVerified: true, hasPassword: true, authenticator: false };
const password = () => screen.findByRole("region", { name: "Password" });

describe("ProfileScreen", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    clearWorkspaceDataCache();
    window.history.replaceState({}, "", "/profile");
  });

  it("labels a workspace member with their real role", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/account")) {
        return {
          ok: true,
          json: async () => ({ data: { email: "collaborator@example.com", role: "MEMBER", plan: "free" } }),
        } as Response;
      }
      if (url.includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      if (url.includes("/api/meta/connection")) {
        return { ok: true, json: async () => ({ data: [] }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    render(
      <ProfileScreen
        email="collaborator@example.com"
        memberSince="2026-08-20T00:00:00.000Z"
        emailVerified={true}
        role="MEMBER"
      />,
    );

    const identity = screen.getByRole("region", { name: "Profile identity" });
    expect(within(identity).getByText("Workspace role")).toBeTruthy();
    expect(within(identity).getByText("Current plan")).toBeTruthy();
    expect(within(identity).getByText("Email status")).toBeTruthy();
    expect(within(identity).getByText("Member")).toBeTruthy();
    expect(within(identity).queryByText("Owner")).toBeNull();
    expect(screen.getByRole("region", { name: "Connected channels" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Account actions" })).toBeTruthy();
    expect(document.querySelector(".profile-overview")).toBeNull();
  });

  it("reuses shell and connection data when Profile remounts", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/workspace/bootstrap")) return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }) } as Response;
      if (url.includes("/api/meta/connection")) return { ok: true, json: async () => ({ data: [] }) } as Response;
      if (url.includes("/api/facebook/connection")) return { ok: true, json: async () => ({ data: [] }) } as Response;
      throw new Error(`Unexpected fetch to ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(<AppShell><ProfileScreen email="owner@example.com" memberSince="2026-08-20T00:00:00.000Z" emailVerified role="OWNER" /></AppShell>);
    await screen.findByText("No Instagram account connected yet.");
    first.unmount();
    render(<AppShell><ProfileScreen email="owner@example.com" memberSince="2026-08-20T00:00:00.000Z" emailVerified role="OWNER" /></AppShell>);
    await screen.findByText("No Instagram account connected yet.");

    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/workspace/bootstrap"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/meta/connection"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/facebook/connection"))).toHaveLength(1);
  });

  it("uses skeletons for identity facts that have not resolved", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));

    render(<ProfileScreen email="owner@example.com" role="OWNER" />);

    const identity = screen.getByRole("region", { name: "Profile identity" });
    const joined = within(identity).getByText("Joined").closest("div");
    const verification = within(identity).getByText("Email status").closest("div");
    expect(joined?.querySelector(".skeleton-block")).toBeTruthy();
    expect(verification?.querySelector(".skeleton-block")).toBeTruthy();
    expect(within(identity).queryByText("Checking…")).toBeNull();
  });

  it("shows the connected Instagram account's profile picture", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/account")) {
        return {
          ok: true,
          json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }),
        } as Response;
      }
      if (url.includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      if (url.includes("/api/meta/connection")) {
        return {
          ok: true,
          json: async () => ({
            data: [{
              id: "conn_1",
              igUserId: "ig_1",
              username: "brand.acct",
              status: "CONNECTED",
              connectedAt: "2026-08-20T00:00:00.000Z",
              profilePictureUrl: "https://cdn.instagram.com/dp.jpg",
            }],
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    render(
      <ProfileScreen
        email="owner@example.com"
        memberSince="2026-08-20T00:00:00.000Z"
        emailVerified={true}
        role="OWNER"
      />,
    );

    const avatar = await screen.findByRole("img", { name: /@brand\.acct profile photo/i });
    expect(avatar.getAttribute("src")).toBe("https://cdn.instagram.com/dp.jpg");
    expect(avatar.closest(".social-avatar")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Instagram connected" })).toBeTruthy();
  });

  it("falls back to the glyph when Meta provides no profile picture", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/account")) {
        return {
          ok: true,
          json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }),
        } as Response;
      }
      if (url.includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      if (url.includes("/api/meta/connection")) {
        return {
          ok: true,
          json: async () => ({
            data: [{ id: "conn_1", igUserId: "ig_1", username: "brand.acct", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }],
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    render(
      <ProfileScreen
        email="owner@example.com"
        memberSince="2026-08-20T00:00:00.000Z"
        emailVerified={true}
        role="OWNER"
      />,
    );

    expect(await screen.findByText(/@brand\.acct/)).toBeTruthy();
    // The connection card falls back to a glyph avatar, never a broken image.
    expect(document.querySelector(".social-avatar.is-instagram .social-avatar-fallback")).toBeTruthy();
    expect(document.querySelector(".settings-avatar")).toBeNull();
  });

  it("shows a connected Facebook Page alongside Instagram channel management", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/account")) {
        return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }) } as Response;
      }
      if (url.includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      if (url.includes("/api/meta/connection")) {
        return { ok: true, json: async () => ({ data: [] }) } as Response;
      }
      if (url.includes("/api/facebook/connection")) {
        return { ok: true, json: async () => ({ data: [{ id: "fb_1", pageId: "page_1", pageName: "Linkar Page", status: "CONNECTED", connectedAt: "2026-08-30T00:00:00.000Z", avatarUrl: "/api/facebook/avatar?pageId=page_1&profileId=page_1" }] }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    render(
      <ProfileScreen
        email="owner@example.com"
        memberSince="2026-08-20T00:00:00.000Z"
        emailVerified={true}
        role="OWNER"
      />,
    );

    expect(await screen.findByRole("heading", { name: "Connected channels" })).toBeTruthy();
    expect(screen.getByText("Linkar Page")).toBeTruthy();
    expect(screen.getByRole("img", { name: "Linkar Page profile photo" })).toBeTruthy();
    expect(screen.getByText(/Facebook Page/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /manage channels/i }).getAttribute("href")).toBe("/settings");
  });

  it("lists every connected Instagram account and Facebook Page, not just the first", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/meta/connection")) {
        return { ok: true, json: async () => ({ data: [
          { id: "c1", igUserId: "ig_1", username: "studio_one", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" },
          { id: "c2", igUserId: "ig_2", username: "studio_two", status: "EXPIRED", connectedAt: "2026-08-22T00:00:00.000Z" },
        ] }) } as Response;
      }
      if (url.includes("/api/facebook/connection")) {
        return { ok: true, json: async () => ({ data: [
          { id: "fb_1", pageId: "page_1", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-30T00:00:00.000Z" },
          { id: "fb_2", pageId: "page_2", pageName: "Acme Studio", status: "CONNECTED", connectedAt: "2026-08-30T00:00:00.000Z" },
        ] }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${url}`);
    }));

    render(<ProfileScreen email="owner@example.com" memberSince="2026-08-20T00:00:00.000Z" emailVerified={true} role="OWNER" />);

    const channels = await screen.findByRole("region", { name: "Connected channels" });
    expect(await within(channels).findByText("@studio_one")).toBeTruthy();
    expect(within(channels).getByText("@studio_two")).toBeTruthy();
    expect(within(channels).getByText("Acme Co")).toBeTruthy();
    expect(within(channels).getByText("Acme Studio")).toBeTruthy();
  });

  it("asks before signing out of every device", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }) as unknown as Response));
    render(<ProfileScreen email="owner@example.com" memberSince="2026-08-20T00:00:00.000Z" emailVerified={true} role="OWNER" />);

    const signOutAll = screen.getByRole("button", { name: /Sign out all/ });
    // The first click no longer submits the form.
    expect(signOutAll.getAttribute("type")).toBe("button");
    fireEvent.click(signOutAll);

    const confirm = screen.getByRole("group", { name: "Confirm signing out everywhere" });
    expect(confirm.textContent).toContain("the keys you made for Claude end too");
    const submit = within(confirm).getByRole("button", { name: "Sign out everywhere" });
    expect(submit.getAttribute("type")).toBe("submit");
    expect(submit.closest("form")?.querySelector<HTMLInputElement>('input[name="action"]')?.value).toBe("logout-all");

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Confirm signing out everywhere" })).toBeNull();
  });

  it("says next to the password form that a new password ends the keys made for Claude", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }) as unknown as Response));
    render(<ProfileScreen email="owner@example.com" memberSince="2026-08-20T00:00:00.000Z" emailVerified={true} role="OWNER" />);
    const password = screen.getByRole("region", { name: "Password" });
    expect(password.textContent).toContain("signs out your other devices within an hour and ends the keys you made for Claude");
  });

  it("says when something did not load, instead of naming a plan and channels it does not know", async () => {
    const byPath = answers({});
    render(<ProfileScreen />);
    const details = await screen.findByText(/details could not be loaded/i);
    const channels = screen.getByRole("region", { name: "Connected channels" });
    expect(await within(channels).findByText(/channels could not be loaded/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/No Instagram account connected yet|No Facebook Page connected yet|Nothing connected yet|Free/);
    expect(document.querySelectorAll(".skeleton-block")).toHaveLength(0);

    byPath["/api/account"] = ACCOUNT;
    fireEvent.click(within(details.closest("[role=alert]") as HTMLElement).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("mira@example.com")).toBeTruthy();
    expect(screen.queryByText(/details could not be loaded/i)).toBeNull();
    byPath["/api/meta/connection"] = [{ id: "c1", igUserId: "ig_1", username: "studio_one", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }];
    byPath["/api/facebook/connection"] = [];
    fireEvent.click(within(channels).getByRole("button", { name: "Try again" }));
    expect(await within(channels).findByText("@studio_one")).toBeTruthy();
    expect(within(channels).getByText("No Facebook Page connected yet.")).toBeTruthy();
  });

  it("shows the channels that did load when the others did not", async () => {
    answers({ "/api/account": ACCOUNT, "/api/meta/connection": [{ id: "c1", igUserId: "ig_1", username: "studio_one", status: "CONNECTED", connectedAt: "2026-08-21T00:00:00.000Z" }] });
    render(<ProfileScreen />);
    const channels = screen.getByRole("region", { name: "Connected channels" });
    expect(await within(channels).findByText("@studio_one")).toBeTruthy();
    expect(await within(channels).findByText(/Facebook Pages could not be loaded/)).toBeTruthy();
  });

  it("offers an email to somebody who signs in with Google or Facebook and has no password", async () => {
    answers({ "/api/account": { ...ACCOUNT, hasPassword: false }, "/api/meta/connection": [], "/api/facebook/connection": [] });
    render(<ProfileScreen />);
    const button = within(await password()).getByRole("button", { name: "Email me a link" });
    expect(new FormData((button as HTMLButtonElement).form!).get("action")).toBe("password-link");
    expect(within(await password()).queryByLabelText("Current password")).toBeNull();
  });

  it("asks for the authenticator code where there is one, and has a way out for a forgotten password", async () => {
    answers({ "/api/account": { ...ACCOUNT, authenticator: true }, "/api/meta/connection": [], "/api/facebook/connection": [] });
    render(<ProfileScreen />);
    expect((await within(await password()).findByLabelText("Authenticator code")).getAttribute("autocomplete")).toBe("one-time-code");
    const update = screen.getByRole("button", { name: "Update password" }) as HTMLButtonElement;
    expect(new FormData(update.form!).get("action")).toBe("change-password");
    const forgot = screen.getByRole("button", { name: /Forgot/ }) as HTMLButtonElement;
    expect(new FormData(forgot.form!).get("action")).toBe("password-link");
  });

  it.each([
    ["accountError=current", "That current password is incorrect."],
    ["accountError=weak", "That password is too easy to guess. Choose a longer or less common one."],
    ["accountError=unavailable", "We could not reach the sign-in service, so your password was not changed. Try again in a minute."],
    ["accountError=constructor", null],
  ])("gives each failure its own words (%s)", async (query, message) => {
    window.history.replaceState({}, "", `/profile?${query}`);
    answers({ "/api/account": ACCOUNT, "/api/meta/connection": [], "/api/facebook/connection": [] });
    render(<ProfileScreen />);
    await screen.findByText("No Facebook Page connected yet.");
    expect(screen.queryByRole("alert")?.textContent ?? null).toBe(message);
  });

  it("asks for the code when the server did, whatever was known about the account before", async () => {
    window.history.replaceState({}, "", "/profile?accountError=code");
    answers({ "/api/account": ACCOUNT, "/api/meta/connection": [], "/api/facebook/connection": [] });
    render(<ProfileScreen />);
    expect(await screen.findByLabelText("Authenticator code")).toBeTruthy();
  });
});
