// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerConfirm } from "@/src/test/answer-confirm";
import { AutomationBuilder } from "./automation-builder";
import { getTemplateById } from "@/src/lib/automation/templates";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "@/src/lib/automation/types";

// Facebook Pages are offered here; facebook-offer.test.tsx has the workspaces where they are not.
vi.mock("./facebook-offer", () => ({ useFacebookOffer: () => ({ offered: true, waiting: null }) }));

type FetchOverrides = {
  media?: unknown;
  createResponse?: unknown;
  createOk?: boolean;
  patchResponse?: unknown;
  patchOk?: boolean;
  connection?: unknown;
  facebookPages?: unknown;
  /** Answers POST and PATCH writes itself when it returns a response. */
  write?: (url: string, init: RequestInit) => Response | undefined | Promise<Response | undefined>;
};

function jsonResponse(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

/** The POST and PATCH calls a test made, in order, with their create keys. */
function writeCalls(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === "POST" || (init as RequestInit | undefined)?.method === "PATCH")
    .map(([url, init]) => ({
      url: String(url),
      method: (init as RequestInit).method,
      key: ((init as RequestInit).headers as Record<string, string>)["idempotency-key"],
      body: JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>,
    }));
}

const defaultConnection = {
  id: "conn_default",
  igUserId: "17841400000000099",
  username: "default.brand",
  status: "CONNECTED",
  connectedAt: "2026-08-20T00:00:00.000Z",
};

