import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { testDatabaseUrl } from "@/src/test/postgres";
import { createMemoryRepository } from "../memory-repository";
import type { AutomationRepository, OutboundDeliveryKind } from "../repository";

vi.mock("server-only", () => ({}));

/**
 * What the automation engine expects of its store, in memory and, when a test
 * database is given (src/test/postgres.ts), on Postgres.
 */
const ACCOUNT = "ig_1";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60_000;

function describeEngineStore(name: string, store: () => AutomationRepository) {
  describe(name, () => {
    async function workspace(): Promise<string> {
      const workspaceId = `workspace_${randomUUID()}`;
      await store().ensureWorkspace(workspaceId, "owner@example.test", randomUUID());
      return workspaceId;
    }

    async function deliver(workspaceId: string, deliveryKey: string, kind: OutboundDeliveryKind, automationId: string, recipientId: string) {
      await store().ensureOutboundDelivery({ deliveryKey, workspaceId, automationId, instagramAccountId: ACCOUNT, recipientId, kind, payload: { text: "hi" } });
      const owner = randomUUID();
      await store().claimOutboundDelivery(deliveryKey, owner, new Date(Date.now() + 60_000).toISOString());
      await store().completeOutboundDelivery(deliveryKey, owner, `mid_${owner}`, new Date().toISOString());
    }

    describe("lead forms", () => {
      it("counts an address as captured while the other questions are open", async () => {
        const workspaceId = await workspace();
        for (const person of ["asked", "open", "done"]) await store().touchContact(workspaceId, ACCOUNT, person, ago(HOUR));
        await store().setContactAwaitingEmail(workspaceId, ACCOUNT, "asked", "automation_1", ago(HOUR));
        await store().captureContactEmail(workspaceId, ACCOUNT, "open", "open@example.test", ago(HOUR), "automation_1");
        await store().beginContactFieldCollection(workspaceId, ACCOUNT, "open", [{ id: "name", question: "Name?" }], "automation_1", ago(HOUR));
        await store().captureContactEmail(workspaceId, ACCOUNT, "done", "done@example.test", ago(HOUR), "automation_1");

        expect(await store().countCapturedContacts(workspaceId)).toBe(2);
        expect((await store().listCapturedContacts(workspaceId, 10)).map((lead) => lead.email).sort())
          .toEqual(["done@example.test", "open@example.test"]);
      });

      it("counts the wait from the last time the question was sent", async () => {
        const workspaceId = await workspace();
        const questions = [{ id: "name", question: "Name?" }, { id: "phone", question: "Phone?" }];
        await store().touchContact(workspaceId, ACCOUNT, "person", ago(30 * HOUR));
        await store().beginContactFieldCollection(workspaceId, ACCOUNT, "person", questions, "automation_1", ago(20 * HOUR));

        const again = ago(10 * HOUR);
        expect(await store().bumpContactEmailAttempt(workspaceId, ACCOUNT, "person", again)).toBe(1);
        expect((await store().getContact(workspaceId, ACCOUNT, "person"))?.awaitingSince).toBe(again);

        const next = ago(HOUR);
        const answered = await store().recordContactFieldAnswer(workspaceId, ACCOUNT, "person", "name", "Asha", questions.slice(1), next);
        expect(answered).toMatchObject({ state: "AWAITING_FIELD", awaitingSince: next, fields: { name: "Asha" } });

        const finished = await store().recordContactFieldAnswer(workspaceId, ACCOUNT, "person", "phone", "9876543210", [], ago(0));
        expect(finished).toMatchObject({ state: "CAPTURED" });
        expect(finished?.awaitingSince).toBeUndefined();
      });

      it("knows who finished a form, and only that form, that person and before that moment", async () => {
        const workspaceId = await workspace();
        const asked = { workspaceId, automationId: "automation_1", instagramAccountId: ACCOUNT, igScopedUserId: "person", leadKeys: [], beforeIso: new Date(Date.now() + 60_000).toISOString() };
        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:retry:1`, "EMAIL_CAPTURE", "automation_1", "person");
        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:field:name:question:phone`, "EMAIL_CAPTURE", "automation_1", "person");
        expect(await store().hasFinishedLeadForm(asked)).toBe(false);

        await deliver(workspaceId, `automation:automation_1:event:${workspaceId}:capture:field:phone:confirmation`, "EMAIL_CAPTURE", "automation_1", "person");
        expect(await store().hasFinishedLeadForm(asked)).toBe(true);
        expect(await store().hasFinishedLeadForm({ ...asked, igScopedUserId: "somebody else" })).toBe(false);
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2" })).toBe(false);
        expect(await store().hasFinishedLeadForm({ ...asked, beforeIso: ago(HOUR) })).toBe(false);

        const leadKey = `lead:${workspaceId}:automation:automation_2:webhook:captured`;
        await deliver(workspaceId, leadKey, "LEAD_WEBHOOK", "automation_2", "person@example.test");
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2", leadKeys: [leadKey] })).toBe(true);
        expect(await store().hasFinishedLeadForm({ ...asked, automationId: "automation_2", leadKeys: [leadKey], beforeIso: ago(HOUR) })).toBe(false);
      });
    });
  });
}

const memory = createMemoryRepository();
describeEngineStore("the engine's store in memory", () => memory);

const url = testDatabaseUrl();
describe.skipIf(!url)("on Postgres", async () => {
  if (!url) return;
  const { createPrismaRepository, prisma } = await import("../prisma");
  const repository = createPrismaRepository(prisma);
  afterAll(async () => { await prisma.$disconnect(); });
  describeEngineStore("the engine's store", () => repository);
});
