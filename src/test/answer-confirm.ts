import { vi } from "vitest";

/**
 * Someone answering window.confirm. It takes a moment, as it does for a
 * person: a "no" that comes back at once is how a browser says it showed no
 * dialog at all (src/components/unsaved-changes.ts).
 */
export function answerConfirm(answer: boolean) {
  return vi.spyOn(window, "confirm").mockImplementation(() => {
    const until = performance.now() + 60;
    while (performance.now() < until);
    return answer;
  });
}