function stubFetch(overrides: FetchOverrides = {}) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/meta/media")) {
      return { ok: true, json: async () => overrides.media ?? { data: [], paging: {} } } as Response;
    }
    if (url.endsWith("/api/meta/connection") || url.includes("/api/meta/connection?")) {
      // Every automation must be pinned to an account, so the default
      // workspace has one connected (tests that need none pass { data: [] }).
      return { ok: true, json: async () => overrides.connection ?? { data: [defaultConnection] } } as Response;
    }
    if (url.endsWith("/api/facebook/connection") || url.includes("/api/facebook/connection?")) {
      return { ok: true, json: async () => overrides.facebookPages ?? { data: [] } } as Response;
    }
    if (init?.method === "POST" || init?.method === "PATCH") {
      const custom = await overrides.write?.(url, init);
      if (custom) return custom;
    }
    if (!init?.method || init.method === "POST") {
      return {
        ok: overrides.createOk ?? true,
        json: async () => overrides.createResponse ?? { data: { id: "automation_new" } },
      } as Response;
    }
    if (init.method === "PATCH") {
      return {
        ok: overrides.patchOk ?? true,
        json: async () => overrides.patchResponse ?? { data: { id: "automation_new" } },
      } as Response;
    }
    throw new Error(`Unhandled fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function findRequest(fetchMock: ReturnType<typeof stubFetch>, matcher: (url: string, init?: RequestInit) => boolean) {
  const call = fetchMock.mock.calls.find(([url, init]) => matcher(String(url), init as RequestInit | undefined));
  if (!call) throw new Error("No matching fetch call found");
  return call[1] as RequestInit;
}

const reel = {
  id: "media_1",
  caption: "Giveaway Reel",
  mediaType: "VIDEO" as const,
  mediaProductType: "REELS" as const,
  permalink: "https://www.instagram.com/reel/media_1/",
  mediaUrl: "https://cdn.example/media_1.mp4",
  thumbnailUrl: "https://cdn.example/media_1.jpg",
  timestamp: "2026-08-20T08:00:00.000Z",
};

/** New campaigns start without the follow check. */
function turnOnFollowCheck() {
  const check = screen.getByRole("switch", { name: /check whether they follow you/i }) as HTMLInputElement;
  if (!check.checked) fireEvent.click(check);
}

async function fillRequiredCampaignFields() {
  fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Reel drop" } });
  fireEvent.change(screen.getByLabelText(/words to look for/i), { target: { value: "drop" } });
  fireEvent.change(screen.getByLabelText(/^reply 1$/i), { target: { value: "Check your messages." } });
  fireEvent.change(screen.getByLabelText(/^first message$/i), { target: { value: "Follow to unlock the link!" } });
  turnOnFollowCheck();
  fireEvent.change(screen.getByLabelText(/message for people who don.t follow you yet/i), { target: { value: "Please follow first." } });
  fireEvent.change(screen.getByLabelText(/message to send with the link/i), { target: { value: "Here is your link." } });
  fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "https://example.com/prize" } });
}

/** The wizard only mounts Save draft / Save & activate on its last (review) step. */
function goToReviewStep() {
  for (let i = 0; i < 5; i += 1) {
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
  }
}

describe("AutomationBuilder", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the reply avatar in the preview comments", () => {
    stubFetch();
    render(<AutomationBuilder />);

    const preview = screen.getByLabelText(/message preview/i);
    fireEvent.click(within(preview).getByRole("tab", { name: "Comments" }));
    // The business reply carries an avatar (photo when connected, default otherwise);
    // the other commenter always gets Instagram's no-photo default.
    const avatars = preview.querySelectorAll(".ig-avatar");
    expect(avatars.length).toBeGreaterThanOrEqual(2);
    expect(preview.querySelector(".ig-comment-nested .ig-avatar")).toBeTruthy();
  });

  it("presents the preview inside a premium phone device shell", () => {
    stubFetch();
    render(<AutomationBuilder />);

    const preview = screen.getByLabelText(/message preview/i);
    expect(preview.querySelector(".ig-device")).toBeTruthy();
    expect(preview.querySelector(".ig-statusbar-island")).toBeTruthy();
    expect(preview.querySelectorAll(".ig-device-button")).toHaveLength(3);
    expect(preview.querySelector(".ig-homebar")).toBeTruthy();
  });

  it("opens and closes the preview as a mobile sheet", () => {
    stubFetch();
    render(<AutomationBuilder />);

    // The accessible name matches the visible "Preview" label.
    fireEvent.click(screen.getByRole("button", { name: /^preview$/i }));
    expect(screen.getByLabelText(/message preview/i).classList.contains("is-open")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^close phone mockup$/i }));
    expect(screen.getByLabelText(/message preview/i).classList.contains("is-open")).toBe(false);
  });

  it("treats the open mobile preview as a dialog: focus moves in, Escape closes, focus returns", () => {
    stubFetch();
    render(<AutomationBuilder initialDefinition={{
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["menu"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Hi" }],
    }} />);

    const trigger = screen.getByRole("button", { name: /^preview$/i });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: /message preview/i })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^close phone mockup$/i }));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByLabelText(/message preview/i).classList.contains("is-open")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps editing version 1 definitions on the legacy single-reply form", async () => {
    const legacyDefinition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks!" }],
    };
    const fetchMock = stubFetch();

    render(<AutomationBuilder automationId="automation_1" initialDefinition={legacyDefinition} initialName="Legacy flow" />);

    expect(screen.queryByText("Flow v1")).toBeNull();
    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PATCH").length).toBe(1));
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_1");
    expect(request.method).toBe("PATCH");
    expect(JSON.parse(String(request.body))).toMatchObject({
      definition: { version: 1, trigger: { type: "comment", keywords: ["guide"] } },
    });
  });

  it("lets a DM keyword flow add a second message, the way its own multi-action templates ship", async () => {
    // "Main menu", "Conversation starters" and "Price list responder" all prefill
    // two or three actions on a message trigger. Without this the button is hidden
    // for exactly those flows, so deleting one action makes it unrecoverable.
    stubFetch();
    const menuDefinition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["menu"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Here's what I can help with" }],
    };
    render(<AutomationBuilder initialDefinition={menuDefinition} initialName="Main menu" />);

    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /add another message/i }));

    expect(within(screen.getByRole("group", { name: "Message 2" })).getByLabelText("Message text")).toBeTruthy();
  });

  it("warns at review when a template's placeholder links were never replaced, without blocking the save", async () => {
    // Every premade recipe ships example.com URLs. Activating one untouched used
    // to silently DM followers a dead link.
    const fetchMock = stubFetch();
    const fromTemplate: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["shop"] },
      conditions: [],
      actions: [{ type: "send_button", text: "Here you go", buttonLabel: "Shop now", url: "https://example.com/shop" }],
    };
    render(<AutomationBuilder initialDefinition={fromTemplate} initialName="Affiliate link" />);

    // A message trigger gets six stages: trigger, condition, action, email,
    // guardrails, review - so five Nexts land on review.
    for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.getByText(/still points at example\.com/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
  });

  it.each([
    ["https://example.com/your-guide-link", true],
    ["https://acme.test/guide. Questions? Write to help@example.com", false],
  ])("warns at review about a sample link in the thank-you message: %s", (words, warned) => {
    stubFetch();
    const guide: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["guide"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Hello" }],
      emailCapture: { promptText: "Your email?", retryText: "Try again (e.g. you@example.com)", confirmationText: `Here you go: ${words}` },
    };
    render(<AutomationBuilder initialDefinition={guide} initialName="Guide" />);

    for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(Boolean(screen.queryByText(/still points at example\.com/i))).toBe(warned);
  });

  it("does not warn about placeholder links once they are replaced", () => {
    stubFetch();
    const edited: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["shop"] },
      conditions: [],
      actions: [{ type: "send_button", text: "Here you go", buttonLabel: "Shop now", url: "https://acme.test/shop" }],
    };
    render(<AutomationBuilder initialDefinition={edited} initialName="Affiliate link" />);

    for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.getByRole("button", { name: /save draft/i })).toBeTruthy();
    expect(screen.queryByText(/still points at example\.com/i)).toBeNull();
  });

  it("saves follow-up nudges on the DM-side triggers whose editor offers them", async () => {
    // The nudge editor renders for every non-comment trigger, so first_contact
    // must persist them too - not just the keyword-matched message trigger.
    const fetchMock = stubFetch();
    const greeting: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "first_contact" },
      conditions: [],
      actions: [{ type: "send_text", text: "Hi there!" }],
    };
    render(<AutomationBuilder initialDefinition={greeting} initialName="Welcome" />);

    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /add a reminder message/i }));
    fireEvent.change(within(screen.getByRole("group", { name: "Reminder 1" })).getByLabelText("Reminder message"), { target: { value: "Still there?" } });
    for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    // Late enough to be a nudge, early enough for Instagram's 24 hours.
    expect(JSON.parse(String(request.body)).definition.followUps).toEqual([
      { delayMinutes: 1200, text: "Still there?" },
    ]);
  });

  it("says who a saved one-day reminder reaches, and leaves the wait as it was", async () => {
    const fetchMock = stubFetch();
    const greeting: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "first_contact" },
      conditions: [],
      actions: [{ type: "send_text", text: "Hi there!" }],
      followUps: [{ delayMinutes: 1440, text: "Still there?" }],
    };
    render(<AutomationBuilder initialDefinition={greeting} initialName="Welcome" />);

    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    const reminder = within(screen.getByRole("group", { name: "Reminder 1" }));
    expect(reminder.getByRole("status").textContent).toMatch(/^Nobody gets a reminder set to 24 hours or more/);
    for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.getByText(/1 reminder message follows, 1 day later\. Nobody gets a reminder set to 24 hours or more/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(JSON.parse(String(request.body)).definition.followUps).toEqual([{ delayMinutes: 1440, text: "Still there?" }]);
    // A wait that can arrive has nothing to say.
    fireEvent.change(reminder.getByLabelText("Wait before sending (minutes)"), { target: { value: "1380" } });
    expect(reminder.queryByRole("status")).toBeNull();
  });

  it("shows a Facebook Page picker when a Page is connected and swaps the preview to the Facebook layout", async () => {
    const fetchMock = stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
    });
    const legacyDefinition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks!" }],
    };

    render(<AutomationBuilder initialDefinition={legacyDefinition} initialName="FB flow" />);

    fireEvent.click(await screen.findByRole("radio", { name: /facebook page/i }));
    const pageSelect = await screen.findByLabelText("Facebook Page");
    expect(pageSelect).toBeTruthy();
    fireEvent.change(pageSelect, { target: { value: "12345" } });

    // Preview should now be the Facebook layout, not the Instagram phone shell.
    const preview = screen.getAllByLabelText(/message preview/i)[0] as HTMLElement;
    expect(preview.querySelector(".facebook-preview")).toBeTruthy();
    expect(screen.getByLabelText("Reply 1")).toBeTruthy();
    expect(preview.querySelector(".ig-device")).toBeNull();

    // Walk through the wizard and save; the request should carry the
    // facebookPageId and explicitly null the instagramAccountId so the API
    // does not see dual pins.
    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST").length).toBe(1));
    const createRequest = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(createRequest.body)) as { provider?: string; facebookPageId?: string; instagramAccountId?: string | null };
    expect(body.provider).toBe("FACEBOOK");
    expect(body.facebookPageId).toBe("12345");
    expect(body.instagramAccountId).toBeNull();
  });

  it("uses the connected Facebook Page avatar throughout the live preview", async () => {
    const avatarUrl = "/api/facebook/avatar?pageId=12345&profileId=12345";
    stubFetch({
      facebookPages: { data: [
        {
          id: "fb_rec_1",
          pageId: "12345",
          pageName: "Acme Co",
          status: "CONNECTED",
          connectedAt: "2026-08-29T10:00:00.000Z",
          avatarUrl,
        },
      ] },
    });

    render(
      <AutomationBuilder
        initialFacebookPageId="12345"
        initialDefinition={{
          version: 1,
          trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
          conditions: [],
          actions: [{ type: "private_reply", text: "Thanks!" }],
        }}
      />,
    );

    const preview = screen.getAllByLabelText(/message preview/i)[0] as HTMLElement;
    await waitFor(() => {
      expect(
        Array.from(preview.querySelectorAll(".facebook-avatar img"), (image) => image.getAttribute("src")),
      ).toEqual([avatarUrl, avatarUrl]);
    });
  });

  it("saves and activates a Facebook Page automation in one request", async () => {
    const fetchMock = stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
      createResponse: { data: { id: "automation_fb", status: "ACTIVE" } },
    });

    render(
      <AutomationBuilder
        initialName="Page replies"
        initialFacebookPageId="12345"
        initialDefinition={{
          version: 1,
          trigger: { type: "comment", match: "keyword", keywords: ["help"], mediaIds: [] },
          conditions: [],
          actions: [{ type: "private_reply", text: "We can help." }],
        }}
      />,
    );

    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.getByRole("button", { name: /save draft/i })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(JSON.parse(String(request.body))).toMatchObject({ status: "ACTIVE", facebookPageId: "12345" });
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(false);
    expect(await screen.findByText(/saved and turned on/i)).toBeTruthy();
  });

  it("shows a provider error when Facebook activation fails", async () => {
    stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
      createOk: false,
      createResponse: { error: "Meta activation unavailable" },
    });

    render(
      <AutomationBuilder
        initialName="Page replies"
        initialFacebookPageId="12345"
        initialDefinition={{
          version: 1,
          trigger: { type: "comment", match: "keyword", keywords: ["help"], mediaIds: [] },
          conditions: [],
          actions: [{ type: "private_reply", text: "We can help." }],
        }}
      />,
    );

    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Meta activation unavailable");
  });

  it("persists the complete Facebook Page comment policy", async () => {
    const fetchMock = stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
    });
    const definition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["price"], mediaIds: ["post_1"] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks for asking." }],
    };

    render(
      <AutomationBuilder
        initialDefinition={definition}
        initialName="Page pricing"
        initialFacebookPageId="12345"
        initialPriority={4}
      />,
    );

    expect((await screen.findByLabelText("Facebook Page") as HTMLSelectElement).value).toBe("12345");
    fireEvent.change(screen.getByLabelText("How should the words match?"), { target: { value: "all" } });
    fireEvent.change(screen.getByLabelText("Words to ignore"), { target: { value: "scam, spam" } });
    fireEvent.click(screen.getByLabelText("Reply once per person"));
    fireEvent.click(screen.getByRole("button", { name: "Add another version" }));
    fireEvent.change(screen.getByLabelText("Reply 2"), { target: { value: "Happy to help." } });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "9" } });
    fireEvent.change(screen.getByLabelText("Daily limit"), { target: { value: "250" } });

    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(JSON.parse(String(request.body))).toMatchObject({
      provider: "FACEBOOK",
      facebookPageId: "12345",
      priority: 9,
      definition: {
        trigger: {
          type: "comment",
          mode: "all",
          negativeKeywords: ["scam", "spam"],
          replyOncePerUser: true,
          mediaIds: ["post_1"],
        },
        actions: [{ type: "private_reply", text: "Thanks for asking.", textVariants: ["Happy to help."] }],
        dailySendLimit: 250,
      },
    });
  });

  it("saves \"The words as one phrase\" as a phrase, and keeps an older automation's looser matching until it is changed", async () => {
    const fetchMock = stubFetch();
    const saved: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", mode: "contains", keywords: ["free", "guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Here you go." }],
    };
    render(<AutomationBuilder automationId="automation_edit" variant="classic" initialName="Guide" initialDefinition={saved} />);

    const matching = screen.getByLabelText("How should the words match?") as HTMLSelectElement;
    expect(matching.selectedOptions[0].textContent).toBe("Any of the words, even inside longer words");
    fireEvent.change(matching, { target: { value: "phrase" } });
    expect(matching.selectedOptions[0].textContent).toBe("The words as one phrase");
    expect(screen.getByText(/Someone comments “free guide”/)).toBeTruthy();

    for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations/automation_edit")).toBe(true));
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_edit");
    expect(JSON.parse(String(request.body)).definition.trigger).toEqual({
      type: "comment", match: "keyword", mode: "contains", phrase: true, keywords: ["free", "guide"], mediaIds: [],
    });
  });

  it("puts a Facebook Page's reply aside while Instagram is tried, without asking", async () => {
    stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    render(
      <AutomationBuilder
        automationId="automation_page"
        initialName="Page replies"
        initialFacebookPageId="12345"
        initialDefinition={{
          version: 1,
          trigger: { type: "comment", match: "keyword", keywords: ["help"], mediaIds: [] },
          conditions: [],
          actions: [{ type: "private_reply", text: "We can help.", textVariants: ["Happy to help."] }],
        }}
      />,
    );

    const facebook = await screen.findByRole("radio", { name: /facebook page/i }) as HTMLInputElement;
    expect(facebook.checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /instagram/i }));
    expect(facebook.checked).toBe(false);
    // The text carries over to try it out; what only a Page has waits.
    expect(screen.getByDisplayValue("We can help.")).toBeTruthy();
    expect(screen.queryByDisplayValue("Happy to help.")).toBeNull();

    fireEvent.click(facebook);
    expect(facebook.checked).toBe(true);
    expect((screen.getByLabelText("Facebook Page") as HTMLSelectElement).value).toBe("12345");
    expect(screen.getByDisplayValue("We can help.")).toBeTruthy();
    expect(screen.getByDisplayValue("Happy to help.")).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("shows lead webhook and custom-question controls without fulfillment email", () => {
    stubFetch();
    const definition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "any", keywords: [] },
      conditions: [],
      actions: [{ type: "send_text", text: "Welcome" }],
      emailCapture: {
        promptText: "What is your email?",
        confirmationText: "Saved",
      },
    };

    render(<AutomationBuilder initialDefinition={definition} />);

    expect(screen.getByLabelText("Send new leads to another app")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add question" })).toBeTruthy();
    expect(screen.queryByLabelText("Email subject")).toBeNull();
  });

  it("explains the classic builder in everyday language", () => {
    stubFetch();
    const definition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Here is the guide." }],
    };

    render(<AutomationBuilder initialDefinition={definition} />);

    expect(screen.getAllByText("When it runs").length).toBeGreaterThan(0);
    expect(screen.getByRole("heading", { name: "When should this run?" })).toBeTruthy();
    expect(screen.getAllByText("What it sends").length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Trigger$/i)).toBeNull();
    expect(screen.queryByText(/^Action$/i)).toBeNull();
  });

  it("defaults new automations to the version 2 campaign builder with sections in order", () => {
    stubFetch();
    render(<AutomationBuilder />);

    expect(screen.queryByText("Flow v2")).toBeNull();
    const headings = screen.getAllByRole("heading", { level: 2 }).map((node) => node.textContent ?? "");
    const indexOf = (needle: RegExp) => headings.findIndex((text) => needle.test(text));
    const order = [
      "which posts should it watch",
      "which comments should it answer",
      "first DM",
      "what link should it send",
      "limits",
      "review and turn on",
    ].map(
      (word) => indexOf(new RegExp(word, "i")),
    );
    expect(order.every((value) => value >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("moves through the wizard one step at a time via Next/Back, only mounting Save actions on the last step", () => {
    stubFetch();
    render(<AutomationBuilder />);

    expect(screen.queryByRole("button", { name: /save draft/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^back$/i })).toBeNull();

    fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Sequential campaign" } });
    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    fireEvent.change(screen.getByLabelText(/words to look for/i), { target: { value: "guide" } });

    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.change(screen.getByLabelText(/^reply 1$/i), { target: { value: "I’ll send it now." } });
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.change(screen.getByLabelText(/^first message$/i), { target: { value: "Tap below to continue." } });
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.change(screen.getByLabelText(/message to send with the link/i), { target: { value: "Here is your link." } });
    fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "https://example.com/guide" } });

    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    }

    expect(screen.queryByRole("button", { name: /^next$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /save draft/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /save and turn on/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(screen.getByRole("button", { name: /^next$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save draft/i })).toBeNull();
  });

  it("lets any campaign step be clicked and stops a jump at the first unfinished step", () => {
    stubFetch();
    render(<AutomationBuilder />);

    const secondStage = screen.getByRole("button", { name: /step 2: comments$/i });
    const reviewStage = screen.getByRole("button", { name: /: review$/i });
    expect(secondStage).toHaveProperty("disabled", false);
    expect(reviewStage).toHaveProperty("disabled", false);

    // Jumping straight to Review stays on the unfinished first step and says
    // why, starting with the first field on it (the posts).
    fireEvent.click(reviewStage);
    expect(screen.getByRole("alert").textContent).toBe("Select at least one post or Reel to watch.");
    expect(screen.getByRole("heading", { name: /which posts should it watch/i })).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Unlocked campaign" } });
    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    fireEvent.change(screen.getByLabelText(/words to look for/i), { target: { value: "guide" } });

    // Once step 1 is finished, the jump goes as far as the next unfinished step.
    fireEvent.click(secondStage);
    expect(screen.getByRole("heading", { name: /what should it reply in the comments/i })).toBeTruthy();
  });

  it("lets any classic step be clicked once the steps before it are complete", () => {
    stubFetch();
    const legacyDefinition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["guide"], mediaIds: [] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks!" }],
    };
    render(<AutomationBuilder initialDefinition={legacyDefinition} initialName="Classic flow" />);

    const conditionStage = screen.getByRole("button", { name: /step 2: who gets it$/i });
    const reviewStage = screen.getByRole("button", { name: /: review$/i });
    expect(conditionStage).toHaveProperty("disabled", false);
    expect(reviewStage).toHaveProperty("disabled", false);

    // The trigger step is already complete here, so clicking step 2 opens it.
    fireEvent.click(conditionStage);
    expect(screen.getByRole("heading", { name: /who should it reply to/i })).toBeTruthy();

    // And earlier steps stay reachable for review.
    fireEvent.click(screen.getByRole("button", { name: /step 1: when it runs$/i }));
    expect(screen.getByRole("heading", { name: /when should this run/i })).toBeTruthy();
  });

  it("shows a step's validation error under the field it is about and focuses that field", () => {
    stubFetch();
    render(<AutomationBuilder />);

    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

    const name = screen.getByLabelText(/automation name/i);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(name);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Give this automation a name first.");
    expect(name.getAttribute("aria-describedby")).toContain(alert.id);

    fireEvent.change(name, { target: { value: "Fixed" } });
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(name.getAttribute("aria-invalid")).toBeNull();
  });

  it("only shows the media picker for the specific-media source, and keeps the selection for when someone comes back to it", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
    expect(screen.queryByRole("checkbox")).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: /posts i choose/i }));
    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true");
  });

  it("preselects a Reel passed in from Quick Automation", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder variant="campaign" initialMediaIds={["media_1"]} />);

    await waitFor(() => expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("true"));
  });

  it("carries selected media snapshots into the submitted definition without transient URLs", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.trigger.mediaIds).toEqual(["media_1"]);
    expect(body.definition.trigger.mediaSnapshots).toEqual([
      {
        id: "media_1",
        caption: "Giveaway Reel",
        mediaType: "VIDEO",
        mediaProductType: "REELS",
        permalink: "https://www.instagram.com/reel/media_1/",
        timestamp: "2026-08-20T08:00:00.000Z",
      },
    ]);
    expect(JSON.stringify(body.definition.trigger.mediaSnapshots)).not.toContain("mediaUrl");
    expect(JSON.stringify(body.definition.trigger.mediaSnapshots)).not.toContain("thumbnailUrl");
  });

  it("blocks saving a specific-media campaign until a post or Reel is selected", async () => {
    const fetchMock = stubFetch();
    render(<AutomationBuilder />);
    await fillRequiredCampaignFields();

    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Select at least one post or Reel to watch.");
    // Clicking ahead in the stepper does not skip the missing post either.
    fireEvent.click(screen.getByRole("button", { name: /step 2: comments$/i }));
    expect(screen.getByRole("heading", { name: /which posts should it watch/i })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/automations", expect.anything());
  });

  it("switches between keyword and any-comment match modes, clearing keywords for any", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/which comments count/i), { target: { value: "any" } });
    expect(screen.queryByLabelText(/words to look for/i)).toBeNull();

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.trigger).toMatchObject({ match: "any", keywords: [] });
  });

  it("supports up to five public reply variations and blocks adding a sixth", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

    const addButton = screen.getByRole("button", { name: /add another version/i });
    for (let i = 0; i < 4; i += 1) fireEvent.click(addButton);

    expect(screen.getAllByLabelText(/^reply \d$/i)).toHaveLength(5);
    expect(screen.getByRole("button", { name: /add another version/i })).toHaveProperty("disabled", true);
  });

  it("groups variation controls with their supporting copy", () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

    const helper = screen.getByText(/takes turns/i);
    expect(helper.closest(".builder-add-row")).toBeTruthy();
    expect(helper.closest(".builder-add-row")?.querySelector("button")?.textContent).toMatch(/add another version/i);
  });

  it("suggests 3 to 5 public reply wordings while only one is written, and still saves with one", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    // Nothing written yet, so there is nothing to vary and no tip.
    expect(screen.queryByText(/add 3 to 5 different wordings/i)).toBeNull();

    await fillRequiredCampaignFields();
    const hint = screen.getByText(/add 3 to 5 different wordings/i);
    expect(hint.getAttribute("role")).toBe("note");
    expect(hint.closest(".builder-add-row")).toBeNull();

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
    const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
    expect(body.definition.publicReplies).toEqual(["Check your messages."]);
  });

  it("sets up the comment link template through every step and saves it without a public reply", async () => {
    const template = getTemplateById("comment-link-dm");
    if (!template || template.setup.definition.version !== 2) throw new Error("comment-link-dm should prefill the campaign builder");
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(
      <AutomationBuilder
        templateTitle={template.title}
        initialName={template.setup.name}
        initialDefinition={template.setup.definition}
      />,
    );

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    // Step by step with Next, the way a person goes, leaving the public reply empty.
    for (let i = 0; i < 5; i += 1) {
      if (i === 1) {
        expect(screen.getByRole("heading", { name: /which comments should it answer/i })).toBeTruthy();
        expect(screen.getByText(/a reply under their comment is optional/i)).toBeTruthy();
        expect((screen.getByLabelText(/^reply 1$/i) as HTMLTextAreaElement).value).toBe("");
      }
      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      expect(screen.queryByRole("alert")).toBeNull();
    }
    expect(screen.getByText(/it doesn.t reply in the comments/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
    const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
    expect(body.definition.publicReplies).toEqual([]);
    expect(body.definition.followGate.required).toBe(false);
    expect(body.definition.openingMessage).toMatchObject({ optInButtonLabel: template.setup.definition.openingMessage.optInButtonLabel });
    expect(body.definition.delivery.url).toBe(template.setup.definition.delivery.url);
  });

  it("titles a new campaign by whether it checks for a follow", () => {
    const template = getTemplateById("comment-link-dm");
    if (!template || template.setup.definition.version !== 2) throw new Error("comment-link-dm should prefill the campaign builder");
    stubFetch();
    render(<AutomationBuilder initialDefinition={template.setup.definition} />);

    expect(screen.getByRole("heading", { level: 1, name: "Send a link when someone comments" })).toBeTruthy();
    expect(screen.getByText("Reply privately with a button, then send your link after they tap it.")).toBeTruthy();
    expect(screen.queryByText(/check they follow you/i)).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: /check whether they follow you/i }));
    expect(screen.getByRole("heading", { level: 1, name: "Send a link after someone follows you" })).toBeTruthy();
    expect(screen.getByText("Reply to a comment, check they follow you, then send your link in a DM.")).toBeTruthy();
  });

  it("starts a blank campaign without the follow check", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    expect(screen.getByRole("heading", { level: 1, name: "Send a link when someone comments" })).toBeTruthy();
    expect((screen.getByRole("switch", { name: /check whether they follow you/i }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByLabelText(/message for people who don.t follow you yet/i)).toBeNull();

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Reel drop" } });
    fireEvent.change(screen.getByLabelText(/words to look for/i), { target: { value: "drop" } });
    fireEvent.change(screen.getByLabelText(/^first message$/i), { target: { value: "Tap below for the link." } });
    fireEvent.change(screen.getByLabelText(/message to send with the link/i), { target: { value: "Here is your link." } });
    fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "https://example.com/prize" } });
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
    const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
    expect(body.definition.followGate.required).toBe(false);
  });

  it("explains Meta's rule about follow checks where the check is switched on", () => {
    stubFetch();
    render(<AutomationBuilder />);
    expect(screen.queryByText(/meta’s spam rules/i)).toBeNull();

    turnOnFollowCheck();

    const warning = screen.getByText(/meta’s spam rules/i).closest("p");
    expect(warning?.className).toContain("is-warning");
    expect(warning?.textContent).toMatch(/can limit or ban your account/i);
  });

  it("leaves the follow check on in a campaign that was saved with it", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    const saved: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["drop"] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Tap below for the link.", optInButtonLabel: "Get it" },
      followGate: { required: true, notFollowingMessage: "Please follow first.", recheckButtonLabel: "I followed" },
      delivery: { text: "Here is your link.", url: "https://example.com/prize" },
    };
    render(<AutomationBuilder automationId="automation_1" initialName="Reel drop" initialDefinition={saved} />);

    expect((screen.getByRole("switch", { name: /check whether they follow you/i }) as HTMLInputElement).checked).toBe(true);
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(writeCalls(fetchMock).length).toBeGreaterThan(0));
    expect((writeCalls(fetchMock)[0].body.definition as FlowDefinitionV2).followGate).toEqual(saved.followGate);
  });

  it("drops the wording tip once a second public reply is written", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

    fireEvent.change(screen.getByLabelText(/^reply 1$/i), { target: { value: "Check your messages." } });
    expect(screen.getByText(/add 3 to 5 different wordings/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /add another version/i }));
    // An empty extra box is not a second wording yet.
    expect(screen.getByText(/add 3 to 5 different wordings/i)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^reply 2$/i), { target: { value: "Sent you a DM!" } });
    expect(screen.queryByText(/add 3 to 5 different wordings/i)).toBeNull();
  });

  it("suggests more wordings for a Facebook Page public reply until a second version is written", async () => {
    stubFetch({
      facebookPages: { data: [
        { id: "fb_rec_1", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
      ] },
    });
    const definition: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "comment", match: "keyword", keywords: ["price"], mediaIds: ["post_1"] },
      conditions: [],
      actions: [{ type: "private_reply", text: "Thanks for asking." }],
    };

    render(<AutomationBuilder initialDefinition={definition} initialName="Page pricing" initialFacebookPageId="12345" />);

    expect((await screen.findByLabelText("Facebook Page") as HTMLSelectElement).value).toBe("12345");
    expect(screen.getByText(/add 3 to 5 different wordings/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add another version" }));
    fireEvent.change(screen.getByLabelText("Reply 2"), { target: { value: "Happy to help." } });
    expect(screen.queryByText(/add 3 to 5 different wordings/i)).toBeNull();
  });

  it("captures opening consent copy and the opt-in button label without a final URL leaking into the definition text", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/^first message$/i), { target: { value: "Follow us to get the freebie." } });
    fireEvent.change(screen.getByLabelText(/^button they tap$/i), { target: { value: "Send it" } });

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.openingMessage).toEqual({ text: "Follow us to get the freebie.", optInButtonLabel: "Send it" });
    expect(body.definition.openingMessage.text).not.toContain("example.com/prize");
  });

  it("captures the follow-gate not-following message and recheck label", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/message for people who don.t follow you yet/i), { target: { value: "Follow first, then tap below." } });
    fireEvent.change(screen.getByLabelText(/button they tap after following/i), { target: { value: "I followed" } });

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.followGate).toEqual({
      required: true,
      notFollowingMessage: "Follow first, then tap below.",
      recheckButtonLabel: "I followed",
    });
  });

  it("captures the final delivery text, URL, and optional button label", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/link button text/i), { target: { value: "Open link" } });

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.delivery).toEqual({
      text: "Here is your link.",
      url: "https://example.com/prize",
      buttonLabel: "Open link",
    });
  });

  it("blocks non-HTTPS delivery links but permits http://localhost", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "http://example.com/prize" } });
    goToReviewStep();

    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The link must start with https://");
    expect(fetchMock).not.toHaveBeenCalledWith("/api/automations", expect.anything());

    fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "http://localhost:3000/prize" } });
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
  });

  it("shows a live review summary that reflects entered campaign values", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();

    const summary = screen.getByTestId("review-summary");
    expect(summary.textContent).toContain("drop");
    expect(summary.textContent).toContain("example.com/prize");
    const link = within(summary).getByRole("link", { name: /example\.com\/prize/i });
    expect(link.getAttribute("href")).toBe("https://example.com/prize");
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("warns when the delivery link looks like two links pasted together, without blocking the field", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();

    expect(screen.queryByText(/two links pasted together/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/link to send/i), {
      target: { value: "https://example.com/prizehttps://example.com/prize" },
    });
    expect(await screen.findByText(/two links pasted together/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/link to send/i), { target: { value: "https://example.com/prize" } });
    await waitFor(() => expect(screen.queryByText(/two links pasted together/i)).toBeNull());
  });

  it("shows the Instagram DM preview reflecting entered campaign copy, without leaking it before the DM view is selected", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    const callsBeforePreview = fetchMock.mock.calls.length;

    const preview = screen.getByLabelText(/message preview/i);
    expect(preview.textContent).not.toContain("Follow to unlock the link!");

    fireEvent.click(within(preview).getByRole("tab", { name: "DM" }));
    expect(preview.textContent).toContain("Follow to unlock the link!");
    expect(preview.textContent).toContain("Please follow first.");
    expect(preview.textContent).toContain("Here is your link.");

    expect(fetchMock.mock.calls.length).toBe(callsBeforePreview);
    expect(preview.textContent?.toLowerCase()).not.toContain("not sent to instagram");
    expect(preview.textContent).toContain("Instagram");
    expect(preview.textContent).not.toContain("Updated");
  });

  it("fills personalisation placeholders in the phone preview the way a follower sees them", async () => {
    stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);
    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/^first message$/i), { target: { value: "Hey {username}! Tap for the {keyword} link on {media} {unknown}" } });

    const preview = screen.getByLabelText(/message preview/i);
    fireEvent.click(within(preview).getByRole("tab", { name: "DM" }));
    expect(preview.textContent).toContain("Hey priya.sharma! Tap for the drop link on your post {unknown}");
    // The saved text keeps its placeholders - only the preview fills them in.
    expect((screen.getByLabelText(/^first message$/i) as HTMLTextAreaElement).value).toContain("{username}");
    // Buttons fill them in too.
    fireEvent.change(screen.getByLabelText(/^button they tap$/i), { target: { value: "Yes, {username}" } });
    expect(preview.textContent).toContain("Yes, priya.sharma");
  });

  it("shows the connected account's handle and reel media in the phone preview, without its raw ID", async () => {
    const fetchMock = stubFetch({
      connection: { data: [{ id: "conn_1", igUserId: "17841400000000001", username: "brand.acct", status: "CONNECTED", connectedAt: "2026-08-20T00:00:00.000Z" }] },
      media: { data: [reel], paging: {} },
    });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));

    const preview = screen.getByLabelText(/message preview/i);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/meta/connection"))).toBe(true));
    await waitFor(() => expect(preview.textContent).toContain("@brand.acct"));
    expect(preview.textContent).not.toContain("17841400000000001");
    const postTab = within(preview).getByRole("tab", { name: "Post" });
    fireEvent.click(postTab);
    const reelImage = preview.querySelector<HTMLImageElement>(".ig-post-media.is-reel img");
    expect(reelImage?.getAttribute("src")).toBe("https://cdn.example/media_1.jpg");
  });

  it("saves a draft with POST when there is no automation ID yet", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} }, createResponse: { data: { id: "automation_9" } } });
    const onSaved = vi.fn();
    render(<AutomationBuilder onSaved={onSaved} />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(request.method).toBe("POST");
    expect(await screen.findByRole("status")).toBeTruthy();
    expect(onSaved).toHaveBeenCalledWith({ id: "automation_9" }, "draft");
  });

  it("pins a new campaign to its only connected Instagram account when saving", async () => {
    const fetchMock = stubFetch({
      connection: {
        data: [{
          id: "conn_1",
          igUserId: "17841401239924397",
          username: "probablymansi",
          status: "CONNECTED",
          connectedAt: "2026-09-03T00:00:00.000Z",
        }],
      },
      media: { data: [reel], paging: {} },
    });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(JSON.parse(String(request.body)).instagramAccountId).toBe("17841401239924397");
  });

  it("saves and activates a new campaign in one POST", async () => {
    const fetchMock = stubFetch({
      media: { data: [reel], paging: {} },
      createResponse: { data: { id: "automation_9" } },
    });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations", expect.anything()));
    const createRequest = findRequest(fetchMock, (url) => url === "/api/automations");
    expect(createRequest.method).toBe("POST");
    expect(JSON.parse(String(createRequest.body))).toMatchObject({ status: "ACTIVE" });
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(false);
  });

  it("retries a failed first campaign save under the same create key, and PATCHes a replayed create before calling it saved", async () => {
    const posts = [
      jsonResponse(502, { error: "Could not save this automation. Try again in a moment." }),
      jsonResponse(200, { data: { id: "automation_first" }, replayed: true }),
    ];
    const fetchMock = stubFetch({
      media: { data: [reel], paging: {} },
      write: (url, init) => {
        if (init.method === "POST") return posts.shift();
        return jsonResponse(200, { data: { id: "automation_first", name: "Reel drop" } });
      },
    });
    const onSaved = vi.fn();
    render(<AutomationBuilder onSaved={onSaved} />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/try again in a moment/i);

    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
    await screen.findByText(/saved to your workspace/i);

    const writes = writeCalls(fetchMock);
    expect(writes.map(({ url, method }) => [url, method])).toEqual([
      ["/api/automations", "POST"],
      ["/api/automations", "POST"],
      ["/api/automations/automation_first", "PATCH"],
    ]);
    expect(writes[0].key).toMatch(/^[a-zA-Z0-9_-]{1,100}$/);
    expect(writes[1].key).toBe(writes[0].key);
    expect(writes[2].key).toBeUndefined();
    expect(writes[2].body).toEqual(writes[1].body);
    expect(onSaved).toHaveBeenCalledWith({ id: "automation_first", name: "Reel drop" }, "draft");
  });

  it("saves an edited campaign as a draft in the same request as its definition", async () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "keyword", keywords: ["drop"] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is your link.", url: "https://example.com/old" },
    };
    const fetchMock = stubFetch({ patchResponse: { data: { id: "automation_edit", status: "DRAFT" } } });
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />);

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations/automation_edit", expect.anything()));
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_edit");
    expect(JSON.parse(String(request.body))).toMatchObject({
      status: "DRAFT",
      definition: existingDefinition,
    });
  });

  it("updates and activates an edited campaign with one PATCH", async () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Edited delivery.", url: "https://example.com/edited" },
    };
    const fetchMock = stubFetch({ patchResponse: { data: { id: "automation_edit", status: "ACTIVE" } } });
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />);

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));

    await waitFor(() => {
      const saves = fetchMock.mock.calls.filter(([url, init]) => (
        String(url) === "/api/automations/automation_edit" && (init as RequestInit)?.method === "PATCH"
      ));
      expect(saves).toHaveLength(1);
    });
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_edit");
    expect(JSON.parse(String(request.body))).toMatchObject({
      status: "ACTIVE",
      definition: existingDefinition,
    });
  });

  it("opens every step immediately when editing an existing campaign", () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is the link.", url: "https://example.com/item" },
    };
    stubFetch();
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />);

    const review = screen.getByRole("button", { name: /: review$/i });
    expect((review as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(review);
    expect(screen.getByRole("heading", { name: /review and turn on/i }).closest(".wizard-step")?.classList.contains("is-hidden")).toBe(false);
  });

  it("replies once per person in every campaign, unless that is switched off", async () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is the link.", url: "https://example.com/item" },
      dailySendLimit: 50,
    };
    const fetchMock = stubFetch();
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />);
    const review = () => screen.getByTestId("review-summary").textContent;
    const saved = async (times: number) => {
      fireEvent.click(screen.getByRole("button", { name: /: review$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await waitFor(() => expect(writeCalls(fetchMock)).toHaveLength(times));
      return (writeCalls(fetchMock)[times - 1].body.definition as FlowDefinitionV2).trigger;
    };

    fireEvent.click(screen.getByRole("button", { name: /: limits$/i }));
    const once = screen.getByLabelText("Reply once per person") as HTMLInputElement;
    // Saved before the option existed: it is on.
    expect(once.checked).toBe(true);
    expect(review()).toContain("Each person gets one reply, even if they comment again.");
    expect(review()).toContain("It stops for the day after 50 people.");
    expect(await saved(1)).not.toHaveProperty("replyOncePerUser");

    fireEvent.click(once);
    expect(review()).not.toContain("Each person gets one reply");
    expect(await saved(2)).toMatchObject({ replyOncePerUser: false });
  });

  it("keeps the switch off for a campaign that was saved that way", () => {
    stubFetch();
    render(<AutomationBuilder automationId="automation_edit" initialName="Raffle" initialDefinition={{
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [], replyOncePerUser: false },
      publicReplies: [],
      openingMessage: { text: "You're in!", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is the link.", url: "https://example.com/item" },
    }} />);
    expect((screen.getByLabelText("Reply once per person") as HTMLInputElement).checked).toBe(false);
    expect(screen.getByTestId("review-summary").textContent).toContain("No daily limit or end date.");
  });

  it("rehydrates and persists campaign priority", async () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is the link.", url: "https://example.com/item" },
    };
    const fetchMock = stubFetch();
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} initialPriority={8} />);

    fireEvent.click(screen.getByRole("button", { name: /limits/i }));
    expect((screen.getByLabelText(/^priority$/i) as HTMLInputElement).value).toBe("8");
    fireEvent.change(screen.getByLabelText(/^priority$/i), { target: { value: "11" } });
    fireEvent.click(screen.getByRole("button", { name: /: review$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations/automation_edit", expect.anything()));
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_edit");
    expect(JSON.parse(String(request.body)).priority).toBe(11);
  });

  it("shows API codes as a readable popup instead of raw text below the form", async () => {
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
      publicReplies: ["Check your messages."],
      openingMessage: { text: "Open the DM.", optInButtonLabel: "Get it" },
      followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
      delivery: { text: "Here is the link.", url: "https://example.com/item" },
    };
    stubFetch({ patchOk: false, patchResponse: { error: "invalid_channel_target" } });
    render(<AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />);

    fireEvent.click(screen.getByRole("button", { name: /: review$/i }));
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Choose a connected Instagram account or Facebook Page.");
    expect(alert.classList.contains("action-notice")).toBe(true);
  });

  it("submits the full version 2 JSON shape expected by the API", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/^button they tap$/i), { target: { value: "Send it" } });
    fireEvent.change(screen.getByLabelText(/button they tap after following/i), { target: { value: "I followed" } });
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body).toMatchObject({
      provider: "INSTAGRAM",
      name: "Reel drop",
      definition: {
        version: 2,
        trigger: {
          type: "comment",
          source: "specific_media",
          mediaIds: ["media_1"],
          match: "keyword",
          keywords: ["drop"],
        },
        openingMessage: { text: "Follow to unlock the link!", optInButtonLabel: "Send it" },
        followGate: { required: true, notFollowingMessage: "Please follow first.", recheckButtonLabel: "I followed" },
        delivery: { text: "Here is your link.", url: "https://example.com/prize" },
      },
    });
    expect(Array.isArray(body.definition.publicReplies)).toBe(true);
  });

  it("dedupes keywords case-insensitively so the server's post-normalization uniqueness check never 400s", async () => {
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
    render(<AutomationBuilder />);

    await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByRole("checkbox"));
    await fillRequiredCampaignFields();
    fireEvent.change(screen.getByLabelText(/words to look for/i), { target: { value: "Guide, guide, GUIDE , help" } });
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.trigger.keywords).toEqual(["Guide", "help"]);
  });

  it("exercises the next-media trigger source, hiding the picker and saving an empty next_media trigger", async () => {
    const fetchMock = stubFetch();
    render(<AutomationBuilder />);

    fireEvent.click(screen.getByRole("radio", { name: /my next post/i }));
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByTestId("review-summary").textContent).toContain("next post you publish");

    await fillRequiredCampaignFields();
    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const request = findRequest(fetchMock, (url) => url === "/api/automations");
    const body = JSON.parse(String(request.body));
    expect(body.definition.trigger).toMatchObject({ source: "next_media", mediaIds: [], mediaSnapshots: [] });
  });

  it("preserves a previously saved media snapshot that this session never re-fetched when editing and toggling an unrelated item", async () => {
    const previouslySelectedSnapshot = {
      id: "media_page2",
      caption: "Selected in an earlier session, lives on a later page",
      mediaType: "VIDEO" as const,
      mediaProductType: "REELS" as const,
      permalink: "https://www.instagram.com/reel/media_page2/",
      timestamp: "2026-08-10T08:00:00.000Z",
    };
    const existingDefinition: FlowDefinitionV2 = {
      version: 2,
      trigger: {
        type: "comment",
        source: "specific_media",
        mediaIds: ["media_page2"],
        mediaSnapshots: [previouslySelectedSnapshot],
        match: "keyword",
        keywords: ["drop"],
      },
      publicReplies: ["Nice!"],
      openingMessage: { text: "Follow to unlock the link!", optInButtonLabel: "Get it" },
      followGate: { required: true, notFollowingMessage: "Please follow first.", recheckButtonLabel: "I followed" },
      delivery: { text: "Here is your link.", url: "https://example.com/prize" },
    };
    // Only `reel` (a different, already-fetched item) is ever returned by the mocked API -
    // `media_page2` is never re-fetched, simulating it living on a page this editor never loads.
    const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });

    render(
      <AutomationBuilder automationId="automation_edit" initialName="Existing campaign" initialDefinition={existingDefinition} />,
    );

    await waitFor(() => expect(screen.getAllByRole("checkbox")).toHaveLength(1));
    expect(screen.getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("checkbox"));

    goToReviewStep();
    fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/automations/automation_edit", expect.anything()));
    const request = findRequest(fetchMock, (url) => url === "/api/automations/automation_edit");
    const body = JSON.parse(String(request.body));
    expect(body.definition.trigger.mediaIds).toEqual(["media_page2", "media_1"]);
    expect(body.definition.trigger.mediaSnapshots).toEqual([
      previouslySelectedSnapshot,
      {
        id: "media_1",
        caption: "Giveaway Reel",
        mediaType: "VIDEO",
        mediaProductType: "REELS",
        permalink: "https://www.instagram.com/reel/media_1/",
        timestamp: "2026-08-20T08:00:00.000Z",
      },
    ]);
  });

  describe("when the connected accounts do not load", () => {
    function stubFailing(path: string) {
      const fetchMock = stubFetch();
      const answer = fetchMock.getMockImplementation()!;
      const state = { down: true };
      fetchMock.mockImplementation(async (input, init) =>
        state.down && String(input).endsWith(path) ? jsonResponse(503, {}) : answer(input, init));
      return { fetchMock, state };
    }

    it("says so in the classic builder, and not that none is connected", async () => {
      const { state } = stubFailing("/api/meta/connection");
      const definition: FlowDefinitionV1 = { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [{ type: "send_text", text: "Hi" }] };
      render(<AutomationBuilder initialDefinition={definition} initialName="Welcome" />);

      expect(await screen.findByText(/Your Instagram accounts didn’t load/)).toBeTruthy();
      expect(screen.queryByText(/No Instagram account is connected yet/)).toBeNull();
      state.down = false;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect((await screen.findByTestId("instagram-account-used")).textContent).toContain("@default.brand");
      expect(screen.queryByText(/didn’t load/)).toBeNull();
    });

    it("does not save a campaign without its account, and saves once they load", async () => {
      const { fetchMock, state } = stubFailing("/api/meta/connection");
      render(<AutomationBuilder />);
      expect(await screen.findByText(/Your Instagram accounts didn’t load/)).toBeTruthy();
      fireEvent.click(screen.getByRole("radio", { name: /all my posts/i }));
      await fillRequiredCampaignFields();
      goToReviewStep();
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      expect(await screen.findByText(/Not saved: your Instagram accounts didn’t load/)).toBeTruthy();
      expect(writeCalls(fetchMock)).toEqual([]);

      state.down = false;
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await waitFor(() => expect(writeCalls(fetchMock)).toHaveLength(1));
      expect(writeCalls(fetchMock)[0].body.instagramAccountId).toBe("17841400000000099");
    });
  });

  describe("classic builder target, saving and editing", () => {
    const dmKeyword: FlowDefinitionV1 = {
      version: 1,
      trigger: { type: "message", match: "keyword", keywords: ["menu"] },
      conditions: [],
      actions: [{ type: "send_text", text: "Here's the menu" }],
    };
    const twoAccounts = {
      data: [
        { id: "conn_old", igUserId: "1111", username: "expired.acct", status: "EXPIRED", connectedAt: "2026-08-01T00:00:00.000Z" },
        { id: "conn_live", igUserId: "2222", username: "live.acct", status: "CONNECTED", connectedAt: "2026-08-02T00:00:00.000Z" },
      ],
    };

    afterEach(() => {
      window.history.replaceState(null, "", "/");
    });

    it("pins a new classic automation to the first CONNECTED account instead of sending null", async () => {
      const fetchMock = stubFetch({ connection: twoAccounts });
      render(<AutomationBuilder variant="classic" initialDefinition={dmKeyword} initialName="Menu" />);

      const accountSelect = await screen.findByLabelText("Instagram account") as HTMLSelectElement;
      await waitFor(() => expect(accountSelect.value).toBe("2222"));
      // No "All connected accounts" escape hatch - the API always required a pin.
      expect(Array.from(accountSelect.options).map((option) => option.value)).toEqual(["1111", "2222"]);
      expect(screen.queryByText(/all connected accounts/i)).toBeNull();

      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
      const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
      expect(body).toMatchObject({ provider: "INSTAGRAM", instagramAccountId: "2222", facebookPageId: null });
    });

    it("always says which account a single-account workspace runs on", async () => {
      stubFetch();
      render(<AutomationBuilder variant="classic" />);
      expect((await screen.findByTestId("instagram-account-used")).textContent).toContain("@default.brand");
    });

    it("stops on the first step with a Settings link when no Instagram account is connected", async () => {
      stubFetch({ connection: { data: [] } });
      render(<AutomationBuilder variant="classic" initialName="Menu" />);

      const link = await screen.findByRole("link", { name: /connect an instagram account/i });
      expect(link.getAttribute("href")).toBe("/settings");
      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      expect((await screen.findByRole("alert")).textContent).toMatch(/connect an instagram account/i);
    });

    it("PATCHes the created automation on every save after the first instead of POSTing duplicates", async () => {
      window.history.replaceState(null, "", "/automations/new?type=classic");
      const fetchMock = stubFetch({ createResponse: { data: { id: "automation_created" } } });
      render(<AutomationBuilder variant="classic" initialDefinition={dmKeyword} initialName="Menu" />);

      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await screen.findByText(/saved to your workspace/i);
      expect(window.location.pathname).toBe("/automations/automation_created/edit");

      fireEvent.click(screen.getByRole("button", { name: /save and turn on/i }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")).toBe(true));

      const writes = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST" || (init as RequestInit | undefined)?.method === "PATCH");
      expect(writes.map(([url, init]) => [String(url), (init as RequestInit).method])).toEqual([
        ["/api/automations", "POST"],
        ["/api/automations/automation_created", "PATCH"],
      ]);
      expect(screen.getByRole("heading", { name: /edit automatic reply/i })).toBeTruthy();
    });

    it("retries a failed first save with the same create key instead of making a second automation", async () => {
      window.history.replaceState(null, "", "/automations/new?type=classic");
      const posts = [
        jsonResponse(502, { error: "Could not save this automation. Try again in a moment." }),
        jsonResponse(201, { data: { id: "automation_created" } }),
      ];
      const fetchMock = stubFetch({ write: (_url, init) => (init.method === "POST" ? posts.shift() : undefined) });
      render(<AutomationBuilder variant="classic" initialDefinition={dmKeyword} initialName="Menu" />);

      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      expect((await screen.findByRole("alert")).textContent).toMatch(/try again in a moment/i);
      expect(window.location.pathname).toBe("/automations/new");

      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await screen.findByText(/saved to your workspace/i);

      const writes = writeCalls(fetchMock);
      expect(writes.map(({ url, method }) => [url, method])).toEqual([
        ["/api/automations", "POST"],
        ["/api/automations", "POST"],
      ]);
      expect(writes[0].key).toBeTruthy();
      expect(writes[1].key).toBe(writes[0].key);
      expect(window.location.pathname).toBe("/automations/automation_created/edit");
    });

    it("adopts a replayed create, PATCHes the form as it is now, and only then shows it saved", async () => {
      window.history.replaceState(null, "", "/automations/new?type=classic");
      let releasePatch!: () => void;
      const patchGate = new Promise<void>((resolve) => { releasePatch = resolve; });
      const posts = [
        jsonResponse(502, { error: "Could not save this automation. Try again in a moment." }),
        // The first try did reach the server, with the old name.
        jsonResponse(200, { data: { id: "automation_first", name: "Menu" }, replayed: true }),
      ];
      const fetchMock = stubFetch({
        write: async (_url, init) => {
          if (init.method === "POST") return posts.shift();
          await patchGate;
          return jsonResponse(200, { data: { id: "automation_first", name: "Menu, edited" } });
        },
      });
      render(<AutomationBuilder variant="classic" initialDefinition={dmKeyword} initialName="Menu" />);

      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await screen.findByRole("alert");

      fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Menu, edited" } });
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));

      await waitFor(() => expect(writeCalls(fetchMock).some(({ method }) => method === "PATCH")).toBe(true));
      // The id is adopted at once, but nothing reads as saved while the PATCH is out.
      expect(window.location.pathname).toBe("/automations/automation_first/edit");
      expect(screen.queryByText(/all changes saved/i)).toBeNull();
      expect(screen.getByText(/unsaved changes/i)).toBeTruthy();
      expect(screen.queryByText(/saved to your workspace/i)).toBeNull();

      releasePatch();
      await screen.findByText(/saved to your workspace/i);
      expect(await screen.findByText(/all changes saved/i)).toBeTruthy();

      const writes = writeCalls(fetchMock);
      expect(writes.map(({ url, method }) => [url, method])).toEqual([
        ["/api/automations", "POST"],
        ["/api/automations", "POST"],
        ["/api/automations/automation_first", "PATCH"],
      ]);
      expect(writes[1].key).toBe(writes[0].key);
      expect(writes[2].body).toMatchObject({ name: "Menu, edited", status: "DRAFT" });
    });

    it("keeps a replayed create unsaved when its follow-up PATCH fails, and PATCHes again on the next save", async () => {
      window.history.replaceState(null, "", "/automations/new?type=classic");
      const patches = [
        jsonResponse(409, { error: "This Instagram account needs to be reconnected." }),
        jsonResponse(200, { data: { id: "automation_first" } }),
      ];
      const fetchMock = stubFetch({
        write: (_url, init) => init.method === "POST"
          ? jsonResponse(200, { data: { id: "automation_first" }, replayed: true })
          : patches.shift(),
      });
      render(<AutomationBuilder variant="classic" initialDefinition={dmKeyword} initialName="Menu" />);

      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      expect((await screen.findByRole("alert")).textContent).toMatch(/needs to be reconnected/i);
      // The form never changed, but the server still holds the earlier try.
      expect(screen.queryByText(/all changes saved/i)).toBeNull();
      expect(screen.getByText(/unsaved changes/i)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await screen.findByText(/saved to your workspace/i);

      expect(writeCalls(fetchMock).map(({ url, method }) => [url, method])).toEqual([
        ["/api/automations", "POST"],
        ["/api/automations/automation_first", "PATCH"],
        ["/api/automations/automation_first", "PATCH"],
      ]);
    });

    it.each([
      ["DM keyword", dmKeyword],
      ["Story reply", { ...dmKeyword, trigger: { type: "story_reply", match: "any", keywords: [] } } as FlowDefinitionV1],
    ])("lets a %s automation send any DM action type, including on added messages", async (_label, definition) => {
      const fetchMock = stubFetch();
      render(<AutomationBuilder initialDefinition={definition} initialName="Rich reply" />);

      const actionStep = definition.trigger.type === "message" || definition.trigger.type === "story_reply" ? 2 : 1;
      for (let i = 0; i < actionStep; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

      const first = within(screen.getByRole("group", { name: "Message 1" })).getByLabelText("What to send") as HTMLSelectElement;
      expect(Array.from(first.options).map((option) => option.value)).toEqual(
        ["send_text", "send_image", "send_link", "send_button", "quick_replies"],
      );
      fireEvent.click(screen.getByRole("button", { name: /add another message/i }));
      const second = within(screen.getByRole("group", { name: "Message 2" }));
      fireEvent.change(second.getByLabelText("What to send"), { target: { value: "send_link" } });
      fireEvent.change(second.getByLabelText("Message text"), { target: { value: "Grab it here" } });
      fireEvent.change(second.getByLabelText("Link"), { target: { value: "https://acme.test/menu" } });

      for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
      const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
      expect(body.definition.actions[1]).toEqual({ type: "send_link", text: "Grab it here", url: "https://acme.test/menu" });
    });

    it("blocks the first step with a Settings link when the Facebook channel has no connected Page", async () => {
      stubFetch({
        facebookPages: { data: [
          { id: "fb_old", pageId: "999", pageName: "Old Page", status: "DISCONNECTED", connectedAt: "2026-08-01T00:00:00.000Z" },
        ] },
      });
      render(<AutomationBuilder variant="classic" initialName="Page replies" />);

      fireEvent.click(screen.getByRole("radio", { name: /facebook page/i }));
      const link = await screen.findByRole("link", { name: /connect a facebook page/i });
      expect(link.getAttribute("href")).toBe("/settings");
      // A disconnected Page is not offered.
      expect(screen.queryByLabelText("Facebook Page")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      expect((await screen.findByRole("alert")).textContent).toMatch(/connect a facebook page/i);
      expect(screen.getByRole("button", { name: /step 1: when it runs/i }).getAttribute("aria-current")).toBe("step");
    });

    it("lists only connected Pages in the builder Page picker", async () => {
      stubFetch({
        facebookPages: { data: [
          { id: "fb_live", pageId: "12345", pageName: "Acme Co", status: "CONNECTED", connectedAt: "2026-08-29T10:00:00.000Z" },
          { id: "fb_old", pageId: "999", pageName: "Old Page", status: "EXPIRED", connectedAt: "2026-08-01T00:00:00.000Z" },
        ] },
      });
      render(<AutomationBuilder variant="classic" />);

      fireEvent.click(screen.getByRole("radio", { name: /facebook page/i }));
      const select = await screen.findByLabelText("Facebook Page") as HTMLSelectElement;
      expect(Array.from(select.options).map((option) => option.textContent)).toEqual(["Select a connected Page", "Acme Co"]);
    });

    it("picks comment-trigger posts with the media picker instead of pasted IDs", async () => {
      const fetchMock = stubFetch({ media: { data: [reel], paging: {} } });
      render(<AutomationBuilder variant="classic" initialName="Guide" />);

      expect(screen.queryByLabelText("Post IDs")).toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: /only posts i choose/i }));
      fireEvent.click(await screen.findByRole("checkbox", { name: /giveaway reel/i }));

      for (let i = 0; i < 4; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/automations")).toBe(true));
      const body = JSON.parse(String(findRequest(fetchMock, (url) => url === "/api/automations").body));
      expect(body.definition.trigger.mediaIds).toEqual(["media_1"]);
    });

    it("points captured emails at Contacts and formats the schedule in review", async () => {
      stubFetch();
      render(<AutomationBuilder initialDefinition={dmKeyword} initialName="Menu" />);
      for (let i = 0; i < 3; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByLabelText(/ask for the person.s email/i));
      expect(screen.getByText(/saved to Contacts/i)).toBeTruthy();
      expect(screen.queryByText(/My Automations page/i)).toBeNull();

      fireEvent.change(screen.getByLabelText("Question asking for their email"), { target: { value: "Email?" } });
      fireEvent.change(screen.getByLabelText("Thank-you message"), { target: { value: "Thanks" } });
      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.change(screen.getByLabelText("Run from"), { target: { value: "2026-10-10T14:30" } });
      fireEvent.click(screen.getByRole("button", { name: /^next$/i }));

      const summary = screen.getByTestId("review-summary");
      expect(summary.textContent).toContain("from 10 Oct 2026");
      expect(summary.textContent).not.toContain("2026-10-10T14:30");
    });
  });

  describe("unsaved changes guard", () => {
    function addLink(href: string) {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = "Back to automations";
      document.body.appendChild(link);
      return link;
    }

    /** Clicks the link and reports whether the guard (a document capture
     * listener) cancelled it, then stops jsdom from attempting navigation. */
    function clickLink(link: HTMLAnchorElement): boolean {
      // The guard also stops propagation, so the target listener only runs
      // (and only needs to cancel jsdom's navigation) when the click got through.
      let reachedLink = false;
      const record = (event: Event) => {
        reachedLink = true;
        event.preventDefault();
      };
      link.addEventListener("click", record);
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(event);
      link.removeEventListener("click", record);
      return !reachedLink && event.defaultPrevented;
    }

    it("does nothing while the builder is untouched", () => {
      stubFetch();
      const confirm = vi.spyOn(window, "confirm");
      render(<AutomationBuilder variant="classic" />);
      const link = addLink("/automations");

      expect(clickLink(link)).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      link.remove();
    });

    it("confirms before an in-app link discards edits and blocks the navigation when declined", () => {
      stubFetch();
      const confirm = answerConfirm(false);
      render(<AutomationBuilder variant="classic" />);
      fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Edited" } });
      const link = addLink("/automations");

      expect(clickLink(link)).toBe(true);
      expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/unsaved changes/i));

      const beforeUnload = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(beforeUnload);
      expect(beforeUnload.defaultPrevented).toBe(true);
      link.remove();
    });

    it("stops guarding once the edits are saved", async () => {
      stubFetch();
      const confirm = answerConfirm(false);
      render(<AutomationBuilder initialDefinition={{
        version: 1,
        trigger: { type: "message", match: "keyword", keywords: ["menu"] },
        conditions: [],
        actions: [{ type: "send_text", text: "Hi" }],
      }} />);
      fireEvent.change(screen.getByLabelText(/automation name/i), { target: { value: "Menu" } });
      for (let i = 0; i < 5; i += 1) fireEvent.click(screen.getByRole("button", { name: /^next$/i }));
      fireEvent.click(screen.getByRole("button", { name: /save draft/i }));
      await screen.findByText(/saved to your workspace/i);
      // The guard and the footer's save state read the same dirty flag; wait
      // for the footer to settle so the guard's listener is gone too (the
      // success notice can render a tick earlier on a slow CI runner).
      await screen.findByText(/all changes saved/i);

      const link = addLink("/automations");
      expect(clickLink(link)).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      link.remove();
    });
  });

  it("does not expose the removed Test run tool in either builder", () => {
    stubFetch();
    const view = render(<AutomationBuilder />);
    expect(screen.queryByRole("region", { name: "Test run" })).toBeNull();

    view.unmount();
    render(<AutomationBuilder variant="classic" />);
    expect(screen.queryByRole("region", { name: "Test run" })).toBeNull();
  });
});
