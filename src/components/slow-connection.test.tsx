// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetMedia } from "@/src/lib/client/media-pages";
import { ANSWER_LIMIT_MS } from "@/src/lib/client/time-limit";
import { noAnswer } from "@/src/test/no-answer";

vi.mock("next/navigation", () => ({ usePathname: () => "/insights", useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn() }) }));
// Facebook Pages are offered here; facebook-offer.test.tsx has the workspaces where they are not.
vi.mock("./facebook-offer", () => ({ useFacebookOffer: () => ({ offered: true, waiting: null }) }));

const { AutomationActivity } = await import("./automation-activity");
const { AutomationEditorScreen } = await import("./automation-editor-screen");
const { clearAutomationsCache } = await import("./automation-list");
const { AutomationsScreen } = await import("./automations-screen");
const { BroadcastsScreen } = await import("./broadcasts-screen");
const { ContactDetailModal } = await import("./contact-detail-modal");
const { ContactsScreen } = await import("./contacts-screen");
const { FacebookActivity } = await import("./inbox/facebook-activity");
const { InsightsPanel } = await import("./insights-panel");
const { InsightsScreen } = await import("./insights-screen");
const { MediaPicker } = await import("./media-picker");
const { YourPlanCard } = await import("./onboarding/home-onboarding");
const { SequencesScreen } = await import("./sequences-screen");
const { TemplatePickerModal } = await import("./template-picker-modal");
const { TrackedLinksPanel } = await import("./tracked-links-panel");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearAutomationsCache();
  forgetMedia();
});

const SCREENS: Array<[string, () => React.ReactElement]> = [
  ["Activity", () => <AutomationActivity automationId="auto_1" />],
  ["the editor", () => <AutomationEditorScreen automationId="auto_1" embedded />],
  ["Automations", () => <AutomationsScreen />],
  ["Broadcasts", () => <BroadcastsScreen />],
  ["Contacts", () => <ContactsScreen />],
  ["a contact", () => <ContactDetailModal contactId="contact_1" onClose={() => undefined} onUpdated={() => undefined} />],
  ["Facebook comments", () => <FacebookActivity />],
  ["the plan use beside an activity feed", () => <InsightsPanel automationId="auto_1" />],
  ["Insights", () => <InsightsScreen />],
  ["the post picker", () => <MediaPicker accountId="" selectedIds={[]} onChange={() => undefined} />],
  ["Sequences", () => <SequencesScreen />],
];

describe("on a connection that hangs", () => {
  it.each(SCREENS)("%s says so in the end, and does not load for ever", async (_name, screenOf) => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: RequestInit) => noAnswer(init)));
    render(screenOf());
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS - 1_000));
    expect(screen.queryAllByRole("alert")).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/signal|aborted|undefined/i);
  });

  it("Home's setup card still offers every template", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: RequestInit) => noAnswer(init)));
    render(<YourPlanCard connected onDismiss={() => undefined} onBrowseTemplates={() => undefined} />);
    expect(document.body.textContent).not.toContain("couldn’t load");
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS + 1_000));
    expect(screen.getByText("Your recommendations couldn’t load. You can still pick from every template.")).toBeTruthy();
  });

  it("the template picker says that the Pages did not load", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: RequestInit) => noAnswer(init)));
    render(<TemplatePickerModal onClose={() => undefined} />);
    fireEvent.click(screen.getByRole("button", { name: "Facebook" }));
    expect(screen.getAllByText(/Loading your/i).length).toBeGreaterThan(0);
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS + 1_000));
    expect(screen.getByRole("alert").textContent).toMatch(/could not load/i);
    expect(screen.queryByText(/Loading your/i)).toBeNull();
  });

  it("a link says that its clicks did not load", async () => {
    vi.useFakeTimers();
    const link = { id: "link_1", slug: "sale", destination: "https://example.com/sale", createdAt: "2026-12-20T10:00:00.000Z" };
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => String(input).endsWith("/stats") ? noAnswer(init) : Response.json({ data: [link] })));
    render(<TrackedLinksPanel />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    fireEvent.click(screen.getByRole("button", { name: /View stats/ }));
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_LIMIT_MS + 1_000));
    expect(screen.getByRole("alert").textContent).toContain("Could not load stats. Check your connection and try again.");
  });
});

