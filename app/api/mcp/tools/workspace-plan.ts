import * as automationsRoute from "@/app/api/automations/route";
import * as billingRoute from "@/app/api/billing/route";
import * as facebookHealthRoute from "@/app/api/facebook/connection/health/route";
import * as facebookRoute from "@/app/api/facebook/connection/route";
import * as instagramHealthRoute from "@/app/api/meta/connection/health/route";
import * as instagramRoute from "@/app/api/meta/connection/route";
import * as sequencesRoute from "@/app/api/sequences/route";
import * as invitationsRoute from "@/app/api/team/invitations/route";
import { billedPrice, formatBillingDate, paymentProblem, pendingChange, subscriptionLine, subscriptionStanding } from "@/src/lib/billing/subscription-words";
import type { BillingView } from "@/src/lib/client/workspace-data";
import type { WorkspaceLimits } from "@/src/lib/entitlements/refusal";
import { canUseFacebookPages } from "@/src/lib/facebook/availability";
import type { RouteHandler, RouteResult } from "@/src/lib/mcp/call-route";

import { answer, defineTool, fromRoute, isRecord, type Fields } from "../tool";
import { readTimeZone, settingsPage } from "./workspace-settings";

/** What /api/billing answers. */
type Billing = BillingView & { limits: WorkspaceLimits };

function rowsOf(result: RouteResult): Fields[] | null {
  return result.ok && isRecord(result.body) && Array.isArray(result.body.data) ? result.body.data.filter(isRecord) : null;
}

/** `used` is left out when it could not be read, or is not for this key's member. */
function meter(used: number | null | undefined, limit: number | null): Fields {
  return { ...(typeof used === "number" ? { used } : {}), limit };
}

/** What the Billing page says about paying, with days on the workspace's clock. */
function billingLines({ subscription, inviteAccess, paymentProcessing, paymentNotReceived }: Billing, timeZone: string): string[] {
  const now = new Date();
  const [price, next, problem, change] = subscription
    ? [billedPrice(subscription), subscriptionLine(subscription, now, timeZone), paymentProblem(subscription, now, timeZone), pendingChange(subscription, timeZone)?.message]
    : [];
  return [
    price ? `The subscription costs ${price}.` : null,
    next && `${next.replace(/\.$/, "")}.`,
    problem,
    change,
    inviteAccess ? `${inviteAccess.planName} comes from an invite code and is active until ${formatBillingDate(inviteAccess.expiresAt, timeZone)}.` : null,
    paymentProcessing ? "Razorpay is still confirming an earlier payment. The plan starts by itself, so nobody should pay again. With a bank mandate this can take a day or two." : null,
    paymentNotReceived && !paymentProcessing ? "The payment for the plan that was chosen did not arrive, so that plan has not started." : null,
  ].filter((line): line is string => Boolean(line));
}

const getPlanAndUsage = defineTool({
  name: "get_plan_and_usage",
  title: "Plan and usage",
  description: "The workspace's plan, what is used of it, what it includes, and how the paid subscription stands. A limit of null means there is none. Every comment reply and message Linkar sends is one delivery; they count per calendar month (UTC), and at the limit sending stops. Team seats include open invitations. billingPage holds what that page says about paying. waitingForRoom lists what is switched off because the plan has no room for it. No tool pays, changes or cancels a plan, or uses an invite code: the workspace owner does that in the app, under Settings, Billing.",
  access: "read",
  input: {},
  async run(_input, { call }) {
    const get = (handler: RouteHandler, route: string) => call(handler, { method: "GET", route });
    // Two rounds, so that one question does not take all of the database's connections at once.
    const [billing, timeZone, team] = await Promise.all([
      get(billingRoute.GET, "/api/billing"),
      readTimeZone(call),
      get(invitationsRoute.GET, "/api/team/invitations"),
    ]);
    if (!billing.ok) return fromRoute(billing);
    const [instagram, facebook, automations, sequences] = await Promise.all([
      get(instagramRoute.GET, "/api/meta/connection"),
      get(facebookRoute.GET, "/api/facebook/connection"),
      get(automationsRoute.GET, "/api/automations"),
      get(sequencesRoute.GET, "/api/sequences"),
    ]);
    const view = (billing.body as { data: Billing }).data;
    const { subscription, limits, waiting = { accounts: [], automations: [], sequences: [] } } = view;
    const { members, invitations } = team.ok ? team.body as { members: unknown[]; invitations: unknown[] } : { members: null, invitations: null };
    const pages = rowsOf(facebook);
    const lines = billingLines(view, timeZone);
    return answer({
      plan: { key: view.entitlementPlanKey, name: view.entitlementPlanName ?? view.entitlementPlanKey },
      subscription: subscription ? { plan: subscription.planName ?? null, standing: subscriptionStanding(subscription) } : null,
      ...(lines.length > 0 ? { billingPage: { lines } } : {}),
      usage: {
        deliveriesThisMonth: meter(view.deliveriesUsed, limits.monthlyDeliveryLimit),
        instagramAccounts: meter(rowsOf(instagram)?.length, limits.instagramConnectionLimit),
        ...(canUseFacebookPages({ hasPage: Boolean(pages?.length) }) ? { facebookPages: meter(pages?.length, limits.facebookConnectionLimit) } : {}),
        teamSeats: meter(members && invitations && members.length + invitations.length, limits.teamEnabled ? limits.memberLimit : 1),
        automations: meter(rowsOf(automations)?.length, limits.automationLimit),
        ...(limits.sequencesEnabled ? { sequences: meter(rowsOf(sequences)?.length, limits.sequenceLimit) } : {}),
        ...(limits.broadcastsEnabled ? { broadcastsPerMonth: { limit: limits.monthlyBroadcastLimit } } : {}),
      },
      included: { sequences: limits.sequencesEnabled, broadcasts: limits.broadcastsEnabled, trackedLinks: limits.trackedLinksEnabled, teammates: limits.teamEnabled, exports: limits.exportsEnabled },
      ...(waiting.accounts.length + waiting.automations.length + waiting.sequences.length > 0 ? {
        waitingForRoom: {
          accounts: waiting.accounts.map(({ name }) => name),
          automations: waiting.automations.map(({ id, name }) => ({ automationId: id, name })),
          sequences: waiting.sequences.map(({ id, name }) => ({ sequenceId: id, name })),
          message: "Nothing was deleted. These come back by themselves once the plan has room for them.",
        },
      } : {}),
      payments: `Paying, changing or cancelling the plan is only in the app, for the workspace owner: ${settingsPage("billing")}`,
    });
  },
});

