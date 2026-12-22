import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMedia, forgetMedia, keptMedia, loadMedia, type MediaAnswer } from "./media-pages";

const URL = "/api/meta/media";
type Posts = { data?: string[] };

let answers: Array<() => Response | Promise<Response>>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  answers = [];
  fetchMock = vi.fn(async () => answers.shift()!());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  forgetMedia();
});

async function load(): Promise<MediaAnswer<Posts>[]> {
  const taken: MediaAnswer<Posts>[] = [];
  await loadMedia<Posts>(URL, (answer) => taken.push(answer));
  return taken;
}

const posts = (...data: string[]) => () => Response.json({ data });

describe("the posts of an account", () => {
  it("are asked for once within a minute", async () => {
    answers = [posts("a")];
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["a"]]);
    vi.advanceTimersByTime(59_000);
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["a"]]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("show at once after that, followed by the ones published since", async () => {
    answers = [posts("a"), posts("new", "a")];
    await load();
    vi.advanceTimersByTime(61_000);
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["a"], ["new", "a"]]);
  });

  it("stay on screen when only the look at newer ones fails", async () => {
    answers = [posts("a"), () => new Response(null, { status: 502 }), () => { throw new TypeError("Failed to fetch"); }];
    await load();
    vi.advanceTimersByTime(61_000);
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["a"]]);
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["a"]]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("make way for the word that the account is no longer connected", async () => {
    answers = [posts("a"), () => Response.json({ error: "Connect Instagram first" }, { status: 409 })];
    await load();
    vi.advanceTimersByTime(61_000);
    expect((await load()).map((answer) => answer.status)).toEqual([200, 409]);
  });

  it("are not shown when their picture addresses may have stopped working", async () => {
    answers = [posts("a"), posts("b")];
    await load();
    vi.advanceTimersByTime(31 * 60_000);
    expect(keptMedia(URL)).toBeUndefined();
    expect((await load()).map((answer) => answer.payload.data)).toEqual([["b"]]);
  });

  it("are a failure, and not an empty account, when the answer breaks off", async () => {
    answers = [() => new Response("{\"data\": [", { status: 200 })];
    await expect(fetchMedia(URL)).rejects.toThrow();
    expect(keptMedia(URL)).toBeUndefined();
  });
});
