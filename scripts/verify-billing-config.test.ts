import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { BILLING_PLANS } from "../src/lib/billing/catalog";
import { checkRazorpayPrices, expectedPlans, validateBillingConfig } from "./verify-billing-config.mjs";

const script = fileURLToPath(new URL("./verify-billing-config.mjs", import.meta.url));
const required = [
  "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET",
  "RAZORPAY_PLAN_CREATOR_MONTHLY_ID", "RAZORPAY_PLAN_CREATOR_ANNUAL_ID",
  "RAZORPAY_PLAN_GROWTH_MONTHLY_ID", "RAZORPAY_PLAN_GROWTH_ANNUAL_ID",
  "RAZORPAY_PLAN_AGENCY_MONTHLY_ID", "RAZORPAY_PLAN_AGENCY_ANNUAL_ID",
] as const;

const completeEnv: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: "production",
  APP_URL: "https://app.linkar.in",
  WORKER_HEALTH_URL: "http://worker:3001/health",
  RAZORPAY_KEY_ID: "rzp_live_public_test_value",
  RAZORPAY_KEY_SECRET: "fake-key-secret-that-must-never-print",
  RAZORPAY_WEBHOOK_SECRET: "fake-webhook-secret-that-must-never-print",
  RAZORPAY_PLAN_CREATOR_MONTHLY_ID: "plan_creator_monthly_safe",
  RAZORPAY_PLAN_CREATOR_ANNUAL_ID: "plan_creator_annual_safe",
  RAZORPAY_PLAN_GROWTH_MONTHLY_ID: "plan_growth_monthly_safe",
  RAZORPAY_PLAN_GROWTH_ANNUAL_ID: "plan_growth_annual_safe",
  RAZORPAY_PLAN_AGENCY_MONTHLY_ID: "plan_agency_monthly_safe",
  RAZORPAY_PLAN_AGENCY_ANNUAL_ID: "plan_agency_annual_safe",
};

/** Without --format-only the script asks Razorpay, so these runs never leave it out. */
function run(env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [script, "--format-only"], { env, encoding: "utf8" });
}

