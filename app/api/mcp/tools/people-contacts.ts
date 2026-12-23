import { z } from "zod";

import * as contactRoute from "@/app/api/contacts/[id]/route";
import * as exportRoute from "@/app/api/contacts/export/route";
import * as contactsRoute from "@/app/api/contacts/route";
import * as conversationRoute from "@/app/api/inbox/[contactId]/route";
import { MAX_CONTACT_NOTES_LENGTH } from "@/src/lib/contact-changes";

import { answer, defineTool, fromRoute, isRecord, refuse, type Fields } from "../tool";
import { firstContacts } from "./people-csv";
import { assignToField, contactIdField, cursorField, dataOf, findTeammate, lower, nameOfThese, pauseRow, recordsOf, replyRow, STAGES, withoutEmpty, type NameOf } from "./people-shared";

const CONTACT = "/api/contacts/[id]";

/** Who a contact is, the same in the list and on their own. */
function contactRow(contact: Fields, nameOf: NameOf): Fields {
  return withoutEmpty({
    contactId: contact.id,
    username: contact.instagramUsername,
    email: contact.email,
    stage: lower(contact.leadStatus),
    tags: contact.tags,
    score: contact.score,
    owner: nameOf(contact.assigneeUserId),
    automationId: contact.sourceAutomationId,
    optedOutAt: contact.suppressedAt,
    firstSeenAt: contact.createdAt,
    lastSeenAt: contact.lastSeenAt,
  });
}

/** Which contacts, the same for the list and the export. */
const WHICH = {
  search: z.string().trim().max(100).optional().describe("Part of a username, an email address, a tag, or the email address of the teammate who owns them."),
  stage: z.enum(STAGES).optional().describe("Only people in this stage."),
  tag: z.string().trim().min(1).max(64).optional().describe("Only people with exactly this tag."),
  optedOut: z.boolean().optional().describe("true: only people who asked for no more automatic messages. false: only the others."),
  hasEmail: z.boolean().optional().describe("true: only people whose email address is known. false: only the others."),
  automationId: z.string().trim().min(1).max(128).optional().describe("Only people whose email address this automation collected, or who are marked as coming from it. From list_automations."),
  lastSeenFrom: z.string().optional().describe("Only people last seen at this time or later, with a time zone, such as 2026-12-01T00:00:00+05:30."),
  lastSeenBefore: z.string().optional().describe("Only people last seen before this time."),
  firstSeenFrom: z.string().optional().describe("Only people first seen at this time or later."),
  firstSeenBefore: z.string().optional().describe("Only people first seen before this time."),
};

type Which = z.infer<z.ZodObject<typeof WHICH>>;
const whichQuery = ({ search, stage, ...filters }: Which) => ({ q: search, leadStatus: stage?.toUpperCase(), ...filters });

const listContacts = defineTool({
  name: "list_contacts",
  title: "Contacts",
  description: "The people this workspace knows from Instagram, the last seen first, and how many of them are in each stage. All filters given have to hold; to only count, set limit to 1. For each person: email address, stage, tags, score, the teammate who owns them, when they opted out, first and last seen. get_contact gives everything about one person.",
  access: "read",
  openWorld: true,
  input: {
    ...WHICH,
    limit: z.number().int().min(1).max(100).optional().describe("How many at a time, 25 unless given."),
    cursor: cursorField,
  },
  async run({ limit = 25, cursor, ...which }, context) {
    const result = await context.call(contactsRoute.GET, { method: "GET", route: "/api/contacts", query: { scope: "all", ...whichQuery(which), limit, cursor, enrich: 1 } });
    if (!result.ok) return fromRoute(result);
    const { contacts, counts, count, nextCursor } = dataOf(result);
    const rows = recordsOf(contacts);
    const nameOf = await nameOfThese(rows.map((contact) => contact.assigneeUserId), context);
    const perStage = Object.fromEntries(Object.entries(isRecord(counts) ? counts : {}).map(([stage, people]) => [stage.toLowerCase(), people]));
    const accounts = new Set(rows.map((contact) => contact.instagramAccountId));
    return answer({
      total: which.stage ? perStage[which.stage] : count,
      perStage,
      ...(accounts.size === 1 ? { instagramAccountId: [...accounts][0] } : {}),
      contacts: rows.map((contact) => ({ ...contactRow(contact, nameOf), ...(accounts.size > 1 ? { instagramAccountId: contact.instagramAccountId } : {}) })),
      ...(nextCursor ? { cursor: nextCursor } : {}),
    });
  },
});

