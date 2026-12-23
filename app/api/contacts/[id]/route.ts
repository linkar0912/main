import { NextResponse } from "next/server";
import { getValidatedSession } from "@/src/lib/auth/session";
import { getServerEnv } from "@/src/lib/env";
import { MetaClient } from "@/src/lib/meta/client";
import { instagramIdentityKey, resolveInstagramUsernames } from "@/src/lib/meta/username-resolver";
import { getRepository } from "@/src/lib/repository-provider";
import { describeContactPause } from "@/src/lib/automation/contact-pause";
import { cutText } from "@/src/lib/automation/cut-text";
import { contactAnswers, loadCaptureQuestions } from "@/src/lib/contact-answers";
import { tellNewOwner } from "@/src/lib/contact-assignment";
import { baseStillHolds, manualTags, MAX_MANUAL_CONTACT_TAGS, readContactBase, type ContactProfilePatch } from "@/src/lib/contact-changes";
import { LEAD_STATUSES, type LeadStatus } from "@/src/lib/repository";
import { readJson } from "@/src/lib/security/request-body";

export const runtime = "nodejs";

const TAG_PATTERN = /^[a-z0-9_-]{1,24}$/;
const MAX_TIMELINE_ENTRIES = 50;
const MAX_NOTES_LENGTH = 4_000;
const MAX_ASSIGNEE_LENGTH = 64;
/** Labels one request may carry: a contact's own 20, its automatic ones and some duplicates. */
const MAX_TAGS_SENT = 60;

function isLeadStatus(value: unknown): value is LeadStatus {
  return typeof value === "string" && (LEAD_STATUSES as readonly string[]).includes(value);
}

// GET /api/contacts/[id] - one contact with their interaction timeline.
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await context.params;

  const repository = getRepository();
  const contact = await repository.getContactById(session.workspaceId, id);
  if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });

  // The Contacts table already shows the handle, so it asks to skip the
  // lookup (a possible Meta call).
  const skipProfile = new URL(request.url).searchParams.get("profile") === "0";
  const [timeline, questions, pausedParticipant] = await Promise.all([
    repository.getContactTimeline(session.workspaceId, id, MAX_TIMELINE_ENTRIES),
    loadCaptureQuestions(repository, session.workspaceId, [contact]),
    repository.findPausedParticipant(session.workspaceId, contact.instagramAccountId, contact.igScopedUserId),
  ]);
  const pause = describeContactPause(contact, pausedParticipant, Date.now());
  const env = getServerEnv();
  const connections = env.metaTokenEncryptionKey && !skipProfile
    ? await repository.listConnections(session.workspaceId)
    : [];
  const usernames = await resolveInstagramUsernames({
    identities: [contact],
    // Handles from events are already stored on the contact.
    events: [],
    connections,
    ...(env.metaTokenEncryptionKey && !skipProfile ? {
      client: new MetaClient({ apiVersion: env.metaApiVersion }),
      tokenEncryptionKey: env.metaTokenEncryptionKey,
      remember: (entries) => repository.rememberContactUsernames(session.workspaceId, entries),
    } : {}),
  });
  return NextResponse.json({
    data: {
      contact: {
        id: contact.id,
        instagramUsername: usernames.get(instagramIdentityKey(contact)),
        instagramAccountId: contact.instagramAccountId,
        igScopedUserId: contact.igScopedUserId,
        email: contact.email,
        state: contact.state,
        tags: contact.tags,
        score: contact.score,
        leadStatus: contact.leadStatus,
        assigneeUserId: contact.assigneeUserId,
        notes: contact.notes,
        answers: contactAnswers(contact, questions),
        sourceAutomationId: contact.sourceAutomationId,
        suppressedAt: contact.suppressedAt,
        lastSeenAt: contact.lastSeenAt,
        createdAt: contact.createdAt,
        automationsPaused: Boolean(pause),
        ...(pause ? { pause } : {}),
      },
      timeline,
    },
  });
}

