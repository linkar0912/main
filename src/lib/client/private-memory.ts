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

/** One value per person (contact id), readable from anywhere in the app. */
export function createPrivateMemory<Value>(empty: Value) {
  let values: ReadonlyMap<string, Value> = new Map();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  function replace(next: ReadonlyMap<string, Value>) {
    values = next;
    for (const listener of listeners) listener();
  }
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
