"use client";

import { useEffect, useState } from "react";
import { onForget } from "./private-memory";

export type TeamMember = { userId: string; email: string; role: string };

/** `loaded` is false until the list has really arrived, so nobody is called a former member before that. */
export type Team = { members: TeamMember[]; loaded: boolean };

const NOT_LOADED: Team = { members: [], loaded: false };
const FRESH_FOR_MS = 5 * 60_000;
const RETRY_AFTER_MS = 2_000;
const RETRY_AT_MOST_MS = 60_000;

// One request for the whole app: the Contacts table (owner names) and the
// contact window (owner picker) both need the list. Only a good answer is
// kept, and it is asked for again once it is a few minutes old.
let kept: { team: Team; at: number } | undefined;
let request: Promise<Team> | undefined;
/** After someone was removed: the next screen that needs the list asks again. */
export function forgetTeamMembers(): void {
  kept = undefined;
  request = undefined;
}
onForget(forgetTeamMembers);

function loadTeam(): Promise<Team> {
  if (kept && Date.now() - kept.at < FRESH_FOR_MS) return Promise.resolve(kept.team);
  if (request) return request;
  const started: Promise<Team> = fetch("/api/team/members").then(async (response) => {
    const payload = (await response.json().catch(() => ({}))) as { data?: TeamMember[] };
    if (!response.ok || !Array.isArray(payload.data)) throw new Error("Could not load the team");
    const team: Team = { members: payload.data, loaded: true };
    if (request === started) kept = { team, at: Date.now() };
    return team;
  }).finally(() => {
    if (request === started) request = undefined;
  });
  request = started;
  return started;
}

/** The people a contact can belong to. A refused or lost answer is asked for again until it arrives. */
export function useTeam(): Team {
  const [team, setTeam] = useState<Team>(() => kept?.team ?? NOT_LOADED);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    let wait = RETRY_AFTER_MS;
    const load = () => {
      void loadTeam().then((loaded) => {
        if (active) setTeam(loaded);
      }, () => {
        if (!active) return;
        timer = window.setTimeout(load, wait);
        wait = Math.min(wait * 2, RETRY_AT_MOST_MS);
      });
    };
    load();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);
  return team;
}