// PATCH /api/contacts/[id] - saves the fields it is given in one step; the rest
// stay as they are. `base` holds what those fields showed when the person began
// editing: if a teammate changed one meanwhile, nothing is saved and the answer
// (409) carries the current values. Labels merge instead: only the ones added
// or removed here change, and automatic labels ("email_captured", "opted_out",
// "clicked") are always preserved. `addNote` puts a line under the notes.
export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  const session = await getValidatedSession(request);
  if (!session) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await context.params;

  let body: unknown;
  try {
    body = await readJson(request);
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  }
  const payload = (body ?? {}) as {
    tags?: unknown;
    leadStatus?: unknown;
    assigneeUserId?: unknown;
    notes?: unknown;
    addNote?: unknown;
    sourceAutomationId?: unknown;
    base?: unknown;
  };
  const base = readContactBase(payload.base);

  // At least one updatable field must be present so we never silently no-op.
  if (
    payload.tags === undefined
    && payload.leadStatus === undefined
    && payload.assigneeUserId === undefined
    && payload.notes === undefined
    && payload.addNote === undefined
    && payload.sourceAutomationId === undefined
  ) {
    return NextResponse.json(
      { error: "Provide tags, leadStatus, assigneeUserId, notes, addNote, or sourceAutomationId." },
      { status: 400 },
    );
  }

  let tags: string[] | undefined;
  if (payload.tags !== undefined) {
    if (!Array.isArray(payload.tags)) {
      return NextResponse.json({ error: "tags must be an array of strings" }, { status: 400 });
    }
    tags = [];
    for (const tag of payload.tags.slice(0, MAX_TAGS_SENT)) {
      if (typeof tag !== "string" || !TAG_PATTERN.test(tag.trim().toLowerCase())) {
        return NextResponse.json(
          { error: `Tag "${String(tag)}" is invalid - use lowercase letters, numbers, dashes (max 24 chars).` },
          { status: 400 },
        );
      }
      tags.push(tag.trim().toLowerCase());
    }
    if (payload.tags.length > MAX_TAGS_SENT || manualTags(tags).length > MAX_MANUAL_CONTACT_TAGS) {
      return NextResponse.json({ error: `A contact can have up to ${MAX_MANUAL_CONTACT_TAGS} tags.` }, { status: 400 });
    }
  }

  let leadStatus: LeadStatus | undefined;
  if (payload.leadStatus !== undefined) {
    if (payload.leadStatus === null) {
      return NextResponse.json(
        { error: "leadStatus cannot be null - use a valid value or omit the field." },
        { status: 400 },
      );
    }
    if (!isLeadStatus(payload.leadStatus)) {
      return NextResponse.json(
        { error: `leadStatus must be one of: ${LEAD_STATUSES.join(", ")}` },
        { status: 400 },
      );
    }
    leadStatus = payload.leadStatus;
  }

  let assigneeUserId: string | null | undefined;
  if (payload.assigneeUserId !== undefined) {
    if (payload.assigneeUserId === null) {
      assigneeUserId = null;
    } else if (typeof payload.assigneeUserId !== "string") {
      return NextResponse.json({ error: "assigneeUserId must be a string or null." }, { status: 400 });
    } else {
      const trimmed = payload.assigneeUserId.trim();
      if (!trimmed) assigneeUserId = null;
      else if (trimmed.length > MAX_ASSIGNEE_LENGTH) {
        return NextResponse.json(
          { error: `assigneeUserId must be ${MAX_ASSIGNEE_LENGTH} characters or fewer.` },
          { status: 400 },
        );
      } else assigneeUserId = trimmed;
    }
  }

  let notes: string | null | undefined;
  if (payload.notes !== undefined) {
    if (payload.notes === null) {
      notes = null;
    } else if (typeof payload.notes !== "string") {
      return NextResponse.json({ error: "notes must be a string or null." }, { status: 400 });
    } else {
      const trimmed = payload.notes.trim();
      notes = trimmed ? cutText(trimmed, MAX_NOTES_LENGTH) : null;
    }
  }

  // One more line under the notes, whoever wrote those. Never cut, neither the
  // line nor what is there: `noteAdded` in the answer says whether it fitted.
  const addNote = typeof payload.addNote === "string" ? payload.addNote.trim() : undefined;
  if (payload.addNote !== undefined && (!addNote || addNote.length > MAX_NOTES_LENGTH)) {
    return NextResponse.json({ error: `addNote must be text of up to ${MAX_NOTES_LENGTH} characters.` }, { status: 400 });
  }

  let sourceAutomationId: string | null | undefined;
  if (payload.sourceAutomationId !== undefined) {
    if (payload.sourceAutomationId === null) {
      sourceAutomationId = null;
    } else if (typeof payload.sourceAutomationId !== "string" || !payload.sourceAutomationId.trim()) {
      return NextResponse.json(
        { error: "sourceAutomationId must be a non-empty string or null." },
        { status: 400 },
      );
    } else {
      sourceAutomationId = payload.sourceAutomationId.trim();
    }
  }

  const repository = getRepository();
  const contact = await repository.getContactById(session.workspaceId, id);
  if (!contact) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  // An owner who has left the team may stay as they are, but nobody new can be
  // somebody from outside it.
  const members = assigneeUserId && assigneeUserId !== contact.assigneeUserId ? await repository.listMembers(session.workspaceId) : [];
  if (assigneeUserId && assigneeUserId !== contact.assigneeUserId && !members.some((member) => member.userId === assigneeUserId)) {
    return NextResponse.json({ error: "Assignee is not a workspace member" }, { status: 400 });
  }
  // The source is shown as a link and drives sequence enrollment; it must be
  // an automation of this workspace, never an arbitrary or foreign id.
  if (sourceAutomationId && !await repository.getAutomation(session.workspaceId, sourceAutomationId)) {
    return NextResponse.json({ error: "Source automation not found" }, { status: 400 });
  }

  const patch: ContactProfilePatch = {
    ...(leadStatus !== undefined ? { leadStatus } : {}),
    ...(assigneeUserId !== undefined ? { assigneeUserId } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(addNote ? { appendNote: addNote } : {}),
    ...(sourceAutomationId !== undefined ? { sourceAutomationId } : {}),
    ...(tags !== undefined ? {
      tags: base.tags
        ? { add: tags.filter((tag) => !base.tags!.includes(tag)), remove: base.tags.filter((tag) => !tags.includes(tag)) }
        : { replace: tags },
    } : {}),
  };
  const saved = await repository.updateContactProfile(session.workspaceId, id, patch, base);
  const profile = saved ?? await repository.getContactById(session.workspaceId, id);
  if (!profile) return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  if (saved && saved.assigneeUserId !== contact.assigneeUserId) {
    await tellNewOwner(repository, { contact: saved, by: { userId: session.userId, email: session.email }, members, at: new Date() });
  }

  const data = {
    id: profile.id,
    tags: profile.tags,
    score: profile.score,
    leadStatus: profile.leadStatus,
    assigneeUserId: profile.assigneeUserId,
    notes: profile.notes,
    sourceAutomationId: profile.sourceAutomationId,
  };
  if (!saved) {
    return NextResponse.json({
      error: "Not saved: someone changed this contact while you had it open.",
      changed: (["leadStatus", "assigneeUserId", "notes"] as const).filter((field) =>
        patch[field] !== undefined && !baseStillHolds(profile, { [field]: patch[field] }, base)),
      data,
    }, { status: 409 });
  }
  return NextResponse.json({ data: { ...data, ...(addNote ? { noteAdded: Boolean(saved.notes?.endsWith(addNote)) } : {}) } });
}
