// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
const push = vi.fn(); vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));
const { IntegrationsConsole } = await import("./integrations-console"); afterEach(() => { cleanup(); vi.unstubAllGlobals(); push.mockReset(); });
const item = { id: "c1", provider: "instagram" as const, workspace: { id: "w1", name: "Acme" }, accountId: "ig1", accountName: "@acme", status: "CONNECTED", version: 2, tokenExpiry: "within_7_days" as const, tokenExpiresAt: "2026-09-05T00:00:00Z", connectedAt: "2026-08-01T00:00:00Z", subscriptionHealth: "unchecked" as const, allowedActions: ["refresh_token", "repair_subscription", "disconnect"] };
describe("IntegrationsConsole", () => { it("renders workspace linkage and URL filters", async () => { render(<IntegrationsConsole items={[item]} filters={{}} />); expect(screen.getByRole("link", { name: "Acme" }).getAttribute("href")).toBe("/admin/workspaces/w1"); await userEvent.selectOptions(screen.getByRole("combobox", { name: "Platform" }), "instagram"); await userEvent.click(screen.getByRole("button", { name: "Apply filters" })); expect(push).toHaveBeenCalledWith("/admin/integrations?provider=instagram"); }); it("shows derived health actions without credential fields", async () => { vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: { ...item, subscriptionHealth: "drifted", subscribedFields: ["comments"], missingFields: ["messages"], checkedAt: "2026-08-31T10:00:00Z" } }) })); render(<IntegrationsConsole items={[item]} filters={{}} />); await userEvent.click(screen.getByRole("button", { name: "Open @acme" })); expect(await screen.findByRole("dialog", { name: "Integration detail" })).toBeTruthy(); expect(screen.getByRole("button", { name: /Repair event subscription/ })).toBeTruthy(); expect(document.body.textContent).not.toMatch(/accessTokenEncrypted|clientSecret/); }); });

describe("disconnecting an account", () => {
  const detail = { ...item, subscriptionHealth: "unavailable", subscribedFields: [], missingFields: ["comments", "messages"], checkedAt: "2026-08-31T10:00:00Z" };
  const phrase = "DISCONNECT INSTAGRAM c1";

  /** Answers the detail, then each PATCH in turn. */
  function stubServer(answers: Response[]) {
    let confirmations = 0;
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") return Response.json({ data: detail });
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      if (body.action === "prepare_disconnect") { confirmations += 1; return Response.json({ data: { token: `challenge-${confirmations}`, confirmationPhrase: phrase } }); }
      return answers.shift()!;
    }));
    return bodies;
  }
  async function openDialog() {
    render(<IntegrationsConsole items={[item]} filters={{}} />);
    await userEvent.click(screen.getByRole("button", { name: "Open @acme" }));
    await userEvent.click(await screen.findByRole("button", { name: /^Disconnect/ }));
    const dialog = screen.getByRole("dialog", { name: "Disconnect: @acme" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: /^Reason/ }), "Customer asked for it");
    return dialog;
  }
  async function confirm(dialog: HTMLElement) {
    await userEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
    await userEvent.type(await within(dialog).findByRole("textbox", { name: /to confirm/ }), phrase);
    await userEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  }

  it("asks for a new confirmation after a failed try, because each works once", async () => {
    const bodies = stubServer([
      Response.json({ error: "provider_unavailable", message: "Meta did not answer, so nothing was changed. Try again in a few minutes." }, { status: 503 }),
      Response.json({ data: { disconnected: true, metaConfirmed: true, pausedAutomations: 3 } }),
    ]);
    const dialog = await openDialog();
    await confirm(dialog);
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Meta did not answer, so nothing was changed.");
    expect(within(dialog).queryByRole("textbox", { name: /to confirm/ })).toBeNull();
    await confirm(dialog);
    expect(bodies.filter((body) => body.action === "disconnect").map((body) => body.challengeToken)).toEqual(["challenge-1", "challenge-2"]);
    expect((await screen.findByRole("status")).textContent).toBe("Disconnected @acme. 3 automations are off until the workspace connects this account again.");
  });

  it("says when Instagram did not confirm", async () => {
    stubServer([Response.json({ data: { disconnected: true, metaConfirmed: false, pausedAutomations: 0 } })]);
    const dialog = await openDialog();
    expect(dialog.textContent).toContain("They come back on by themselves when the workspace connects the same account again.");
    await confirm(dialog);
    expect((await screen.findByRole("status")).textContent).toBe("Disconnected @acme. No automation was live on it. Instagram did not confirm it, because it no longer accepts this account's access. Linkar ignores anything it still sends.");
  });
});
