// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AdminBillingSummary } from "@/src/lib/admin/billing-words";
import type { WorkspaceBilling } from "@/src/lib/admin/workspace-billing";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const { WorkspaceDetailScreen } = await import("./workspace-detail-screen");

const workspace = { id: "w1", name: "Acme", slug: "acme", status: "ACTIVE" as const, createdAt: "2026-08-31T00:00:00Z", updatedAt: "2026-08-31T00:00:00Z", version: 2, planKey: "growth", planName: "Growth", memberCount: 1, automationCount: 4, instagramConnectionCount: 1, facebookConnectionCount: 0, members: [] };
const subscription: AdminBillingSummary = {
  subscriptionId: "sub_1", status: "ACTIVE", live: true, planName: "Growth", interval: "MONTHLY", pricePaise: 49_900, nextPaymentAt: "2027-01-04T06:00:00.000Z",
  paidThroughAt: "2027-01-04T06:00:00.000Z", cancelAtPeriodEnd: false, nextPlanName: null, paymentMethod: "upi", unconfirmedAction: null, lastCheckedAt: null,
};
const billing = (changes: Partial<AdminBillingSummary> = {}, problems: WorkspaceBilling["problems"] = []): WorkspaceBilling => ({ subscription: { ...subscription, ...changes }, problems });
const fetchMock = vi.fn();
const answer = (data: object) => fetchMock.mockImplementation(async () => Response.json({ data }));
const sent = () => JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const card = () => screen.getByRole("region", { name: "Payments" });
const row = (name: string) => within(card()).getByText(name).nextElementSibling?.textContent;
function give(dialog: HTMLElement, reason = "Customer asked") {
  fireEvent.change(within(dialog).getByRole("textbox", { name: /^Reason/ }), { target: { value: reason } });
}

