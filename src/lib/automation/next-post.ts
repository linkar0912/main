import type { AutomationRecord, UpdateAutomationInput } from "../repository";
import type { FlowDefinition } from "./types";

/**
 * "My next post": a campaign that attaches itself to the first post published
 * after it was switched on, and answers only there from then on.
 * `boundMediaId` is the post it is attached to; `activatedAt` is the moment
 * it started waiting, which only counts while nothing is attached.
 */
export function isNextPostCampaign(definition: FlowDefinition): boolean {
  return definition.version === 2 && definition.trigger.source === "next_media";
}

type NextPostState = Pick<AutomationRecord, "definition" | "instagramAccountId" | "boundMediaId">;

/** Same Instagram account? A campaign saved before accounts were pinned may be on any, so it counts as unmoved. */
function sameAccount(before: NextPostState, after: Pick<NextPostState, "instagramAccountId">): boolean {
  return !before.instagramAccountId || before.instagramAccountId === after.instagramAccountId;
}

/**
 * What a save does to the attached post. It is let go (and the wait starts
 * again) only when the setting has just been changed to "My next post", the
 * campaign moved to another account, or the owner asked for it. Every other
 * edit, and pausing and resuming, leaves both fields alone, so a corrected
 * typo never stops a campaign on the post it is running on.
 */
export function nextPostPatch(
  before: NextPostState,
  after: Omit<NextPostState, "boundMediaId"> & { status: AutomationRecord["status"] },
  options: { waitAgain: boolean; now: Date },
): Pick<UpdateAutomationInput, "boundMediaId" | "activatedAt"> {
  if (!isNextPostCampaign(after.definition)) return {};
  if (!options.waitAgain && isNextPostCampaign(before.definition) && sameAccount(before, after)) return {};
  // Off, the wait starts when it is switched on, which sets activatedAt itself.
  return { boundMediaId: null, ...(after.status === "ACTIVE" ? { activatedAt: options.now.toISOString() } : {}) };
}

/**
 * The post to keep after an older version is restored: a version saved while
 * the campaign was still waiting must not detach it from the post it has
 * found since. Undefined when the restored state already says all there is.
 */
export function postKeptByRestore(before: NextPostState, restored: NextPostState): string | undefined {
  if (!before.boundMediaId || restored.boundMediaId) return undefined;
  if (!isNextPostCampaign(before.definition) || !isNextPostCampaign(restored.definition)) return undefined;
  return sameAccount(before, restored) ? before.boundMediaId : undefined;
}
