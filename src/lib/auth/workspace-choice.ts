/**
 * Which workspace this browser has open, for people who are in more than one.
 * It is only a preference: every request checks it against the person's own
 * memberships and falls back to their first open workspace.
 */
export const WORKSPACE_CHOICE_COOKIE = "linkar_workspace";
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

export function readWorkspaceChoice(cookies: readonly { name: string; value: string }[]): string | null {
  const value = cookies.find(({ name }) => name === WORKSPACE_CHOICE_COOKIE)?.value ?? "";
  return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
}

export function workspaceChoiceCookieOptions(appUrl: string) {
  return {
    httpOnly: true,
    secure: appUrl.startsWith("https://"),
    sameSite: "lax" as const,
    path: "/",
    maxAge: ONE_YEAR_SECONDS,
  };
}
