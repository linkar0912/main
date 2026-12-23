import type { WorkspaceToolSpec } from "../tool";
import { PLAN_AND_CONNECTION_TOOLS } from "./workspace-plan";
import { DELIVERY_AND_NAME_TOOLS } from "./workspace-settings";
import { TEAM_TOOLS } from "./workspace-team";

export const SETTINGS_TOOLS: readonly WorkspaceToolSpec[] = [...DELIVERY_AND_NAME_TOOLS, ...TEAM_TOOLS, ...PLAN_AND_CONNECTION_TOOLS];
