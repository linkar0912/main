/**
 * Dev-only keys for Settings > Claude: one that works, one that runs out soon,
 * and one for each way a key ends. Making and ending keys works until the page
 * is loaded again, so every step can be looked at.
 */
import type { WorkspaceKeySummary } from "@/src/lib/workspace-mcp/keys";
import type { FixtureAnswer, PreviewScenario } from "./fixtures";

const KEYS_PATH = /^\/api\/workspace\/mcp-keys(?:\/([^/]+))?$/;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** As long as a real one, and no use anywhere. */
const PREVIEW_TOKEN = "lkapp_made-for-the-preview--it-works-nowhere-else";

const YOU = { email: "kavya@studiokavya.in", you: true };
const RIYA = { email: "riya.ops@studiokavya.in", you: false };
const KUNAL = { email: "kunal@studiokavya.in", you: false };

/** The keys on this page, per scenario: a new one, or one that was ended, stays. */
const kept = new Map<PreviewScenario, WorkspaceKeySummary[]>();

function json(body: unknown, status = 200): FixtureAnswer {
  return { kind: "json", status, body };
}

function someKeys(now: number): WorkspaceKeySummary[] {
  const day = (days: number) => new Date(now + days * DAY).toISOString();
  const key = (id: string, over: Partial<WorkspaceKeySummary>): WorkspaceKeySummary => ({
    id, label: "Claude on my computer", canWrite: true, tokenPrefix: "lkapp_made-f", createdAt: day(-12), expiresAt: day(78), lastUsedAt: null, status: "ACTIVE", owner: YOU, ...over,
  });
  return [
    key("key_kavya", { lastUsedAt: new Date(now - 4 * 60_000).toISOString() }),
    key("key_riya", { label: "Claude on the studio laptop", canWrite: false, createdAt: day(-85), expiresAt: day(5), lastUsedAt: day(-1), owner: RIYA }),
    key("key_kunal", { createdAt: day(-30), expiresAt: day(60), lastUsedAt: day(-21), status: "SIGNED_OUT", owner: KUNAL }),
    key("key_old", { label: "Claude on my old laptop", createdAt: day(-120), expiresAt: day(-30), lastUsedAt: day(-33), status: "EXPIRED" }),
    key("key_trial", { label: "Trying it out", canWrite: false, createdAt: day(-121), expiresAt: day(-91), status: "REVOKED" }),
  ];
}

export function claudeAnswer(verb: string, path: string, scenario: PreviewScenario, rawBody: unknown): FixtureAnswer | null {
  const match = KEYS_PATH.exec(path);
  if (!match) return null;
  if (scenario === "slow") return { kind: "hang" };
  if (scenario === "error") return json({ error: "Service temporarily unavailable" }, 500);
  const now = Date.now();
  const keys = kept.get(scenario) ?? (scenario === "empty" ? [] : someKeys(now));

  if (verb === "GET" && !match[1]) return json({ data: { address: "https://app.linkar.in/api/mcp", days: [30, 90, 365], seesAll: true, keys } });
  if (verb === "POST" && !match[1]) {
    const { label, canWrite, days } = JSON.parse(String(rawBody)) as { label: string; canWrite: boolean; days: number };
    const key: WorkspaceKeySummary = {
      id: `key_${now}`, label, canWrite, tokenPrefix: PREVIEW_TOKEN.slice(0, 12), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + days * DAY).toISOString(), lastUsedAt: null, status: "ACTIVE", owner: YOU,
    };
    kept.set(scenario, [key, ...keys]);
    return json({ data: { key, token: PREVIEW_TOKEN } }, 201);
  }
  if (verb === "DELETE") {
    const found = keys.find((key) => key.id === match[1]);
    if (!found) return json({ error: "This key does not exist any more." }, 404);
    const ended: WorkspaceKeySummary = { ...found, status: "REVOKED" };
    kept.set(scenario, keys.map((key) => (key === found ? ended : key)));
    return json({ data: ended });
  }
  return null;
}
