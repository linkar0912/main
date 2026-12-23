import { globSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readBoundedFormData, readBoundedText, readForm, readJson, RequestBodyTooLargeError } from "./request-body";

function streamingRequest(chunks: string[]): Request {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Request("http://localhost/hook", { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("bounded request bodies", () => {
  it("returns a body within the limit", async () => {
    await expect(readBoundedText(new Request("http://localhost/hook", { method: "POST", body: "hello" }), 10)).resolves.toBe("hello");
  });

  it("rejects on a declared Content-Length over the limit without reading", async () => {
    const request = new Request("http://localhost/hook", {
      method: "POST",
      headers: { "content-length": "999999999" },
      body: "small",
    });
    await expect(readBoundedText(request, 10)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("rejects a chunked body once the streamed size passes the limit", async () => {
    await expect(readBoundedText(streamingRequest(["12345", "67890", "x"]), 10)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("parses urlencoded and multipart forms after the cap", async () => {
    const urlencoded = new Request("http://localhost/hook", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "signed_request=abc.def",
    });
    expect((await readBoundedFormData(urlencoded)).get("signed_request")).toBe("abc.def");

    const form = new FormData();
    form.set("signed_request", "ghi.jkl");
    const multipart = new Request("http://localhost/hook", { method: "POST", body: form });
    expect((await readBoundedFormData(multipart)).get("signed_request")).toBe("ghi.jkl");
  });
});

describe("the forms of Linkar's own pages", () => {
  it("reads the fields", async () => {
    const request = new Request("http://localhost/api/auth/login", { method: "POST", body: new URLSearchParams({ email: "ravi@example.com" }) });
    expect((await readForm(request)).get("email")).toBe("ravi@example.com");
  });

  it.each([
    ["JSON", "application/json", "{\"email\":\"ravi@example.com\"}"],
    ["a form that breaks off", "multipart/form-data; boundary=x", "--x\r\nContent-Disposition: form-data; name=\"email\"\r\n\r\nravi"],
    ["nothing", undefined, undefined],
  ])("takes %s as a form without fields", async (_what, type, body) => {
    const request = new Request("http://localhost/api/auth/login", { method: "POST", headers: type ? { "content-type": type } : {}, body });
    expect([...(await readForm(request)).keys()]).toEqual([]);
  });
});

describe("the JSON of Linkar's own pages", () => {
  const sent = (body: string) => new Request("http://localhost/api/automations", { method: "POST", headers: { "content-type": "application/json" }, body });

  it("reads it as it is", async () => {
    const body = { name: "Price 😀 नमस्ते", priority: 3, on: true, none: null, list: ["a", { text: "tab\tline\n" }] };
    expect(await readJson(sent(JSON.stringify(body)))).toEqual(body);
  });

  it("leaves out what Postgres cannot store, wherever it stands", async () => {
    const read = await readJson(sent('{"name":"Sale\\u0000 now","definition":{"trigger":{"keywords":["price\\ud83d","\\u0000"]}}}'));
    expect(read.name).toBe("Sale now");
    const { keywords } = read.definition.trigger;
    expect(keywords[0].isWellFormed()).toBe(true);
    expect(keywords[1]).toBe("");
  });

  it("refuses what is no JSON, and is not brought down by a body made of brackets", async () => {
    await expect(readJson(sent("{"))).rejects.toThrow(SyntaxError);
    expect(Array.isArray(await readJson(sent("[".repeat(5_000) + "]".repeat(5_000))))).toBe(true);
  });

  it("is what every route reads JSON with", () => {
    const direct = globSync("app/api/**/route.ts").filter((file) => /\breq(uest)?\.json\(\)/.test(readFileSync(file, "utf8")));
    expect(direct).toEqual([]);
  });
});
