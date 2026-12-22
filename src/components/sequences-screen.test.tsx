// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safariClick } from "@/src/test/safari-click";
import { SequencesScreen } from "./sequences-screen";

vi.mock("next/navigation", () => ({ usePathname: () => "/automations/sequences" }));

describe("SequencesScreen", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps creation controls in one sequence action group", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sequences" || String(input) === "/api/automations") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    }));

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);

    const actionGroup = document.querySelector(".sequence-form-actions");
    expect(actionGroup).toBeTruthy();
    expect(actionGroup?.textContent).toContain("Add step");
    expect(actionGroup?.textContent).toContain("Create sequence");
  });

  it("explains a missing name and message next to their fields without posting", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method && (String(input) === "/api/sequences" || String(input) === "/api/automations")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);
    fireEvent.click(screen.getByRole("button", { name: /create sequence/i }));

    expect(screen.getByText("Give the sequence a name.")).toBeTruthy();
    expect(screen.getByText("Write the message for this step.")).toBeTruthy();
    expect(screen.getByLabelText(/sequence name/i).getAttribute("aria-invalid")).toBe("true");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("asks before deleting and deletes on one press, also in Safari where a pressed button takes no focus", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE" && String(input) === "/api/sequences/sequence_1") {
        return new Response(JSON.stringify({ data: { deleted: true } }), { status: 200 });
      }
      if (String(input) === "/api/sequences") {
        return new Response(JSON.stringify({ data: [{ id: "sequence_1", name: "Nurture", status: "ACTIVE", enrolledCount: 4, steps: [] }] }), { status: 200 });
      }
      if (String(input) === "/api/automations") return new Response(JSON.stringify({ data: [] }), { status: 200 });
      throw new Error(`Unhandled fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").length;

    render(<SequencesScreen />);
    safariClick(await screen.findByRole("button", { name: "Delete Nurture" }));
    const question = screen.getByRole("group", { name: "Confirm deleting Nurture" });
    expect(question.textContent).toContain("Anyone still in it stops getting its messages.");
    fireEvent.keyDown(within(question).getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Confirm deleting Nurture" })).toBeNull();
    expect(deletes()).toBe(0);

    safariClick(screen.getByRole("button", { name: "Delete Nurture" }));
    safariClick(screen.getByRole("button", { name: "Delete sequence" }));

    await waitFor(() => expect(screen.queryByText("Nurture")).toBeNull());
    expect(deletes()).toBe(1);
  });

  it("leaves on or off as it is when an edit is saved, so a pause made meanwhile holds", async () => {
    const saved: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method) saved.push({ method: init.method, ...JSON.parse(String(init.body)) as object });
      if (String(input) === "/api/sequences" && !init?.method) {
        return Response.json({ data: [{ id: "sequence_1", name: "Nurture", status: "ACTIVE", enrolledCount: 0, steps: [{ id: "step_1", delayHours: 0, text: "Hello" }] }] });
      }
      return Response.json({ data: init?.method ? { id: "sequence_1" } : [] });
    }));
    render(<SequencesScreen />);

    fireEvent.click(await screen.findByRole("button", { name: /^Edit/ }));
    fireEvent.change(screen.getByDisplayValue("Hello"), { target: { value: "Hello again" } });
    fireEvent.click(screen.getByRole("button", { name: /save|update/i }));

    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatchObject({ method: "PATCH", name: "Nurture", steps: [{ text: "Hello again" }] });
    expect(saved[0]).not.toHaveProperty("status");
  });

  it("sends an explicit null when an existing source automation is cleared", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!init?.method && url === "/api/sequences") {
        return new Response(JSON.stringify({ data: [{
          id: "sequence_1",
          name: "Nurture",
          status: "DRAFT",
          sourceAutomationId: "automation_1",
          steps: [{ id: "step_1", delayHours: 0, text: "Hello" }],
          enrolledCount: 0,
        }] }), { status: 200 });
      }
      if (!init?.method && url === "/api/automations") {
        return new Response(JSON.stringify({ data: [{ id: "automation_1", name: "Lead capture", version: 7, definition: { version: 1 } }] }), { status: 200 });
      }
      if (init?.method === "PATCH" && url === "/api/sequences/sequence_1") {
        return new Response(JSON.stringify({ data: { id: "sequence_1" } }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("scrollTo", vi.fn());

    render(<SequencesScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Nurture" }));
    fireEvent.change(screen.getByLabelText(/enroll leads captured by/i), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const patchCall = fetchMock.mock.calls.find(([url, init]) => String(url) === "/api/sequences/sequence_1" && init?.method === "PATCH");
      expect(patchCall).toBeDefined();
      expect(JSON.parse(String(patchCall?.[1]?.body))).toMatchObject({ sourceAutomationId: null });
    });
  });

  it("refetches when Refresh is used", async () => {
    // This was a Link to the page it already sits on: a soft navigation that
    // never remounts the screen, so the mount-time fetch never re-ran.
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sequences" || String(input) === "/api/automations") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);
    const before = fetchMock.mock.calls.filter(([url]) => String(url) === "/api/sequences").length;

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/sequences").length).toBe(before + 1);
    });
  });

  it("gives every added step a distinct id even when added within the same millisecond", async () => {
    // Step ids were `step-${Date.now()}`, so two quick clicks produced a
    // duplicate pair that the API rejects with "Step IDs must be unique".
    // Pinning the clock makes that collision deterministic rather than a race
    // the test only sometimes loses.
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!init?.method && (url === "/api/sequences" || url === "/api/automations")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (init?.method === "POST" && url === "/api/sequences") {
        return new Response(JSON.stringify({ data: { id: "sequence_new" } }), { status: 201 });
      }
      throw new Error(`Unhandled fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);

    fireEvent.change(screen.getByLabelText(/sequence name/i), { target: { value: "Nurture" } });
    fireEvent.click(screen.getByRole("button", { name: /add step/i }));
    fireEvent.click(screen.getByRole("button", { name: /add step/i }));
    const messages = screen.getAllByLabelText(/^message$/i);
    messages.forEach((field, index) => fireEvent.change(field, { target: { value: `Step ${index + 1}` } }));
    fireEvent.click(screen.getByRole("button", { name: /create sequence/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([url, init]) => String(url) === "/api/sequences" && init?.method === "POST");
      expect(post).toBeDefined();
      const ids = JSON.parse(String(post?.[1]?.body)).steps.map((step: { id: string }) => step.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
    });
  });

  it("shows the sequence API error instead of a false empty state", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sequences") {
        return new Response(JSON.stringify({ error: "Sequence service unavailable" }), { status: 503 });
      }
      if (String(input) === "/api/automations") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SequencesScreen />);

    expect((await screen.findByRole("alert")).textContent).toContain("Sequence service unavailable");
    expect(screen.queryByText(/No sequences yet/i)).toBeNull();
  });

  it("offers only automations that ask for an email as sources", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sequences") return new Response(JSON.stringify({ data: [] }), { status: 200 });
      if (String(input) === "/api/automations") {
        return new Response(JSON.stringify({ data: [
          // Edited classic flow: the record counter moved past 1, the flow shape did not.
          { id: "classic_edited", name: "Classic edited", version: 4, definition: { version: 1, emailCapture: { promptText: "Email?" } } },
          { id: "classic_plain", name: "Price reply", version: 1, definition: { version: 1 } },
          // A campaign whose record counter happens to be 1.
          { id: "campaign_new", name: "Campaign new", version: 1, definition: { version: 2 } },
        ] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    }));

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);

    const select = screen.getByLabelText(/enroll leads captured by/i);
    const options = Array.from(select.querySelectorAll("option")).map((option) => option.textContent);
    expect(options).toEqual(["No automatic enrollment", "Classic edited"]);
    expect(screen.getByText(/only automations that ask for one are listed/)).toBeTruthy();
  });

  it("says when no automation asks for an email yet", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify({
      data: String(input) === "/api/automations" ? [{ id: "a", name: "Price reply", definition: { version: 1 } }] : [],
    }), { status: 200 })));
    render(<SequencesScreen />);
    expect(await screen.findByText(/None of your automations asks for an email yet/)).toBeTruthy();
  });

  it("shows how many finished or stopped, and which saved sequences reach fewer people than they seem to", async () => {
    const rows = [
      { id: "s1", name: "Long", status: "ACTIVE", sourceAutomationId: "lead", enrolledCount: 9, finishedCount: 2, stoppedCount: 31,
        steps: [{ id: "a", delayHours: 0, text: "A" }, { id: "b", delayHours: 23, text: "B" }, { id: "c", delayHours: 23, text: "C" }] },
      { id: "s2", name: "Lonely", status: "ACTIVE", sourceAutomationId: "plain", enrolledCount: 0, steps: [{ id: "a", delayHours: 0, text: "A" }] },
      { id: "s3", name: "Fine", status: "ACTIVE", sourceAutomationId: "lead", enrolledCount: 1, steps: [{ id: "a", delayHours: 0, text: "A" }, { id: "b", delayHours: 20, text: "B" }] },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify({
      data: String(input) === "/api/sequences" ? rows : [
        { id: "lead", name: "Free guide", definition: { version: 1, emailCapture: { promptText: "Email?" } } },
        { id: "plain", name: "Price reply", definition: { version: 1 } },
      ],
    }), { status: 200 })));
    render(<SequencesScreen />);
    const [long, lonely, fine] = await screen.findAllByRole("article");

    expect(long.textContent).toContain("40 enrolled· 2 finished· 31 stopped early");
    expect(long.textContent).toContain("From step 3 on, only people who write to you again get the messages.");
    expect(lonely.textContent).toContain("Nobody joins, because “Price reply” doesn’t ask for an email.");
    expect(fine.textContent).not.toMatch(/Nobody joins|only people who write/);
    expect(screen.getByText(/Stopped early means they replied STOP, or 24 hours passed/)).toBeTruthy();

    // The saved gaps stay as they are; the form says what they do.
    fireEvent.click(screen.getByRole("button", { name: "Edit Long" }));
    expect(screen.getAllByLabelText(/send after \(hours\)/i).map((field) => (field as HTMLInputElement).value)).toEqual(["0", "23", "23"]);
    expect(screen.getAllByRole("status").map((note) => note.textContent)).toEqual([expect.stringMatching(/^This is 46 hours after they join/)]);
  });

  it("defaults new steps inside Meta's 24-hour window and caps the delay input there", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sequences" || String(input) === "/api/automations") {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    }));

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);
    fireEvent.click(screen.getByRole("button", { name: /add step/i }));
    fireEvent.click(screen.getByRole("button", { name: /add step/i }));

    const delays = screen.getAllByLabelText(/send after \(hours\)/i) as HTMLInputElement[];
    // 23 hours in total: everyone who joins can get all three.
    expect(delays.map((delay) => delay.value)).toEqual(["0", "20", "3"]);
    expect(screen.queryByText(/hours after they join/)).toBeNull();
    expect(delays[1].max).toBe("23");
    expect(screen.getAllByText(/within 24 hours/i).length).toBeGreaterThan(0);
  });

  it("blocks saving a step delay past the 24-hour window", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method && (String(input) === "/api/sequences" || String(input) === "/api/automations")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      throw new Error(`Unhandled fetch: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SequencesScreen />);
    await screen.findByText(/No sequences yet/i);
    fireEvent.change(screen.getByLabelText(/sequence name/i), { target: { value: "Nurture" } });
    fireEvent.click(screen.getByRole("button", { name: /add step/i }));
    screen.getAllByLabelText(/^message$/i).forEach((field) => fireEvent.change(field, { target: { value: "Hi" } }));
    fireEvent.change(screen.getAllByLabelText(/send after \(hours\)/i)[1], { target: { value: "48" } });
    // Submit the form directly: the input's max already stops a native submit,
    // this checks the guard behind it.
    fireEvent.submit(screen.getByRole("button", { name: /create sequence/i }).closest("form")!);

    expect(await screen.findByText(/at most 23 hours/i)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
});
