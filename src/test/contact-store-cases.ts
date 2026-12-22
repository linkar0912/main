import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { MANUAL_REPLY_REASON } from "@/src/lib/automation/manual-reply";
import { PAUSED_UNTIL_RESUMED } from "@/src/lib/automation/contact-pause";
import type { FlowDefinition } from "@/src/lib/automation/types";
import { contactAnswers, loadAnswerColumns, loadCaptureQuestions } from "@/src/lib/contact-answers";
import type { AutomationRepository } from "@/src/lib/repository";

/**
 * What both stores must do with a contact. Run by contact-changes.test.ts on
 * the memory store and by contact-changes.postgres.test.ts on a real database,
 * so the two cannot drift apart.
 */
export function describeContactStore(name: string, open: () => AutomationRepository) {
  describe(name, () => {
    const account = "ig_1";
    let repository: AutomationRepository;
    let workspaceId = "";
    let contactId = "";

    beforeEach(async () => {
      repository = open();
      workspaceId = `workspace_${randomUUID()}`;
      await repository.ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      contactId = (await repository.touchContact(workspaceId, account, "person_1", "2026-12-20T06:00:00.000Z")).record.id;
    });
    const contact = async () => (await repository.getContactById(workspaceId, contactId))!;

    it("changes only the fields it is given", async () => {
      await repository.updateContactProfile(workspaceId, contactId, { notes: "Promised a refund by Friday", assigneeUserId: "user_a" });
      await repository.updateContactProfile(workspaceId, contactId, { leadStatus: "CUSTOMER" });
      expect(await contact()).toMatchObject({ notes: "Promised a refund by Friday", assigneeUserId: "user_a", leadStatus: "CUSTOMER", score: 15 });

      await repository.updateContactProfile(workspaceId, contactId, { leadStatus: "ENGAGED" });
      expect((await contact()).score).toBe(3);
      await repository.updateContactProfile(workspaceId, contactId, { leadStatus: "ENGAGED", notes: "  ", assigneeUserId: null });
      const cleared = await contact();
      expect(cleared.score).toBe(3);
      expect(cleared.notes).toBeUndefined();
      expect(cleared.assigneeUserId).toBeUndefined();
      expect(await repository.updateContactProfile(workspaceId, "contact_missing", { notes: "x" })).toBeNull();
      expect(await repository.updateContactProfile("workspace_other", contactId, { notes: "x" })).toBeNull();
    });

    it("does not overwrite a field somebody else changed meanwhile", async () => {
      await repository.updateContactProfile(workspaceId, contactId, { notes: "Call back at 5" });

      expect(await repository.updateContactProfile(workspaceId, contactId, { notes: "Wants size M" }, { notes: null })).toBeNull();
      expect((await contact()).notes).toBe("Call back at 5");
      // One changed field in conflict stops the whole save: no half of it is kept.
      expect(await repository.updateContactProfile(
        workspaceId, contactId, { leadStatus: "CUSTOMER", notes: "Wants size M" }, { leadStatus: "NEW", notes: "" },
      )).toBeNull();
      expect((await contact()).leadStatus).toBe("NEW");

      // Somebody else changing another field, or making the same change, is fine.
      const saved = await repository.updateContactProfile(workspaceId, contactId, { leadStatus: "QUALIFIED" }, { leadStatus: "NEW" });
      expect(saved).toMatchObject({ leadStatus: "QUALIFIED", notes: "Call back at 5" });
      expect(await repository.updateContactProfile(workspaceId, contactId, { leadStatus: "QUALIFIED" }, { leadStatus: "NEW" })).not.toBeNull();
      expect(await repository.updateContactProfile(workspaceId, contactId, { notes: "Wants size M" }, { notes: "Call back at 5" })).toMatchObject({ notes: "Wants size M" });
    });

    it("keeps automatic labels, and what a teammate did to the others", async () => {
      await repository.suppressContact(workspaceId, account, "person_1", "2026-12-20T07:00:00.000Z");
      await repository.setContactTags(workspaceId, account, "person_1", ["VIP", " wholesale ", "vip", "clicked"]);
      expect((await contact()).tags).toEqual(["opted_out", "vip", "wholesale"]);

      // A teammate added "pune" after this person had opened the contact.
      await repository.updateContactProfile(workspaceId, contactId, { tags: { add: ["pune"], remove: [] } });
      await repository.updateContactProfile(workspaceId, contactId, { tags: { add: ["diwali"], remove: ["vip", "opted_out"] } });
      expect((await contact()).tags).toEqual(["opted_out", "wholesale", "pune", "diwali"]);

      const many = Array.from({ length: 25 }, (_, index) => `t${index}`);
      await repository.updateContactProfile(workspaceId, contactId, { tags: { replace: many } });
      expect((await contact()).tags).toEqual(["opted_out", ...many.slice(0, 20)]);
      await repository.updateContactProfile(workspaceId, contactId, { tags: { replace: [] } });
      expect((await contact()).tags).toEqual(["opted_out"]);
    });

    it("adds automatic labels once and stops at 30", async () => {
      expect((await repository.addContactTags(workspaceId, account, "person_1", ["Clicked", "clicked"]))!.tags).toEqual(["clicked"]);
      expect((await repository.addContactTags(workspaceId, account, "person_1", ["clicked"]))!.tags).toEqual(["clicked"]);
      await repository.addContactTags(workspaceId, account, "person_1", Array.from({ length: 40 }, (_, index) => `a${index}`));
      expect((await contact()).tags).toHaveLength(30);
      await repository.addContactTags(workspaceId, account, "person_1", ["one-more"]);
      expect((await contact()).tags).toHaveLength(30);
      expect(await repository.addContactTags(workspaceId, account, "nobody", ["clicked"])).toBeNull();
    });

    it("keeps the score between 0 and 9999", async () => {
      expect(await repository.bumpContactScore(workspaceId, account, "person_1", 5)).toBe(5);
      expect(await repository.bumpContactScore(workspaceId, account, "person_1", -20)).toBe(0);
      expect(await repository.bumpContactScore(workspaceId, account, "person_1", 20_000)).toBe(9_999);
      expect(await repository.bumpContactScore(workspaceId, account, "nobody", 5)).toBe(-1);
    });

    it("adds a line under the notes and never cuts older ones", async () => {
      await repository.updateContactProfile(workspaceId, contactId, { appendNote: "Handed over: refund" });
      expect((await contact()).notes).toBe("Handed over: refund");
      await repository.updateContactProfile(workspaceId, contactId, { appendNote: "Handed over: \"Rs 1,200\" & 50%" });
      expect((await contact()).notes).toBe("Handed over: refund\nHanded over: \"Rs 1,200\" & 50%");
      await repository.updateContactProfile(workspaceId, contactId, { notes: "नमस्ते", appendNote: "Second line" });
      expect((await contact()).notes).toBe("नमस्ते\nSecond line");

      const full = "x".repeat(3_995);
      await repository.updateContactProfile(workspaceId, contactId, { notes: full });
      expect((await repository.updateContactProfile(workspaceId, contactId, { appendNote: "too long", leadStatus: "ENGAGED" }))).toMatchObject({ notes: full, leadStatus: "ENGAGED" });
    });

    it("never cuts a long text through the middle of an emoji, which no database takes", async () => {
      const full = "x".repeat(3_999);
      await repository.updateContactProfile(workspaceId, contactId, { notes: `${full}🙂` });
      expect((await contact()).notes).toBe(full);

      await repository.beginContactFieldCollection(workspaceId, account, "person_1", [{ id: "city", question: "Which city?" }], "automation_1", "2026-12-20T07:00:00.000Z");
      const city = "y".repeat(199);
      await repository.recordContactFieldAnswer(workspaceId, account, "person_1", "city", `${city}🙂`, [], "2026-12-20T07:01:00.000Z");
      expect((await contact()).fieldAnswers).toMatchObject([{ question: "Which city?", answer: city }]);
    });

    it("knows who paused automations and since when, until they are resumed", async () => {
      await repository.pauseContactAutomations(workspaceId, account, "person_1", "2026-12-23T18:00:00.000Z", MANUAL_REPLY_REASON);
      expect(await contact()).toMatchObject({ automationsPausedReason: MANUAL_REPLY_REASON });
      expect((await contact()).automationsPausedBy).toBeUndefined();
      expect((await contact()).automationsPausedAt).toBeTruthy();

      await repository.pauseContactAutomations(workspaceId, account, "person_1", PAUSED_UNTIL_RESUMED, "Asked for a refund", { userId: "user_a", atIso: "2026-12-23T07:00:00.000Z" });
      const handedOff = { automationsPausedUntil: PAUSED_UNTIL_RESUMED, automationsPausedReason: "Asked for a refund", automationsPausedBy: "user_a", automationsPausedAt: "2026-12-23T07:00:00.000Z" };
      expect(await contact()).toMatchObject(handedOff);
      // A reply by hand afterwards must not shorten it.
      await repository.pauseContactAutomations(workspaceId, account, "person_1", "2026-12-24T18:00:00.000Z", MANUAL_REPLY_REASON, { userId: "user_b" });
      expect(await contact()).toMatchObject(handedOff);

      expect(await repository.resumeContactAutomations(workspaceId, contactId)).toBe(true);
      const resumed = await contact();
      expect([resumed.automationsPausedUntil, resumed.automationsPausedReason, resumed.automationsPausedAt, resumed.automationsPausedBy]).toEqual([undefined, undefined, undefined, undefined]);
    });

    describe("answers", () => {
      const definition = (fields: { id: string; question: string }[]) => ({
        version: 1, trigger: { type: "message", match: "any", keywords: [] }, conditions: [], actions: [],
        emailCapture: { promptText: "Your email?", confirmationText: "Thanks", fields },
      }) as unknown as FlowDefinition;
      const ask = async (person: string, automationId: string, field: { id: string; question: string }, answer: string, at: string) => {
        await repository.beginContactFieldCollection(workspaceId, account, person, [field], automationId, at);
        return repository.recordContactFieldAnswer(workspaceId, account, person, field.id, answer, [], at);
      };

      it("are kept with the question, whatever happens to the automation later", async () => {
        const fields = [{ id: "field-1731913423000", question: "What's your name, {username}?" }, { id: "phone", question: "Best phone number?" }];
        const webinar = await repository.createAutomation(workspaceId, { name: "Webinar", definition: definition(fields), status: "ACTIVE" });
        await ask("person_1", webinar.id, fields[0], "Asha Verma", "2026-12-20T07:00:00.000Z");
        await ask("person_1", webinar.id, fields[1], "+919876543210", "2026-12-20T07:01:00.000Z");
        await ask("person_1", webinar.id, fields[1], "+911111111111", "2026-12-20T07:02:00.000Z");
        await repository.deleteAutomation(workspaceId, webinar.id);

        const stored = await contact();
        expect(stored.fields).toEqual({ "field-1731913423000": "Asha Verma", phone: "+911111111111" });
        expect(contactAnswers(stored, await loadCaptureQuestions(repository, workspaceId, [stored]))).toEqual([
          { question: "What's your name?", answer: "Asha Verma", at: "2026-12-20T07:00:00.000Z" },
          { question: "Best phone number?", answer: "+911111111111", at: "2026-12-20T07:02:00.000Z" },
        ]);
      });

      it("from before questions were kept are matched by the automation that asked, its versions, then a plain label", async () => {
        const name = await repository.createAutomation(workspaceId, { name: "A", definition: definition([{ id: "field-1", question: "What's your name?" }]) });
        const size = await repository.createAutomation(workspaceId, { name: "B", definition: definition([{ id: "field-1", question: "Which size?" }]) });
        // Reworded, then deleted: only its saved version still knows the question.
        const city = await repository.createAutomation(workspaceId, { name: "C", definition: definition([{ id: "field-7", question: "Which city?" }]) });
        await repository.updateAutomation(workspaceId, city.id, { name: "C2" }, { snapshotBy: "user_a" });
        await repository.deleteAutomation(workspaceId, city.id);

        const older = (fields: Record<string, string>, emailCapturedBy?: string) => ({ fields, emailCapturedBy });
        const read = async (source: ReturnType<typeof older>) => contactAnswers(source, await loadCaptureQuestions(repository, workspaceId, [source])).map((answer) => [answer.question, answer.answer]);
        expect(await read(older({ "field-1": "Asha" }, name.id))).toEqual([["What's your name?", "Asha"]]);
        expect(await read(older({ "field-1": "M" }, size.id))).toEqual([["Which size?", "M"]]);
        expect(await read(older({ "field-7": "Pune" }, city.id))).toEqual([["Which city?", "Pune"]]);
        expect(await read(older({ "field-8": "x", "field-9": "y", full_name: "Asha" }))).toEqual([["Answer", "x"], ["Answer 2", "y"], ["Full name", "Asha"]]);
      });

      it("give one column per question, for every contact in the workspace and no other", async () => {
        const webinar = await repository.createAutomation(workspaceId, { name: "Webinar", definition: definition([{ id: "name", question: "Your name?" }]) });
        await repository.touchContact(workspaceId, account, "person_2", "2026-12-20T06:00:00.000Z");
        await ask("person_1", webinar.id, { id: "name", question: "Your name?" }, "Asha", "2026-12-20T07:00:00.000Z");
        await ask("person_2", webinar.id, { id: "phone", question: "Phone?" }, "+91 98", "2026-12-20T07:05:00.000Z");
        const elsewhere = `workspace_${randomUUID()}`;
        await repository.ensureWorkspace(elsewhere, "other@example.test", randomUUID());
        await repository.touchContact(elsewhere, account, "person_3", "2026-12-20T06:00:00.000Z");
        await repository.beginContactFieldCollection(elsewhere, account, "person_3", [{ id: "x", question: "Private?" }], "automation_x", "2026-12-20T06:00:00.000Z");
        await repository.recordContactFieldAnswer(elsewhere, account, "person_3", "x", "yes", [], "2026-12-20T06:00:00.000Z");

        const answers = await loadAnswerColumns(repository, workspaceId);
        expect(answers.columns).toEqual(["Your name?", "Phone?"]);
        expect(answers.cells(await contact())).toEqual(["Asha", undefined]);
        expect(await repository.listAnswerShapes(`workspace_${randomUUID()}`)).toEqual([]);
      });
    });

    it("leaves the chats of someone removed from the team without an owner", async () => {
      await repository.addMember(workspaceId, "ravi@example.test", "MEMBER", "user_ravi");
      await repository.addMember(workspaceId, "meera@example.test", "MEMBER", "user_meera");
      const other = (await repository.touchContact(workspaceId, account, "person_2", "2026-12-20T06:00:00.000Z")).record.id;
      await repository.updateContactProfile(workspaceId, contactId, { assigneeUserId: "user_ravi" });
      await repository.updateContactProfile(workspaceId, other, { assigneeUserId: "user_meera" });

      expect(await repository.removeMember(workspaceId, "ravi@example.test")).toBe(true);
      expect((await contact()).assigneeUserId).toBeUndefined();
      expect((await repository.getContactById(workspaceId, other))!.assigneeUserId).toBe("user_meera");
    });

    it("tells a teammate about a chat until they open it, and only while it is theirs", async () => {
      const other = (await repository.touchContact(workspaceId, account, "person_2", "2026-12-20T06:00:00.000Z")).record.id;
      await repository.rememberContactUsernames(workspaceId, [{ instagramAccountId: account, igScopedUserId: "person_1", username: "asha.verma" }]);
      await repository.updateContactProfile(workspaceId, contactId, { assigneeUserId: "user_a" });
      await repository.updateContactProfile(workspaceId, other, { assigneeUserId: "user_a" });
      await repository.recordAssignmentNotice({ workspaceId, contactId, userId: "user_a", byUserId: "user_b", reason: "Refund", atIso: "2026-12-23T07:00:00.000Z" });
      await repository.recordAssignmentNotice({ workspaceId, contactId: other, userId: "user_a", atIso: "2026-12-23T08:00:00.000Z" });

      expect(await repository.listAssignmentNotices(workspaceId, "user_a", 10)).toEqual([
        { contactId: other, username: undefined, byUserId: undefined, reason: undefined, createdAt: "2026-12-23T08:00:00.000Z" },
        { contactId, username: "asha.verma", byUserId: "user_b", reason: "Refund", createdAt: "2026-12-23T07:00:00.000Z" },
      ]);
      expect(await repository.listAssignmentNotices(workspaceId, "user_b", 10)).toEqual([]);

      await repository.markAssignmentNoticeSeen("workspace_other", contactId, "user_a", "2026-12-23T08:30:00.000Z");
      await repository.markAssignmentNoticeSeen(workspaceId, contactId, "user_a", "2026-12-23T08:30:00.000Z");
      await repository.updateContactProfile(workspaceId, other, { assigneeUserId: "user_b" });
      expect(await repository.listAssignmentNotices(workspaceId, "user_a", 10)).toEqual([]);

      // Given to them once more: told once more.
      await repository.recordAssignmentNotice({ workspaceId, contactId, userId: "user_a", byUserId: "user_b", atIso: "2026-12-23T09:00:00.000Z" });
      expect(await repository.listAssignmentNotices(workspaceId, "user_a", 10)).toEqual([
        { contactId, username: "asha.verma", byUserId: "user_b", reason: undefined, createdAt: "2026-12-23T09:00:00.000Z" },
      ]);
    });
  });
}
