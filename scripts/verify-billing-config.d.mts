type Env = Record<string, string | undefined>;

export function validateBillingConfig(env: Env): { ok: boolean; errors: string[]; webhookUrl: string | undefined; planVariables: string[] };
/** Every Razorpay plan in the settings, with what Linkar tells customers it costs. */
export function expectedPlans(env: Env): Array<{ name: string; id: string; period: "monthly" | "yearly"; amount: number }>;
export function checkRazorpayPrices(env: Env, fetchImpl?: typeof fetch): Promise<string[]>;
