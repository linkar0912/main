import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AutomationRepository, OutboundDeliveryKind } from "@/src/lib/repository";

/**
 * What both stores do with the people in a sequence. `newWorkspace` returns the
 * id of a fresh, active workspace.
 */
export function describeSequenceEnrollments(store: { repository: () => AutomationRepository; newWorkspace: () => Promise<string> }) {
  async function world() {
    const repository = store.repository();
    const workspaceId = await store.newWorkspace();
    const account = `ig_${randomUUID().slice(0, 8)}`;
    const sequence = await repository.createSequence(workspaceId, {
      name: "Welcome",
      status: "ACTIVE",
      steps: [{ id: "a", delayHours: 0, text: "A" }, { id: "b", delayHours: 2, text: "B" }],
    });
    const join = async (person: string) => {
      const at = new Date().toISOString();
      await repository.touchContact(workspaceId, account, person, at);
      const contact = (await repository.getContact(workspaceId, account, person))!;
      const enrolled = await repository.enrollContactInSequence(workspaceId, sequence.id, contact.id, 0, at);
      const due = await repository.listDueSequenceSends(new Date(Date.now() + 60_000).toISOString(), 1_000);
      return { ...enrolled, enrollment: due.find((row) => row.contact.id === contact.id)?.enrollment };
    };
    const counts = async () => (await repository.countEnrollmentsBySequence(workspaceId)).find((entry) => entry.sequenceId === sequence.id);
    return { repository, workspaceId, account, sequence, join, counts };
  }

  it("lets someone join again after their sequence stopped, from the start and under a new id", async () => {
    const { repository, join } = await world();
    const first = await join("asha");
    expect(first).toMatchObject({ created: true, enrollment: { currentStepIndex: 0 } });
    expect(await join("asha")).toMatchObject({ created: false });

    await repository.advanceSequenceEnrollment(first.enrollment!.id, 1, new Date().toISOString(), 0);
    expect(await repository.cancelSequenceEnrollment(first.enrollment!.id)).toBe(true);

    const second = await join("asha");
    expect(second).toMatchObject({ created: true, enrollment: { currentStepIndex: 0, state: "ACTIVE" } });
    expect(second.enrollment!.id).not.toBe(first.enrollment!.id);
  });

  it("can start only the ones that stopped, and lets nobody new in", async () => {
    const { repository, workspaceId, account, sequence, join } = await world();
    const { enrollment } = await join("asha");
    await repository.cancelSequenceEnrollment(enrollment!.id);
    await repository.touchContact(workspaceId, account, "ravi", new Date().toISOString());
    const again = async (person: string) => repository.enrollContactInSequence(
      workspaceId, sequence.id, (await repository.getContact(workspaceId, account, person))!.id, 0, new Date().toISOString(), { onlyAgain: true },
    );

    expect(await again("asha")).toEqual({ created: true });
    expect(await again("asha")).toEqual({ created: false });
    expect(await again("ravi")).toEqual({ created: false });
  });

  it("does not start a finished sequence again", async () => {
    const { repository, join } = await world();
    const { enrollment } = await join("asha");
    await repository.advanceSequenceEnrollment(enrollment!.id, 2, null, 0);
    expect(await join("asha")).toEqual({ created: false, enrollment: undefined });
  });

  it("counts who is in it, who finished and who stopped", async () => {
    const { repository, join, counts } = await world();
    const [, finished, stopped] = [await join("asha"), await join("ravi"), await join("meera")];
    await repository.advanceSequenceEnrollment(finished.enrollment!.id, 2, null, 0);
    await repository.cancelSequenceEnrollment(stopped.enrollment!.id);
    expect(await counts()).toMatchObject({ count: 2, finished: 1, stopped: 1 });
  });

  it("keeps a step the monthly limit refused, so an upgrade lets it out", async () => {
    const { repository, workspaceId } = await world();
    const prepare = (kind: OutboundDeliveryKind, deliveryKey: string, monthlyLimit: number) => repository.prepareOutboundDelivery({
      deliveryKey,
      workspaceId,
      kind,
      payload: { type: "text", text: "A" },
      owner: randomUUID(),
      leaseUntil: new Date(Date.now() + 30_000).toISOString(),
      periodStart: `${new Date().toISOString().slice(0, 7)}-01`,
      monthlyLimit,
    });
    const [step, reply] = [`sequence:${randomUUID()}:step:a`, `automation:${randomUUID()}`];
    expect((await prepare("SEQUENCE_STEP", step, 0)).status).toBe("QUOTA_REJECTED");
    expect((await prepare("SEQUENCE_STEP", step, 5)).status).toBe("CLAIMED");
    // An answer to a comment or message is not sent days later.
    expect((await prepare("CLASSIC_ACTION", reply, 0)).status).toBe("QUOTA_REJECTED");
    expect((await prepare("CLASSIC_ACTION", reply, 5)).status).toBe("TERMINAL");
  });
}
