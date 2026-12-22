/**
 * What the pricing page shows, in paise. The production image holds no
 * TypeScript, so the prices of src/lib/billing/catalog.ts stand here again;
 * verify-billing-config.test.ts fails when the two differ.
 */
const SHOWN_PRICES = {
  RAZORPAY_PLAN_CREATOR_MONTHLY_ID: { period: "monthly", amount: 19_900 },
  RAZORPAY_PLAN_CREATOR_ANNUAL_ID: { period: "yearly", amount: 199_000 },
  RAZORPAY_PLAN_GROWTH_MONTHLY_ID: { period: "monthly", amount: 49_900 },
  RAZORPAY_PLAN_GROWTH_ANNUAL_ID: { period: "yearly", amount: 499_000 },
  RAZORPAY_PLAN_AGENCY_MONTHLY_ID: { period: "monthly", amount: 99_900 },
  RAZORPAY_PLAN_AGENCY_ANNUAL_ID: { period: "yearly", amount: 999_000 },
};
const PLAN_VARIABLES = Object.keys(SHOWN_PRICES);
/** As in src/lib/env.ts: with any other entry the app does not start. */
const RETIRED_PLAN = /^(plan_[A-Za-z0-9_]+):(?:creator|growth|agency):(MONTHLY|ANNUAL):([1-9]\d{0,8})$/;

const SECRET_VARIABLES = ["RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
const REQUIRED_VARIABLES = ["RAZORPAY_KEY_ID", ...SECRET_VARIABLES, ...PLAN_VARIABLES, "WORKER_HEALTH_URL"];
const EXPECTED_WEBHOOK_URL = "https://app.linkar.in/api/razorpay/webhook";

function isValidWorkerHealthUrl(value) {
  try {
    const url = new URL(value ?? "");
    if (url.protocol === "https:") return true;
    // The private application network keeps the worker unreachable publicly.
    // The web container reaches this exact origin over that isolated network.
    return url.protocol === "http:" && url.hostname === "worker" && url.port === "3001" && url.pathname === "/health";
  } catch {
    return false;
  }
}

function retiredPlans(env) {
  return (env.RAZORPAY_RETIRED_PLANS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [, id, interval, amount] = RETIRED_PLAN.exec(entry) ?? [];
    return id ? { name: "RAZORPAY_RETIRED_PLANS", id, period: interval === "MONTHLY" ? "monthly" : "yearly", amount: Number(amount) } : null;
  });
}

/** Every Razorpay plan in the settings, with what Linkar tells customers it costs. */
export function expectedPlans(env) {
  return [...PLAN_VARIABLES.map((name) => ({ name, id: env[name]?.trim(), ...SHOWN_PRICES[name] })), ...retiredPlans(env).filter(Boolean)];
}

function rupees(paise) {
  return `₹${(paise / 100).toLocaleString("en-IN")}`;
}

/** "₹499 a month", "₹199 every 3 months", "199 USD a month" */
function priceOf({ amount, currency, period, interval }) {
  const unit = { daily: "day", weekly: "week", monthly: "month", yearly: "year" }[period] ?? period;
  return `${currency === "INR" ? rupees(amount) : `${amount / 100} ${currency}`} ${interval === 1 ? `a ${unit}` : `every ${interval} ${unit}s`}`;
}

