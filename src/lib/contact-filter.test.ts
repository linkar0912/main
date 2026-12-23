import { describe, expect, it } from "vitest";
import { readContactFilter, readContactSearch } from "./contact-filter";
import { createMemoryRepository } from "./memory-repository";

const read = (query: Record<string, string>) => readContactFilter(new URLSearchParams(query));

describe("the contact filter in an address", () => {
  it("is nothing without a value", () => {
    expect(read({})).toEqual({});
    expect(read({ tag: " ", optedOut: "", lastSeenFrom: "", scope: "all" })).toEqual({});
  });

  it("is read as it is stored: tags in small letters, moments in UTC", () => {
    expect(read({ tag: " VIP ", optedOut: "true", hasEmail: "false", automationId: "automation_1", lastSeenFrom: "2026-12-24T10:00:00+05:30", firstSeenBefore: "2026-12-24T10:00:00Z" })).toEqual({
      filter: { tag: "vip", optedOut: true, hasEmail: false, automationId: "automation_1", lastSeenFrom: "2026-12-24T04:30:00.000Z", firstSeenBefore: "2026-12-24T10:00:00.000Z" },
    });
  });

  it("names the field whose value makes no sense", () => {
    expect(read({ optedOut: "no" }).error).toBe("optedOut must be true or false.");
    expect(read({ lastSeenBefore: "2026-12-24" }).error).toContain("lastSeenBefore must be a date and time with a time zone");
    expect(read({ firstSeenFrom: "2026-02-31T10:00:00Z" }).error).toContain("firstSeenFrom");
    expect(read({ automationId: "x".repeat(129) }).error).toContain("automationId");
    // A database takes every character but this one.
    expect(read({ tag: "vip\0" }).error).toContain("tag");
  });
});

describe("the contact search in an address", () => {
  it("also finds the contacts of a teammate by their address", async () => {
    const repository = createMemoryRepository();
    await repository.ensureWorkspace("workspace_1", "priya@example.test", "user_priya");
    await repository.addMember("workspace_1", "ravi@example.test", "MEMBER", "user_ravi");
    expect(await readContactSearch(repository, "workspace_1", " @Ravi ")).toEqual({ text: "Ravi", assigneeUserIds: ["user_ravi"] });
    expect(await readContactSearch(repository, "workspace_1", "meera")).toEqual({ text: "meera" });
    expect((await readContactSearch(repository, "workspace_1", "y".repeat(300)))?.text).toHaveLength(100);
    for (const nothing of [null, "", " @ "]) expect(await readContactSearch(repository, "workspace_1", nothing)).toBeUndefined();
  });
});
