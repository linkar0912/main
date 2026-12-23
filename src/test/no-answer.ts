/** A request on a connection that hangs: it only ends when its own signal gives up. */
export function noAnswer(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
  });
}
