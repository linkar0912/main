import { Prisma } from "@prisma/client";
import {
  manualTags, MAX_CONTACT_NOTES_LENGTH, MAX_CONTACT_SCORE, MAX_CONTACT_TAGS, MAX_MANUAL_CONTACT_TAGS, trimmedNotes,
  type ContactProfileBase, type ContactProfilePatch, type ContactTagChange,
} from "./contact-changes";
import { AUTOMATIC_CONTACT_TAGS, LEAD_STATUS_SCORE_DELTA } from "./repository";

// Everything here is a piece of one UPDATE on "AutomationContact" that works
// from the row's own columns. Two changes at the same moment then queue up in
// the database and both count; reading first and writing later loses one.

const textArray = (values: readonly string[]) => Prisma.sql`CAST(${[...values]} AS text[])`;
const nowUtc = Prisma.sql`(NOW() AT TIME ZONE 'UTC')`;

/** Which contact: the unique key every webhook and reply carries. */
export function contactKeySql(workspaceId: string, instagramAccountId: string, igScopedUserId: string): Prisma.Sql {
  return Prisma.sql`"workspaceId" = ${workspaceId} AND "instagramAccountId" = ${instagramAccountId} AND "igScopedUserId" = ${igScopedUserId}`;
}

function tagsSql(change: ContactTagChange): Prisma.Sql {
  const automatic = textArray(AUTOMATIC_CONTACT_TAGS);
  const keptAutomatic = Prisma.sql`ARRAY(
    SELECT own."tag" FROM unnest("tags") WITH ORDINALITY AS own("tag", "place")
    WHERE own."tag" = ANY(${automatic}) ORDER BY own."place"
  )`;
  if ("replace" in change) {
    return Prisma.sql`${keptAutomatic} || ${textArray(manualTags(change.replace).slice(0, MAX_MANUAL_CONTACT_TAGS))}`;
  }
  return Prisma.sql`${keptAutomatic} || ARRAY(
    SELECT manual."tag" FROM (
      SELECT own."tag", own."place" FROM unnest("tags") WITH ORDINALITY AS own("tag", "place")
      WHERE NOT own."tag" = ANY(${automatic}) AND NOT own."tag" = ANY(${textArray(manualTags(change.remove))})
      UNION ALL
      SELECT added."tag", 1000 + added."place" FROM unnest(${textArray(manualTags(change.add))}) WITH ORDINALITY AS added("tag", "place")
      WHERE NOT added."tag" = ANY("tags")
    ) AS manual
    ORDER BY manual."place" LIMIT ${MAX_MANUAL_CONTACT_TAGS}
  )`;
}

function scoreSql(change: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`LEAST(${MAX_CONTACT_SCORE}, GREATEST(0, "score" + ${change}))`;
}

/** SET list for a profile change; mirrors applyContactPatch. */
export function contactChangesSql(patch: ContactProfilePatch): Prisma.Sql[] {
  const changes: Prisma.Sql[] = [];
  if (patch.leadStatus) {
    const stagePoints = Prisma.join(
      Object.entries(LEAD_STATUS_SCORE_DELTA).map(([stage, points]) => Prisma.sql`WHEN ${stage} THEN CAST(${points} AS integer)`),
      " ",
    );
    changes.push(
      Prisma.sql`"leadStatus" = CAST(${patch.leadStatus} AS "LeadStatus")`,
      Prisma.sql`"score" = ${scoreSql(Prisma.sql`CAST(${LEAD_STATUS_SCORE_DELTA[patch.leadStatus]} AS integer) - CASE CAST("leadStatus" AS text) ${stagePoints} ELSE 0 END`)}`,
    );
  }
  if (patch.assigneeUserId !== undefined) changes.push(Prisma.sql`"assigneeUserId" = ${patch.assigneeUserId || null}`);
  if (patch.sourceAutomationId !== undefined) changes.push(Prisma.sql`"sourceAutomationId" = ${patch.sourceAutomationId || null}`);
  if (patch.notes !== undefined || patch.appendNote) {
    const notes = patch.notes === undefined ? Prisma.sql`"notes"` : Prisma.sql`CAST(${trimmedNotes(patch.notes)} AS text)`;
    changes.push(patch.appendNote
      ? Prisma.sql`"notes" = CASE
          WHEN COALESCE(${notes}, '') = '' THEN CAST(${patch.appendNote} AS text)
          WHEN char_length(${notes}) + 1 + char_length(CAST(${patch.appendNote} AS text)) <= ${MAX_CONTACT_NOTES_LENGTH}
            THEN ${notes} || E'\n' || CAST(${patch.appendNote} AS text)
          ELSE ${notes} END`
      : Prisma.sql`"notes" = ${notes}`);
  }
  if (patch.tags) changes.push(Prisma.sql`"tags" = ${tagsSql(patch.tags)}`);
  if (changes.length) changes.push(Prisma.sql`"updatedAt" = ${nowUtc}`);
  return changes;
}

/** Extra WHERE conditions so a field somebody else changed meanwhile is not overwritten; mirrors baseStillHolds. */
export function contactBaseSql(patch: ContactProfilePatch, base: ContactProfileBase | undefined): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  const untouched = (column: Prisma.Sql, wanted: string | null | undefined, seen: string | null | undefined) => {
    if (wanted === undefined || seen === undefined) return;
    conditions.push(Prisma.sql`COALESCE(${column}, '') IN (${seen ?? ""}, ${wanted ?? ""})`);
  };
  if (base) {
    untouched(Prisma.sql`CAST("leadStatus" AS text)`, patch.leadStatus, base.leadStatus);
    untouched(Prisma.sql`"assigneeUserId"`, patch.assigneeUserId, base.assigneeUserId);
    untouched(Prisma.sql`"notes"`, patch.notes === undefined ? undefined : trimmedNotes(patch.notes), base.notes);
  }
  return conditions.length ? Prisma.sql`AND ${Prisma.join(conditions, " AND ")}` : Prisma.empty;
}

/** Adds automatic labels the contact does not have yet, up to the most a contact can hold. */
export function addTagsSql(tags: readonly string[]): { set: Prisma.Sql; where: Prisma.Sql } {
  const added = textArray([...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))]);
  return {
    set: Prisma.sql`"tags" = ("tags" || ARRAY(
      SELECT added."tag" FROM unnest(${added}) WITH ORDINALITY AS added("tag", "place")
      WHERE NOT added."tag" = ANY("tags") ORDER BY added."place"
    ))[1:${MAX_CONTACT_TAGS}], "updatedAt" = ${nowUtc}`,
    where: Prisma.sql`NOT "tags" @> ${added} AND cardinality("tags") < ${MAX_CONTACT_TAGS}`,
  };
}

export function bumpScoreSql(delta: number): Prisma.Sql {
  return Prisma.sql`"score" = ${scoreSql(Prisma.sql`CAST(${delta} AS integer)`)}, "updatedAt" = ${nowUtc}`;
}
