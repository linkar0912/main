// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetPrivateMemory } from "@/src/lib/client/private-memory";
import { phoneMatchMedia, pressBack, settled, useRouter } from "@/src/test/next-navigation";
import { ContactsScreen } from "./contacts-screen";

vi.mock("next/navigation", () => import("@/src/test/next-navigation"));

const contact = (id: string, name: string) => ({
  id, instagramUsername: name, igScopedUserId: `person_${id}`, instagramAccountId: "ig_1", state: "NONE", tags: [], score: 0, leadStatus: "NEW",
  lastSeenAt: "2026-12-20T05:00:00.000Z", createdAt: "2026-12-01T05:00:00.000Z",
});
const people = [contact("contact_1", "maya"), contact("contact_2", "arjun")];
const heading = () => screen.queryByRole("heading", { level: 2 })?.textContent;
const at = () => window.location.pathname + window.location.search;

describe("Contacts on a phone", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", phoneMatchMedia);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/team/members") return new Response(JSON.stringify({ data: [] }));
      const one = people.find((person) => url.startsWith(`/api/contacts/${person.id}`));
      if (one) return new Response(JSON.stringify({ data: { contact: one, timeline: [] } }));
      return new Response(JSON.stringify({ data: { count: 2, counts: { NEW: 2, ENGAGED: 0, QUALIFIED: 0, CUSTOMER: 0 }, contacts: people, hasMore: false, reconciled: 0 } }));
    }));
    window.history.pushState({}, "", "/dashboard");
  });
  afterEach(async () => {
    cleanup();
    await settled();
    forgetPrivateMemory();
    vi.unstubAllGlobals();
  });

  it("Back closes the contact window with its unsaved note kept, then leaves the page", async () => {
    window.history.pushState({}, "", "/contacts");
    render(<ContactsScreen />);
    fireEvent.click(await screen.findByRole("button", { name: "Open @maya" }));
    await settled();
    fireEvent.change(screen.getByLabelText("Internal notes"), { target: { value: "Wants 2 pieces" } });

    await pressBack();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(at()).toBe("/contacts");

    fireEvent.click(screen.getByRole("button", { name: "Open @maya" }));
    await settled();
    expect((screen.getByLabelText("Internal notes") as HTMLTextAreaElement).value).toBe("Wants 2 pieces");
    fireEvent.click(screen.getByRole("button", { name: "Close contact details" }));
    await settled();
    await pressBack();
    expect(at()).toBe("/dashboard");
  });

  it("never opens a linked person again on Back, and opens a second pick of the same person", async () => {
    window.history.pushState({}, "", "/contacts?contact=contact_1");
    render(<ContactsScreen />);
    await settled();
    expect([heading(), at()]).toEqual(["@maya", "/contacts"]);
    fireEvent.click(screen.getByRole("button", { name: "Close contact details" }));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();

    // What the command palette does.
    act(() => useRouter().push("/contacts?contact=contact_1"));
    await settled();
    expect([heading(), at()]).toEqual(["@maya", "/contacts"]);
    act(() => useRouter().push("/contacts?contact=contact_2"));
    await settled();
    expect([heading(), at()]).toEqual(["@arjun", "/contacts"]);

    await pressBack();
    expect(screen.queryByRole("dialog")).toBeNull();
    for (let press = 0; press < 3 && at() !== "/dashboard"; press++) {
      expect(screen.queryByRole("dialog")).toBeNull();
      await pressBack();
    }
    expect(at()).toBe("/dashboard");
  });
});