/** Asks Razorpay what each plan really costs. One line for each that differs or could not be checked. */
export async function checkRazorpayPrices(env, fetchImpl = fetch) {
  const authorization = `Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID?.trim()}:${env.RAZORPAY_KEY_SECRET?.trim()}`).toString("base64")}`;
  const errors = [];
  for (const { name, id, period, amount } of expectedPlans(env)) {
    let status = 0;
    let plan = null;
    try {
      const response = await fetchImpl(`https://api.razorpay.com/v1/plans/${id}`, { headers: { authorization }, signal: AbortSignal.timeout(15_000) });
      status = response.status;
      if (response.ok) plan = await response.json();
    } catch {
      // No answer, or one that breaks off: reported below as not checked.
    }
    if (status === 401) return ["Razorpay does not accept RAZORPAY_KEY_ID with RAZORPAY_KEY_SECRET, so no price was checked"];
    if (status === 400 || status === 404) {
      errors.push(`${name}: this Razorpay account has no plan ${id}`);
    } else if (typeof plan?.item?.amount !== "number") {
      errors.push(`${name}: not checked, Razorpay gave no usable answer about ${id}${status && status !== 200 ? ` (status ${status})` : ""}`);
    } else if (plan.item.amount !== amount || plan.item.currency !== "INR" || plan.period !== period || plan.interval !== 1) {
      const charged = priceOf({ amount: plan.item.amount, currency: plan.item.currency, period: plan.period, interval: plan.interval });
      errors.push(`${name}: Razorpay charges ${charged} for ${id}, but Linkar shows ${priceOf({ amount, currency: "INR", period, interval: 1 })}`);
    }
  }
  return errors;
}

export function validateBillingConfig(env) {
  const errors = [];
  for (const name of REQUIRED_VARIABLES) {
    if (!env[name]?.trim()) errors.push(`${name} is required`);
  }
  for (const name of PLAN_VARIABLES) {
    const value = env[name]?.trim();
    if (value && !/^plan_[A-Za-z0-9_]+$/.test(value)) errors.push(`${name} must begin with plan_`);
  }
  if (env.NODE_ENV === "production" && env.RAZORPAY_KEY_ID?.trim() && !env.RAZORPAY_KEY_ID.trim().startsWith("rzp_live_")) {
    errors.push("RAZORPAY_KEY_ID must be a live-mode key in production");
  }
  const configuredPlanIds = PLAN_VARIABLES.map((name) => env[name]?.trim()).filter(Boolean);
  if (new Set(configuredPlanIds).size !== configuredPlanIds.length) {
    errors.push("Razorpay Plan IDs must be unique across tiers and billing intervals");
  }
  for (const retired of retiredPlans(env)) {
    if (!retired) errors.push("RAZORPAY_RETIRED_PLANS must list plan_id:creator|growth|agency:MONTHLY|ANNUAL:price in paise, separated by commas");
    else if (configuredPlanIds.includes(retired.id)) errors.push(`RAZORPAY_RETIRED_PLANS lists ${retired.id}, which is still sold`);
  }

  let webhookUrl;
  try {
    const appUrl = new URL(env.APP_URL ?? "");
    webhookUrl = new URL("/api/razorpay/webhook", appUrl).toString();
    if (appUrl.protocol !== "https:" || webhookUrl !== EXPECTED_WEBHOOK_URL) {
      errors.push(`APP_URL must derive ${EXPECTED_WEBHOOK_URL}`);
    }
  } catch {
    errors.push("APP_URL must be a valid HTTPS URL");
  }
  if (!isValidWorkerHealthUrl(env.WORKER_HEALTH_URL)) {
    errors.push("WORKER_HEALTH_URL must be HTTPS or the private container URL http://worker:3001/health");
  }

  return { ok: errors.length === 0, errors, webhookUrl, planVariables: PLAN_VARIABLES };
}

/** `--format-only` looks at the settings alone and sends nothing to Razorpay. */
async function main() {
  const formatOnly = process.argv.includes("--format-only");
  const result = validateBillingConfig(process.env);
  const errors = result.ok && !formatOnly ? await checkRazorpayPrices(process.env) : result.errors;
  if (errors.length) {
    console.error("Billing preflight failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log("Razorpay live-mode billing configuration is complete.");
  console.log(formatOnly ? "The prices at Razorpay were not checked." : `Razorpay charges the prices Linkar shows, for all ${expectedPlans(process.env).length} plans.`);
  console.log(`Webhook: ${result.webhookUrl}`);
  for (const name of result.planVariables) console.log(`${name}=${process.env[name]}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