const HISTORY = 20;

const getContact = defineTool({
  name: "get_contact",
  title: "One contact",
  description: "Everything about one person: email address, stage, tags, score, the teammate who owns them, notes, what they answered in forms, whether a reply can go out now, whether automations are paused for them, and what happened with them last. read_conversation has the messages.",
  access: "read",
  openWorld: true,
  input: { contactId: contactIdField },
  async run({ contactId }, context) {
    const [result, conversation] = await Promise.all([
      context.call(contactRoute.GET, { method: "GET", route: CONTACT, params: { id: contactId } }),
      context.call(conversationRoute.GET, { method: "GET", route: "/api/inbox/[contactId]", params: { contactId }, query: { limit: 1 } }),
    ]);
    if (!result.ok) return fromRoute(result);
    const { contact, timeline } = dataOf(result);
    const person = isRecord(contact) ? contact : {};
    const row = dataOf(conversation).contact;
    const pause = isRecord(person.pause) ? person.pause : undefined;
    const nameOf = await nameOfThese([person.assigneeUserId, pause?.byUserId], context);
    const history = recordsOf(timeline);
    return answer(withoutEmpty({
      ...contactRow(person, nameOf),
      instagramAccountId: person.instagramAccountId,
      ...(isRecord(row) ? replyRow(row) : {}),
      automationsPaused: pauseRow(pause, nameOf),
      notes: person.notes,
      answers: recordsOf(person.answers).map(withoutEmpty),
      history: history.slice(0, HISTORY).map(({ at, label, detail }) => withoutEmpty({ at, what: label, detail })),
      ...(history.length > HISTORY ? { olderHistoryLeftOut: history.length - HISTORY } : {}),
    }));
  },
});

const tagsField = z.array(z.string().trim().min(1).max(24)).min(1).max(20).optional();

