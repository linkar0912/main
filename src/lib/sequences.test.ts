import { randomUUID } from "node:crypto";
import { describe } from "vitest";
import { describeSequenceEnrollments } from "@/src/test/sequence-contract";
import { createMemoryRepository } from "./memory-repository";

describe("people in a sequence", () => {
  const repository = createMemoryRepository();
  describeSequenceEnrollments({ repository: () => repository, newWorkspace: async () => `workspace_${randomUUID()}` });
});
