"use client";

import { useEffect, useSyncExternalStore } from "react";
import { beforeRouter } from "@/src/lib/client/before-router";

export const UNSAVED_AUTOMATION_MESSAGE = "You have unsaved changes to this automation. Leave without saving?";

/** What is unsaved right now, newest last. */
const unsaved: { message: string }[] = [];
const onChange = new Set<() => void>();

/** The history entry on screen, to put back when someone decides to stay. */
let here: { url: string; state: unknown } | null = null;

/** A form with steps of its own, for which Back is not a way out (automation-builder/step-history.ts). */
let ownSteps: ((state: unknown) => boolean) | null = null;

let watching = 0;
let stopWatching = () => {};

/** Nobody reads and answers a question this fast. */
const UNSEEN_MS = 50;

function ask(message: string): boolean {
  const asked = performance.now();
  if (window.confirm(message)) return true;
  // Some in-app browsers, and a tab whose dialogs were switched off, answer
  // "no" at once without showing anything. A question nobody sees must not
  // lock the page.
  return performance.now() - asked < UNSEEN_MS;
}

function hasUnsavedChanges(): boolean {
  return unsaved.length > 0;
}

function subscribe(listener: () => void): () => void {
  onChange.add(listener);
  return () => onChange.delete(listener);
}

export function useHasUnsavedChanges(): boolean {
  return useSyncExternalStore(subscribe, hasUnsavedChanges, () => false);
}

/**
 * Asks before unsaved work is thrown away; true when there is none, or when
 * the person says so. For everything links and the browser's own buttons do
 * not cover: code that calls router.push, closing a window, opening another
 * record in the same form.
 */
export function mayLeave(): boolean {
  const newest = unsaved.at(-1);
  return !newest || ask(newest.message);
}

/** True when `href` is the page that is already open: going there loses nothing. */
function isThisPage(href: string, page = window.location.href): boolean {
  const [to, from] = [new URL(href, page), new URL(page)];
  return to.origin === from.origin && to.pathname === from.pathname && to.search === from.search;
}

/** mayLeave() for a page to open with router.push. */
export function mayOpen(href: string): boolean {
  return isThisPage(href) || mayLeave();
}

export function noteEntry() {
  here = { url: window.location.href, state: window.history.state };
}

function isPlainLeftClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  // Legacy browsers only show the prompt when returnValue is set.
  event.returnValue = "";
}

function onClick(event: MouseEvent) {
  if (event.defaultPrevented || !isPlainLeftClick(event)) return;
  const anchor = (event.target as Element | null)?.closest?.("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return;
  if (anchor.target && anchor.target !== "_self") return;
  if (anchor.hasAttribute("download")) return;
  // Another site is a page load, which onBeforeUnload asks about.
  if (new URL(anchor.href, window.location.href).origin !== window.location.origin) return;
  if (mayOpen(anchor.href)) return;
  event.preventDefault();
  event.stopPropagation();
}

/**
 * Back and Forward have already moved the address bar when this runs, but not
 * the page: it comes before Next's own listener (before-router.ts), so
 * stopping the event keeps the page as it is.
 */
function onPopState(event: PopStateEvent) {
  if (ownSteps?.(event.state)) {
    event.stopImmediatePropagation();
    noteEntry();
    return;
  }
  const left = here;
  noteEntry();
  if (!left || isThisPage(left.url) || mayLeave()) return;
  event.stopImmediatePropagation();
  window.history.pushState(left.state, "", left.url);
  here = left;
}

function watchHistory(): () => void {
  noteEntry();
  if (watching === 0) stopWatching = beforeRouter(onPopState);
  watching += 1;
  return () => {
    watching -= 1;
    if (watching === 0) stopWatching();
  };
}

/** Hands Back and Forward to a form with steps; it answers whether the entry was one of its own. */
export function claimSteps(handle: (state: unknown) => boolean): () => void {
  ownSteps = handle;
  const unwatch = watchHistory();
  return () => {
    if (ownSteps === handle) ownSteps = null;
    unwatch();
  };
}

/**
 * Asks before unsaved edits are thrown away: by a link, Back or Forward, a
 * reload or closing the tab. Links in the app are next/link anchors that
 * navigate client-side, which beforeunload never sees; the click listener
 * runs in the capture phase on document, ahead of React's root listener, so
 * cancelling it stops next/link before it routes.
 */
export function useUnsavedChangesGuard(dirty: boolean, message: string) {
  useEffect(() => {
    if (!dirty) return;
    const entry = { message };
    if (unsaved.length === 0) {
      window.addEventListener("beforeunload", onBeforeUnload);
      document.addEventListener("click", onClick, true);
    }
    unsaved.push(entry);
    onChange.forEach((listener) => listener());
    const unwatch = watchHistory();
    return () => {
      unwatch();
      unsaved.splice(unsaved.indexOf(entry), 1);
      onChange.forEach((listener) => listener());
      if (unsaved.length > 0) return;
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty, message]);
}
