// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const { PreviewFetch } = await import("../_preview/preview-fetch");
const { SettingsPreviewVariants } = await import("./settings-preview-variants");
const { SettingsScreen } = await import("@/src/components/settings-screen");

async function open(query = "") {
  window.history.replaceState({}, "", `/dev-preview/workspace/settings?section=claude${query}`);
  await act(async () => { render(<PreviewFetch><SettingsPreviewVariants><SettingsScreen /></SettingsPreviewVariants></PreviewFetch>); });
}
const states = () => [...document.querySelectorAll(".claude-key .status-chip")].map((chip) => chip.textContent);

afterEach(cleanup);

describe("Settings preview: Claude", () => {
  it("has a key in every state, and ends one", async () => {
    await open();
    expect(await screen.findByRole("region", { name: "Keys in this workspace" })).toBeTruthy();
    expect(states()).toEqual(["Working", "Runs out soon", "Ended", "Run out", "Ended"]);

    fireEvent.click(screen.getByRole("button", { name: "End Claude on the studio laptop of riya.ops@studiokavya.in" }));
    fireEvent.click(screen.getByRole("button", { name: "End key" }));
    await vi.waitFor(() => expect(states()).toEqual(["Working", "Ended", "Ended", "Run out", "Ended"]));
  });

  it("shows a workspace without keys, a failed load and a slow one", async () => {
    await open("&state=empty");
    expect(await screen.findByText("No keys yet")).toBeTruthy();
    cleanup();

    await open("&state=error");
    expect((await screen.findByText(/Could not load your keys/)).closest("[role=alert]")).toBeTruthy();
    cleanup();

    await open("&state=slow");
    expect(screen.getByLabelText("Loading your keys")).toBeTruthy();
  });

  it("has long names and addresses, for narrow screens", async () => {
    await open("&variant=long");
    expect(await screen.findAllByText("Claude on the computer at the front desk of the new studio")).toHaveLength(5);
    expect(screen.getAllByText(/operations\.and\.partnerships\.team\.lead@studiokavyahandloom\.co\.in/)).toHaveLength(5);
  });

  it("shows a key right after it was made, which is the only time there is one", async () => {
    await open("&state=empty&variant=claude-made");
    const made = await screen.findByRole("group", { name: "Your key is ready" });
    expect(within(made).getByText(/^claude mcp add .* "Authorization: Bearer lkapp_made-for-the-preview--it-works-nowhere-else"$/)).toBeTruthy();
    expect(states()).toEqual(["Working"]);
  });
});
