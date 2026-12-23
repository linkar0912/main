import type { WorkspaceToolSpec } from "../tool";
import { BROADCAST_TOOLS } from "./sending-broadcasts";
import { SEQUENCE_TOOLS } from "./sending-sequences";

/** Broadcasts and sequences: messages that go to many people. */
export const SENDING_TOOLS: readonly WorkspaceToolSpec[] = [...BROADCAST_TOOLS, ...SEQUENCE_TOOLS];