describe("a workspace's payments", () => {
  it("shows the plan, its price, the next payment and the subscription", () => {
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    expect(row("Status")).toBe("Active");
    expect(row("Plan")).toBe("Growth, ₹499 a month");
    expect(row("Next payment")).toBe("4 Jan 2027");
    expect(row("Pays by")).toBe("UPI");
    expect(row("Last checked with Razorpay")).toBe("Not yet");
    expect(within(card()).getByText(/sub_1/)).toBeTruthy();
  });

  it("says what is wrong and what to do about it", () => {
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing({ status: "HALTED", nextPaymentAt: null, unconfirmedAction: "cancel" }, [{ code: "paid_second_subscription", subscriptionId: "sub_2", at: "2026-12-20T00:00:00.000Z" }])} />);
    expect(row("Status")).toBe("Last payment failed");
    expect(row("Next payment")).toBe("None");
    expect(within(card()).getByText(/charged a second subscription, sub_2.*Cancel and refund it in the Razorpay dashboard/)).toBeTruthy();
    expect(within(card()).getByText(/has not confirmed the cancellation yet/)).toBeTruthy();
  });

  it("says that a first payment never came, and that nothing is left to do", () => {
    render(<WorkspaceDetailScreen workspace={workspace} billing={{ subscription: null, problems: [{ code: "payment_not_received", subscriptionId: "sub_2", at: "2026-12-20T00:00:00.000Z" }] }} />);
    const text = within(card()).getByText(/has not received the first payment for sub_2.*Linkar ends the subscription at Razorpay in about a week\.$/);
    expect(text.closest(".admin-callout")?.classList.contains("is-danger")).toBe(false);
  });

  it("says what a subscription Razorpay does not know means, and what stopping it does", async () => {
    answer({ changed: 0, ...billing({ unknown: true, nextPaymentAt: null }) });
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing({ unknown: true, nextPaymentAt: null, paidThroughAt: "2999-01-04T06:00:00.000Z" })} />);
    expect(row("Status")).toBe("Not known to Razorpay");
    expect(within(card()).getByText(/^Razorpay does not know this subscription\. .*the plan stays on\. Check that the server has the right Razorpay keys\./)).toBeTruthy();
    fireEvent.click(within(card()).getByRole("button", { name: "Stop the subscription" }));
    const stop = screen.getByRole("dialog");
    expect(within(stop).getByText("Growth, ₹499 a month, not known to Razorpay.")).toBeTruthy();
    expect(within(stop).getByText(/Razorpay has nothing to stop.*The plan runs until 4 Jan 2999\. .*another Razorpay account, cancel it there too\./)).toBeTruthy();
    fireEvent.click(within(stop).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(card()).getByRole("button", { name: "Check with Razorpay" }));
    const dialog = screen.getAllByRole("dialog").at(-1)!;
    give(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toBe("Razorpay was asked, and does not know this subscription.");
  });

  it("says so when nothing is paid, or nothing could be read", () => {
    const { rerender } = render(<WorkspaceDetailScreen workspace={workspace} billing={{ subscription: null, problems: [] }} />);
    expect(within(card()).getByText("This workspace has no subscription at Razorpay.")).toBeTruthy();
    expect(within(card()).queryByRole("button", { name: "Stop the subscription" })).toBeNull();
    rerender(<WorkspaceDetailScreen workspace={workspace} billing={null} />);
    expect(within(card()).getByText(/could not be read/)).toBeTruthy();
  });

  it("checks with Razorpay and says whether anything changed", async () => {
    answer({ changed: 1 });
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    fireEvent.click(within(card()).getByRole("button", { name: "Check with Razorpay" }));
    const dialog = screen.getByRole("dialog");
    give(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Check now" }));
    expect((await screen.findByRole("status")).textContent).toBe("Updated from Razorpay.");
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/admin/workspaces/w1/billing");
    expect(sent()).toEqual({ action: "check" });
  });

  it("stops the subscription after saying that it can't be undone", async () => {
    answer({ renewal: "scheduled" });
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    fireEvent.click(within(card()).getByRole("button", { name: "Stop the subscription" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Growth, ₹499 a month, next payment on 4 Jan 2027.")).toBeTruthy();
    expect(within(dialog).getByText(/Razorpay can’t undo this/)).toBeTruthy();
    give(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop the subscription" }));
    expect((await screen.findByRole("status")).textContent).toBe("The subscription ends with the paid period, and nothing more is charged.");
    expect(sent()).toEqual({ action: "stop_renewal" });
  });
});

describe("suspending a workspace that pays", () => {
  function openSuspend() {
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Suspend workspace" }));
    const dialog = screen.getByRole("dialog");
    give(dialog, "Spam reports");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Type SUSPEND acme/ }), { target: { value: "SUSPEND acme" } });
    return dialog;
  }
  const confirm = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Suspend workspace" }));

  it("names the subscription and does nothing until the operator has chosen", async () => {
    answer({ renewal: "scheduled" });
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    const dialog = openSuspend();
    expect(within(dialog).getByText(/^Growth, ₹499 a month, next payment on 4 Jan 2027\. While the workspace is suspended, the customer can’t cancel this themselves\./)).toBeTruthy();
    confirm(dialog);
    expect(within(dialog).getByRole("alert").textContent).toBe("Choose what happens to this customer's subscription.");
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("radio", { name: /^Stop the subscription/ }));
    confirm(dialog);
    expect((await screen.findByRole("status")).textContent).toBe("Workspace suspended. The subscription ends with the paid period, and nothing more is charged.");
    expect(sent()).toEqual({ action: "SUSPEND", version: 2, stopRenewal: true });
  });

  it("lets the operator leave it running", async () => {
    answer({ renewal: "left_running" });
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    const dialog = openSuspend();
    fireEvent.click(within(dialog).getByRole("radio", { name: /^Leave it running/ }));
    confirm(dialog);
    expect((await screen.findByRole("status")).textContent).toBe("Workspace suspended. Its subscription goes on.");
    expect(sent()).toMatchObject({ stopRenewal: false });
  });

  it("keeps the dialog open with the reason when Razorpay does not go along", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: "provider_unavailable", message: "Razorpay could not be reached, so nothing was changed. Try again in a few minutes." }, { status: 502 }));
    render(<WorkspaceDetailScreen workspace={workspace} billing={billing()} />);
    const dialog = openSuspend();
    fireEvent.click(within(dialog).getByRole("radio", { name: /^Stop the subscription/ }));
    confirm(dialog);
    expect((await within(dialog).findByRole("alert")).textContent).toBe("Razorpay could not be reached, so nothing was changed. Try again in a few minutes.");
  });

  it("asks nothing when the plan is already cancelled or nothing is paid", async () => {
    answer({});
    const { rerender } = render(<WorkspaceDetailScreen workspace={workspace} billing={billing({ cancelAtPeriodEnd: true, nextPaymentAt: null })} />);
    const dialog = openSuspend();
    expect(within(dialog).getByText("Payments: Growth, ₹499 a month, cancelled, paid until 4 Jan 2027.")).toBeTruthy();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    confirm(dialog);
    expect((await screen.findByRole("status")).textContent).toBe("Workspace suspended.");
    expect(sent()).toEqual({ action: "SUSPEND", version: 2 });
    rerender(<WorkspaceDetailScreen workspace={workspace} billing={null} />);
    expect(within(openSuspend()).getByText(/Whether this customer pays could not be read/)).toBeTruthy();
  });
});

