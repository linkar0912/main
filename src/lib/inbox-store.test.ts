import { describeInboxStore } from "@/src/test/inbox-store-cases";
import { createMemoryRepository } from "./memory-repository";

describeInboxStore("the inbox on the memory store", () => createMemoryRepository());
