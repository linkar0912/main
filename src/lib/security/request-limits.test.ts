import { describe, expect, it, vi } from "vitest";
import { createMemoryRepository } from "@/src/lib/memory-repository";

const repository = createMemoryRepository();
const session = vi.hoisted(() => ({ userId: "user_1", workspaceId: "ws_1", email: "owner@example.com" }));
vi.mock("@/src/lib/repository-provider", () => ({ getRepository: () => repository }));
vi.mock("@/src/lib/auth/session", () => ({ getValidatedSession: async () => session }));
vi.mock("@/src/lib/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/src/lib/env")>();
  return { ...original, getServerEnv: () => ({ ...original.getServerEnv(), trustedProxyHops: 1 }) };
});

const { GET: openLink } = await import("@/app/r/[slug]/route");
const { GET: openDelivered } = await import("@/app/api/t/[id]/route");
const { GET: contactPicture } = await import("@/app/api/contacts/[id]/avatar/route");
const { GET: pagePicture } = await import("@/app/api/facebook/avatar/route");

const from = (address?: string) => ({ headers: address ? { "cf-connecting-ip": address } : undefined });
const slug = (address?: string) => openLink(new Request("https://app.linkar.in/r/launch", from(address)), { params: Promise.resolve({ slug: "launch" }) });
const delivered = (address?: string) => openDelivered(new Request("https://app.linkar.in/api/t/participant_1", from(address)), { params: Promise.resolve({ id: "participant_1" }) });

describe("links anybody can open", () => {
  it("are looked up 1,200 times a minute for one visitor, whichever link it is, and then not until the minute is over", async () => {
    const lookUp = vi.spyOn(repository, "getTrackedLinkBySlugPublic");
    const lookUpDelivered = vi.spyOn(repository, "getParticipantById");
    for (let index = 0; index < 600; index += 1) await Promise.all([slug("203.0.113.7"), delivered("203.0.113.7")]);
    expect(lookUp).toHaveBeenCalledTimes(600);
    const deliveredLookUps = lookUpDelivered.mock.calls.length;

    for (const response of await Promise.all([slug("203.0.113.7"), delivered("203.0.113.7")])) {
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("60");
      expect(await response.text()).toBe("Too many links were opened from your network. Try again in a minute.");
    }
    expect(lookUp).toHaveBeenCalledTimes(600);
    expect(lookUpDelivered).toHaveBeenCalledTimes(deliveredLookUps);
    // Everyone else goes on, and so does a visitor whose address nobody told us.
    expect((await slug("203.0.113.8")).status).toBe(404);
    for (let index = 0; index < 1_201; index += 1) await slug();
    expect((await slug()).status).toBe(404);
  });
});

describe("pictures on the app's screens", () => {
  it("are looked up 600 times a minute for one person", async () => {
    const lookUp = vi.spyOn(repository, "getContactById");
    const contact = () => contactPicture(new Request("https://app.linkar.in/api/contacts/contact_1/avatar"), { params: Promise.resolve({ id: "contact_1" }) } as never);
    const page = () => pagePicture(new Request("https://app.linkar.in/api/facebook/avatar?pageId=1&profileId=2"));
    for (let index = 0; index < 300; index += 1) await Promise.all([contact(), page()]);
    expect((await contact()).status).toBe(429);
    expect((await page()).status).toBe(429);
    expect(lookUp).toHaveBeenCalledTimes(300);
    session.userId = "user_2";
    expect((await contact()).status).toBe(404);
  });
});
