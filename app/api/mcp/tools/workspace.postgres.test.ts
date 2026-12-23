import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestAutomation, createTestInstagramAccount } from "@/src/test/console-fixtures";
import { testDatabaseUrl } from "@/src/test/postgres";
import { workspaceKeyBench } from "@/src/test/workspace-key";

vi.mock("server-only", () => ({}));
vi.mock("@/src/lib/meta/profile-picture", () => ({
  loadProfilePictureUrl: async () => null,
  peekProfilePictureUrl: () => null,
  clearProfilePictureCache: () => undefined,
}));
const mail = vi.hoisted(() => ({ send: vi.fn(async (_email: { to: string; body: string }) => ({ delivered: true })) }));
vi.mock("@/src/lib/mailer", () => ({ sendEmail: mail.send }));

const url = testDatabaseUrl();

describe.skipIf(!url)("settings, team, plan and connections, from a key to the database", async () => {
  if (!url) return;
  const { prisma, ownerKey, memberKey, addPerson, call, cleanUp } = await workspaceKeyBench();
  const { sealSecret } = await import("@/src/lib/security/secrets");
  beforeEach(() => { mail.send.mockClear(); });
  afterAll(cleanUp);

  const saved = async (id: string) => {
    const { name, quietStartHour, quietEndHour, timezone } = await prisma.workspace.findUniqueOrThrow({ where: { id } });
    return { name, hours: [quietStartHour, quietEndHour], timezone };
  };
  const ONLY_MANAGERS = expect.stringContaining("Only an owner or admin");

  describe("quiet hours, time zone and name", () => {
    it("changes one and keeps the other", async () => {
      const { id, token } = await ownerKey();
      expect((await call(token, "get_workspace_settings")).value).toMatchObject({ name: expect.any(String), quietHours: null, timeZone: "Asia/Kolkata", timeZoneChosen: false, message: expect.stringContaining("Quiet hours are off") });

      const first = await call(token, "update_delivery_settings", { quietHours: { startHour: 22, endHour: 8 }, timeZone: "Europe/London" });
      expect(first).toMatchObject({ isError: false, value: { done: true, quietHours: { startHour: 22, endHour: 8 }, timeZone: "Europe/London", earlier: { quietHours: null, timeZone: "Asia/Kolkata", timeZoneChosen: false } } });
      expect(first.value.message).toContain("from 22:00 to 08:00 (Europe/London)");

      // A time zone alone would switch quiet hours off if it were sent alone.
      const zone = await call(token, "update_delivery_settings", { timeZone: "Asia/Dubai" });
      expect(zone.value).toMatchObject({ quietHours: { startHour: 22, endHour: 8 }, timeZone: "Asia/Dubai", earlier: { timeZone: "Europe/London" } });
      expect(await saved(id)).toMatchObject({ hours: [22, 8], timezone: "Asia/Dubai" });

      await call(token, "update_delivery_settings", { quietHours: { startHour: 21, endHour: 7 } });
      expect(await saved(id)).toMatchObject({ hours: [21, 7], timezone: "Asia/Dubai" });

      const off = await call(token, "update_delivery_settings", { quietHours: null });
      expect(off.value).toMatchObject({ quietHours: null, timeZone: "Asia/Dubai", earlier: { quietHours: { startHour: 21, endHour: 7 } } });
      expect(await saved(id)).toMatchObject({ hours: [null, null], timezone: "Asia/Dubai" });
      expect((await call(token, "get_workspace_settings")).value).toMatchObject({ quietHours: null, timeZone: "Asia/Dubai", timeZoneChosen: true });
    });

    it("says which clock it took when nobody had chosen one", async () => {
      const { id, token } = await ownerKey();
      const { value } = await call(token, "update_delivery_settings", { quietHours: { startHour: 23, endHour: 6 } });
      expect(value.message).toContain("so it is Asia/Kolkata now. Ask the user");
      expect(await saved(id)).toMatchObject({ hours: [23, 6], timezone: "Asia/Kolkata" });
    });

    it("changes nothing when the settings make no sense, or the key's member may not", async () => {
      const { id, token } = await ownerKey();
      await call(token, "update_delivery_settings", { quietHours: { startHour: 22, endHour: 8 }, timeZone: "Asia/Dubai" });
      const member = await memberKey(id);
      expect((await call(token, "update_delivery_settings", {})).value).toMatchObject({ error: "nothing_to_change" });
      expect((await call(token, "update_delivery_settings", { timeZone: "Mars/Base" })).value).toMatchObject({ status: 400, message: expect.stringContaining("does not know this time zone") });
      expect((await call(token, "update_delivery_settings", { quietHours: { startHour: 8, endHour: 8 } })).value).toMatchObject({ status: 400, message: expect.stringContaining("same hour") });
      expect((await call(token, "update_delivery_settings", { quietHours: { startHour: 8, endHour: 24 } })).value).toMatchObject({ error: "invalid_arguments" });
      expect((await call(member.token, "update_delivery_settings", { quietHours: null })).value).toMatchObject({ status: 403, message: ONLY_MANAGERS });
      expect((await call(member.token, "rename_workspace", { name: "Mine" })).value).toMatchObject({ status: 403, message: ONLY_MANAGERS });
      expect((await call(member.token, "get_workspace_settings")).value).toMatchObject({ quietHours: { startHour: 22, endHour: 8 } });
      expect(await saved(id)).toEqual({ name: "Acme", hours: [22, 8], timezone: "Asia/Dubai" });
    });

    it("renames this workspace, and says what it was called", async () => {
      const { id, token } = await ownerKey({ name: "Old shop" });
      const other = await ownerKey();
      expect((await call(token, "rename_workspace", { name: "  New   shop " })).value).toMatchObject({ done: true, name: "New shop", earlier: { name: "Old shop" } });
      expect((await saved(id)).name).toBe("New shop");
      expect((await call(token, "rename_workspace", { name: "!!!" })).value).toMatchObject({ status: 400, message: "Use a name with letters or numbers, up to 80 characters." });
      expect((await saved(other.id)).name).toBe("Acme");
    });
  });

  describe("the team", () => {
    const invitations = (workspaceId: string) => prisma.workspaceInvitation.findMany({ where: { workspaceId } });
    const seat = (memberId: string) => prisma.workspaceMember.findUnique({ where: { id: memberId } });

    it("is listed with ids for owners and admins, and without for members", async () => {
      const { id, owner, token } = await ownerKey();
      const member = await memberKey(id);
      await call(token, "invite_team_member", { email: "Priya@example.test", role: "ADMIN", confirm: true });
      const [invitation] = await invitations(id);
      const { value } = await call(token, "list_team");
      expect(value.members).toHaveLength(2);
      expect(value.members).toEqual(expect.arrayContaining([
        { memberId: owner.memberId, email: owner.email, role: "OWNER", joined: true, you: true },
        { memberId: member.person.memberId, email: member.person.email, role: "MEMBER", joined: true },
      ]));
      expect(value.invitations).toMatchObject([{ invitationId: invitation.id, email: "priya@example.test", role: "ADMIN", expiresAt: expect.any(String) }]);

      const plain = await call(member.token, "list_team");
      expect(plain).toMatchObject({ isError: false, value: { message: expect.stringContaining("belongs to a member") } });
      expect(plain.value.members).toEqual(expect.arrayContaining([{ email: member.person.email, role: "MEMBER", you: true }, { email: owner.email, role: "OWNER" }]));
      expect(plain.value).not.toHaveProperty("invitations");
      expect(JSON.stringify(plain.value)).not.toMatch(/priya|memberId|userId/);
    });

    it("invites only after a yes, with the link the app shows", async () => {
      const { id, token } = await ownerKey();
      const member = await memberKey(id);
      const asked = await call(token, "invite_team_member", { email: " Priya@Example.test " });
      expect(asked).toMatchObject({ isError: false, value: { done: false, message: expect.stringContaining("This invites “priya@example.test” to the workspace as a member.") } });
      expect(await invitations(id)).toHaveLength(0);
      expect(mail.send).not.toHaveBeenCalled();

      const done = await call(token, "invite_team_member", { email: "priya@example.test", confirm: true });
      const [invitation] = await invitations(id);
      expect(done.value).toMatchObject({ done: true, invitationId: invitation.id, email: "priya@example.test", role: "MEMBER", link: expect.stringContaining("/signup?invite="), message: expect.stringContaining("Linkar emailed it to them too.") });
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send.mock.calls[0][0]).toMatchObject({ to: "priya@example.test", body: expect.stringContaining(done.value.link) });

      // The same address again: a new link instead of the old one, and Claude says so before and after.
      mail.send.mockResolvedValueOnce({ delivered: false });
      expect((await call(token, "invite_team_member", { email: "priya@example.test" })).value.message).toContain("The link they got earlier stops working.");
      const again = await call(token, "invite_team_member", { email: "priya@example.test", role: "ADMIN", confirm: true });
      expect(again.value.message).toContain("the user has to send it to them");
      expect(again.value.message).toContain("Their earlier link no longer works.");
      expect(await invitations(id)).toMatchObject([{ role: "ADMIN" }]);

      expect((await call(token, "invite_team_member", { email: member.person.email.toUpperCase() })).value).toMatchObject({ error: "already_member" });
      expect((await call(token, "invite_team_member", { email: "nobody", confirm: true })).value).toMatchObject({ status: 400, message: "This is not a valid email address." });
      expect((await call(member.token, "invite_team_member", { email: "li@example.test", confirm: true })).value).toMatchObject({ status: 403, message: ONLY_MANAGERS });
      expect(await invitations(id)).toHaveLength(1);
    });

    it("says before asking when the plan has no seat left", async () => {
      const { id, token } = await ownerKey({ planId: "plan_creator" });
      await call(token, "invite_team_member", { email: "priya@example.test", confirm: true });
      const full = await call(token, "invite_team_member", { email: "li@example.test" });
      expect(full).toMatchObject({ isError: true, value: { error: "limit_reached", capability: "members", used: 2, limit: 2, message: expect.stringContaining("Your plan allows 2 people") } });
      // Priya has a seat already, so a new link for her needs none.
      expect((await call(token, "invite_team_member", { email: "priya@example.test" })).value).toMatchObject({ done: false });
      expect(await invitations(id)).toHaveLength(1);
      const free = await ownerKey({ planId: "plan_free" });
      expect((await call(free.token, "invite_team_member", { email: "li@example.test" })).value).toMatchObject({ capability: "members", message: expect.stringMatching(/plan/i) });
    });

    it("revokes an open invitation of this workspace by its id, only after a yes", async () => {
      const [{ id, token }, other] = [await ownerKey(), await ownerKey()];
      const { value: { invitationId } } = await call(token, "invite_team_member", { email: "priya@example.test", confirm: true });
      expect((await call(other.token, "revoke_invitation", { invitationId })).value).toMatchObject({ error: "not_found" });
      expect((await call((await memberKey(id)).token, "revoke_invitation", { invitationId })).value).toMatchObject({ status: 403 });
      expect((await call(token, "revoke_invitation", { invitationId })).value).toMatchObject({ done: false, message: expect.stringContaining("the invitation for “priya@example.test”") });
      expect(await invitations(id)).toMatchObject([{ revokedAt: null }]);
      expect((await call(token, "revoke_invitation", { invitationId, confirm: true })).value).toMatchObject({ done: true, message: "The invitation for “priya@example.test” is revoked. Its link no longer works." });
      expect(await invitations(id)).toMatchObject([{ revokedAt: expect.any(Date) }]);
      expect((await call(token, "revoke_invitation", { invitationId })).value).toMatchObject({ error: "not_found" });
    });

    it("changes a role only after a yes, naming the person", async () => {
      const { id, token } = await ownerKey();
      const { person } = await memberKey(id);
      const asked = await call(token, "change_team_role", { memberId: person.memberId, role: "ADMIN" });
      expect(asked.value).toMatchObject({ done: false, message: expect.stringContaining(`This makes “${person.email}” an admin; now they are a member.`) });
      expect(await seat(person.memberId)).toMatchObject({ role: "MEMBER" });
      expect((await call(token, "change_team_role", { memberId: person.memberId, role: "ADMIN", confirm: true })).value).toMatchObject({ done: true, message: `“${person.email}” is an admin now.` });
      expect(await seat(person.memberId)).toMatchObject({ role: "ADMIN" });
      expect((await call(token, "change_team_role", { memberId: person.memberId, role: "ADMIN" })).value).toMatchObject({ done: false, message: expect.stringContaining("already") });
    });

    it("removes a person only after a yes, and their key stops working", async () => {
      const { id, token } = await ownerKey();
      const { person, token: theirs } = await memberKey(id, "ADMIN");
      const asked = await call(token, "remove_team_member", { memberId: person.memberId });
      expect(asked.value).toMatchObject({ done: false, message: expect.stringContaining(`This removes “${person.email}”, an admin, from the workspace.`) });
      expect(await seat(person.memberId)).not.toBeNull();
      expect((await call(token, "remove_team_member", { memberId: person.memberId, confirm: true })).value).toMatchObject({ done: true, message: `“${person.email}” no longer has access.` });
      expect(await seat(person.memberId)).toBeNull();
      expect((await call(theirs, "list_team")).status).not.toBe(200);
      expect((await call(token, "remove_team_member", { memberId: person.memberId, confirm: true })).value).toMatchObject({ error: "not_found" });
    });

    it("never takes the user out of their own workspace, and leaves the owner and other workspaces alone", async () => {
      const { id, owner } = await ownerKey();
      const admin = await memberKey(id, "ADMIN");
      const elsewhere = await ownerKey();
      const stranger = await addPerson(elsewhere.id, "MEMBER");
      const everyone = () => prisma.workspaceMember.findMany({ where: { workspaceId: { in: [id, elsewhere.id] } }, orderBy: { id: "asc" }, select: { id: true, role: true } });
      const before = await everyone();
      for (const [memberId, error] of [["me", "not_found"], ["ME", "not_found"], ["../me", "not_found"], [admin.person.memberId, "own_seat"], [owner.memberId, "is_owner"], [stranger.memberId, "not_found"], [admin.person.userId, "not_found"]]) {
        for (const confirm of [false, true]) {
          expect(await call(admin.token, "remove_team_member", { memberId, confirm }), memberId).toMatchObject({ isError: true, value: { error } });
          expect(await call(admin.token, "change_team_role", { memberId, role: "MEMBER", confirm }), memberId).toMatchObject({ isError: true, value: { error } });
        }
      }
      expect((await call(admin.token, "remove_team_member", { memberId: admin.person.memberId })).value.message).toMatch(/leave the workspace in the app: http.*section=general$/);
      const member = await memberKey(id);
      for (const tool of ["remove_team_member", "change_team_role"]) {
        expect((await call(member.token, tool, { memberId: admin.person.memberId, confirm: true, ...(tool === "change_team_role" ? { role: "MEMBER" } : {}) })).value).toMatchObject({ status: 403, message: ONLY_MANAGERS });
      }
      expect((await everyone()).filter((one) => one.id !== member.person.memberId)).toEqual(before);
    });
  });

  describe("plan, usage and connections", () => {
    it("says what the plan includes, what is used, and what happens next on the workspace's clock", async () => {
      const { id, token } = await ownerKey({ planId: "plan_creator" });
      const month = new Date();
      await prisma.workspaceUsagePeriod.create({ data: { workspaceId: id, periodStart: new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1)), deliveriesReserved: 1_234 } });
      await createTestInstagramAccount(prisma, id, { username: "acme" });
      await createTestInstagramAccount(prisma, id, { username: "acme.two", planLimitedAt: new Date() });
      const paused = await createTestAutomation(prisma, id, { name: "Price list", status: "PAUSED", pausedReason: "plan_limit" });
      await createTestAutomation(prisma, id);
      await prisma.billingSubscription.create({ data: {
        id: randomUUID(), workspaceId: id, planId: "plan_creator", interval: "MONTHLY", providerSubscriptionId: `sub_${randomUUID()}`, providerPlanId: "rzp_plan", status: "ACTIVE", providerStatus: "active",
        // Midnight in India, still the day before in London.
        currentPeriodStart: new Date("2098-12-31T18:30:00Z"), currentPeriodEnd: new Date("2099-01-31T18:30:00Z"), paidThroughAt: new Date("2099-01-31T18:30:00Z"),
      } });
      const { isError, value } = await call(token, "get_plan_and_usage");
      expect(isError).toBe(false);
      expect(value).toMatchObject({
        plan: { key: "creator", name: "Creator" },
        subscription: { plan: "Creator", standing: "running" },
        billingPage: { lines: ["The subscription costs ₹199 a month.", "Next payment ₹199 on 1 Feb 2099."] },
        usage: {
          deliveriesThisMonth: { used: 1_234, limit: 5_000 },
          instagramAccounts: { used: 2, limit: 2 },
          teamSeats: { used: 1, limit: 2 },
          automations: { used: 2, limit: 20 },
          sequences: { used: 0, limit: 10 },
        },
        included: { sequences: true, broadcasts: false, trackedLinks: true, teammates: true, exports: false },
        waitingForRoom: { accounts: ["@acme.two"], automations: [{ automationId: paused.id, name: "Price list" }], sequences: [] },
        payments: expect.stringMatching(/only in the app, for the workspace owner: http.*\/settings\?section=billing$/),
      });
      // Facebook Pages are not offered yet, and there is none here.
      expect(value.usage).not.toHaveProperty("facebookPages");

      await call(token, "update_delivery_settings", { timeZone: "Europe/London" });
      expect((await call(token, "get_plan_and_usage")).value.billingPage.lines[1]).toBe("Next payment ₹199 on 31 Jan 2099.");
      // A member may read the plan too, but not who is invited.
      const member = await call((await memberKey(id)).token, "get_plan_and_usage");
      expect(member).toMatchObject({ isError: false, value: { plan: { key: "creator" }, usage: { teamSeats: { limit: 2 } } } });
      expect(member.value.usage.teamSeats).not.toHaveProperty("used");
    });

    it("tells about a payment that failed, and about a workspace without a subscription", async () => {
      const [{ id, token }, free] = [await ownerKey({ planId: "plan_growth" }), await ownerKey({ planId: "plan_free" })];
      await prisma.billingSubscription.create({ data: {
        id: randomUUID(), workspaceId: id, planId: "plan_growth", interval: "MONTHLY", providerSubscriptionId: `sub_${randomUUID()}`, providerPlanId: "rzp_plan", status: "HALTED", providerStatus: "halted",
        currentPeriodStart: new Date("2026-01-01T00:00:00Z"), currentPeriodEnd: new Date("2026-02-01T00:00:00Z"), paidThroughAt: new Date("2026-02-01T00:00:00Z"),
      } });
      expect((await call(token, "get_plan_and_usage")).value).toMatchObject({ subscription: { plan: "Growth", standing: "payment_failed" }, billingPage: { lines: [expect.stringContaining("Your last payment did not go through.")] }, usage: { broadcastsPerMonth: { limit: 10 } } });
      const { value } = await call(free.token, "get_plan_and_usage");
      expect(value).toMatchObject({ plan: { key: "free" }, subscription: null, usage: { teamSeats: { used: 1, limit: 1 } } });
      for (const key of ["billingPage", "waitingForRoom"]) expect(value).not.toHaveProperty(key);
    });

    it("tells the plan an invite code gives from the one that is paid for", async () => {
      const { id, owner, token } = await ownerKey({ planId: "plan_creator" });
      await prisma.billingSubscription.create({ data: {
        id: randomUUID(), workspaceId: id, planId: "plan_creator", interval: "ANNUAL", providerSubscriptionId: `sub_${randomUUID()}`, providerPlanId: "rzp_plan", status: "ACTIVE", providerStatus: "active",
        currentPeriodEnd: new Date("2099-01-31T18:30:00Z"), paidThroughAt: new Date("2099-01-31T18:30:00Z"), cancelAtPeriodEnd: true,
      } });
      const codeId = randomUUID();
      await prisma.premiumInviteCode.create({ data: { id: codeId, codeHash: codeId, label: "Friend", planId: "plan_growth", createdByUserId: "owner" } });
      try {
        await prisma.premiumInviteRedemption.create({ data: { id: randomUUID(), codeId, workspaceId: id, redeemedByUserId: owner.userId, planId: "plan_growth", startsAt: new Date("2026-01-01"), expiresAt: new Date("2099-02-28T18:30:00Z") } });
        expect((await call(token, "get_plan_and_usage")).value).toMatchObject({
          plan: { key: "growth", name: "Growth" },
          subscription: { plan: "Creator", standing: "ending" },
          billingPage: { lines: [expect.stringMatching(/^The subscription costs ₹[\d,]+ a year\.$/), "Ends on 1 Feb 2099.", "Growth comes from an invite code and is active until 1 Mar 2099."] },
        });
      } finally {
        await prisma.premiumInviteRedemption.deleteMany({ where: { codeId } });
        await prisma.premiumInviteCode.delete({ where: { id: codeId } });
      }
    });

    it("tells about a payment that is on its way, and about one that never came", async () => {
      const { id, token } = await ownerKey({ planId: "plan_free" });
      const attempt = await prisma.billingCheckoutAttempt.create({ data: { id: randomUUID(), workspaceId: id, planId: "plan_growth", interval: "MONTHLY", state: "READY", providerSubscriptionId: `sub_${randomUUID()}`, expiresAt: new Date(), verifiedAt: new Date() } });
      expect((await call(token, "get_plan_and_usage")).value).toMatchObject({ plan: { key: "free" }, subscription: null, billingPage: { lines: [expect.stringContaining("Razorpay is still confirming")] } });
      await prisma.billingCheckoutAttempt.update({ where: { id: attempt.id }, data: { failureCode: "payment_not_received" } });
      expect((await call(token, "get_plan_and_usage")).value.billingPage.lines).toEqual(["The payment for the plan that was chosen did not arrive, so that plan has not started."]);
    });

    describe("with an answer from Meta", () => {
      const asked = vi.fn();
      const KEY = "a".repeat(64);
      const sealed = sealSecret("token", KEY);
      beforeEach(() => {
        vi.stubEnv("META_APP_ID", "app_1");
        vi.stubEnv("META_TOKEN_ENCRYPTION_KEY", KEY);
        vi.stubEnv("FACEBOOK_APP_ID", "app_2");
        // Nothing leaves this computer: what Meta would say depends on the account in the address.
        vi.stubGlobal("fetch", async (input: string | URL) => {
          const address = String(input);
          asked(address);
          if (address.includes("ig_down")) throw new TypeError("fetch failed");
          if (address.includes("ig_broken")) return Response.json({ error: { message: "Session has expired", code: 190 } }, { status: 401 });
          const fields = address.includes("ig_half") ? ["comments"] : address.includes("graph.facebook.com") ? ["feed"] : ["comments", "messages"];
          return Response.json({ data: [{ id: "app_2", subscribed_fields: fields }] });
        });
      });
      afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); asked.mockClear(); });

      it("gives every account one state, and what helps", async () => {
        const { id, token } = await ownerKey();
        const run = randomUUID().slice(0, 8);
        const account = (name: string, more: object = {}) => createTestInstagramAccount(prisma, id, { igUserId: `${name}_${run}`, username: name, accessTokenEncrypted: sealed, ...more });
        await account("ig_fine");
        await account("ig_half");
        await account("ig_broken");
        await account("ig_down");
        await account("ig_expired", { status: "EXPIRED" });
        await account("ig_waiting", { planLimitedAt: new Date() });
        await prisma.facebookPageConnection.create({ data: { id: randomUUID(), workspaceId: id, pageId: `page_${run}`, pageName: "Acme Page", accessTokenEncrypted: sealed } });
        const { isError, value } = await call(token, "check_connections");
        expect(isError).toBe(false);
        expect(Object.fromEntries(value.instagramAccounts.map((one: { username: string; state: string }) => [one.username, one.state]))).toEqual({
          ig_fine: "connected", ig_half: "needs_reconnect", ig_broken: "not_checked", ig_down: "not_checked", ig_expired: "expired", ig_waiting: "over_your_plan",
        });
        expect(value.instagramAccounts).toEqual(expect.arrayContaining([
          { instagramAccountId: `ig_fine_${run}`, username: "ig_fine", state: "connected" },
          expect.objectContaining({ username: "ig_half", missing: ["messages"], message: expect.stringContaining("connected again") }),
          expect.objectContaining({ username: "ig_broken", message: "The Instagram connection expired. Reconnect the account in Settings." }),
          expect.objectContaining({ username: "ig_down", message: "Meta network request failed. Try again in a few minutes; if it stays like this, it has to be connected again." }),
        ]));
        expect(value.facebookPages).toEqual([{ facebookPageId: `page_${run}`, name: "Acme Page", state: "connected" }]);
        expect(value).toMatchObject({ message: "5 of 7 accounts need a look.", next: expect.stringMatching(/section=connections$/) });
        expect(asked).toHaveBeenCalled();
      });

      it("says so when everything is fine, and when nothing is connected", async () => {
        const [fine, empty] = [await ownerKey(), await ownerKey()];
        await createTestInstagramAccount(prisma, fine.id, { accessTokenEncrypted: sealed });
        const { value } = await call(fine.token, "check_connections");
        expect(value.message).toBe("Everything is connected and passes on what people send.");
        expect(value).not.toHaveProperty("next");
        expect((await call(empty.token, "check_connections")).value).toMatchObject({ message: "No account is connected yet.", instagramAccounts: [], facebookPages: [] });
      });
    });
  });
});
