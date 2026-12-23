import { describe, expect, it, vi } from "vitest";
import { withLine } from "@/src/test/linkar-line";
import { describeLinkarLine } from "@/src/test/linkar-line-cases";
import { getEntitlementService } from "../entitlements/service";
import { createMemoryRepository } from "../memory-repository";
import { withBroadcastOptOutLine } from "./broadcast-opt-out";
import { LINKAR_LINE, payloadWithLinkarLine, withLinkarButton, withLinkarLine, withoutLinkarLine } from "./linkar-line";

const bytes = (text: string) => new TextEncoder().encode(text).length;
/** The line of the first messages that had one (23 December 2026). */
const FIRST_LINE = "Powered by Linkar · linkar.in";
/** What the line takes with the blank line above it. */
const LINE_BYTES = bytes(withLine(""));

describe("withLinkarLine", () => {
  it("puts the line under the text after a blank line, once", () => {
    expect(withLinkarLine("Here is the guide")).toBe("Here is the guide\n\nNeed automation like this? Visit https://linkar.in");
    expect(withLinkarLine(withLine("Here is the guide"))).toBe(withLine("Here is the guide"));
    expect(withLinkarLine(`${withLine("Here is the guide")}\n`)).toBe(`${withLine("Here is the guide")}\n`);
    expect(withLinkarLine("Here is the guide \n\n")).toBe(withLine("Here is the guide"));
    // Nor a second one under the line of an earlier version.
    expect(withLinkarLine(`Here is the guide\n\n${FIRST_LINE}`)).toBe(`Here is the guide\n\n${FIRST_LINE}`);
  });

  it("leaves a message without text alone", () => {
    expect(withLinkarLine("")).toBe("");
    expect(withLinkarLine("  \n")).toBe("  \n");
  });

  it("never pushes a message past what Instagram takes, counted in bytes", () => {
    const fits = "a".repeat(1_000 - LINE_BYTES);
    expect(bytes(withLinkarLine(fits))).toBe(1_000);
    expect(withLinkarLine(`${fits}a`)).toBe(`${fits}a`);
    // A Hindi letter takes three bytes, an emoji four.
    expect(withLinkarLine("न".repeat(315))).toBe(withLine("न".repeat(315)));
    expect(withLinkarLine("न".repeat(320))).toBe("न".repeat(320));
    expect(withLinkarLine("😍".repeat(245))).toBe("😍".repeat(245));
    // What comes before the text counts for Instagram as well.
    expect(bytes(withLinkarLine(`   ${fits}`))).toBe(1_000);
  });

  it("knows that less fits above a button, counted in characters", () => {
    const fits = "a".repeat(640 - withLine("").length);
    expect(withLinkarLine(fits, "withButton")).toHaveLength(640);
    expect(withLinkarLine(`${fits}a`, "withButton")).toBe(`${fits}a`);
    expect(withLinkarLine(`${fits}a`)).toBe(withLine(`${fits}a`));
  });

  it("comes after the way out of a broadcast, which keeps its place when there is no room for both", () => {
    expect(withLinkarLine(withBroadcastOptOutLine("Big news!"))).toBe(withLine("Big news!\n\nReply STOP to stop these messages."));
    const long = withBroadcastOptOutLine("a".repeat(950));
    expect(long).toContain("Reply STOP");
    expect(withLinkarLine(long)).toBe(long);
  });
});

describe("withoutLinkarLine", () => {
  it("gives back what was written", () => {
    expect(withoutLinkarLine(withLine("Here is the guide"))).toBe("Here is the guide");
    expect(withoutLinkarLine(`Here is the guide\r\n\r\n${LINKAR_LINE} `)).toBe("Here is the guide");
    expect(withoutLinkarLine("  Thanks, I will check  ")).toBe("Thanks, I will check");
    expect(withoutLinkarLine(`${LINKAR_LINE}, they say`)).toBe(`${LINKAR_LINE}, they say`);
    expect(withoutLinkarLine(LINKAR_LINE)).toBe("");
  });

  it("knows it above its button, and as an earlier version wrote it", () => {
    expect(withoutLinkarLine("Here is the guide\n\nNeed automation like this?")).toBe("Here is the guide");
    expect(withoutLinkarLine(`Here is the guide\n\n${FIRST_LINE}`)).toBe("Here is the guide");
  });
});

