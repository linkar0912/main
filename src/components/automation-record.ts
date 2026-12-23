"use client";

import { createContext, useContext } from "react";
import type { AutomationRecord } from "@/src/lib/repository";

/**
 * The one copy of an automation that its header, Overview and editor share.
 * The header (AutomationDetailFrame) holds it; whoever gets a newer answer
 * from the server hands it over with `adopt`, so a new name, a switch or a
 * restored version never leaves one part of the page saying the opposite of
 * another.
 */
export type SharedAutomation = {
  /** Null while the first lookup is still out. */
  automation: AutomationRecord | null;
  adopt: (automation: AutomationRecord) => void;
  /** The last version restored on this page; `count` goes up with each one. */
  restored: { automation: AutomationRecord; count: number } | null;
  /** The editor saved it and switched it on: leave for the Overview, which says so. */
  showTurnedOn: (automation: AutomationRecord) => void;
};

export const SharedAutomationContext = createContext<SharedAutomation | null>(null);

/** Null outside an automation's own pages (the editor on its own, tests). */
export function useSharedAutomation(): SharedAutomation | null {
  return useContext(SharedAutomationContext);
}

// A new automation is switched on in /automations/new and lands on its own
// page, which mounts later: the news waits here for that one page load.
let justTurnedOn: string | null = null;

export function announceTurnedOn(automationId: string) {
  justTurnedOn = automationId;
}

export function wasJustTurnedOn(automationId: string): boolean {
  return justTurnedOn === automationId;
}

export function forgetTurnedOn() {
  justTurnedOn = null;
}
