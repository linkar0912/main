import { describe, expect, it } from "vitest";
import { basicAutomationTemplates } from "../automation/templates";
import type { FlowDefinitionV1, FlowDefinitionV2 } from "../automation/types";
import { asSent, lengthIssues, lengthNote, roomLeft, tooLong } from "./message-limits";

const HINDI = "नमस्ते ";

function classic(actions: FlowDefinitionV1["actions"], rest: Partial<FlowDefinitionV1> = {}): FlowDefinitionV1 {
  return { version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions, ...rest };
}

function campaign(change: (definition: FlowDefinitionV2) => void): FlowDefinitionV2 {
  const definition: FlowDefinitionV2 = {
    version: 2,
    trigger: { type: "comment", source: "all_media", mediaIds: [], mediaSnapshots: [], match: "any", keywords: [] },
    publicReplies: [],
    openingMessage: { text: "Tap below", optInButtonLabel: "Get it" },
    followGate: { required: false, notFollowingMessage: "", recheckButtonLabel: "" },
    delivery: { text: "Here it is", url: "https://example.com" },
  };
  change(definition);
  return definition;
}

describe("the length of a message", () => {
  it("counts a plain message in bytes, as Instagram does", () => {
    expect(tooLong("a".repeat(1_000))).toBeNull();
    expect(tooLong("a".repeat(1_001))).toBe("This message is too long for Instagram. Remove 1 character.");
    expect(tooLong("a".repeat(1_040))).toBe("This message is too long for Instagram. Remove 40 characters.");
    // Three bytes a letter, four an emoji.
    expect(tooLong("न".repeat(333))).toBeNull();
    expect(tooLong("न".repeat(343))).toBe("This message is too long for Instagram. Remove about 10 characters.");
    expect(tooLong("🎁".repeat(250))).toBeNull();
    expect(tooLong("🎁".repeat(251))).toBe("This message is too long for Instagram. Remove about 1 character.");
  });

  it("says how much more fits in the kind of letters being typed", () => {
    expect(roomLeft("a".repeat(900))).toBe(100);
    expect(roomLeft("न".repeat(300))).toBe(33);
    // Taking out what it says is enough.
    const text = HINDI.repeat(70);
    expect(tooLong(text)).not.toBeNull();
    expect(tooLong([...text.trim()].slice(0, roomLeft(text)).join(""))).toBeNull();
  });

  it("allows 640 characters above a button and 20 on it", () => {
    expect(tooLong("a".repeat(640), "withButton")).toBeNull();
    expect(tooLong("न".repeat(640), "withButton")).toBeNull();
    expect(tooLong("a".repeat(700), "withButton")).toBe("This message is too long for Instagram. Remove 60 characters.");
    expect(tooLong("a".repeat(20), "button")).toBeNull();
    expect(tooLong("a".repeat(21), "button")).toBe("Button text must be 20 characters or fewer.");
  });

  it("does not count what is trimmed away before sending", () => {
    expect(tooLong(`  ${"a".repeat(1_000)}\n\n`)).toBeNull();
  });

  it("counts a placeholder as the longest text it can become", () => {
    expect(asSent("Hi {username}!")).toHaveLength("Hi !".length + 30);
    expect(asSent("Hi {unknown}!")).toBe("Hi {unknown}!");
  });

  it("stays quiet until the limit is near", () => {
    expect(lengthNote("a".repeat(800))).toBeNull();
    expect(lengthNote("a".repeat(850))).toEqual({ over: false, text: "150 more characters fit." });
    expect(lengthNote("a".repeat(999))).toEqual({ over: false, text: "1 more character fits." });
    expect(lengthNote("a".repeat(1_000))).toEqual({ over: false, text: "No more characters fit." });
    expect(lengthNote("न".repeat(300))).toEqual({ over: false, text: "About 33 more characters fit." });
    expect(lengthNote("a".repeat(1_001))).toEqual({ over: true, text: "This message is too long for Instagram. Remove 1 character." });
  });
});

