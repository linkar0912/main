import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";

export type PlanRow = WorkspaceLimits & { id: string; key: string; name: string };

/** The plans as the database enforces them (prisma/seed.ts; catalog.test.ts holds it equal to production's). */
export const planRows = Object.fromEntries(
  [...readFileSync(join(process.cwd(), "prisma/seed.ts"), "utf8").matchAll(/\{ id: "plan_[^}]+\}/g)]
    .map(([literal]) => JSON.parse(literal.replace(/(\w+):/g, "\"$1\":").replace(/(\d)_(\d)/g, "$1$2")) as PlanRow)
    .map((plan) => [plan.key, plan]),
) as Record<"free" | "creator" | "growth" | "agency", PlanRow>;