describe("withLinkarButton", () => {
  const getIt = { type: "postback", title: "Get it", payload: "signed" } as const;
  const link = { type: "web_url", title: "Visit linkar.in", url: "https://linkar.in" };

  it("makes the address of the line the last button", () => {
    expect(withLinkarButton(withLine("Want the link?"), [getIt])).toEqual({ text: "Want the link?\n\nNeed automation like this?", buttons: [getIt, link] });
    expect(withLinkarButton(withLine("Follow us first"), [getIt, getIt])?.buttons).toEqual([getIt, getIt, link]);
  });

  it("leaves a message alone that has no line, the line of an earlier version, or three buttons", () => {
    expect(withLinkarButton("Want the link?", [getIt])).toBeNull();
    expect(withLinkarButton(`Want the link?\n\n${FIRST_LINE}`, [getIt])).toBeNull();
    expect(withLinkarButton(withLine("Want the link?"), [getIt, getIt, getIt])).toBeNull();
  });
});

describe("payloadWithLinkarLine", () => {
  it.each([
    ["a private reply", { type: "private_reply", commentId: "c1", text: "Hi" }],
    ["a message", { type: "send_text", recipientId: "p1", text: "Hi" }],
    ["a link", { type: "send_link", text: "Hi", url: "https://example.com" }],
    ["a button", { type: "send_button", text: "Hi", buttonLabel: "Open", url: "https://example.com" }],
    ["choices", { type: "quick_replies", text: "Hi", replies: ["Yes", "No"] }],
    ["a step of a sequence", { type: "text", text: "Hi" }],
  ])("ends %s with the line and changes nothing else", (_what, payload) => {
    expect(payloadWithLinkarLine(payload)).toEqual({ ...payload, text: withLine("Hi") });
  });

  it.each([
    ["first message", { text: "Hi", buttons: [{ type: "postback", title: "Get it", payload: "signed" }] }],
    ["follow request", { type: "button_template", text: "Hi", buttons: [] }],
    ["link message", { type: "link", text: "Hi", url: "https://example.com" }],
  ])("ends a campaign's %s with it", (_what, message) => {
    expect(payloadWithLinkarLine({ recipientId: "p1", message })).toEqual({ recipientId: "p1", message: { ...message, text: withLine("Hi") } });
  });

  it("uses the shorter limit wherever there is a button or a link", () => {
    const text = "a".repeat(630);
    for (const message of [{ type: "send_link", text, url: "https://example.com" }, { type: "button", text, buttonLabel: "Open", url: "https://example.com" }]) {
      expect(payloadWithLinkarLine(message)).toEqual(message);
      expect(payloadWithLinkarLine({ message })).toEqual({ message });
    }
    const opening = { commentId: "c1", message: { text, buttons: [{ type: "postback", title: "Get it", payload: "signed" }] } };
    expect(payloadWithLinkarLine(opening)).toEqual(opening);
    expect(payloadWithLinkarLine({ type: "send_text", text })).toEqual({ type: "send_text", text: withLine(text) });
  });

  it("leaves a public reply and a picture as they are", () => {
    const publicReply = { commentId: "c1", text: "Check your messages" };
    const picture = { type: "send_image", imageUrl: "https://example.com/menu.jpg" };
    expect(payloadWithLinkarLine(publicReply)).toEqual(publicReply);
    expect(payloadWithLinkarLine(picture)).toEqual(picture);
  });
});

const memory = createMemoryRepository();
const without = new Set<string>();
vi.spyOn(getEntitlementService(), "getLinkarLineEnabled").mockImplementation(async (workspaceId) => !without.has(workspaceId));
describeLinkarLine("the line that ends every automatic message, in memory", () => memory, async (workspaceId, on) => {
  if (on) without.delete(workspaceId);
  else without.add(workspaceId);
});