/** Every plan as it should be at Razorpay, with some changed. */
function razorpay(changes: Record<string, object | number> = {}) {
  const plans = new Map(expectedPlans(completeEnv).map((plan) => [plan.id, { id: plan.id, period: plan.period, interval: 1, item: { amount: plan.amount, currency: "INR" } }]));
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${Buffer.from(`${completeEnv.RAZORPAY_KEY_ID}:${completeEnv.RAZORPAY_KEY_SECRET}`).toString("base64")}`);
    const id = String(url).replace("https://api.razorpay.com/v1/plans/", "");
    const change = changes[id];
    if (typeof change === "number") return Response.json({ error: { description: "no" } }, { status: change });
    return Response.json(change ?? plans.get(id) ?? {});
  });
}

describe("billing configuration preflight", () => {
  it("accepts a complete production mapping without printing secrets", () => {
    const result = run(completeEnv);
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(0);
    expect(output).toContain("https://app.linkar.in/api/razorpay/webhook");
    expect(output).toContain("plan_creator_monthly_safe");
    expect(output).not.toContain(completeEnv.RAZORPAY_KEY_SECRET);
    expect(output).not.toContain(completeEnv.RAZORPAY_WEBHOOK_SECRET);
  });

  it.each(required)("names a missing %s without exposing other values", (variable) => {
    const env = { ...completeEnv };
    delete env[variable];
    const result = run(env);
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toContain(variable);
    expect(output).not.toContain(completeEnv.RAZORPAY_KEY_SECRET);
    expect(output).not.toContain(completeEnv.RAZORPAY_WEBHOOK_SECRET);
  });

  it("rejects a non-plan ID and a non-production app origin", () => {
    const result = run({ ...completeEnv, APP_URL: "http://localhost:3000", RAZORPAY_PLAN_CREATOR_MONTHLY_ID: "price_wrong" });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toContain("APP_URL");
    expect(output).toContain("RAZORPAY_PLAN_CREATOR_MONTHLY_ID");
  });

  it("rejects a test-mode Razorpay key for production activation", () => {
    const result = run({ ...completeEnv, RAZORPAY_KEY_ID: "rzp_test_public_value" });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("RAZORPAY_KEY_ID must be a live-mode key");
  });

  it("rejects an arbitrary insecure worker endpoint", () => {
    const result = run({ ...completeEnv, WORKER_HEALTH_URL: "http://worker.internal/health" });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("WORKER_HEALTH_URL");
  });

  it("rejects reused plan IDs across tiers or billing intervals", () => {
    const result = run({
      ...completeEnv,
      RAZORPAY_PLAN_GROWTH_MONTHLY_ID: completeEnv.RAZORPAY_PLAN_CREATOR_MONTHLY_ID,
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("Razorpay Plan IDs must be unique");
  });

  it("requires the worker heartbeat endpoint without printing its value", () => {
    const env = { ...completeEnv };
    delete env.WORKER_HEALTH_URL;
    const result = run(env);
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toContain("WORKER_HEALTH_URL");
    expect(output).not.toContain(completeEnv.RAZORPAY_KEY_SECRET);
  });
});

describe("the prices at Razorpay", () => {
  it("are compared with what the pricing page shows", () => {
    const shown = Object.values(BILLING_PLANS).flatMap((plan) => [
      { name: `RAZORPAY_PLAN_${plan.key.toUpperCase()}_MONTHLY_ID`, period: "monthly", amount: plan.monthlyPaise },
      { name: `RAZORPAY_PLAN_${plan.key.toUpperCase()}_ANNUAL_ID`, period: "yearly", amount: plan.annualPaise },
    ]);
    expect(expectedPlans(completeEnv).map(({ name, period, amount }) => ({ name, period, amount }))).toEqual(shown);
  });

  it("are fine when all six match", async () => {
    const fetchImpl = razorpay();
    await expect(checkRazorpayPrices(completeEnv, fetchImpl)).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it("are refused when the monthly and the yearly plan are swapped", async () => {
    const env = { ...completeEnv, RAZORPAY_PLAN_GROWTH_MONTHLY_ID: completeEnv.RAZORPAY_PLAN_GROWTH_ANNUAL_ID, RAZORPAY_PLAN_GROWTH_ANNUAL_ID: completeEnv.RAZORPAY_PLAN_GROWTH_MONTHLY_ID };
    await expect(checkRazorpayPrices(env, razorpay())).resolves.toEqual([
      "RAZORPAY_PLAN_GROWTH_MONTHLY_ID: Razorpay charges ₹4,990 a year for plan_growth_annual_safe, but Linkar shows ₹499 a month",
      "RAZORPAY_PLAN_GROWTH_ANNUAL_ID: Razorpay charges ₹499 a month for plan_growth_monthly_safe, but Linkar shows ₹4,990 a year",
    ]);
  });

  it("are refused for another amount, currency or number of months", async () => {
    const plan = (item: object, interval = 1) => ({ period: "monthly", interval, item: { amount: 19_900, currency: "INR", ...item } });
    const charges = async (answer: object) => (await checkRazorpayPrices(completeEnv, razorpay({ plan_creator_monthly_safe: answer })))[0];
    expect(await charges(plan({ amount: 19_950 }))).toContain("Razorpay charges ₹199.5 a month");
    expect(await charges(plan({ currency: "USD" }))).toContain("Razorpay charges 199 USD a month");
    expect(await charges(plan({}, 3))).toContain("Razorpay charges ₹199 every 3 months");
  });

  it("are not called right when Razorpay does not answer", async () => {
    await expect(checkRazorpayPrices(completeEnv, razorpay({ plan_agency_annual_safe: 503, plan_growth_annual_safe: {}, plan_creator_monthly_safe: 400 }))).resolves.toEqual([
      "RAZORPAY_PLAN_CREATOR_MONTHLY_ID: this Razorpay account has no plan plan_creator_monthly_safe",
      "RAZORPAY_PLAN_GROWTH_ANNUAL_ID: not checked, Razorpay gave no usable answer about plan_growth_annual_safe",
      "RAZORPAY_PLAN_AGENCY_ANNUAL_ID: not checked, Razorpay gave no usable answer about plan_agency_annual_safe (status 503)",
    ]);
    await expect(checkRazorpayPrices(completeEnv, vi.fn(async () => { throw new TypeError("fetch failed"); }))).resolves.toHaveLength(6);
    const refused = vi.fn(async () => Response.json({}, { status: 401 }));
    await expect(checkRazorpayPrices(completeEnv, refused)).resolves.toEqual(["Razorpay does not accept RAZORPAY_KEY_ID with RAZORPAY_KEY_SECRET, so no price was checked"]);
    expect(refused).toHaveBeenCalledOnce();
  });

  it("include the old plans customers still pay on", async () => {
    const env = { ...completeEnv, RAZORPAY_RETIRED_PLANS: "plan_Old1:creator:MONTHLY:14900" };
    const old = { period: "monthly", interval: 1, item: { amount: 14_900, currency: "INR" } };
    await expect(checkRazorpayPrices(env, razorpay({ plan_Old1: old }))).resolves.toEqual([]);
    await expect(checkRazorpayPrices(env, razorpay({ plan_Old1: { ...old, item: { ...old.item, amount: 9_900 } } }))).resolves.toEqual([
      "RAZORPAY_RETIRED_PLANS: Razorpay charges ₹99 a month for plan_Old1, but Linkar shows ₹149 a month",
    ]);
  });

  it("names old plans the app could not start with, or that are still sold", () => {
    expect(validateBillingConfig({ ...completeEnv, RAZORPAY_RETIRED_PLANS: "plan_Old1:creator:monthly:149" }).errors).toEqual([
      "RAZORPAY_RETIRED_PLANS must list plan_id:creator|growth|agency:MONTHLY|ANNUAL:price in paise, separated by commas",
    ]);
    expect(validateBillingConfig({ ...completeEnv, RAZORPAY_RETIRED_PLANS: "plan_growth_monthly_safe:growth:MONTHLY:49900" }).errors).toEqual([
      "RAZORPAY_RETIRED_PLANS lists plan_growth_monthly_safe, which is still sold",
    ]);
  });

  it("are checked by the command itself, which fails when one is wrong and prints no secret", () => {
    const answers = (amount: number) => `globalThis.fetch = async (url) => {
      const plans = ${JSON.stringify(Object.fromEntries(expectedPlans(completeEnv).map((plan) => [plan.id, { period: plan.period, interval: 1, item: { amount: plan.amount, currency: "INR" } }])))};
      const plan = plans[String(url).split("/").at(-1)];
      if (String(url).endsWith("plan_agency_monthly_safe")) plan.item.amount = ${amount};
      return Response.json(plan);
    };`;
    const command = (amount: number) => spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(answers(amount))}`, script], { env: completeEnv, encoding: "utf8" });
    const right = command(99_900);
    expect(`${right.stdout}${right.stderr}`).toContain("Razorpay charges the prices Linkar shows, for all 6 plans.");
    expect(right.status).toBe(0);
    const wrong = command(9_990);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("RAZORPAY_PLAN_AGENCY_MONTHLY_ID: Razorpay charges ₹99.9 a month");
    expect(`${wrong.stdout}${wrong.stderr}`).not.toContain(completeEnv.RAZORPAY_KEY_SECRET);
  });
});
