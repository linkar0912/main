import { describe, expect, it, vi } from "vitest";
import type { AutomationRepository, UnsentMessage } from "../repository";
import { forgetUnsentMessage } from "./unsent-messages";

const message: UnsentMessage = { messageId: "mid_1", accountId: "ig_1", personId: "person", byAccount: false, timestamp: 1 };

describe("forgetUnsentMessage", () => {
  it("takes the text away at once, and runs again while a worker still has the message", async () => {
    const forgetMessage = vi.fn(async () => undefined);
    const repository = { forgetMessage } as unknown as AutomationRepository;
    const removeQueued = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("message_in_progress"));

    await expect(forgetUnsentMessage(message, repository, removeQueued)).rejects.toThrow("message_in_progress");
    expect(forgetMessage).toHaveBeenCalledTimes(1);

    await forgetUnsentMessage(message, repository, removeQueued);
    expect(forgetMessage).toHaveBeenCalledTimes(2);
  });
});
