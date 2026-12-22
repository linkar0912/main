import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "../memory-repository";
import type { MetaMedia } from "../meta/types";
import { readPost } from "./post-details";

const connection = { igUserId: "ig_1", accessToken: "token" };
const post = (id: string): MetaMedia => ({
  id, mediaType: "IMAGE", permalink: `https://www.instagram.com/p/${id}/`, timestamp: "2026-12-01T10:00:00.000Z",
});

describe("readPost", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("shares one look-up between comments that come in together and after it", async () => {
    const repository = createMemoryRepository();
    const getMedia = vi.fn(async (_connection: unknown, id: string) => post(id));
    const together = await Promise.all(Array.from({ length: 10 }, () => readPost(repository, { getMedia }, connection, "a")));
    expect(new Set(together).size).toBe(1);
    await readPost(repository, { getMedia }, connection, "a");
    expect(getMedia).toHaveBeenCalledTimes(1);
    await readPost(repository, { getMedia }, connection, "b");
    await readPost(repository, { getMedia }, { ...connection, igUserId: "ig_2" }, "a");
    expect(getMedia).toHaveBeenCalledTimes(3);
  });

  it("reads again after ten minutes and after a failed look-up", async () => {
    const repository = createMemoryRepository();
    const getMedia = vi.fn(async (_connection: unknown, id: string) => post(id));
    getMedia.mockRejectedValueOnce(new Error("refused"));
    await expect(readPost(repository, { getMedia }, connection, "a")).rejects.toThrow("refused");
    await readPost(repository, { getMedia }, connection, "a");
    expect(getMedia).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10 * 60_000);
    await readPost(repository, { getMedia }, connection, "a");
    expect(getMedia).toHaveBeenCalledTimes(3);
  });
});
