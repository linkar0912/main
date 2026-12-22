import { cutText } from "./automation/cut-text";
import type { AutomationContactRecord, AutomationRepository } from "./repository";

/** One answer with the question it answers, as kept on the contact. */
export type ContactAnswer = { id: string; question: string; answer: string; at: string; automationId?: string };

/** A question one of the workspace's automations asks, or asked before. */
export type CaptureQuestion = { automationId: string; fieldId: string; question: string };

/** The parts of a contact its answers are read from. */
export type AnswerSource = Pick<
  AutomationContactRecord,
  "fields" | "fieldAnswers" | "emailCapturedBy" | "emailRequestedBy" | "sourceAutomationId"
>;

const MAX_ANSWERS = 100;
const MAX_ANSWER_LENGTH = 200;

/** The answer a contact just gave, with the question they were asked. */
export function answeredQuestion(
  contact: Pick<AutomationContactRecord, "awaitingFields" | "awaitingAutomationId">,
  fieldId: string,
  answer: string,
  at: string,
): ContactAnswer {
  return {
    id: fieldId,
    question: contact.awaitingFields?.find((field) => field.id === fieldId)?.question ?? "",
    answer: cutText(answer.trim(), MAX_ANSWER_LENGTH),
    at,
    ...(contact.awaitingAutomationId ? { automationId: contact.awaitingAutomationId } : {}),
  };
}

/** Adds an answer; answering the same question again replaces the earlier answer. */
export function rememberAnswer(answers: ContactAnswer[] | undefined, next: ContactAnswer): ContactAnswer[] {
  const others = (answers ?? []).filter((answer) => answer.id !== next.id || answer.automationId !== next.automationId);
  return [...others, next].slice(-MAX_ANSWERS);
}

/** Questions as typed in the builder, without their {placeholders}: "What's your name, {username}?" */
function questionText(question: string): string {
  return question.replace(/[\s,]*\{\w+\}/g, "").replace(/^[\s,.!]+/, "").replace(/\s+/g, " ").trim();
}

/** Template ids are words ("phone"); the builder's own say nothing ("field-1731913423000"). */
function plainLabel(fieldId: string): string {
  if (/^field-\d+$/.test(fieldId) || !/\p{L}/u.test(fieldId)) return "Answer";
  const words = fieldId.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Answers from before questions were kept with them: only an id says which question it was. */
function olderAnswers(contact: AnswerSource): [string, string][] {
  const kept = new Set(contact.fieldAnswers?.map((answer) => answer.id));
  return Object.entries(contact.fields ?? {}).filter(([id]) => !kept.has(id));
}

/**
 * The questions behind these contacts' older answers; asks the database only
 * when there are any. A question nobody remembers (its automation is gone)
 * gets a plain label, so no answer is ever left out.
 */
export async function loadCaptureQuestions(
  repository: AutomationRepository,
  workspaceId: string,
  contacts: AnswerSource[],
): Promise<CaptureQuestion[]> {
  const ids = [...new Set(contacts.flatMap((contact) => olderAnswers(contact).map(([id]) => id)))].sort();
  if (!ids.length) return [];
  const askedBy = new Set(contacts.flatMap((contact) => [contact.emailCapturedBy, contact.emailRequestedBy, contact.sourceAutomationId]));
  const known = (await repository.listCaptureQuestions(workspaceId, [...askedBy].filter((id) => id !== undefined)))
    .map((question) => ({ ...question, question: questionText(question.question) }))
    .filter((question) => question.question);
  const used = new Map<string, number>();
  const unknown = ids.filter((id) => !known.some((question) => question.fieldId === id)).map((fieldId) => {
    const label = plainLabel(fieldId);
    const count = (used.get(label) ?? 0) + 1;
    used.set(label, count);
    return { automationId: "", fieldId, question: count > 1 ? `${label} ${count}` : label };
  });
  return [...known, ...unknown];
}

/**
 * What a person answered, with the question, from what loadCaptureQuestions
 * found. An id can mean different questions in different automations, so the
 * one that collected this person's details is looked at first.
 */
export function contactAnswers(contact: AnswerSource, questions: CaptureQuestion[]): { question: string; answer: string; at?: string }[] {
  const askedBy = [contact.emailCapturedBy, contact.emailRequestedBy, contact.sourceAutomationId];
  const older = olderAnswers(contact).map(([id, answer]) => {
    const matches = questions.filter((question) => question.fieldId === id);
    const match = askedBy.map((automationId) => matches.find((question) => question.automationId === automationId)).find(Boolean) ?? matches[0];
    return { question: match?.question ?? plainLabel(id), answer };
  });
  const kept = (contact.fieldAnswers ?? []).map(({ id, question, answer, at }) => ({ question: questionText(question) || plainLabel(id), answer, at }));
  return [...older, ...kept];
}

/** Every distinct question these contacts answered, each shaped like a contact with that one answer. */
export function answerShapes(contacts: AnswerSource[]): AnswerSource[] {
  const older = new Map<string, AnswerSource>();
  const kept = new Map<string, ContactAnswer>();
  for (const contact of contacts) {
    const { emailCapturedBy, emailRequestedBy, sourceAutomationId } = contact;
    for (const [id] of olderAnswers(contact)) {
      older.set(JSON.stringify([id, emailCapturedBy, emailRequestedBy, sourceAutomationId]), { fields: { [id]: "" }, emailCapturedBy, emailRequestedBy, sourceAutomationId });
    }
    for (const { id, question, at } of contact.fieldAnswers ?? []) {
      const key = JSON.stringify([id, question]);
      const first = kept.get(key);
      if (!first || at < first.at) kept.set(key, { id, question, answer: "", at });
    }
  }
  return [
    ...[...older.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, shape]) => shape),
    ...[...kept.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)).map((answer) => ({ fieldAnswers: [answer] })),
  ];
}

/** One CSV column per question asked in this workspace, whichever contacts the file holds. */
export async function loadAnswerColumns(repository: AutomationRepository, workspaceId: string) {
  const shapes = await repository.listAnswerShapes(workspaceId);
  const questions = await loadCaptureQuestions(repository, workspaceId, shapes);
  const columns = [...new Set(shapes.flatMap((shape) => contactAnswers(shape, questions).map((answer) => answer.question)))];
  return {
    columns,
    cells(contact: AnswerSource): (string | undefined)[] {
      const answers = new Map(contactAnswers(contact, questions).map(({ question, answer }) => [question, answer]));
      return columns.map((question) => answers.get(question));
    },
  };
}
