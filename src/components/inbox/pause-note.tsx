"use client";

import type { ContactPause } from "@/src/lib/automation/contact-pause";
import { formatDateParts, formatTime } from "@/src/lib/format-date";
import type { TeamMember } from "@/src/lib/client/team-members";
import { useAccountIdentity } from "../app-shell";
import { RelativeTime } from "../ui/relative-time";

function pauseEnd(value: string): string {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString()
    ? formatTime(date)
    : formatDateParts(date, { weekday: "short", hour: "numeric", minute: "2-digit" });
}

/** Why automations are silent for someone: until when, who did it, when and why. */
export function PauseNote({ pause, name, members, membersLoaded }: {
  pause: ContactPause;
  name: string;
  members: Pick<TeamMember, "userId" | "email">[];
  /** False while the team is still on its way, so nobody is called a former teammate by mistake. */
  membersLoaded: boolean;
}) {
  const { email } = useAccountIdentity();
  const owner = members.find((member) => member.userId === pause.byUserId)?.email;
  const by = owner ? (owner === email ? "You" : owner) : pause.byUserId && membersLoaded ? "Someone who has left your team" : "Someone on your team";
  const since = pause.since ? <> <RelativeTime value={pause.since} inline /></> : null;
  return <span>
    Automations are paused for {name} until {pause.until ? pauseEnd(pause.until) : "someone resumes them"}.{" "}
    {pause.kind === "handoff"
      ? <>{by} handed this chat over{since}{pause.reason ? `: ${pause.reason}` : "."}</>
      : <>{by} replied by hand{since}.</>}
  </span>;
}