describe("the owner's plan beside a paid one", () => {
  const plan = (key: string, name: string) => ({ id: `plan_${key}`, key, name });
  const plans = [plan("free", "Free"), plan("creator", "Creator"), plan("growth", "Growth")].map((item) => ({ ...item, isActive: true }));
  const entitlement = {
    plan: plan("creator", "Creator"), paidPlan: plan("creator", "Creator"), grantPlan: plan("growth", "Growth"), effectivePlan: plan("growth", "Growth"),
    premiumPlan: null, premiumExpiresAt: null, defaults: { automationLimit: 50 }, overrides: { automationLimit: 8 }, restrictions: ["automationLimit"],
    effective: { automationLimit: 8 }, version: 3, usage: { deliveriesReserved: 0, broadcastsCreated: 0, periodStart: "2026-12-01T00:00:00Z" },
  };
  function openPlan() {
    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Change plan/ }));
    return screen.getByRole("dialog");
  }

  it("says what is paid for, what was given, and which custom limits hold the customer back", () => {
    render(<WorkspaceDetailScreen workspace={workspace} entitlement={entitlement} plans={plans} initialTab="usage" />);
    expect(screen.getByText(/^Pays for Creator, and you gave Growth\. For each limit, the higher one counts\./)).toBeTruthy();
    expect(screen.getByText("Custom limits below the plan hold this workspace back: Automations.")).toBeTruthy();
    expect(screen.getByText("Pays for Creator, but gets less than that because of custom limits: Automations.")).toBeTruthy();
  });

  it("opens with the plan the owner gave and names the paid one", () => {
    render(<WorkspaceDetailScreen workspace={workspace} entitlement={entitlement} plans={plans} />);
    const dialog = openPlan();
    const select = within(dialog).getByRole("combobox", { name: "Plan" }) as HTMLSelectElement;
    expect(select.value).toBe("plan_growth");
    expect([...select.options].map((option) => option.textContent)).toEqual(["Free", "Creator (paid for)", "Growth"]);
    expect(within(dialog).getByText(/it stays when the subscription renews or ends/)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Automations" }) as HTMLInputElement).value).toBe("8");
  });

  it("explains a limit that is too large next to the field", () => {
    render(<WorkspaceDetailScreen workspace={workspace} entitlement={entitlement} plans={plans} />);
    const dialog = openPlan();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Automations" }), { target: { value: "3,000,000,000" } });
    give(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Save plan and limits" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Automations: the largest limit is 2,14,74,83,647. For more, tick Unlimited.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says that an invite code adds to the plan instead of replacing it", () => {
    render(<WorkspaceDetailScreen workspace={workspace} entitlement={{ ...entitlement, premiumPlan: plan("growth", "Growth"), premiumExpiresAt: "2027-01-20T00:00:00.000Z" }} plans={plans} initialTab="usage" />);
    expect(screen.getByText(/^An invite code also gives Growth until/).textContent).toContain("For each limit, the higher of the two counts.");
  });
});
