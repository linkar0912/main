import type { AutomationRecord, AutomationStatus } from "../repository";

const NOT_SAVED: Record<AutomationStatus, string> = {
  ACTIVE: "Not saved yet: this automation was turned on while you were editing it. “Save changes” puts your changes live.",
  PAUSED: "Not saved yet: this automation was paused while you were editing it. “Save changes” keeps it paused.",
  DRAFT: "Not saved yet: this automation went back to a draft while you were editing it. “Save draft” keeps it off.",
};

/** A save that was meant for another status than the automation has by now; `automation` is how it is now. */
export class AutomationStatusChangedError extends Error {
  readonly code = "status_changed";

  constructor(readonly automation: AutomationRecord) {
    super(NOT_SAVED[automation.status]);
    this.name = "AutomationStatusChangedError";
  }
}

/**
 * The editor's buttons follow the status it shows. Once somebody else has
 * changed that, "Save draft" would switch a live automation off and "Save
 * changes" would put the changes of a paused one live. So the editor says
 * what it shows (`expected`), and a save meant for another status waits for a
 * second press, unless it asks for just the status there is by now. Pages
 * opened before the editor said so are saved as they always were.
 */
export function meantForAnotherStatus(now: AutomationStatus, asked?: AutomationStatus, expected?: AutomationStatus): boolean {
  return expected !== undefined && expected !== now && asked !== now;
}