describe("an answer that breaks off half way", () => {
  it.each(SCREENS.filter(([name]) => !name.startsWith("the plan use")))("%s does not read it as nothing there", async (_name, screenOf) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"data\": [{", { status: 200 })));
    render(screenOf());
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/JSON|Unexpected/);
    expect(document.body.textContent).not.toMatch(/No (automations|sequences|broadcasts|Instagram media)\b.*yet/);
  });
});

describe("a broadcast that is going out", () => {
  let hidden = false;
  beforeEach(() => {
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  });

  function look(to: "hidden" | "shown") {
    hidden = to === "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  }

  it("is followed while someone looks, and not in a hidden tab", async () => {
    vi.useFakeTimers();
    const row = { id: "b1", name: "Offer", status: "RUNNING", segment: "all_contacts", total: 10, sent: 3, failed: 0, skipped: 0 };
    const fetchMock = vi.fn(async () => Response.json({ data: [row] }));
    vi.stubGlobal("fetch", fetchMock);
    render(<BroadcastsScreen />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    act(() => look("hidden"));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    row.sent = 9;
    await act(async () => look("shown"));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(document.body.textContent).toContain("9 of 10 sent");
  });

  it("is not asked about again before the last answer is in", async () => {
    vi.useFakeTimers();
    let answer = () => undefined as void;
    const row = { id: "b1", name: "Offer", status: "RUNNING", segment: "all_contacts", total: 10, sent: 3, failed: 0, skipped: 0 };
    const fetchMock = vi.fn(async () => Response.json({ data: [row] }));
    vi.stubGlobal("fetch", fetchMock);
    render(<BroadcastsScreen />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    fetchMock.mockImplementation(() => new Promise((resolve) => { answer = () => resolve(Response.json({ data: [row] })); }));
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => answer());
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("the post picker", () => {
  const post = (id: string) => ({ id, caption: `Post ${id}`, mediaType: "IMAGE", mediaProductType: "FEED", permalink: `https://instagram.com/p/${id}`, mediaUrl: `https://cdn.example/${id}.jpg`, timestamp: "2026-08-20T08:00:00.000Z" });

  it("shows the posts it already has when it opens again, and new ones in front", async () => {
    let now = Date.parse("2026-12-23T10:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    let posts = [post("a"), post("b")];
    const fetchMock = vi.fn(async () => Response.json({ data: posts, paging: {} }));
    vi.stubGlobal("fetch", fetchMock);
    const names = () => screen.getAllByRole("checkbox").map((card) => card.querySelector(".media-caption")?.textContent);

    const first = render(<MediaPicker accountId="" selectedIds={[]} onChange={() => undefined} />);
    await screen.findAllByRole("checkbox");
    first.unmount();

    // A step back in the builder: there at once, without asking Instagram.
    const again = render(<MediaPicker accountId="" selectedIds={[]} onChange={() => undefined} />);
    expect(names()).toEqual(["Post a", "Post b"]);
    await act(async () => undefined);
    expect(fetchMock).toHaveBeenCalledOnce();
    again.unmount();

    // Two minutes later, with a post published in between.
    now += 120_000;
    posts = [post("new"), ...posts];
    render(<MediaPicker accountId="" selectedIds={[]} onChange={() => undefined} />);
    expect(names()).toEqual(["Post a", "Post b"]);
    await waitFor(() => expect(names()).toEqual(["Post new", "Post a", "Post b"]));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still fills in a post that was chosen before it opened, from the posts it has", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [post("a")], paging: {} })));
    render(<MediaPicker accountId="" selectedIds={[]} onChange={() => undefined} />).unmount();
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await act(async () => undefined);
    const onChange = vi.fn();
    render(<MediaPicker accountId="" selectedIds={["a"]} onChange={onChange} />);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(["a"], [expect.objectContaining({ id: "a", caption: "Post a" })]));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(onChange).toHaveBeenLastCalledWith([], []);
  });
});
