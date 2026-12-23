// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKSPACE_KEY_LIMITS } from "@/src/lib/workspace-mcp/key-limits";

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
    expect(screen.getByText(/You don't need a Facebook Page/)).toBeTruthy();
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
  const LINE_QUESTION = "What is the “Need automation like this?” line under my messages?";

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

  it("says where Linkar's own line stands, where it does not, and what happens without room for it", () => {
    const text = answer(LINE_QUESTION);
    expect(text).toContain("end with an empty line and “Need automation like this? Visit linkar.in”");
    expect(text).toContain("The address is a link people can tap. In a message with buttons it is one more button, after yours.");
    expect(text).toContain("not under public replies to comments, what you type in the Inbox, the answers to STOP and START");
    expect(text).toContain("On Facebook, Linkar only sends public replies, so there is no line there");
    expect(text).toContain("no room left for the line goes out without it");
    expect(text).not.toMatch(/every plan|all plans|Your plan leaves it out/);
  });

  it("says that a plan leaves the line out when it does", async () => {
    const withLimits = async (limits: Record<string, unknown>) => {
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => ({
        ok: true,
        json: async () => ({ data: String(input).includes("/api/workspace/bootstrap") ? { email: "owner@example.com", role: "OWNER", plan: "growth", supportEmail: "runtime@linkar.in", limits } : [] }),
      }) as Response));
      const { container } = render(<AppShell><HelpScreen /></AppShell>);
      await screen.findByRole("link", { name: /runtime@linkar\.in/ });
      fireEvent.click(screen.getByText(LINE_QUESTION));
      const text = container.querySelector(".faq-answer")?.textContent;
      cleanup();
      return text;
    };
    expect(await withLimits({ linkarLineEnabled: false })).toContain("Your plan leaves it out");
    expect(await withLimits({ linkarLineEnabled: true })).not.toContain("Your plan leaves it out");
    expect(await withLimits({})).not.toContain("Your plan leaves it out");
  });

  it("keeps an answer in one box, so that a bold word or a link does not start a new row", () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
    const { container } = render(<HelpScreen supportEmail="support@example.com" />);
    fireEvent.click(screen.getByText("Can I test before going live?"));
    // The answer's column holds the answer and the feedback row, nothing else.
    const column = container.querySelector(".faq-answer") as HTMLElement;
    expect([...column.childNodes].map((node) => node.nodeName)).toEqual(["DIV", "DIV"]);
    expect(column.firstElementChild?.querySelectorAll("strong")).toHaveLength(2);
  });

  describe("about Claude", () => {
    it("opens from the link on the settings page", async () => {
      window.history.replaceState({}, "", "/help?topic=claude");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
      render(<HelpScreen supportEmail="support@example.com" />);
      await waitFor(() => expect(screen.getByRole("heading", { name: "Connect Claude" })).toBeTruthy());
      window.history.replaceState({}, "", "/help");
    });

    it("promises only the apps it works in, and says that Claude itself costs money", () => {
      const text = answer("What do I need for it?");
      expect(text).toContain("The free Claude plan doesn't");
      expect(text).toContain("part of every Linkar plan and costs nothing extra");
      expect(text).toContain("The claude.ai website and Claude's phone app can't be connected this way");
    });

    it("gives the whole command, with a stand-in for the key, and lets it wrap on a phone", () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: {} }), { status: 200 })));
      render(<HelpScreen supportEmail="support@example.com" />);
      fireEvent.click(screen.getByText("How do I connect Claude?"));
      const command = screen.getByText('claude mcp add --transport http --scope user linkar https://app.linkar.in/api/mcp --header "Authorization: Bearer <key>"');
      expect(command.style.overflowWrap).toBe("anywhere");
      cleanup();
      expect(answer("How do I replace a key?")).toContain("claude mcp remove linkar --scope user");
    });

    it("gives the same commands as the settings page", () => {
      const settings = readFileSync(join(process.cwd(), "src/components/settings/claude-connection.tsx"), "utf8");
      const help = readFileSync(join(process.cwd(), "src/components/help-screen.tsx"), "utf8");
      const shown = (text: string) => [...text.matchAll(/claude mcp (?:add|remove) [^\n`'<]*/g)]
        .map(([command]) => command.replace("https://app.linkar.in/api/mcp", "${address}").replace(/(Bearer ).*/, "$1").replace(/"?;?$/, "").trim());
      expect(shown(settings)).toHaveLength(2);
      expect(new Set(shown(help))).toEqual(new Set(shown(settings)));
    });

    it("says what stays in the app, what Claude asks about first, and that it can be wrong", () => {
      const text = answer("What can Claude do, and what can't it?");
      expect(text).toContain("paying or changing the plan, connecting an account, closing the workspace, and making keys");
      expect(text).toContain(`up to ${WORKSPACE_KEY_LIMITS.changes.max} changes an hour`);
      expect(text).toContain("Claude is told to show you what would happen and to wait for your yes");
      expect(text).toContain("It can still get something wrong");
    });

    it("names every way a key ends, and the numbers the app uses", () => {
      const ending = answer("How do I end a key, and what else ends it?");
      for (const way of ["Press End", "on its last day", "when you set a new password", "when you sign out everywhere", "when you leave the workspace"]) expect(ending).toContain(way);
      const keys = readFileSync(join(process.cwd(), "src/lib/workspace-mcp/keys.ts"), "utf8");
      const [first, second, last] = (/WORKSPACE_KEY_DAYS = \[([^\]]+)\]/.exec(keys)?.[1] ?? "").split(",").map((days) => days.trim());
      expect(answer("How do I connect Claude?")).toContain(`works for ${first}, ${second} or ${last} days`);
      expect(answer("How careful do I have to be with a key?")).toContain(`up to ${/MAX_KEYS_PER_MEMBER = (\d+)/.exec(keys)?.[1]} working keys each`);
      expect(answer("How do I change my password?")).toContain("Both also end the keys you made for Claude");
    });

    it("says where what Claude reads goes", () => {
      const text = answer("Where does the data go that Claude reads?");
      expect(text).toContain("To Anthropic, the company that makes Claude, under your own agreement with it");
      expect(text).toContain("names and messages of people who wrote to you");
    });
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
