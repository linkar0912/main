import { vi } from "vitest";

if (typeof window !== "undefined") {
  Object.defineProperty(window, "scrollTo", {
    configurable: true,
    value: vi.fn(),
    writable: true,
  });
  const { configure } = await import("@testing-library/react");
  // How long findBy… and waitFor look before they give up; the default of one second is short on a busy computer.
  configure({ asyncUtilTimeout: 5_000 });
}
