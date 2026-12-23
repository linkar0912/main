"use client";

import { useSyncExternalStore } from "react";

import { formatDate, formatDateParts, formatDateTime } from "@/src/lib/format-date";

const subscribeNever = () => () => undefined;
const inBrowser = () => true;
const onServer = () => false;

/**
 * An exact time in the viewer's own time zone: "24 Dec 2026, 9:00 am". Only
 * the browser knows that zone. Until the page has started (the server's pass
 * and the hydration one) the place is kept free, so nobody reads a time that
 * is hours off.
 */
export function LocalTime({ value, dateOnly = false }: { value: string; dateOnly?: boolean }) {
  const started = useSyncExternalStore(subscribeNever, inBrowser, onServer);
  if (started) return <time dateTime={value}>{(dateOnly ? formatDate : formatDateTime)(value)}</time>;
  return (
    <time dateTime={value} style={{ visibility: "hidden" }}>
      {formatDateParts(value, { dateStyle: "medium", ...(dateOnly ? {} : { timeStyle: "short" }), timeZone: "UTC" })}
    </time>
  );
}
