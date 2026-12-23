import type { AutomationRecord } from "../repository";

/**
 * A save that was worked out from an older state of the automation than the
 * one it has by now; `automation` is how it is now. Whoever reads an
 * automation, changes a part of it and sends the whole back says which
 * `version` they read (`expectedVersion`), so that of two such saves at the
 * same moment neither undoes the other. A save that does not say it is saved
 * as always.
 */
export class AutomationChangedMeanwhileError extends Error {
  readonly code = "changed_meanwhile";

  constructor(readonly automation: AutomationRecord) {
    super("Not saved: this automation was changed in the meantime. Look at how it is now, then make your change again.");
    this.name = "AutomationChangedMeanwhileError";
  }
}
