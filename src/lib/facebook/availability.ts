/**
 * Meta has not approved the last permission that Facebook Pages need, so a
 * customer who tries to connect one is turned away by Facebook. Until it is
 * approved, Linkar neither offers Pages to new customers nor sells them on the
 * website. Set this to true once Meta approves it, and release.
 */
export const FACEBOOK_PAGES_OPEN: boolean = false;

/**
 * Whether to offer Facebook Pages here. Workspaces that already have a Page
 * keep it, and Linkar's owner, who has a role on the Meta app, can still test.
 */
export function canUseFacebookPages(
  { hasPage = false, isPlatformOwner = false }: { hasPage?: boolean; isPlatformOwner?: boolean } = {},
  open: boolean = FACEBOOK_PAGES_OPEN,
): boolean {
  return open || hasPage || isPlatformOwner;
}
