// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BILLING_PLANS, FREE_BILLING_PLAN } from "@/src/lib/billing/catalog";

const plans = [FREE_BILLING_PLAN, ...Object.values(BILLING_PLANS)];

/** The finder with Facebook Pages open to new customers, or still waiting for Meta. */
async function finder(pagesOpen: boolean) {
  vi.resetModules();
  vi.doMock("@/src/lib/facebook/availability", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/src/lib/facebook/availability")>()), FACEBOOK_PAGES_OPEN: pagesOpen,
  }));
  const { PlanFinder, finderSteps } = await import("./pricing-finder");
  render(<PlanFinder />);
  const region = within(screen.getByRole("region", { name: "Find your plan" }));
  const pick = (...labels: string[]) => {
    for (const label of labels) fireEvent.click(region.getByRole("button", { name: new RegExp(`^${label}`) }));
    fireEvent.click(region.getByRole("button", { name: /Next step|See my plan/ }));
  };
  const question = () => region.getByRole("heading", { level: 3 }).textContent;
  const plan = () => region.getByRole("link", { name: /^Start with/ }).textContent?.replace("Start with ", "").trim();
  return { region, pick, question, plan, finderSteps };
}

afterEach(() => {
  cleanup();
  vi.doUnmock("@/src/lib/facebook/availability");
});

describe("plan finder", () => {
  it("has one answer per plan for every limit, so no answer can lead to a plan that is too small", async () => {
    const { finderSteps } = await finder(true);
    const measured = finderSteps.filter((step) => step.limit);
    expect(measured.map((step) => step.limit)).toEqual(["instagramConnectionLimit", "facebookConnectionLimit", "monthlyDeliveryLimit", "memberLimit"]);
    for (const { limit, options } of measured) expect(options.map((option) => option.needs)).toEqual([...plans.map((plan) => plan[limit!]), Infinity]);
  });

  it("knows that Story replies are part of Free", async () => {
    const { pick, plan } = await finder(false);
    pick("Story replies");
    pick("Just one");
    pick("Under 1,000");
    pick("Just me");
    expect(plan()).toBe("Free");
  });

  it("recommends the plan that has room for every account", async () => {
    const { pick, plan, region } = await finder(false);
    pick("Instagram comments");
    pick("Three to five");
    pick("Under 1,000");
    pick("Just me");
    expect(plan()).toBe("Growth");
    expect(region.getByText("50 automations across 5 Instagram accounts")).toBeTruthy();
  });

  it("says so when no plan is big enough", async () => {
    const { pick, plan, region } = await finder(false);
    pick("Instagram DMs");
    pick("More than ten");
    pick("Under 1,000");
    pick("Just me");
    expect(plan()).toBe("Agency");
    expect(region.getByText(/Agency is our largest plan, and your answers go beyond it/)).toBeTruthy();
    expect(region.getByRole("link", { name: "Write to us" }).getAttribute("href")).toBe("/contact");
  });

  it("does not offer Facebook Pages while a new Page can't be connected", async () => {
    const { region } = await finder(false);
    expect(region.queryByRole("button", { name: /Facebook/ })).toBeNull();
    expect(region.queryByRole("button", { name: /Messenger/ })).toBeNull();
  });

  it("asks for Instagram accounts and Facebook Pages separately, and only for what was picked", async () => {
    const { region, pick, question, plan } = await finder(true);
    fireEvent.click(region.getByRole("button", { name: /^Facebook Page comments/ }));
    // Public comment replies only: no inbox and no Messenger.
    expect(region.getByText("Commented on your Page post")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/inbox|Messenger/i);
    pick("Instagram comments");
    expect(question()).toBe("How many Instagram accounts do you run?");
    pick("Just one");
    expect(question()).toBe("How many Facebook Pages do you run?");
    pick("Six to ten");
    fireEvent.click(region.getByRole("button", { name: "Back" }));
    fireEvent.click(region.getByRole("button", { name: "Back" }));
    fireEvent.click(region.getByRole("button", { name: "Back" }));
    // Pages are no longer wanted, so the answer about them no longer counts.
    pick("Facebook Page comments");
    fireEvent.click(region.getByRole("button", { name: /^Next step/ }));
    expect(question()).toBe("How many replies go out each month?");
    pick("Under 1,000");
    pick("Me and one other");
    expect(plan()).toBe("Creator");
    expect(region.getByText("20 automations across 2 Instagram accounts and 2 Facebook Pages")).toBeTruthy();
  });
});
