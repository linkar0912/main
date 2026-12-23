import { vi } from "vitest";
import { describeEarlyTaps } from "@/src/test/early-tap-cases";
import { createMemoryRepository } from "../memory-repository";

vi.mock("server-only", () => ({}));

const memory = createMemoryRepository();
describeEarlyTaps("a tap that is faster than our notes, in memory", () => memory);
