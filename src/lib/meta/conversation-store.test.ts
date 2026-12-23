import { vi } from "vitest";
import { describeConversationStore } from "@/src/test/conversation-store-cases";
import { createMemoryRepository } from "../memory-repository";

vi.mock("server-only", () => ({}));

describeConversationStore("conversations in the memory store", () => createMemoryRepository());
