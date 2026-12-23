import { z } from "zod";

import * as bootstrapRoute from "@/app/api/workspace/bootstrap/route";
import * as messagingRoute from "@/app/api/workspace/messaging/route";
import * as nameRoute from "@/app/api/workspace/name/route";
import { WORKSPACE_NAME_MAX } from "@/src/lib/auth/membership";
import { getServerEnv } from "@/src/lib/env";
import type { RouteResult } from "@/src/lib/mcp/call-route";
import { workspaceTimeZone } from "@/src/lib/workspace-day";

import { defineTool, fromRoute, isRecord, refuse, type Fields, type ToolContext } from "../tool";

type QuietHours = { startHour: number; endHour: number };
type Delivery = { data: (QuietHours & { timezone: string }) | null; timezone: string | null };

/** The page of the app where the user does what no tool does. */
export function settingsPage(section: "billing" | "connections" | "general" | "team"): string {
  return `${getServerEnv().appUrl}/settings?section=${section}`;
}

/** Gives a refused call the app's own words for this kind of refusal. */
export function inWords(result: RouteResult, words: Record<string, string>): RouteResult {
  const error = isRecord(result.body) && typeof result.body.error === "string" ? result.body.error : "";
  return !result.ok && Object.hasOwn(words, error) ? { ...result, body: { ...(result.body as Fields), message: words[error] } } : result;
}

function readDelivery(call: ToolContext["call"]): Promise<RouteResult> {
  return call(messagingRoute.GET, { method: "GET", route: "/api/workspace/messaging" });
}

/** The clock the workspace runs on. */
export async function readTimeZone(call: ToolContext["call"]): Promise<string> {
  const result = await readDelivery(call);
  return workspaceTimeZone(result.ok ? (result.body as Delivery).timezone : null);
}

async function readName({ key, call }: ToolContext): Promise<string | null> {
  const result = await call(bootstrapRoute.GET, { method: "GET", route: "/api/workspace/bootstrap" });
  const { workspaces } = result.ok ? (result.body as { data: { workspaces: { id: string; name: string }[] } }).data : { workspaces: [] };
  return workspaces.find(({ id }) => id === key.workspaceId)?.name ?? null;
}

function shownDelivery({ data, timezone }: Delivery): Fields {
  return {
    quietHours: data && { startHour: data.startHour, endHour: data.endHour },
    timeZone: workspaceTimeZone(timezone),
    timeZoneChosen: timezone !== null,
  };
}

const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;

function quietHoursSentence({ data, timezone }: Delivery): string {
  const never = "Replies to someone’s own message are never delayed.";
  return data
    ? `Quiet hours are on, from ${hour(data.startHour)} to ${hour(data.endHour)} (${workspaceTimeZone(timezone)}): sequences, broadcasts and reminders hold their messages then, and send them at ${hour(data.endHour)}. ${never}`
    : "Quiet hours are off, so automated messages go out at any hour.";
}

const getWorkspaceSettings = defineTool({
  name: "get_workspace_settings",
  title: "Workspace settings",
  description: "The workspace's name, its time zone and its quiet hours. Quiet hours, daily limits and the days in the insights follow the time zone. timeZoneChosen is false while nobody has picked one, and India's applies. Closing the workspace is only in the app, under Settings, General, and making keys for Claude under Settings, Claude.",
  access: "read",
  input: {},
  async run(_input, context) {
    const [name, delivery] = await Promise.all([readName(context), readDelivery(context.call)]);
    return fromRoute(delivery, (body) => ({ name, ...shownDelivery(body as Delivery), message: quietHoursSentence(body as Delivery) }));
  },
});

const renameWorkspace = defineTool({
  name: "rename_workspace",
  title: "Rename the workspace",
  description: "Changes what the team sees as the workspace's name in the app and on invitations. People who write to the connected accounts never see it. The answer gives the earlier name. For owners and admins.",
  access: "write",
  destructive: true,
  input: { name: z.string().min(1).describe(`The new name, with letters or numbers, up to ${WORKSPACE_NAME_MAX} characters.`) },
  async run({ name }, context) {
    const earlier = await readName(context);
    const result = await context.call(nameRoute.PATCH, { method: "PATCH", route: "/api/workspace/name", body: { name } });
    return fromRoute(inWords(result, { invalid_name: `Use a name with letters or numbers, up to ${WORKSPACE_NAME_MAX} characters.` }), (body) => ({ done: true, name: (body.data as { name: string }).name, earlier: { name: earlier } }));
  },
});

const HOUR = z.int().min(0).max(23);

const updateDeliverySettings = defineTool({
  name: "update_delivery_settings",
  title: "Change quiet hours or the time zone",
  description: "Sets the hours in which sequences, broadcasts and reminders hold their messages, switches them off, or changes the workspace's time zone. What you leave out stays as it is. Replies to someone's own message are never held back. The answer gives the earlier settings. For owners and admins.",
  access: "write",
  destructive: true,
  input: {
    quietHours: z.strictObject({
      startHour: HOUR.describe("The full hour they begin, 0 to 23: 22 for 10 pm."),
      endHour: HOUR.describe("The full hour they end, 0 to 23: 8 for 8 am. It can be on the next day."),
    }).nullable().optional().describe("The hours, in the workspace's time zone; null switches quiet hours off. Left out, they stay as they are."),
    timeZone: z.string().min(1).max(64).optional().describe("The IANA name, such as Asia/Kolkata or Europe/London. Left out, it stays as it is. Quiet hours keep their hours and follow the new clock, and so do daily limits and the days in the insights."),
  },
  async run({ quietHours, timeZone }, { call }) {
    if (quietHours === undefined && timeZone === undefined) return refuse("nothing_to_change", "Say what to change: quietHours, timeZone, or both.");
    const before = await readDelivery(call);
    if (!before.ok) return fromRoute(before);
    const earlier = before.body as Delivery;
    const hours = quietHours === undefined ? earlier.data : quietHours;
    // Both go together, as from the page: for the route, a time zone alone means quiet hours are off.
    const timezone = timeZone ?? workspaceTimeZone(earlier.timezone);
    const result = await call(messagingRoute.PATCH, {
      method: "PATCH", route: "/api/workspace/messaging",
      body: { ...(hours ? { startHour: hours.startHour, endHour: hours.endHour } : {}), timezone },
    });
    return fromRoute(inWords(result, {
      "Invalid timezone": "Linkar does not know this time zone. Use its IANA name, such as Asia/Kolkata or Europe/London.",
      "Start and end hours cannot be identical": "Quiet hours cannot start and end at the same hour. Use null to switch them off.",
    }), (body) => {
      const now = body as Delivery;
      const guessed = timeZone === undefined && earlier.timezone === null;
      return {
        done: true,
        ...shownDelivery(now),
        message: `${quietHoursSentence(now)}${guessed ? ` Nobody had chosen a time zone for this workspace yet, so it is ${timezone} now. Ask the user whether that is their clock.` : ""}`,
        earlier: shownDelivery(earlier),
      };
    });
  },
});

export const DELIVERY_AND_NAME_TOOLS = [getWorkspaceSettings, renameWorkspace, updateDeliverySettings];
