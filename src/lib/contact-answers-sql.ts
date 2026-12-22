import { Prisma } from "@prisma/client";
import type { AnswerSource } from "./contact-answers";

/** Questions in current definitions first, then in saved versions, newest first. */
export function captureQuestionsSql(workspaceId: string, automationIds: string[]): Prisma.Sql {
  return Prisma.sql`
    SELECT asked."automationId", field."value"->>'id' AS "fieldId", field."value"->>'question' AS "question"
    FROM (
      SELECT "id" AS "automationId", "definition", "updatedAt" AS "at", 0 AS "age"
      FROM "Automation" WHERE "workspaceId" = ${workspaceId}
      UNION ALL
      SELECT "automationId", "definition", "snapshotAt", 1
      FROM "AutomationVersion"
      WHERE "workspaceId" = ${workspaceId}
        AND "automationId" IN (
          SELECT "id" FROM "Automation" WHERE "workspaceId" = ${workspaceId}
          UNION SELECT unnest(CAST(${automationIds} AS text[]))
        )
    ) AS asked
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE jsonb_typeof(asked."definition"->'emailCapture'->'fields') WHEN 'array' THEN asked."definition"->'emailCapture'->'fields' ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS field("value", "place")
    WHERE field."value"->>'id' IS NOT NULL AND field."value"->>'question' IS NOT NULL
    ORDER BY asked."age", asked."at" DESC, asked."automationId", field."place"
  `;
}

export type AnswerShapeRow = {
  fieldId: string;
  question: string | null;
  firstAt: string | null;
  emailCapturedBy: string | null;
  emailRequestedBy: string | null;
  sourceAutomationId: string | null;
};

/** Each distinct question answered in the workspace: by its text when it was kept, by its id otherwise. */
export function answerShapesSql(workspaceId: string): Prisma.Sql {
  return Prisma.sql`
    WITH answered AS (
      SELECT CASE jsonb_typeof("fields") WHEN 'object' THEN "fields" ELSE '{}'::jsonb END AS "byId",
             CASE jsonb_typeof("fieldAnswers") WHEN 'array' THEN "fieldAnswers" ELSE '[]'::jsonb END AS "kept",
             "emailCapturedBy", "emailRequestedBy", "sourceAutomationId"
      FROM "AutomationContact"
      WHERE "workspaceId" = ${workspaceId} AND "fields" IS NOT NULL
    )
    SELECT field."id" AS "fieldId", NULL AS "question", NULL AS "firstAt",
           answered."emailCapturedBy", answered."emailRequestedBy", answered."sourceAutomationId"
    FROM answered CROSS JOIN LATERAL jsonb_object_keys(answered."byId") AS field("id")
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(answered."kept") AS entry("value") WHERE entry."value"->>'id' = field."id")
    GROUP BY 1, 4, 5, 6
    UNION ALL
    SELECT entry."value"->>'id', entry."value"->>'question', MIN(entry."value"->>'at'), NULL, NULL, NULL
    FROM answered CROSS JOIN LATERAL jsonb_array_elements(answered."kept") AS entry("value")
    GROUP BY 1, 2
    ORDER BY "firstAt" NULLS FIRST, "fieldId"
  `;
}

export function readAnswerShapes(rows: AnswerShapeRow[]): AnswerSource[] {
  return rows.map((row) => (row.question === null
    ? {
      fields: { [row.fieldId]: "" },
      emailCapturedBy: row.emailCapturedBy ?? undefined,
      emailRequestedBy: row.emailRequestedBy ?? undefined,
      sourceAutomationId: row.sourceAutomationId ?? undefined,
    }
    : { fieldAnswers: [{ id: row.fieldId, question: row.question, answer: "", at: row.firstAt ?? "" }] }));
}
