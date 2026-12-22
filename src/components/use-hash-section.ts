"use client";

import { useEffect, useRef } from "react";

/** The part of the page its address names ("#tracked-links"), when it is there. */
export function hashSection(): HTMLElement | null {
  return document.getElementById(window.location.hash.slice(1));
}

/**
 * Keeps a page at the section its address names while what is above that
 * section loads and pushes it down. Not once the person has moved by then.
 */
export function useHashSection(loaded: boolean) {
  const moved = useRef(false);

  useEffect(() => {
    const events = ["wheel", "touchmove", "pointerdown", "keydown"];
    const onMove = () => { moved.current = true; };
    for (const name of events) window.addEventListener(name, onMove, { passive: true });
    return () => { for (const name of events) window.removeEventListener(name, onMove); };
  }, []);

  useEffect(() => {
    if (loaded && !moved.current) hashSection()?.scrollIntoView?.({ behavior: "instant", block: "start" });
  }, [loaded]);
}
