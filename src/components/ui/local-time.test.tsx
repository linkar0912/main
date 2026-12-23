// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminMcpKeysPanel } from "../admin/admin-mcp-keys-panel";
import { AutomationSummary } from "../automation-summary";
import type { FlowDefinitionV1 } from "@/src/lib/automation/types";
import type { AutomationRecord } from "@/src/lib/repository";

const zone = process.env.TZ;
afterEach(() => {
  cleanup();
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
});

/** The page as a server in UTC writes it, and then as it starts in a browser in India. */
function openInIndia(page: ReactElement) {
  const container = document.body.appendChild(document.createElement("div"));
  process.env.TZ = "UTC";
  container.innerHTML = renderToString(page);
  const shown = () => {
    const copy = container.cloneNode(true) as HTMLElement;
    copy.querySelectorAll<HTMLElement>("[style*=hidden]").forEach((place) => { place.textContent = "…"; });
    return copy.textContent;
  };
  const before = shown();
  process.env.TZ = "Asia/Kolkata";
  const onRecoverableError = vi.fn();
  render(page, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  return { before, after: shown() };
}

function automation(schedule: FlowDefinitionV1["schedule"]): AutomationRecord {
  return {
    id: "automation_1", workspaceId: "workspace_1", provider: "INSTAGRAM", name: "Diwali sale", status: "ACTIVE", version: 1, priority: 0,
    definition: { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "20% off" }], schedule },
    createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

describe("an exact time on a page the server writes", () => {
  it("is never the server's own for the start and end of an automation", () => {
    // 9:00 am and 1:30 am in India; the second one is the day before in UTC.
    const { before, after } = openInIndia(<AutomationSummary automation={automation({ startsAt: "2026-12-24T03:30:00.000Z", endsAt: "2026-12-26T20:00:00.000Z" })} />);
    expect(before).toContain("It runs from … until ….");
    expect(before).not.toContain("No daily limit or end date");
    expect(after).toMatch(/It runs from 24 Dec 2026, 9:00\sam until 27 Dec 2026, 1:30\sam\./);
  });

  it("goes with only a start or only an end, too", () => {
    expect(openInIndia(<AutomationSummary automation={automation({ startsAt: "2026-12-24T03:30:00.000Z" })} />).after).toMatch(/It runs from 24 Dec 2026, 9:00\sam\./);
    expect(openInIndia(<AutomationSummary automation={automation({ endsAt: "2026-12-26T20:00:00.000Z" })} />).after).toMatch(/It runs until 27 Dec 2026, 1:30\sam\./);
    expect(openInIndia(<AutomationSummary automation={automation(undefined)} />).after).toContain("No daily limit or end date.");
  });

  it("is never the server's own in the owner console's list of keys", () => {
    const { before, after } = openInIndia(<AdminMcpKeysPanel mcpUrl="https://admin.linkar.in/api/admin/mcp" initialKeys={[{
      id: "mcpkey_1", label: "Work laptop", scope: "WRITE", tokenPrefix: "lkadm_AAAAAA", status: "ACTIVE", revokedAt: null,
      createdAt: "2026-12-20T09:00:00.000Z", expiresAt: "2027-01-19T20:00:00.000Z", lastUsedAt: "2026-12-22T20:00:00.000Z",
    }]} />);
    expect(before).toContain("Expires … · Last used …");
    expect(after).toMatch(/Expires 20 Jan 2027 · Last used 23 Dec 2026, 1:30\sam/);
    expect(within(screen.getByText("Work laptop").closest("li")!).getByText(/Expires/)).toBeTruthy();
  });
});
