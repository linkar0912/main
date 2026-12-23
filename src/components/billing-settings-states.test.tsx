// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BILLING_PLANS } from "@/src/lib/billing/catalog";
import { invalidateWorkspaceResource, type BillingSubscriptionView, type BillingView } from "@/src/lib/client/workspace-data";

const checkout = vi.hoisted(() => vi.fn());
vi.mock("@/src/lib/client/razorpay-checkout", () => ({ openRazorpaySubscriptionCheckout: checkout }));
const { BillingSettings } = await import("./billing-settings");

const PAYMENT = { razorpay_payment_id: "pay_1", razorpay_subscription_id: "sub_1", razorpay_signature: "a".repeat(64) };
const READY = { status: "ready", keyId: "rzp_test_public", subscriptionId: "sub_1" };
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString();
const onDay = (offset: number) => new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(new Date(day(offset)));

const creator: BillingSubscriptionView = {
  status: "ACTIVE", planId: "plan_creator", planName: "Creator", interval: "MONTHLY", pricePaise: 19_900,
  currentPeriodStart: day(-15), currentPeriodEnd: day(15), paidThroughAt: day(15), accessEndsAt: null, cancelAtPeriodEnd: false, paymentMethod: "card",
};
const failed: BillingSubscriptionView = {
  ...creator, status: "HALTED", currentPeriodStart: day(-3), currentPeriodEnd: day(27), paidThroughAt: day(-3), accessEndsAt: day(2),
};

type Answer = { status?: number; body: unknown } | "lost";
/** A stand-in for Linkar's server: what the view is now, and what each request answers. */
let server: { view: BillingView; answers: Record<string, Answer>; asked: string[] };

function view(overrides: Partial<BillingView> = {}): BillingView {
  return {
    catalog: Object.values(BILLING_PLANS), canManage: true, billingConfigured: true, entitlementPlanKey: "free", entitlementPlanName: "Free",
    deliveriesUsed: 0, subscription: null, waiting: { accounts: [], automations: [], sequences: [] }, inviteAccess: null, paymentProcessing: false, ...overrides,
  };
}

const paying = (subscription: Partial<BillingSubscriptionView> = {}, rest: Partial<BillingView> = {}) =>
  view({ entitlementPlanKey: "creator", entitlementPlanName: "Creator", subscription: { ...creator, ...subscription }, ...rest });

async function open(first: BillingView, answers: Record<string, Answer> = {}) {
  server = { view: first, answers, asked: [] };
  await act(async () => { render(<BillingSettings />); });
  await screen.findByRole("heading", { name: "Plan and usage" });
}

const asked = (request: string) => server.asked.filter((entry) => entry === request).length;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = async (name: string | RegExp) => { await act(async () => { fireEvent.click(button(name)); }); };

beforeEach(() => {
  invalidateWorkspaceResource("billing");
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const request = `${init?.method ?? "GET"} ${url}${init?.body ? ` ${String(init.body)}` : ""}`;
    server.asked.push(request);
    const answer = Object.entries(server.answers).find(([key]) => request.startsWith(key))?.[1];
    if (answer === "lost") throw new TypeError("Failed to fetch");
    const { status, body } = answer ?? { status: 200, body: { data: server.view } };
    return new Response(JSON.stringify(body), { status: status ?? 200 });
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); checkout.mockReset(); });

