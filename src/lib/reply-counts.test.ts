import { randomUUID } from "node:crypto";
import { afterEach, describe, vi } from "vitest";
import { describeReplyCounts } from "@/src/test/reply-count-contract";
import { createMemoryRepository } from "./memory-repository";

describe("counting replies, people and clicks", () => {
  const repository = createMemoryRepository();
  afterEach(() => { vi.useRealTimers(); });
  describeReplyCounts({
    repository: () => repository,
    newWorkspace: async () => `workspace_${randomUUID()}`,
    age: async (_workspaceId, minutes) => { vi.useFakeTimers({ now: Date.now() + minutes * 60_000, toFake: ["Date"] }); },
  });
});
