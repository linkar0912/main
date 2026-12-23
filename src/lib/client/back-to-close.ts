"use client";

import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { beforeRouter } from "./before-router";

/**
 * On a phone, Back closes what covers the screen (an open conversation, the
 * contact window, the template picker) before it leaves the page.
 *
 * Every open layer has one history entry above the page's own, marked with its
 * depth and with the same address. Closing a layer with its own button takes
 * the entry away again, so Back never needs an extra press, and entries left
 * behind by a navigation are stepped over.
 */
const MARK = "linkarLayer";

type Layer = { close: () => void };
const open: Layer[] = [];
/** A history.back() of ours that has not arrived yet. */
let stepping: ReturnType<typeof setTimeout> | undefined;
let settling: ReturnType<typeof setTimeout> | undefined;
/** A navigation replaces the top entry; going back now would cancel it. */
let handedOver = false;
/** The address the current page should show instead of the link that led to it. */
let address: string | undefined;

/** The depth mark of the current entry; 0 on every entry that is not ours. */
function entryDepth(): number {
  const state: unknown = window.history.state;
  const depth = state && typeof state === "object" ? (state as Record<string, unknown>)[MARK] : 0;
  return typeof depth === "number" && depth > 0 ? depth : 0;
}

/** Brings the history in line with what is open: one entry more, or one step back. */
function settle(): void {
  settling = undefined;
  if (stepping) return;
  const depth = entryDepth();
  if (address !== undefined) {
    // Before a layer's entry goes on top: Back must find the page, not the link.
    if (new URL(address, window.location.href).pathname === window.location.pathname) {
      window.history.replaceState(depth ? { [MARK]: depth } : {}, "", address);
    }
    address = undefined;
  }
  if (handedOver) {
    if (depth > 0) return;
    handedOver = false;
  }
  if (depth > open.length) {
    // The answer is a popstate. Should a browser not send one, do not wait forever.
    stepping = setTimeout(() => { stepping = undefined; }, 1_000);
    window.history.back();
  } else if (depth < open.length) {
    // Without a URL, so nothing that follows the address reacts. Next.js adds
    // its own state to entries made this way.
    window.history.pushState({ [MARK]: depth + 1 }, "");
    settleSoon();
  }
}

/** After the current updates, so a window replaced by the next person's changes nothing. */
function settleSoon(): void {
  settling ??= setTimeout(settle, 0);
}

function onPopState(): void {
  if (stepping) {
    clearTimeout(stepping);
    stepping = undefined;
  } else {
    handedOver = false;
    for (const layer of open.splice(entryDepth()).reverse()) layer.close();
  }
  settleSoon();
}

// Before every other listener for Back, whichever screen adds one later: a form
// with steps or unsaved work must not take the press that closes a layer.
if (typeof window !== "undefined") beforeRouter(onPopState, { ahead: true });

/** While `active`, Back calls `close` instead of leaving the page. */
export function useBackToClose(active: boolean, close: () => void): void {
  const closeLayer = useEffectEvent(close);
  useEffect(() => {
    if (!active) return;
    const layer: Layer = { close: () => closeLayer() };
    open.push(layer);
    handedOver = false;
    settleSoon();
    return () => {
      const index = open.indexOf(layer);
      if (index >= 0) open.splice(index, 1);
      settleSoon();
    };
  }, [active]);
}

const NARROW = "(max-width: 900px)";

function subscribeNarrow(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** True where a conversation or a window covers the page behind it. */
export function useNarrowScreen(): boolean {
  return useSyncExternalStore(
    subscribeNarrow,
    () => typeof window.matchMedia === "function" && window.matchMedia(NARROW).matches,
    () => false,
  );
}

/**
 * For a link inside a layer that also closes it. The new page takes the place
 * of the layer's entry: Back from there shows the page the layer was opened on.
 */
export function navigateFromLayer(router: { push: (href: string) => void; replace: (href: string) => void }, href: string): void {
  if (entryDepth() > 0) {
    // The page that is open already: closing the layer is all there is to do.
    if (href === window.location.pathname + window.location.search) return;
    handedOver = true;
    router.replace(href);
  } else {
    router.push(href);
  }
}

/** Stands in for the router where an address needs a page load, such as another host or signing in at Meta. */
export const pageLoad = {
  push: (href: string) => window.location.assign(href),
  replace: (href: string) => window.location.replace(href),
};

/**
 * Changes the address of this page without a navigation. For links like
 * ?contact=<id> once they are followed: the same link works again, and Back
 * or Forward never opens that person a second time.
 */
export function replaceAddress(href: string): void {
  address = href;
  settleSoon();
}
