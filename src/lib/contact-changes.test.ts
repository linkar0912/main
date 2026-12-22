import { createMemoryRepository } from "./memory-repository";
import { describeContactStore } from "@/src/test/contact-store-cases";

describeContactStore("contacts in the memory store", () => createMemoryRepository());