const updateContact = defineTool({
  name: "update_contact",
  title: "Change a contact",
  description: "Changes what the team keeps about a person: the stage, tags, the teammate who owns them, the notes. The person notices nothing. Fields you leave out stay as they are. To write something down use addNote; notes replaces all of them, and the answer then holds the old ones.",
  access: "write",
  destructive: true,
  input: {
    contactId: contactIdField,
    stage: z.enum(STAGES).optional().describe("The new stage."),
    addTags: tagsField.describe("Tags to add: small letters, numbers, - and _, at most 24 characters each. The others stay. A contact has room for 20."),
    removeTags: tagsField.describe("Tags to take away. email_captured, clicked and opted_out are set by Linkar and stay."),
    assignTo: assignToField,
    addNote: z.string().trim().min(1).max(MAX_CONTACT_NOTES_LENGTH).optional().describe("One more line under the notes. What is there stays."),
    notes: z.string().trim().max(MAX_CONTACT_NOTES_LENGTH).nullable().optional().describe("New notes in place of all the old ones, only when the user wants those gone. null empties them."),
  },
  async run({ contactId, stage, addTags = [], removeTags = [], assignTo, addNote, notes }, context) {
    const added = [...new Set(addTags.map((tag) => tag.toLowerCase()))];
    const removed = [...new Set(removeTags.map((tag) => tag.toLowerCase()))];
    const both = added.filter((tag) => removed.includes(tag));
    if (both.length) return refuse("same_tag_twice", "The same tag is in addTags and in removeTags. Nothing was changed.", { tags: both });
    if (!stage && !added.length && !removed.length && assignTo === undefined && !addNote && notes === undefined) return refuse("nothing_to_change", "Say what to change: stage, addTags, removeTags, assignTo, addNote or notes.");
    const teammate = assignTo === undefined ? undefined : await findTeammate(assignTo, context);
    if (teammate && "refusal" in teammate) return teammate.refusal;

    // Notes are only replaced as they were read here, and the old ones are given back.
    let oldNotes: string | null = null;
    if (notes !== undefined) {
      const now = await context.call(contactRoute.GET, { method: "GET", route: CONTACT, params: { id: contactId }, query: { profile: 0 } });
      if (!now.ok) return fromRoute(now);
      const { contact } = dataOf(now);
      oldNotes = isRecord(contact) && typeof contact.notes === "string" ? contact.notes : null;
    }
    const result = await context.call(contactRoute.PATCH, {
      method: "PATCH", route: CONTACT, params: { id: contactId },
      body: {
        ...(stage ? { leadStatus: stage.toUpperCase() } : {}),
        // Added is what `base` does not have, removed what only `base` has.
        ...(added.length || removed.length ? { tags: added } : {}),
        ...(teammate ? { assigneeUserId: teammate.userId } : {}),
        ...(addNote ? { addNote } : {}),
        ...(notes === undefined ? {} : { notes }),
        base: { ...(added.length || removed.length ? { tags: removed } : {}), ...(notes === undefined ? {} : { notes: oldNotes }) },
      },
    });
    if (result.status === 409) return refuse("changed_meanwhile", "Nothing was changed: somebody else changed the notes of this contact at the same moment. Read them with get_contact first.");
    if (!result.ok) return fromRoute(result);

    const saved = dataOf(result);
    const tags = Array.isArray(saved.tags) ? saved.tags : [];
    const left = added.filter((tag) => !tags.includes(tag));
    const stayed = removed.filter((tag) => tags.includes(tag));
    const problems = [
      ...(left.length ? ["This contact has no room for more tags, so those in tagsLeftOut were not added."] : []),
      ...(stayed.length ? ["Linkar sets the tags in tagsThatStay itself, so they cannot be taken away."] : []),
      ...(addNote && !saved.noteAdded ? [`The notes are full (${MAX_CONTACT_NOTES_LENGTH.toLocaleString("en-US")} characters), so the new line was not added.`] : []),
    ];
    return answer({
      ...(problems.length ? { message: problems.join(" ") } : {}),
      contactId,
      changed: {
        ...(stage ? { stage: lower(saved.leadStatus) } : {}),
        ...(added.length || removed.length ? { tags } : {}),
        ...(teammate ? { owner: (await nameOfThese([saved.assigneeUserId], context))(saved.assigneeUserId) ?? null } : {}),
        ...(notes === undefined ? {} : { notes: saved.notes ?? null }),
        ...(addNote ? { noteAdded: saved.noteAdded === true } : {}),
      },
      ...(left.length ? { tagsLeftOut: left } : {}),
      ...(stayed.length ? { tagsThatStay: stayed } : {}),
      ...(oldNotes ? { before: { notes: oldNotes } } : {}),
    });
  },
});

const exportContacts = defineTool({
  name: "export_contacts",
  title: "Export contacts",
  description: "Contacts as a CSV with every column, the answers from forms included, the last seen first. A long file comes in parts: each part says how to ask for the next. Somebody who writes meanwhile moves to the top, so a later part does not have them. For looking somebody up or counting, list_contacts is quicker. Owners and admins only, on a plan with exports, at most 20 times in 10 minutes.",
  access: "read",
  input: WHICH,
  async run(which, { call }) {
    const result = await call(exportRoute.GET, { method: "GET", route: "/api/contacts/export", query: whichQuery(which) });
    // This one refusal is plain text.
    if (!result.ok) return fromRoute(typeof result.body === "string" ? { ...result, body: { error: "too_many_exports", message: result.body } } : result);
    const part = firstContacts(String(result.body), Boolean(result.cut));
    const shown = fromRoute({ ok: true, status: 200, body: part.csv });
    const more = part.continueBefore
      ? `There are more: for the next part call again with the same input and lastSeenBefore ${part.continueBefore}.`
      : "There are more, all last seen at the same moment. Narrow it down with a tag, a stage or a search, or tell the user to get the whole file in Linkar: Contacts, Export CSV.";
    const note = `${part.count === 1 ? "1 contact" : `${part.count} contacts`}. ${part.more ? more : "Nobody comes after these."}`;
    return { ...shown, content: [...shown.content, { type: "text", text: `[${note}]` }] };
  },
});

export const CONTACT_TOOLS = [listContacts, getContact, updateContact, exportContacts];
