import { AsyncLocalStorage } from "node:async_hooks";

import type { MemberRole } from "@/src/lib/repository";

/** The member a workspace key acts for, checked at the MCP endpoint for one request. */
export type WorkspaceKeyPrincipal = {
  keyId: string;
  label: string;
  /** False: the key may look, but change nothing. */
  canWrite: boolean;
  expiresAt: string;
  userId: string;
  email: string;
  workspaceId: string;
  role: MemberRole;
};

// Only the MCP endpoint sets this, after checking the key, around the app's
// own route handlers that it calls in-process. A network request can never set
// it, so the app's API keeps accepting browser sessions only.
const storage = new AsyncLocalStorage<WorkspaceKeyPrincipal>();

export function runWithWorkspaceKey<T>(principal: WorkspaceKeyPrincipal, operation: () => Promise<T>): Promise<T> {
  return storage.run(principal, operation);
}

export function currentWorkspaceKey(): WorkspaceKeyPrincipal | undefined {
  return storage.getStore();
}
