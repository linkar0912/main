import type { WorkspaceToolSpec } from "../tool";
import { CONTACT_TOOLS } from "./people-contacts";
import { INBOX_TOOLS } from "./people-inbox";

/** The inbox and the contacts. */
export const PEOPLE_TOOLS: readonly WorkspaceToolSpec[] = [...INBOX_TOOLS, ...CONTACT_TOOLS];
