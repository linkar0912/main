import type { FlowDefinition } from "./types";

/** The posts an Instagram automation is limited to, in its trigger or its extra check. */
export function pickedPosts(definition: FlowDefinition): string[] {
  const conditions = definition.version === 1 ? definition.conditions : [];
  return [...new Set([
    ...(definition.trigger.type === "comment" ? definition.trigger.mediaIds : []),
    ...conditions.flatMap((condition) => (condition.type === "media_is" ? condition.mediaIds : [])),
  ])];
}

/**
 * Why picked posts cannot stay: an automation runs on one account and only
 * hears about comments on that account's posts. `theirs` is empty when the
 * posts' account is not connected any more; `picked` counts the others in.
 */
export function postsOnAnotherAccount(count: number, theirs: string[], ours: string, picked = count): string {
  const where = theirs.length > 0 ? `on ${theirs.map((name) => `@${name}`).join(" and ")}` : "on an account that isn’t connected any more";
  return count === 1
    ? `${picked > 1 ? "One of the posts" : "The post"} you picked is ${where}. Comments there don’t reach @${ours}, so pick a post on @${ours} instead.`
    : `${count} of the posts you picked are ${where}. Comments there don’t reach @${ours}, so pick posts on @${ours} instead.`;
}
