"use client";

import { useSyncExternalStore } from "react";

/**
 * What people typed and have not sent or saved yet. It lives in this tab's
 * memory only, never in browser storage: it survives moving around the app,
 * and is gone after signing out, or when somebody else signs in on this tab.
 */
const forgetters = new Set<() => void>();
let account: string | undefined;

/** Registers something else to clear at the same moment. */
export function onForget(forget: () => void): void {
  forgetters.add(forget);
}

export function forgetPrivateMemory(): void {
  account = undefined;
  for (const forget of forgetters) forget();
}

/** The app calls this with the signed-in address whenever it learns it. */
export function keepPrivateMemoryFor(email: string): void {
  if (!email || email === account) return;
  if (account) forgetPrivateMemory();
  account = email;
}

/** Whether each memory holds something that a reload would lose. */
const unsaved = new Set<() => boolean>();
let asking = false;
const askingListeners = new Set<() => void>();

function askBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  // Older browsers only ask when returnValue is set.
  event.returnValue = "";
}

function askWhileUnsaved(): void {
  const wanted = [...unsaved].some((holds) => holds());
  if (wanted === asking) return;
  asking = wanted;
  if (wanted) window.addEventListener("beforeunload", askBeforeUnload);
  else window.removeEventListener("beforeunload", askBeforeUnload);
  for (const listener of askingListeners) listener();
}

/** Whether a reload would lose something that was typed, on whatever page. */
export function useHasUnsentWork(): boolean {
  return useSyncExternalStore((listener) => {
    askingListeners.add(listener);
    return () => { askingListeners.delete(listener); };
  }, () => asking, () => false);
}

/**
 * One value per person (contact id), readable from anywhere in the app. While
 * any of them is work that is not saved yet, the browser asks before it
 * reloads or closes the tab.
 */
export function createPrivateMemory<Value>(empty: Value, isUnsaved: (value: Value) => boolean = () => true) {
  let values: ReadonlyMap<string, Value> = new Map();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  function replace(next: ReadonlyMap<string, Value>) {
    values = next;
    askWhileUnsaved();
    for (const listener of listeners) listener();
  }
  unsaved.add(() => [...values.values()].some(isUnsaved));
  onForget(() => replace(new Map()));

  const none: ReadonlyMap<string, Value> = new Map();
  return {
    get: (id: string): Value => values.get(id) ?? empty,
    /** Returning `empty` forgets the entry. */
    change(id: string, update: (current: Value) => Value): void {
      const current = values.get(id) ?? empty;
      const updated = update(current);
      if (updated === current) return;
      const next = new Map(values);
      if (updated === empty) next.delete(id);
      else next.set(id, updated);
      replace(next);
    },
    use: (id: string): Value => useSyncExternalStore(subscribe, () => values.get(id) ?? empty, () => empty),
    useAll: (): ReadonlyMap<string, Value> => useSyncExternalStore(subscribe, () => values, () => none),
  };
}
