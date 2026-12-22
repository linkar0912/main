"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { loadTeamMembers } from "@/src/lib/client/team-members";
import { planNeeded, refusalFor, refusalHelp, refusalReason, type Refusal } from "@/src/lib/entitlements/refusal";
import type { EntitlementCapability } from "@/src/lib/entitlements/types";
import { useAccountIdentity } from "./app-shell";
import { BILLING_HREF } from "./error-text";

/** Owners and admins. True until the role is known: the server has the last word. */
export function useCanManage(): boolean {
  return useAccountIdentity().role !== "MEMBER";
}

/** The plan's no, before any work is done; null when nothing is in the way or not known yet. */
export function usePlanRefusal(capability: EntitlementCapability, used?: number): Refusal | null {
  const { limits } = useAccountIdentity();
  return limits && refusalFor(limits, capability, used);
}

/** "Ask the workspace owner, name@example.com." */
function AskOwner({ to = "" }: { to?: string }) {
  const [email, setEmail] = useState("");
  useEffect(() => {
    let active = true;
    void loadTeamMembers().then((members) => {
      if (active) setEmail(members.find((member) => member.role === "OWNER")?.email ?? "");
    });
    return () => { active = false; };
  }, []);
  return <>Ask the workspace owner{email ? <>, <a href={`mailto:${email}`}>{email}</a>{to ? "," : ""}</> : null}{to}.</>;
}

/** Stands where a form would be that the plan has no room for: what it needs, and who can change that. */
export function PlanNotice({ refusal }: { refusal: Refusal }) {
  const { role } = useAccountIdentity();
  const { again, upgrade, bigger, makeRoom } = refusalHelp(refusal);
  const mayChangePlan = role === "OWNER" || role === "";
  const room = makeRoom && (upgrade ? `You can also ${makeRoom}.` : `${makeRoom.charAt(0).toUpperCase()}${makeRoom.slice(1)}.`);
  const help = [again, bigger && `${bigger}.`, room].filter(Boolean).join(" ");
  return (
    <div className="empty-state is-inline blocked-notice">
      <span className="empty-icon"><Lock size={20} aria-hidden /></span>
      <h3>{refusalReason(refusal).replace(/\.$/, "")}</h3>
      {help ? <p>{help}</p> : null}
      {!upgrade ? null : mayChangePlan
        ? <Link className="button button-primary button-small" href={BILLING_HREF}>See plans</Link>
        : <p><AskOwner to=" to change the plan" /></p>}
    </div>
  );
}

/** Stands where a button would be: the same words with a lock and the plan that has it, opening Billing. */
export function LockedAction({ refusal, className, iconSize = 14, children }: { refusal: Refusal; className: string; iconSize?: number; children: ReactNode }) {
  const plan = planNeeded(refusal);
  if (!plan) return null;
  return <Link className={className} href={BILLING_HREF}><Lock size={iconSize} aria-hidden /> {children} ({plan} plan)</Link>;
}

/** Stands where a form would be that only owners and admins may use ("send broadcasts"). */
export function RoleNotice({ action }: { action: string }) {
  return (
    <div className="empty-state is-inline blocked-notice">
      <span className="empty-icon"><Lock size={20} aria-hidden /></span>
      <h3>Only workspace owners and admins can {action}</h3>
      <p><AskOwner /></p>
    </div>
  );
}
