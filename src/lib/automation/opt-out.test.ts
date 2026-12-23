import { vi } from "vitest";
import { describeOptOut } from "@/src/test/opt-out-cases";
import { createMemoryRepository } from "../memory-repository";

vi.mock("server-only", () => ({}));

const memory = createMemoryRepository();
describeOptOut("an opt-out in memory", () => memory, {
  putOverPlan: async (igUserId) => {
    const { connection } = (await memory.findWorkspaceByInstagramAccount(igUserId))!;
    await memory.upsertConnection({ ...connection, planLimitedAt: new Date().toISOString() } as never);
  },
});
