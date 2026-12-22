"use client";

import { createPrivateMemory } from "./private-memory";

/** What people can type or pick in the contact window, as its form shows it. */
export type ContactField = "leadStatus" | "assigneeUserId" | "notes" | "tags" | "handoffReason";

/** Changes nobody saved yet, each with what the field held when the person began. */
export type ContactEdits = { [Field in ContactField]?: { value: string; base: string } };

const NO_EDITS: ContactEdits = {};

/** Kept while the tab is open: closing the window, or Back on a phone, loses nothing. */
export const contactEdits = createPrivateMemory<ContactEdits>(NO_EDITS);

export function parseTags(value: string): string[] {
  return value.split(",").map((tag) => tag.trim().toLowerCase().replace(/\s+/g, "-")).filter(Boolean);
}

/** Whether two entries of a field would save the same thing. */
export function sameEntry(field: ContactField, a: string, b: string): boolean {
  return field === "tags" ? parseTags(a).join() === parseTags(b).join() : a.trim() === b.trim();
}

/** `edits` with one field changed; `undefined` drops it. */
export function withEntry(edits: ContactEdits, field: ContactField, entry: ContactEdits[ContactField]): ContactEdits {
  const next = { ...edits, [field]: entry };
  if (!entry) delete next[field];
  return Object.keys(next).length ? next : NO_EDITS;
}
