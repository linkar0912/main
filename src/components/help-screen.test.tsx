// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/help", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const { HelpScreen } = await import("./help-screen");
const { AppShell } = await import("./app-shell");

describe("HelpScreen search", () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState({}, "", "/help");
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps only the compact search field instead of the duplicate help hero", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    render(<HelpScreen supportEmail="support@example.com" />);

    expect(screen.queryByText("How can we help?")).toBeNull();
    expect(screen.queryByText(/Browse 52 short guides/)).toBeNull();
    expect(screen.getByRole("searchbox", { name: "Search help articles" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run search" })).toBeNull();
  });

  it("shows only matching questions when a query matches one article", () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/account")) {
        return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }) } as Response;
      }
      if (String(input).includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${String(input)}`);
    }));
    render(<HelpScreen supportEmail="support@example.com" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search help articles" }), { target: { value: "test before" } });

    expect(screen.getByText("Can I test before going live?")).toBeTruthy();
    expect(screen.queryByText("What is a follow gate?")).toBeNull();
  });

  it("finds a guide when the query appears only in its answer", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    render(<HelpScreen supportEmail="support@example.com" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search help articles" }), {
      target: { value: "no more automated messages" },
    });

    expect(screen.getByText("How does opting out work?")).toBeTruthy();
    expect(screen.queryByText("What is a follow gate?")).toBeNull();
  });

  it("opens the requested topic from a contextual-help URL", async () => {
    window.history.replaceState({}, "", "/help?topic=sequences");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    render(<HelpScreen supportEmail="support@example.com" />);

    await waitFor(() => expect(screen.getByRole("heading", { name: "Sequences & broadcasts" })).toBeTruthy());
    expect(screen.queryByRole("heading", { name: "Getting started" })).toBeNull();
  });

  it("records a no-result search once after typing pauses", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<HelpScreen supportEmail="support@example.com" />);

    fireEvent.change(screen.getByRole("searchbox", { name: "Search help articles" }), {
      target: { value: "definitely absent phrase" },
    });
    await vi.advanceTimersByTimeAsync(800);

    const analyticsCalls = fetchMock.mock.calls.filter(([input]) => String(input) === "/api/help/analytics");
    expect(analyticsCalls).toHaveLength(1);
    expect(JSON.parse(String((analyticsCalls[0][1] as RequestInit).body))).toEqual({
      kind: "search",
      query: "definitely absent phrase",
      resultCount: 0,
    });
  });

  it("submits helpful feedback for an opened guide", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<HelpScreen supportEmail="support@example.com" />);

    fireEvent.click(screen.getByText("What is Linkar?"));
    fireEvent.click(screen.getByRole("button", { name: "Yes, this was helpful" }));

    await waitFor(() => expect(screen.getByText("Thanks for the feedback.")).toBeTruthy());
    const analyticsCall = fetchMock.mock.calls.find(([input, init]) => (
      String(input) === "/api/help/analytics" && String((init as RequestInit | undefined)?.body).includes("feedback")
    ));
    expect(analyticsCall).toBeTruthy();
  });

  it("falls back to the support email on the shell bootstrap when no prop is passed", async () => {
    // This is what lets /help be a static client page: the runtime SUPPORT_EMAIL
    // arrives on the bootstrap payload the sidebar already fetches, so the route
    // needs no force-dynamic server render of its own.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/workspace/bootstrap")) {
        return {
          ok: true,
          json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free", supportEmail: "runtime@linkar.in" } }),
        } as Response;
      }
      throw new Error(`Unexpected fetch to ${String(input)}`);
    }));

    // The support email arrives on the bootstrap payload fetched by the app
    // shell, which the (app) route group's layout mounts around the screen.
    render(<AppShell><HelpScreen /></AppShell>);

    const link = await screen.findByRole("link", { name: /runtime@linkar\.in/ });
    expect(link.getAttribute("href")).toBe("mailto:runtime@linkar.in");
  });

  it("does not ask for a Facebook Page to use Instagram", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({ data: {} }) }) as Response));
    render(<HelpScreen supportEmail="support@example.com" />);
    fireEvent.click(screen.getByText("Which Instagram accounts work?"));
    expect(screen.getByText(/You don['’]t need a Facebook Page/)).toBeTruthy();
    expect(screen.queryByText(/linked to a Facebook Page/)).toBeNull();
  });

  it("documents Facebook Page public replies separately from Instagram DMs", () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/account")) {
        return { ok: true, json: async () => ({ data: { email: "owner@example.com", role: "OWNER", plan: "free" } }) } as Response;
      }
      if (String(input).includes("/api/contacts")) {
        return { ok: true, json: async () => ({ data: { count: 0 } }) } as Response;
      }
      throw new Error(`Unexpected fetch to ${String(input)}`);
    }));

    render(<HelpScreen supportEmail="support@example.com" />);

    expect(screen.getAllByText("Connecting Facebook Pages")).toHaveLength(2);
    fireEvent.click(screen.getByText("What can Facebook automations reply to?"));
    expect(screen.getByText(/public replies to top-level comments/i)).toBeTruthy();
    expect(screen.getByText(/Facebook does not use Instagram private-reply or DM actions/i)).toBeTruthy();
  });

  it("says how somebody who followed gets the link after all: another tap, not another comment", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    render(<HelpScreen supportEmail="support@example.com" />);

    fireEvent.click(screen.getByText("Someone followed, but the link never came."));
    expect(screen.getByText(/tap the button in your message again/).textContent).toMatch(/Another comment gets no new message while Reply once per person is on/);
    expect(screen.queryByText(/fresh participant record/)).toBeNull();
  });
});

describe("what Help says about the app", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function answer(question: string): string {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    const { container } = render(<HelpScreen supportEmail="support@example.com" />);
    fireEvent.click(screen.getByText(question));
    const text = container.querySelector(".faq-answer")?.textContent ?? "";
    cleanup();
    return text.replace(/\s+/g, " ");
  }

  it("says who gets a broadcast and how fast it goes out", () => {
    const text = answer("Who receives a broadcast?");
    expect(text).toContain("messaged you in the last 24 hours, 500 at most, chosen when the broadcast starts");
    expect(text).toContain("about one every 20 seconds");
    expect(text).not.toMatch(/win-back|quiet for|a second/);
    expect(answer("Why does my broadcast reach so few people?")).toContain("can't bring back");
  });

  it("says that only an automation that asks for an email brings people into a sequence", () => {
    expect(answer("How do sequences enroll people?")).toContain("That is the only way in");
    expect(answer("When do sequence messages actually send?")).toContain("only people who write to you again get the next step");
  });

  it("does not credit a tracked link's clicks to an automation", () => {
    const text = answer("How do tracked links work?");
    expect(text).toContain("for the link as a whole and not per automation");
    expect(text).not.toContain("attributes them back");
  });

  it("says that the Inbox holds conversations, not everything an automation did", () => {
    const text = answer("What does the Inbox show?");
    expect(text).toContain("Your Instagram conversations, one per person");
    expect(text).toContain("Comments are not in it");
    expect(answer("Can I test before going live?")).not.toContain("Inbox");
    expect(answer("My automation didn't reply. What do I check first?")).not.toContain("Inbox");
  });

  it("does not send anyone looking for a Facebook Page they do not need", () => {
    expect(answer("Which Instagram accounts work?")).toContain("You don't need a Facebook Page");
  });

  it("tells members what they can and cannot do", () => {
    const text = answer("Who can do what in a workspace?");
    expect(text).toContain("Owners and admins also connect accounts, invite people, send broadcasts, export, set quiet hours and delete automations, sequences and links.");
    expect(text).toContain("Only the owner chooses and pays for the plan");
  });

  it("names only buttons, choices and templates that are in the app", () => {
    const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
    const app = ["src/components", "src/components/automation-builder", "src/components/inbox", "src/components/settings"]
      .flatMap((folder) => readdirSync(join(process.cwd(), folder))
        .filter((file) => file.endsWith(".tsx") && !file.includes(".test.") && file !== "help-screen.tsx")
        .map((file) => read(join(folder, file))))
      .concat(read("src/lib/automation/templates.ts"), read("src/components/automation-builder/saving.ts"))
      .join("\n")
      .replace(/\s+/g, " ");
    const help = read("src/components/help-screen.tsx");

    const names = [...help.matchAll(/<strong>([\s\S]*?)<\/strong>/g)]
      .map((match) => match[1].replace(/&[lr]dquo;/g, "").replace(/\s+/g, " ").trim());
    // The builder puts this one together from "Every" and what was sent.
    const inPieces = new Set(["Every message"]);
    expect(names.length).toBeGreaterThan(15);
    expect(names.filter((name) => !inPieces.has(name) && !app.includes(name))).toEqual([]);

    const settings = read("src/components/settings-screen.tsx");
    const sections = [...help.matchAll(/\/settings\?section=([a-z]+)/g)].map((match) => match[1]);
    expect(sections.filter((section) => !settings.includes(`"${section}"`))).toEqual([]);
  });
});
