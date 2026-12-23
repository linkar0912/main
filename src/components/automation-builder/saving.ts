import type { AutomationStatus } from "@/src/lib/repository";

/** What a press on one of the last step's buttons does. */
export type SaveIntent =
  /** Save it switched off. */
  | "draft"
  /** Save it and switch it on. */
  | "activate"
  /** Save the changes and leave it on (or paused), as it is. */
  | "keep"
  /** Switch it off, without touching what is being edited. */
  | "off";

export type SaveChoice = { intent: SaveIntent; label: string; busyLabel: string };

export type SaveChoices = {
  /** The last step's title and closing line. */
  title: string;
  note: string;
  secondary: SaveChoice;
  primary: SaveChoice;
};

const KEEP: SaveChoice = { intent: "keep", label: "Save changes", busyLabel: "Saving…" };
const ACTIVATE: SaveChoice = { intent: "activate", label: "Save and turn on", busyLabel: "Turning on…" };

/**
 * The last step's buttons follow what the automation is doing now: a small
 * correction to a live one must not offer only "off" or "on again".
 */
export function saveChoices(status: AutomationStatus): SaveChoices {
  if (status === "ACTIVE") {
    return {
      title: "Review and save",
      note: "It’s live. Save changes keeps it live. Turn off stops it replying.",
      secondary: { intent: "off", label: "Turn off", busyLabel: "Turning off…" },
      primary: KEEP,
    };
  }
  if (status === "PAUSED") {
    return {
      title: "Review and turn on",
      note: "It’s paused. Save changes keeps it paused. Save and turn on starts replying straight away.",
      secondary: KEEP,
      primary: ACTIVATE,
    };
  }
  return {
    title: "Review and turn on",
    note: "Save draft keeps it off. Save and turn on starts replying straight away.",
    secondary: { intent: "draft", label: "Save draft", busyLabel: "Saving…" },
    primary: ACTIVATE,
  };
}

/** What the notice says afterwards. `status` is what the server answered. */
export function savedMessage(intent: SaveIntent, status: AutomationStatus, dirty: boolean): string {
  if (intent === "activate") return `Saved and turned on.${dirty ? " What you changed since then isn’t saved yet." : ""}`;
  if (intent === "off") return `Turned off. It won’t reply until you turn it on again.${dirty ? " Your changes here aren’t saved yet." : ""}`;
  if (intent === "draft") return "Saved to your workspace as a draft.";
  return status === "ACTIVE" ? "Saved. It’s still live, with your changes." : status === "PAUSED" ? "Saved. It’s still paused." : "Saved.";
}
