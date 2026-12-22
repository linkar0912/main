"use client";

import { useEffect, useRef } from "react";
import { claimSteps, noteEntry } from "../unsaved-changes";

/**
 * What the builder writes into a history entry: which open form it belongs
 * to, how far along the row of entries it is, and the step it stands for.
 */
type StepMark = { form: string; at: number; step: number };

const MARK = "linkarStep";
/** Forms saved in this tab, whose entries still carry the address of a blank one. */
const SAVED_FORMS = "linkar.builder.saved";

function readMark(state: unknown): StepMark | null {
  const mark = state && typeof state === "object" ? (state as Record<string, unknown>)[MARK] : null;
  return mark && typeof mark === "object" ? (mark as StepMark) : null;
}

function withMark(mark: StepMark) {
  return { ...(window.history.state as Record<string, unknown> | null), [MARK]: mark };
}

function savedForms(): string[] {
  try {
    return JSON.parse(window.sessionStorage.getItem(SAVED_FORMS) ?? "[]") as string[];
  } catch {
    return [];
  }
}

/** True on the first steps of an automation that was made here and has its own page since: a blank form is all that is left of them. */
export function isSavedForm(): boolean {
  const form = typeof window === "undefined" ? undefined : readMark(window.history.state)?.form;
  return form !== undefined && savedForms().includes(form);
}

/**
 * After the first save of a new automation, points the address bar at its edit
 * route, so a reload opens the saved automation instead of a blank builder
 * that would create it again. Next leaves the open builder alone: it only
 * takes over entries it marked itself (__NA), and loads any other in full
 * when someone comes back to it.
 */
export function adoptEditUrl(id: string) {
  if (typeof window === "undefined") return;
  if (!window.location.pathname.startsWith("/automations/new")) return;
  const form = readMark(window.history.state)?.form;
  if (form) {
    try {
      window.sessionStorage.setItem(SAVED_FORMS, JSON.stringify([...new Set([...savedForms(), form])].slice(-20)));
    } catch {
      // Private browsing: going far back may show a blank form once.
    }
  }
  window.history.replaceState({ ...window.history.state, __NA: undefined, _N: true }, "", `/automations/${encodeURIComponent(id)}/edit`);
  noteEntry();
}

/**
 * Makes the browser's Back button go one step back inside the builder. Every
 * step forward adds a history entry, in the click that made it (browsers skip
 * entries a page adds by itself); Back then shows the step before, and leaves
 * the builder only from the first one.
 */
export function useStepHistory(step: number, goToStep: (step: number) => void, savedId?: string) {
  const latest = useRef({ step, goToStep, savedId });
  useEffect(() => {
    latest.current = { step, goToStep, savedId };
  });
  const mark = useRef<StepMark | null>(null);

  useEffect(() => {
    const page = window.location.pathname + window.location.search;
    const earlier = readMark(window.history.state);
    // Nothing to show there, so go on past it.
    const passing = earlier && !latest.current.savedId && isSavedForm();
    const form = passing ? earlier.form : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    mark.current = { form, at: earlier?.at ?? 0, step: latest.current.step };
    window.history.replaceState(withMark(mark.current), "");
    const release = claimSteps((state) => {
      const own = mark.current;
      const found = readMark(state);
      if (!own || !found) return false;
      // Left behind by an earlier visit to this same page: nothing to show.
      const leftover = found.form !== own.form;
      if (leftover && window.location.pathname + window.location.search !== page) return false;
      const back = found.at < own.at;
      const current = latest.current.step;
      mark.current = leftover ? { form: own.form, at: found.at, step: current } : found;
      if (leftover) window.history.replaceState(withMark(mark.current), "");
      if (latest.current.savedId) adoptEditUrl(latest.current.savedId);
      if (leftover || (back && found.step >= current)) {
        if (back) window.history.back();
      } else if (found.step !== current) {
        latest.current.goToStep(found.step);
      }
      return true;
    });
    if (passing) window.history.back();
    return release;
  }, []);

  useEffect(() => {
    const own = mark.current;
    if (!own || step <= own.step) return;
    // Next drops the mark when it refreshes the page.
    window.history.replaceState(withMark(own), "");
    mark.current = { form: own.form, at: own.at + 1, step };
    window.history.pushState(withMark(mark.current), "");
    noteEntry();
  }, [step]);
}