describe("the texts of an automation", () => {
  it("finds what Instagram would refuse in a classic automation", () => {
    const long = "a".repeat(641);
    expect(lengthIssues(classic([{ type: "send_text", text: long }]))).toEqual([]);
    expect(lengthIssues(classic([{ type: "send_button", text: long, buttonLabel: "Open", url: "https://example.com" }]))).toEqual([
      { field: "actions", message: "This message is too long for Instagram. Remove 1 character." },
    ]);
    // A link goes out as a button that says "Open link".
    expect(lengthIssues(classic([{ type: "send_text", text: "Hi" }, { type: "send_link", text: long, url: "https://example.com" }]))).toEqual([
      { field: "actions", message: "Message 2 is too long for Instagram. Remove 1 character." },
    ]);
    expect(lengthIssues(classic([{ type: "send_button", text: "Hi", buttonLabel: "Download the complete guide", url: "https://example.com" }]))).toEqual([
      { field: "actions", message: "Button text must be 20 characters or fewer." },
    ]);
    expect(lengthIssues(classic([{ type: "send_image", imageUrl: "https://example.com/a.jpg", caption: "न".repeat(400) }]))).toHaveLength(1);
    expect(lengthIssues(classic([{ type: "quick_replies", text: "न".repeat(400), replies: ["Yes"] }]))).toHaveLength(1);
  });

  it("looks at reminders and at the questions as well", () => {
    const hindi = "न".repeat(400);
    expect(lengthIssues(classic([{ type: "send_text", text: "Hi" }], {
      followUps: [
        { delayMinutes: 60, text: "a".repeat(641) },
        { delayMinutes: 60, text: "a".repeat(641), buttonLabel: "Open", url: "https://example.com" },
      ],
      emailCapture: { promptText: hindi, confirmationText: "Thanks", fields: [{ id: "1", question: "न".repeat(300), exitKeywords: ["no"] }], exitText: hindi },
    })).map((issue) => [issue.field, issue.message.split(" is ")[0]])).toEqual([
      ["followUps", "Reminder 2"],
      ["email", "The question asking for their email"],
      ["email", "The message when they stop"],
    ]);
  });

  it("leaves the message when they stop alone while no word stops the questions, as it is not sent then", () => {
    const form = (fields: NonNullable<FlowDefinitionV1["emailCapture"]>["fields"]) => lengthIssues(classic([{ type: "send_text", text: "Hi" }], {
      emailCapture: { promptText: "Your email?", confirmationText: "Thanks", fields, exitText: "न".repeat(400) },
    }));
    expect(form(undefined)).toEqual([]);
    expect(form([{ id: "1", question: "Your name?" }, { id: "2", question: "Your city?", exitKeywords: [] }])).toEqual([]);
    expect(form([{ id: "1", question: "Your name?" }, { id: "2", question: "Your city?", exitKeywords: ["no"] }])).toHaveLength(1);
  });

  it("finds them in a campaign, where every message has a button", () => {
    const long = "a".repeat(700);
    const fields = (change: (definition: FlowDefinitionV2) => void) => lengthIssues(campaign(change)).map((issue) => issue.field);
    expect(fields(() => undefined)).toEqual([]);
    expect(fields((definition) => { definition.openingMessage.text = long; })).toEqual(["opening"]);
    expect(fields((definition) => { definition.openingMessage.textVariants = ["short", long]; })).toEqual(["openingVariants"]);
    expect(fields((definition) => { definition.followGate = { required: true, notFollowingMessage: long, recheckButtonLabel: "Done" }; })).toEqual(["notFollowing"]);
    expect(fields((definition) => { definition.followGate.notFollowingMessage = long; })).toEqual([]);
    expect(fields((definition) => { definition.delivery.text = long; })).toEqual(["deliveryText"]);
    expect(fields((definition) => { definition.delivery.textVariants = [long]; })).toEqual(["deliveryVariants"]);
    expect(fields((definition) => { definition.delivery.buttonLabel = "Download the complete guide"; })).toEqual(["deliveryButton"]);
    // A public comment reply has no such limit.
    expect(fields((definition) => { definition.publicReplies = [long]; })).toEqual([]);
  });

  it("finds nothing in the templates Linkar offers", () => {
    for (const template of basicAutomationTemplates) {
      if (template.provider === "INSTAGRAM") expect([template.id, lengthIssues(template.setup.definition)]).toEqual([template.id, []]);
    }
  });
});
