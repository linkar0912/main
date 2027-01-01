import { vi } from "vitest";

if (typeof window !== "undefined") {
  Object.defineProperty(window, "scrollTo", {
    configurable: true,
    value: vi.fn(),
    writable: true,
  });
  // jsdom answers matchMedia since 31.1. Without an answer dialogs and menus close at once, which is what
  // the tests expect; a test about screen width or reduced motion brings its own.
  Reflect.deleteProperty(window, "matchMedia");
  const { configure } = await import("@testing-library/react");
  // How long findBy… and waitFor look before they give up; the default of one second is short on a busy computer.
  configure({ asyncUtilTimeout: 5_000 });
}