type Account = { id: string; status: "CONNECTED" | "DISCONNECTED" | "EXPIRED"; planLimited?: boolean };
type Health = { id: string; missingFields: string[]; checkError?: string };

/** One state per account, worked out as on the Connections page. */
function connectionState({ status, planLimited }: Account, health: Health | undefined): Fields {
  if (status === "EXPIRED") return { state: "expired", message: "The connection has expired, so nothing is answered. It has to be connected again." };
  if (status === "DISCONNECTED") return { state: "disconnected", message: "It is disconnected, so nothing is answered. It has to be connected again." };
  if (planLimited) return { state: "over_your_plan", message: "The plan has room for fewer accounts, so this one doesn’t reply for now. Its automations come back by themselves after an upgrade, or when another account is disconnected." };
  if (!health || health.checkError) {
    const why = `${(health?.checkError ?? "The check did not get through").replace(/\.$/, "")}.`;
    // Where it is certain that connecting again helps, the sentence says so itself.
    return { state: "not_checked", message: /reconnect/i.test(why) ? why : `${why} Try again in a few minutes; if it stays like this, it has to be connected again.` };
  }
  if (health.missingFields.length > 0) return { state: "needs_reconnect", missing: health.missingFields, message: "Not everything people send reaches Linkar. It has to be connected again." };
  return { state: "connected" };
}

const checkConnections = defineTool({
  name: "check_connections",
  title: "Check the connections",
  description: "Asks Instagram and Facebook whether every connected account and Page still passes comments and messages on to Linkar, and says for each what is wrong and what helps. Use it when replies do not go out. States: connected, expired, disconnected, over_your_plan, not_checked, needs_reconnect. No tool connects or disconnects an account: an owner or admin does that in the app, under Settings, Connections.",
  access: "read",
  openWorld: true,
  input: {},
  async run(_input, { call }) {
    const get = (handler: RouteHandler, route: string) => call(handler, { method: "GET", route });
    const [instagram, instagramHealth, facebook, facebookHealth] = await Promise.all([
      get(instagramRoute.GET, "/api/meta/connection"),
      get(instagramHealthRoute.GET, "/api/meta/connection/health"),
      get(facebookRoute.GET, "/api/facebook/connection"),
      get(facebookHealthRoute.GET, "/api/facebook/connection/health"),
    ]);
    if (!instagram.ok || !facebook.ok) return fromRoute(instagram.ok ? facebook : instagram);
    const list = (accounts: RouteResult, checks: RouteResult, name: (account: Fields) => Fields) => {
      const health = rowsOf(checks) as Health[] | null;
      return (rowsOf(accounts) ?? []).map((account) => ({ ...name(account), ...connectionState(account as Account, health?.find(({ id }) => id === account.id)) }));
    };
    const instagramAccounts = list(instagram, instagramHealth, ({ igUserId, username }) => ({ instagramAccountId: igUserId, username }));
    const facebookPages = list(facebook, facebookHealth, ({ pageId, pageName }) => ({ facebookPageId: pageId, name: pageName }));
    const all = [...instagramAccounts, ...facebookPages] as Fields[];
    const broken = all.filter(({ state }) => state !== "connected").length;
    return answer({
      message: all.length === 0 ? "No account is connected yet." : broken === 0 ? "Everything is connected and passes on what people send." : `${broken} of ${all.length} ${all.length === 1 ? "account" : "accounts"} ${broken === 1 ? "needs" : "need"} a look.`,
      instagramAccounts,
      facebookPages,
      ...(broken > 0 || all.length === 0 ? { next: `Connecting is only in the app, for owners and admins: ${settingsPage("connections")}` } : {}),
    });
  },
});

export const PLAN_AND_CONNECTION_TOOLS = [getPlanAndUsage, checkConnections];
