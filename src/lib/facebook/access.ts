import { getServerEnv } from "../env";
import { getRepository } from "../repository-provider";
import { canUseFacebookPages } from "./availability";

/**
 * Whether the person signed in may connect Facebook Pages to their workspace.
 * One that has had a Page counts as having one: disconnecting it must not be a
 * way out with no way back.
 */
export async function mayConnectFacebookPages({ workspaceId, userId }: { workspaceId: string; userId: string }): Promise<boolean> {
  const isPlatformOwner = getServerEnv().platformOwnerUserIds.includes(userId.toLowerCase());
  return canUseFacebookPages({ isPlatformOwner })
    || canUseFacebookPages({ hasPage: await getRepository().hasHadFacebookPage(workspaceId) });
}