describe("Billing after a failed or paused payment", () => {
  it("says what happened, links to Razorpay's page, and looks again when the customer comes back", async () => {
    await open(paying(failed));
    const notice = screen.getByRole("group", { name: "Payment problem" });
    expect(notice.textContent).toContain(`Your last payment did not go through. Paid features stay on until ${onDay(2)}.`);
    const link = within(notice).getByRole("link", { name: "Fix payment" });
    expect(link.getAttribute("href")).toBe("/api/billing/fix-payment");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(document.body.textContent).not.toContain("Paid through");

    server.view = paying();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Payment problem" })).toBeNull());
    expect(asked("POST /api/billing/refresh")).toBe(1);
  });

  it("can be cancelled at once", async () => {
    await open(paying(failed), { "POST /api/billing/cancel": { body: { status: "ended" } } });
    await click("Cancel now");
    expect(screen.getByRole("group", { name: "Confirm cancelling the subscription" }).textContent).toContain("Nothing more is charged. The time you paid for is over, so paid features end now.");
    await click("Cancel subscription");
    expect(await screen.findByText("Subscription cancelled. Nothing more is charged.")).toBeTruthy();
  });

  it("starts any plan again with a new payment", async () => {
    await open(paying(failed), { "POST /api/billing/start-over": { body: READY } });
    checkout.mockResolvedValue({ dismissed: true });
    await click("Choose Creator");
    expect(asked("POST /api/billing/start-over")).toBe(0);
    await click("Start Creator today");
    expect(server.asked).toContain(`POST /api/billing/start-over ${JSON.stringify({
      plan: "creator", interval: "MONTHLY", shown: { standing: "payment_failed", planId: "plan_creator", interval: "MONTHLY", paidThroughAt: failed.paidThroughAt },
    })}`);
    await waitFor(() => expect(checkout).toHaveBeenCalledWith({ key: "rzp_test_public", subscriptionId: "sub_1" }));
  });

  it("shows how things stand now when they changed while the page was open, and drops the old question", async () => {
    const message = "Things have changed since this page was opened. Nothing was changed or charged.";
    await open(paying(failed), { "POST /api/billing/start-over": { status: 409, body: { error: "view_outdated", message } } });
    await click("Choose Growth");
    // The failed payment went through after all.
    server.view = paying();
    await click("Start Growth today");
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Payment problem" })).toBeNull());
    expect(screen.queryByRole("group", { name: "Start Growth today" })).toBeNull();
    expect(screen.getByText(`Next payment ₹199 on ${onDay(15)}`)).toBeTruthy();
    expect(checkout).not.toHaveBeenCalled();
    // Asked anew, it is a plan change and no new subscription.
    await click("Choose Growth");
    expect(screen.getByRole("group", { name: "Confirm switching to Growth" }).textContent).toContain("Razorpay charges about ₹150 today");
  });

  it("brings the answer into view, because on a phone the plans are far below it", async () => {
    const shown: string[] = [];
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { shown.push(this.textContent ?? ""); };
    try {
      const message = "Things have changed since this page was opened. Nothing was changed or charged.";
      await open(paying(), { "POST /api/billing/change-plan": { status: 409, body: { error: "view_outdated", message } } });
      expect(shown).toEqual([]);
      await click("Choose Growth");
      await click("Switch to Growth");
      expect(shown).toEqual([message]);

      server.answers["POST /api/billing/change-plan"] = { body: { status: "changed" } };
      await click("Choose Growth");
      await click("Switch to Growth");
      expect(shown.map((text) => text.trim())).toEqual([message, "You’re on Growth now."]);
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });

  it("shows members what happened, without the buttons", async () => {
    await open(paying(failed, { canManage: false }));
    expect(screen.getByRole("group", { name: "Payment problem" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Fix payment" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel now" })).toBeNull();
  });
});

describe("Billing while Razorpay confirms", () => {
  it("says the payment was received whatever the server answers, and reports it again", async () => {
    await open(view(), { "POST /api/billing/checkout ": { body: READY }, "POST /api/billing/checkout/verify": "lost" });
    checkout.mockResolvedValue(PAYMENT);
    vi.useFakeTimers();
    await click("Choose Creator");
    expect(screen.getByText("Payment received. We’re activating your plan now.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Choose Creator").hasAttribute("disabled")).toBe(true);

    server.answers["POST /api/billing/checkout/verify"] = { body: { status: "processing" }, status: 202 };
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(server.asked.filter((entry) => entry.startsWith("POST /api/billing/checkout/verify"))).toHaveLength(2);

    server.view = paying();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText("Your plan is active.")).toBeTruthy();
    // Reported once more, and never again after it arrived.
    expect(server.asked.filter((entry) => entry.startsWith("POST /api/billing/checkout/verify"))).toHaveLength(2);
  });

  it("never asks a second time while the first question is open", async () => {
    await open(view(), { "POST /api/billing/checkout ": { body: READY }, "POST /api/billing/checkout/verify": { body: { status: "processing" } } });
    checkout.mockResolvedValue(PAYMENT);
    vi.useFakeTimers();
    let answer: (() => void) | undefined;
    await click("Choose Creator");
    const quick = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => url === "/api/billing/refresh"
      ? new Promise((resolve) => { server.asked.push("slow refresh"); answer = () => resolve(new Response(JSON.stringify({ data: server.view }))); })
      : quick(url, init)));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(asked("slow refresh")).toBe(1);
    await act(async () => { answer!(); await vi.advanceTimersByTimeAsync(3_000); });
    expect(asked("slow refresh")).toBe(2);
  });

  it("offers no second payment after the wait, nor after a reload", async () => {
    await open(view(), { "POST /api/billing/checkout ": { body: READY }, "POST /api/billing/checkout/verify": { body: { status: "processing" } } });
    checkout.mockResolvedValue(PAYMENT);
    vi.useFakeTimers();
    await click("Choose Growth");
    server.view = view({ paymentProcessing: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
    expect(screen.getByText(/Razorpay is still confirming your plan\. It starts by itself, so please don’t pay again\./)).toBeTruthy();
    expect(button("Choose Growth").hasAttribute("disabled")).toBe(true);
    vi.useRealTimers();
    cleanup();
    invalidateWorkspaceResource("billing");

    await open(view({ paymentProcessing: true }));
    expect(screen.getByRole("status").textContent).toContain("still confirming an earlier payment");
    expect(button("Choose Growth").hasAttribute("disabled")).toBe(true);
  });

  it("says that a payment never came, and lets the customer choose a plan again", async () => {
    await open(view({ paymentNotReceived: true }), { "POST /api/billing/checkout ": { body: READY } });
    checkout.mockResolvedValue({ dismissed: true });
    expect(screen.getByRole("status").textContent).toBe("The payment for the plan you chose did not arrive, so that plan has not started. Choose a plan below to try again.");
    server.view = view();
    await click("Choose Growth");
    await waitFor(() => expect(checkout).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("looks again when Razorpay's window was closed, in case the payment went through", async () => {
    await open(view(), { "POST /api/billing/checkout ": { body: READY } });
    checkout.mockImplementation(async () => { server.view = paying(); return { dismissed: true }; });
    await click("Choose Creator");
    await waitFor(() => expect(asked("POST /api/billing/refresh")).toBe(1));
    expect(await screen.findByText("Creator plan")).toBeTruthy();
    expect(button("Your current plan").hasAttribute("disabled")).toBe(true);
  });

  it("does not claim that a change failed when its answer was lost", async () => {
    await open(paying(), { "POST /api/billing/change-plan": { body: { status: "confirming" } } });
    await click("Choose Growth");
    server.view = paying({ pendingPlanId: "plan_growth", pendingInterval: "MONTHLY", unconfirmedAction: "change_now" });
    await click("Switch to Growth");
    const notice = await screen.findByRole("group", { name: "Plan change" });
    expect(notice.textContent).toContain("It may have worked already, so please don’t repeat it.");
    expect(within(notice).queryByRole("button")).toBeNull();
    expect(button("Choose Agency").hasAttribute("disabled")).toBe(true);
    cleanup();
    invalidateWorkspaceResource("billing");

    await open(paying(), { "POST /api/billing/cancel": "lost" });
    await click("Cancel at period end");
    await click("Cancel subscription");
    expect((await screen.findByRole("alert")).textContent).toContain("this may or may not have worked");
  });

  it("repeats the server's own words for a refusal and for an outage", async () => {
    await open(paying(), { "POST /api/billing/cancel": { status: 503, body: { error: "provider_unavailable", message: "Razorpay could not be reached. Nothing was changed. Try again in a few minutes." } } });
    await click("Cancel at period end");
    await click("Cancel subscription");
    expect((await screen.findByRole("alert")).textContent).toBe("Razorpay could not be reached. Nothing was changed. Try again in a few minutes.");
  });
});

describe("Billing when plans change", () => {
  it("starts a bigger plan today and names the charge first", async () => {
    await open(paying(), { "POST /api/billing/change-plan": { body: { status: "changed" } } });
    await click("Choose Growth");
    expect(screen.getByRole("group", { name: "Confirm switching to Growth" }).textContent)
      .toContain(`Growth starts right away. Razorpay charges about ₹150 today for the rest of this billing period, then ₹499 a month from ${onDay(15)}.`);
    server.view = paying({ planId: "plan_growth", planName: "Growth", pricePaise: 49_900 }, { entitlementPlanKey: "growth", entitlementPlanName: "Growth" });
    await click("Switch to Growth");
    expect(await screen.findByText("You’re on Growth now.")).toBeTruthy();
    expect(screen.getByText("₹499 a month")).toBeTruthy();
  });

  it("offers a customer who pays by UPI to start the new plan on the same day", async () => {
    await open(paying({ paymentMethod: "upi" }), { "POST /api/billing/change-plan": { status: 409, body: { error: "change_refused", message: "no" } }, "POST /api/billing/start-over": { body: READY } });
    checkout.mockResolvedValue({ dismissed: true });
    await click("Choose Growth");
    await click("Switch to Growth");
    const offer = await screen.findByRole("group", { name: "Start Growth today" });
    expect(offer.textContent).toContain("Razorpay can’t change a subscription that is paid by UPI. Nothing was changed or charged.");
    expect(offer.textContent).toContain("is not refunded");
    expect(screen.queryByRole("alert")).toBeNull();
    await click("Start Growth today");
    expect(server.asked).toContain(`POST /api/billing/start-over ${JSON.stringify({
      plan: "growth", interval: "MONTHLY", shown: { standing: "running", planId: "plan_creator", interval: "MONTHLY", paidThroughAt: creator.paidThroughAt },
    })}`);
  });

  it("shows a scheduled change with the next price, and takes it back", async () => {
    await open(paying({ pendingPlanId: "plan_creator", pendingInterval: "ANNUAL" }), { "DELETE /api/billing/change-plan": { body: { status: "kept" } } });
    expect(screen.getByRole("group", { name: "Plan change" }).textContent).toContain(`Creator (annual) starts on ${onDay(15)}. You keep Creator until then.`);
    expect(screen.getByText(`Next payment ₹1,990 on ${onDay(15)}`)).toBeTruthy();
    server.view = paying();
    await click("Undo");
    expect(await screen.findByText("The scheduled change is taken back. Your plan stays as it is.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Plan change" })).toBeNull();
  });

  it("asks a customer whose subscription is ending to wait or to start again, and never schedules a change", async () => {
    await open(paying({ cancelAtPeriodEnd: true }));
    expect(screen.getByText(`Ends on ${onDay(15)}`)).toBeTruthy();
    await click("Choose Growth");
    const offer = screen.getByRole("group", { name: "Start Growth today" });
    expect(offer.textContent).toContain(`choose Growth on that day to go on without paying twice`);
    await click("Not now");
    expect(asked("POST /api/billing/change-plan")).toBe(0);
  });

  it("opens the plans on the period the customer pays by", async () => {
    await open(paying({ interval: "ANNUAL", pricePaise: 199_000 }));
    expect((screen.getByRole("radio", { name: /Annual/ }) as HTMLInputElement).checked).toBe(true);
    expect(button("Your current plan")).toBeTruthy();
  });

  it("keeps an ended subscription as a memory: no cancelling, and a new one can start", async () => {
    await open(view({ subscription: { ...creator, status: "CANCELLED", cancelAtPeriodEnd: true, accessEndsAt: day(-5), paidThroughAt: day(-5), currentPeriodEnd: day(-5) } }), { "POST /api/billing/checkout ": { body: READY } });
    checkout.mockResolvedValue({ dismissed: true });
    expect(screen.getByText(`Paid features ended on ${onDay(-5)}.`)).toBeTruthy();
    expect(document.body.textContent).not.toContain("Cancellation");
    expect(screen.queryByRole("region", { name: "Danger zone" })).toBeNull();
    await click("Choose Creator");
    await waitFor(() => expect(checkout).toHaveBeenCalled());
  });
});

describe("Billing shows what the workspace really has", () => {
  it("names a plan the owner made and measures against its limits", async () => {
    await open(view({
      entitlementPlanKey: "studio_deal", entitlementPlanName: "Studio deal", deliveriesUsed: 40_000,
      limits: { monthlyDeliveryLimit: 60_000, instagramConnectionLimit: 7, facebookConnectionLimit: null, memberLimit: 4 },
    }));
    expect(screen.getByText("Studio deal plan")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "Monthly delivery usage" }).getAttribute("aria-valuemax")).toBe("60000");
    expect(screen.getByText("20,000 deliveries left this month")).toBeTruthy();
    expect(document.body.textContent).not.toContain("Choose a plan below to upgrade");
  });

  it("shows a plan without a monthly limit as just that", async () => {
    await open(view({ entitlementPlanKey: "studio_deal", entitlementPlanName: "Studio deal", deliveriesUsed: 40_000, limits: { monthlyDeliveryLimit: null } }));
    expect(screen.getByText("· no limit", { exact: false })).toBeTruthy();
    expect(screen.queryByText(/deliveries left this month/)).toBeNull();
  });

  it("names what waits for room, an invite's end, and the price of the plan that is paid for", async () => {
    await open(paying({}, {
      entitlementPlanKey: "growth", entitlementPlanName: "Growth", inviteAccess: { planName: "Growth", expiresAt: day(20) },
      waiting: { accounts: [{ id: "a", name: "@shop.two" }], automations: [{ id: "b", name: "Diwali offer" }, { id: "c", name: "Welcome" }], sequences: [] },
    }));
    expect(screen.getByText("₹199 a month for Creator")).toBeTruthy();
    expect(screen.getByText(`Active until ${onDay(20)}.`)).toBeTruthy();
    const waiting = screen.getByRole("region", { name: "Waiting for room in your plan" });
    expect(within(waiting).getByText("1 account")).toBeTruthy();
    expect(within(waiting).getByText("@shop.two")).toBeTruthy();
    expect(within(waiting).getByText("2 automations")).toBeTruthy();
    expect(within(waiting).getByText("Diwali offer, Welcome")).toBeTruthy();
  });

  it("explains a Fix payment link that led nowhere", async () => {
    server = { view: paying(failed), answers: {}, asked: [] };
    await act(async () => { render(<BillingSettings paymentPageFailed />); });
    expect((await screen.findByRole("alert")).textContent).toContain("Razorpay’s page could not be opened.");
    expect(screen.getByRole("heading", { name: "Plan and usage" })).toBeTruthy();
  });
});
